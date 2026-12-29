import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { readImage } from "../media.js";
import { START, type Flow, type FlowEdge, type FlowNode } from "../store/flow.js";
import { knownTags, type LeadData } from "../store/leads.js";
import { findLibrary, libraryText } from "../store/library.js";
import { knowledgeText } from "../store/questions.js";
import { getSettings } from "../store/settings.js";
import { checkBudget } from "../store/budget.js";
import { recordUsage } from "../store/usage.js";
import type { Turn } from "./seller.js";

/**
 * «Схема» mode. The code keeps the student's place on the map and sends the cards word for word. The AI
 * only decides which arrow the student's answer matches, answers side questions and fills in the lead,
 * so it can't skip a step or invent one. Nothing is sent or saved here: the caller does that with the
 * returned outcome, so a failed send can simply be tried again from the same card.
 */
const client = new Anthropic({ timeout: 120_000, maxRetries: 2 });
const MAX_IMAGES = 2;

export interface FlowInput {
  flow: Flow;
  chatId: string;
  /** The card the chat stands on. */
  node?: string;
  history: Turn[];
  lead: LeadData;
  /** The chat's memory was reset: the saved lead is from before, so it must not answer the cards' questions. */
  reset?: boolean;
}

export interface FlowOutcome {
  node: string;
  /** Cards entered on this turn, in order. */
  entered: string[];
  messages: string[];
  /** The next card goes out by itself after this many seconds. */
  waitSec?: number;
  /** Library files to send before the messages. */
  files: string[];
  lead: LeadData & { removeTags?: string[] };
  stage?: Exclude<FlowNode["stage"], "">;
  /** Ask the managers this. */
  question?: string;
  /** Call a manager into the chat, with this reason. */
  human?: string;
}

const LeadFields = z.object({
  name: z.string().optional(),
  grade: z.string().optional().describe("School grade as a number, e.g. '11'"),
  subjects: z.string().optional().describe("Elective subjects, e.g. 'Био/Хим'"),
  testResult: z.string().optional().describe("Trial test result, starting with the total, e.g. '87/140 (Био/Хим)'"),
  targetScore: z.string().optional(),
  specialty: z.string().optional(),
  startedPrep: z.string().optional(),
  parentPhone: z.string().optional(),
  notes: z.string().optional(),
});

function systemPrompt(flow: Flow): string {
  const language =
    flow.language === "kk"
      ? "Always write in Kazakh, even if the customer writes in Russian."
      : "Write in the language of the customer's latest message: Kazakh or Russian. Don't mix them.";
  return `You run a WhatsApp sales chat of an education center along a fixed map. The map is made of cards. A card's text is sent to the customer automatically, word for word; you never rewrite it. For each customer message you get the card the chat stands on and the arrows leaving it, and you decide:

1. "arrow": the arrow whose condition is met by what the customer has said in the whole chat (typos, slang and voice notes included). Pick "stay" if none is clearly met, if information is missing, or if they only asked something. Never pick an arrow just to move on.
2. "answer": your own message to the customer.
   - With "stay": required. Answer what they said or asked, then bring them back to what the current card still needs from them. Ask only for what is missing. On a final card there is nothing to bring them back to: just answer.
   - With an arrow: leave it empty unless they also asked something the next card's text doesn't answer; then answer only that, without announcing the next step.
3. "lead": facts you learned about the customer in this message. Leave out what you don't know.

Rules for "answer":
- Short and warm, like a manager on WhatsApp: at most ${flow.maxChars} characters, not counting links. Only *bold* formatting, no lists or headings.
- ${language}
- Use only facts from <info>, the knowledge base and the current card. Never invent prices, dates, discounts or guarantees, and don't state what <info> says someone else explains.
- Never leave the customer without a reply, also on a final card and after a manager was called.
- If they ask for the current card's link again, copy it exactly, including {ref}.
- If they ask a concrete question about the center that none of these sources answer, put it in "question" (it goes to the managers) and tell the customer you'll check and answer here. Not for prices that <info> leaves to a specialist, not for general questions, not for something already asked in this chat.
- Fill "human" with a short reason only if they ask for a real person or a call, complain or want a refund, and tell them a manager will also write to them.
- If a file from <files> shows what they ask for, put its exact name in "file".
- If they sincerely ask whether they talk to a bot, say honestly that you are the center's AI assistant.

Messages starting with 🎤 are transcribed voice notes, 📷 photos or PDFs described automatically, 📊 test results that arrived by themselves from the online test (the customer didn't type them).
Labels ("tags"): short Russian labels of 1–4 words for things managers would filter by (e.g. "Другие предметы", "Младший класс", "Родитель пишет"). Reuse labels in use letter for letter. Not for name, grade, subjects or test result.

<info>
${flow.info}
</info>

<knowledge_base>
${knowledgeText() || "(empty)"}
</knowledge_base>

<files>
${libraryText() || "(no files)"}
</files>`;
}

function toMessages(turns: Turn[], instruction: string): Anthropic.MessageParam[] {
  const photos = new Set(turns.map((t, i) => (t.role === "user" && t.image ? i : -1)).filter((i) => i >= 0).slice(-MAX_IMAGES));
  const messages: Anthropic.MessageParam[] = turns.map((t, i) => {
    const img = photos.has(i) ? readImage(t.image!) : undefined;
    return {
      role: t.role,
      content: [
        ...(img
          ? [{ type: "image" as const, source: { type: "base64" as const, media_type: img.mimetype, data: img.data.toString("base64") } }]
          : []),
        { type: "text" as const, text: t.text },
      ],
    };
  });
  messages.push({ role: "user", content: [{ type: "text", text: instruction }] });
  return messages;
}

async function ask<T extends z.ZodType>(input: FlowInput, turns: Turn[], instruction: string, schema: T): Promise<z.infer<T>> {
  const { model, effort } = getSettings();
  checkBudget();
  const res = await client.messages.parse({
    model,
    max_tokens: 8000,
    system: systemPrompt(input.flow),
    output_config: { effort, format: zodOutputFormat(schema) },
    messages: toMessages(turns, instruction),
  });
  recordUsage(input.chatId, res.model, res.usage);
  if (!res.parsed_output) throw new Error(`the AI gave no usable decision (${res.stop_reason})`);
  return res.parsed_output as z.infer<T>;
}

const arrowsOf = (flow: Flow, node: string, kind: FlowEdge["kind"]) => flow.edges.filter((e) => e.from === node && e.kind === kind);

/** A chat that began before the map was switched on: find the card it has already reached. */
async function locate(input: FlowInput, turns: Turn[]): Promise<string> {
  const { flow } = input;
  const ids = flow.nodes.map((n) => n.id) as [string, ...string[]];
  const list = flow.nodes.map((n) => `- ${n.id}: ${n.title}\n  ${n.kk.replace(/\s+/g, " ").slice(0, 200)}`).join("\n");
  const r = await ask(
    input,
    turns,
    `(System note.) This chat began before the map was switched on. Which card had the center's side already reached before the customer's latest messages? Pick the furthest card whose content was really sent. If none was, pick "${START}".\n\n${list}`,
    z.object({ card: z.enum(ids) }),
  );
  return r.card;
}

/** Fill {name} and {score}; without a value, the placeholder (or the whole {score} line) goes. */
export function fillCard(text: string, lead: LeadData): string {
  const name = lead.name?.trim();
  const score = lead.testResult?.match(/\d+(?:[.,]\d+)?(?:\s*\/\s*\d+)?/)?.[0].replace(/\s/g, "");
  return text
    .split("\n")
    .filter((line) => score || !line.includes("{score}"))
    .map((line) => {
      const l = line.replaceAll("{score}", score ?? "");
      if (name) return l.replaceAll("{name}", name);
      if (!l.includes("{name}")) return l;
      const bare = l.replace(/^\{name\},?\s*/, "").replace(/,?\s*\{name\}/g, "");
      return bare.charAt(0).toLocaleUpperCase("kk") + bare.slice(1);
    })
    .join("\n")
    .trim();
}

/** Enter a card and every card behind an "at once" arrow, up to the first arrow with a pause. */
function enter(flow: Flow, first: string, lead: LeadData, russian: boolean): Pick<FlowOutcome, "node" | "entered" | "messages" | "files" | "stage" | "human" | "waitSec"> {
  const out = { node: first, entered: [] as string[], messages: [] as string[], files: [] as string[] } as ReturnType<typeof enter>;
  for (let id: string | undefined = first; id; ) {
    const card = flow.nodes.find((n) => n.id === id);
    if (!card) break;
    out.node = id;
    out.entered.push(id);
    out.messages.push(fillCard((russian && card.ru.trim()) || card.kk, lead));
    out.files.push(...card.files);
    if (card.stage) out.stage = card.stage;
    if (card.type === "handoff") out.human = `Схема: карточка «${card.title}»`;
    const next: FlowEdge | undefined = arrowsOf(flow, id, "auto")[0];
    if (next?.delaySec) {
      out.waitSec = next.delaySec;
      break;
    }
    id = next?.to;
  }
  return out;
}

/** The student wrote (last turn is theirs): decide what to send and where the chat stands now. */
export async function runFlow(input: FlowInput): Promise<FlowOutcome> {
  const { flow } = input;
  const turns = [...input.history];
  while (turns.length && turns[0]!.role !== "user") turns.shift();
  const greeted = turns.some((t) => t.role === "assistant");

  let at = input.node && flow.nodes.some((n) => n.id === input.node) ? input.node : undefined;
  if (!at) at = greeted ? await locate(input, turns) : START;
  const card = flow.nodes.find((n) => n.id === at)!;

  let arrows = arrowsOf(flow, at, "answer");
  // A final card has no way out, but people correct themselves ("I meant Bio-Chem").
  const secondChance = card.type === "end" && !arrows.length;
  if (secondChance) arrows = arrowsOf(flow, START, "answer");
  const title = (id: string) => flow.nodes.find((n) => n.id === id)?.title ?? id;

  const tags = input.lead.tags ?? [];
  const inUse = knownTags().slice(0, 60).map((t) => t.tag);
  const instruction = [
    "(System note, not from the customer.)",
    `Current card: "${card.title}"${card.type === "end" ? " (final card)" : ""}`,
    !greeted
      ? 'It has NOT been sent yet: this is the customer\'s first contact. With "stay", the card is sent right after your answer, so leave "answer" empty unless they asked something, and then don\'t repeat the card.'
      : "It was sent earlier.",
    `<card>\n${card.kk}\n</card>`,
    card.hint && `Note for you about this card: ${card.hint}`,
    arrows.length
      ? `Arrows${secondChance ? " (this card is final: pick one ONLY if the customer now clearly corrects what they said earlier, e.g. another grade or other subjects)" : ""}:\n` +
        arrows.map((e) => `- ${e.id} -> "${title(e.to)}": ${e.when}`).join("\n")
      : 'No arrows: "stay" is the only choice.',
    greeted &&
      arrowsOf(flow, at, "auto").length > 0 &&
      "The next card is sent automatically in a moment, whatever they write. Just answer what they said, briefly; don't ask them for anything and don't announce the card.",
    // After a reset only what the customer has written since then counts; managers still see the old lead.
    !input.reset && `Known about the customer: ${JSON.stringify({ ...input.lead, tags: undefined })}`,
    `Their labels: ${tags.join(", ") || "none"}. Labels in use: ${inUse.join(", ") || "none"}.`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const Decision = z.object({
    reason: z.string().describe("One short sentence: which condition is met, or what is missing"),
    arrow: z.enum(["stay", ...arrows.map((e) => e.id)]),
    askedQuestion: z
      .boolean()
      .describe("True only if the latest message asks for information (price, schedule, teachers…). Greetings, asking for the test, and answers to the card are not questions."),
    answer: z.string(),
    customerLanguage: z.enum(["kk", "ru"]).describe("Language of the customer's latest message"),
    lead: LeadFields,
    tags: z.array(z.string()),
    removeTags: z.array(z.string()),
    question: z.string().describe("Question for the managers, or empty"),
    human: z.string().describe("Why a manager must join, or empty"),
    file: z.string().describe("Exact name of a file to send, or empty"),
  });
  const d = await ask(input, turns, instruction, Decision);
  console.log(`[flow] ${input.chatId} at "${card.title}": ${d.arrow} (${d.reason.slice(0, 160)})`);

  const lead: FlowOutcome["lead"] = { ...d.lead, tags: d.tags, removeTags: d.removeTags };
  const known: LeadData = { ...input.lead, ...Object.fromEntries(Object.entries(d.lead).filter(([, v]) => v)) };
  const russian = flow.language === "auto" && d.customerLanguage === "ru";
  const arrow = arrows.find((e) => e.id === d.arrow);
  const next = arrow?.to ?? (!greeted ? START : undefined);
  // A card is about to be sent: the AI's own words go before it only if there was a question to answer,
  // otherwise the customer gets the same greeting twice.
  const answer = next && !d.askedQuestion ? "" : d.answer.trim();
  const asked = d.file && findLibrary(d.file) ? [d.file] : [];
  const common = { lead, ...(d.question.trim() ? { question: d.question.trim() } : {}) };

  if (next) {
    const e = enter(flow, next, known, russian);
    return { ...common, ...e, human: e.human ?? (d.human.trim() || undefined), files: [...asked, ...e.files], messages: [...(answer ? [answer] : []), ...e.messages] };
  }
  return {
    ...common,
    node: at,
    entered: [],
    files: asked,
    human: d.human.trim() || undefined,
    // The AI must always write something here; if it didn't, the card's own text is better than silence.
    messages: [answer || fillCard((russian && card.ru.trim()) || card.kk, known)],
  };
}

/** The student has been silent for hours: follow the "silence" arrow, if this card has one. */
export function remindFlow(input: Omit<FlowInput, "chatId">): FlowOutcome | undefined {
  return follow(input, "silence");
}

/** The pause on the card's arrow is over: go to the next card. Undefined if the map has no such arrow any more. */
export function advanceFlow(input: Omit<FlowInput, "chatId">): FlowOutcome | undefined {
  return follow(input, "auto");
}

function follow({ flow, node, lead, history }: Omit<FlowInput, "chatId">, kind: "silence" | "auto"): FlowOutcome | undefined {
  const arrow = node ? arrowsOf(flow, node, kind)[0] : undefined;
  if (!arrow) return undefined;
  const said = history.filter((t) => t.role === "user" && !/^[📷📊🎤]/u.test(t.text)).at(-1)?.text ?? "";
  const russian = flow.language === "auto" && /[а-яё]/i.test(said) && !/[әғқңөұүһі]/i.test(said);
  return { ...enter(flow, arrow.to, lead, russian), lead: {} };
}
