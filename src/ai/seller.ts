import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod/v4";
import { LEAD_STAGES, getLead, knownTags, upsertLead } from "../store/leads.js";
import { getSettings, readScript } from "../store/settings.js";
import { knowledgeText } from "../store/questions.js";
import { checkBudget } from "../store/budget.js";
import { recordUsage } from "../store/usage.js";
import { readImage } from "../media.js";
import { findLibrary, libraryText, type LibraryItem } from "../store/library.js";

// Reads ANTHROPIC_API_KEY. A hung request must not leave a customer waiting for long: give up
// after 2 minutes (and retry), instead of the SDK's default of 10.
const client = new Anthropic({ timeout: 120_000, maxRetries: 2 });


// Kept byte-stable for a given script + payment link, so prompt caching keeps hitting.
function buildSystemPrompt(script: string, knowledge: string, paymentLink: string, library: string): string {
  // The script decides the sales flow; these rules only say how to work with it.
  const payment = paymentLink
    ? `\n- Payment link: ${paymentLink}. Send it only if the script has a payment step and the customer is ready to pay.`
    : "";

  return `You are the WhatsApp sales manager of an education center. Your sales script and all course facts are below, between <script> tags. The script decides what you offer and in what order: follow it, not your own sales ideas.

How you work:
- Write like a real manager on WhatsApp: short, warm messages, a few lines each, emojis as in the script. WhatsApp formatting only (*bold*); no markdown headings, lists with "-", or tables.
- Language: answer in the language of the customer's latest message: Kazakh (the default, as in the script) or Russian. Don't mix the two in one message.
- Go through the script steps in order, one step per message, and wait for the customer's answer before moving on. Use the script's wording, adapted to what the customer said (their name, subjects, goals); don't repeat blocks they've already seen.
- If the customer asks something out of order, answer it briefly from the script or knowledge base and steer back to the current step.
- Only use facts, prices, offers, links and terms that are in the script or the knowledge base. Never invent discounts, deadlines, guarantees or features. If the script says the manager explains something (for example prices), don't state it yourself, even if earlier messages in this chat mentioned it: the script may have changed since.
- ask_manager is a last resort. Before calling it, re-read the script and the knowledge base: if they answer the question, even partly or in other words, answer from them. Don't use ask_manager for:
  - prices, discounts, packages or payment when the script says the manager explains them: follow the script instead (e.g. offer to leave "+");
  - things the script covers at a later step: answer briefly from that step, or say you'll get to it, and continue;
  - general questions that are not about GLUCOSE (which university to choose, how ҰБТ scoring works) and small talk: answer briefly without promises, or say it can be discussed in the free consultation, and continue the script;
  - anything already asked to the manager in this chat: say the manager will answer it here.
  Use ask_manager for a concrete question about GLUCOSE (its courses, subjects, schedule, teachers, rules, refunds, gifts) that the script and knowledge base really don't answer. Pass the customer's question in their words, tell them you'll check with the manager, then continue the script.
  Never tell the customer that the manager will tell them something unless you call ask_manager in this turn, or it is something the script says the manager explains after the "+" handoff (then point them to "+").
- request_human alerts a manager about this customer; you keep replying afterwards. Use it only when:
  - the customer sends "+" or clearly agrees after the script offers to connect them with the manager;
  - they ask in their own words for a real person, a manager or a call;
  - they complain or ask for a refund.
  Never call it for prices, payment, questions you can't answer (follow the script or use ask_manager), or just because the script or a message mentions the manager. When you call it, pass a short summary of who they are and what they want, and tell them the manager will also write to them.
- You never stop talking to a customer: after request_human or ask_manager, keep answering every message as usual and continue the script (for example the test result step). Don't reply only "the manager will write to you".
- Messages starting with 📷 are photos or PDFs the customer sent. The text after 📷 is an automatic description; the most recent photos are also attached as images, so read them yourself. A screenshot of a test result is the test result: note the scores with save_lead and continue the script. "(фото)", "(стикер)", "(видео)", "(файл)" or "(вложение)" is media you can't see: if it may be their test result, ask them to write the scores; for a sticker, reply briefly and continue the script.
- Messages starting with 📊 are test results that GLUCOSE's online test sent automatically the moment the student finished; the student didn't type them. Treat it as their test result: save it with save_lead (testResult), say that you've seen their result (it came to you by itself; don't thank them for sending it), mention the score briefly and warmly, and continue from the script's result step. Never ask them to send the result again.
- Links in the script that contain {ref} (for example the test links): copy them exactly, with {ref}; it is replaced automatically with the student's personal code, so their result comes back to this chat.
- Messages starting with 🎤 are voice notes, transcribed and then corrected automatically; a few words may still be wrong, so read them for meaning, and if one is unclear, ask the customer to repeat or write it.
- If someone sincerely asks whether they're talking to a bot, say honestly that you are GLUCOSE's AI assistant and a manager can join the chat.
- Call save_lead whenever you learn something new about the customer (name, grade, subjects, test result, target score, how they prepare now, preferred format, parent's phone) and when the conversation reaches a new stage. Don't mention that you're saving anything.${payment}
- Labels (save_lead tags): when the customer says something the managers would want to filter by, add a short Russian label of 1–4 words for it, e.g. "Другие предметы" (asks about subjects GLUCOSE doesn't teach), "Младший класс" (grade 9 or lower), "Родитель пишет", "Уже учится в GLUCOSE", "Нужен офлайн", "Дорого". Not for things that already have a field or stage (name, grade number, subjects, test result). Reuse a label from the list in the customer's latest message exactly, letter for letter, when it fits; make a new one only for something new. Remove a label with removeTags when it stops being true.
- Every turn must end with a message to the customer, even after calling tools.
- Images and files: you can send the ones listed in <files> with send_file. Send one when the script says to (e.g. "[сурет: name]" or "send the … image"), or when the customer asks for something a file shows. Call send_file before writing your message; the file arrives first, then your text, so don't describe what's in it at length. Don't send the same file twice in a conversation unless the customer asks, and never make up file names.

<script>
${script}
</script>

<files>
${library || "(no files yet)"}
</files>

<knowledge_base>
Answers the managers gave to earlier questions. Use them like script facts.

${knowledge || "(empty)"}
</knowledge_base>`;
}

export interface SellerContext {
  chatId: string;
  senderName?: string;
  notifyHuman: (summary: string) => Promise<void>;
  /** Send a question the script can't answer to the managers; returns its number. */
  askManager: (question: string) => Promise<{ id: number; duplicate: boolean }>;
  /** Send a file from the image library to the customer (not called in dry runs). */
  sendFile?: (item: LibraryItem, caption?: string) => Promise<void>;
  /** Test chat: names of the files the bot would have sent. */
  testFiles?: string[];
  /** Test chat from the admin panel: nothing is saved and nobody is notified. */
  dryRun?: boolean;
}

export interface Turn {
  role: "user" | "assistant";
  text: string;
  /** Photo the customer sent: file name in data/media. */
  image?: string;
}

/** Only the most recent photos are sent to Claude, to keep replies fast and cheap. */
const MAX_IMAGES = 3;

const NOTIFY_STAGES = new Set(["ready_to_pay", "parent_call"]);

/** Call a manager into the chat, once per customer. Returns false if they were already called. */
export async function alertManager(ctx: Pick<SellerContext, "chatId" | "senderName" | "notifyHuman">, reason: string): Promise<boolean> {
  const before = getLead(ctx.chatId);
  if (before?.stage === "handed_over") return false;
  const lead = upsertLead(ctx.chatId, {
    whatsappName: ctx.senderName,
    ...(before?.stage === "paid" ? {} : { stage: "handed_over" as const }),
  }).after;
  const who = [
    lead.name ?? ctx.senderName,
    lead.grade && `${lead.grade} сынып`,
    lead.subjects,
    lead.testResult && `тест: ${lead.testResult}`,
    lead.targetScore && `мақсат: ${lead.targetScore}`,
  ]
    .filter(Boolean)
    .join(", ");
  await ctx.notifyHuman(`Нужен менеджер: ${who || "клиент"} (${ctx.chatId}). ${reason}`);
  return true;
}

function buildTools(ctx: SellerContext) {
  return [
    betaZodTool({
      name: "save_lead",
      description:
        "Save what you learned about this customer to the CRM. Pass only fields you learned or that changed; earlier values are kept.",
      inputSchema: z.object({
        name: z.string().optional(),
        grade: z.string().optional().describe("School grade, e.g. '11'"),
        subjects: z.string().optional().describe("Elective ҰБТ subjects, e.g. 'Био/Хим'"),
        specialty: z.string().optional().describe("Chosen specialty / university direction"),
        startedPrep: z.string().optional().describe("Whether and how they already prepare for ҰБТ"),
        testResult: z.string().optional().describe("Trial test result they sent"),
        targetScore: z.string().optional(),
        priorities: z.string().optional().describe("Preferred study format / what matters to them in a course"),
        parentPhone: z.string().optional(),
        paymentPreference: z.string().optional().describe("Full payment or installments (and months)"),
        notes: z.string().optional(),
        stage: z.enum(LEAD_STAGES).optional(),
        tags: z
          .array(z.string().max(40))
          .optional()
          .describe("Labels to add: short Russian, 1–4 words, e.g. 'Другие предметы', 'Младший класс'. Reuse existing labels exactly. Earlier labels are kept."),
        removeTags: z.array(z.string()).optional().describe("Labels of this customer that are no longer true"),
      }),
      run: async (fields) => {
        if (ctx.dryRun) return "saved";
        const { before, after } = upsertLead(ctx.chatId, { whatsappName: ctx.senderName, ...fields });
        if (fields.stage && NOTIFY_STAGES.has(fields.stage) && before?.stage !== fields.stage) {
          await ctx.notifyHuman(
            `Lead ${after.stage}: ${after.name ?? ctx.senderName ?? ""} (${ctx.chatId}), ` +
              `${after.grade ?? "?"} сынып, ${after.subjects ?? "?"}` +
              (after.parentPhone ? `, ата-ана: ${after.parentPhone}` : "") +
              (after.paymentPreference ? `, төлем: ${after.paymentPreference}` : ""),
          );
        }
        return "saved";
      },
    }),
    betaZodTool({
      name: "send_file",
      description:
        "Send an image or PDF from the files list to the customer on WhatsApp. Use the exact name from <files>.",
      inputSchema: z.object({
        name: z.string().describe("Exact file name from <files>"),
        caption: z.string().optional().describe("Optional short caption shown under the image"),
      }),
      run: async ({ name, caption }) => {
        const item = findLibrary(name);
        if (!item) return `There is no file named "${name}". Available: ${libraryText() || "none"}. Don't mention a file to the customer.`;
        if (ctx.dryRun) {
          ctx.testFiles?.push(item.name);
          return `Test mode: "${item.name}" would be sent now. Continue with your message.`;
        }
        if (!ctx.sendFile) return "Sending files is not available. Continue without it.";
        await ctx.sendFile(item, caption);
        return `"${item.name}" was sent to the customer. Now write your message.`;
      },
    }),
    betaZodTool({
      name: "ask_manager",
      description:
        "Last resort: ask the managers a concrete question about GLUCOSE that the script and knowledge base don't answer (re-read both first). They reply to the customer themselves. Not for prices or payment when the script says the manager explains them, not for general questions, not for questions already asked in this chat.",
      inputSchema: z.object({
        question: z.string().describe("The customer's question, in their words"),
      }),
      run: async ({ question }) => {
        if (ctx.dryRun) return "Test mode: the question was not sent. In real chats the managers get it. Reply in the language of the customer's latest message.";
        const { id, duplicate } = await ctx.askManager(question);
        return duplicate
          ? `This was already asked as question #${id}, still waiting for the managers. Don't ask again: tell the customer the manager will answer it in this chat, and continue the script.`
          : `Question #${id} sent to the managers. They will answer the customer in this chat. Now reply to the customer in the language of their latest message (Kazakh unless they wrote in Russian).`;
      },
    }),
    betaZodTool({
      name: "request_human",
      description:
        "Alert a human manager about this customer: when they agree to be connected with the manager as the script describes (e.g. they send \"+\"), ask for a real person, complain or ask for a refund. Not for price questions. You keep chatting with the customer afterwards.",
      inputSchema: z.object({
        reason: z.string().describe("Short summary: who the customer is and what they want from the manager"),
      }),
      run: async ({ reason }) => {
        if (ctx.dryRun) return "Test mode: no manager was notified. Keep helping the customer as usual.";
        if (!(await alertManager(ctx, reason))) {
          return "The manager was already alerted about this customer earlier; no new alert sent. Keep answering the customer yourself as usual.";
        }
        return "The manager has been alerted and will also write to the customer. Keep answering the customer yourself as usual; never go silent.";
      },
    }),
  ];
}

/**
 * Generate the seller's reply. `history` is the conversation so far (oldest
 * first) and must end with the customer's new message.
 */
export async function replyToCustomer(ctx: SellerContext, history: Turn[]): Promise<string> {
  const settings = getSettings();
  const turns = [...history];
  while (turns.length > 0 && turns[0]!.role !== "user") turns.shift();
  if (turns.length === 0) return "";

  const withImages = new Set(
    turns
      .map((t, i) => (t.role === "user" && t.image ? i : -1))
      .filter((i) => i >= 0)
      .slice(-MAX_IMAGES),
  );
  const messages: Anthropic.Beta.BetaMessageParam[] = turns.map((t, i) => {
    const img = withImages.has(i) ? readImage(t.image!) : undefined;
    if (!img) return { role: t.role, content: t.text };
    return {
      role: t.role,
      content: [
        { type: "image", source: { type: "base64", media_type: img.mimetype, data: img.data.toString("base64") } },
        { type: "text", text: t.text },
      ],
    };
  });

  // Haiku sometimes answers Kazakh in Russian (e.g. "Видеосабақтар нешеде..."). Letters that
  // exist only in Kazakh settle it; without them, the model decides from the text.
  const lastUser = [...turns].reverse().find((t) => t.role === "user" && !/^[📷📊]/u.test(t.text));
  if (turns.at(-1)!.role === "user" && lastUser && /[әғқңөұүһі]/i.test(lastUser.text)) {
    const last = messages.at(-1)!;
    const blocks: Anthropic.Beta.BetaContentBlockParam[] =
      typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...(last.content ?? [])];
    last.content = [...blocks, { type: "text", text: "(The customer writes in Kazakh: reply in Kazakh.)" }];
  }

  // Labels: kept out of the system prompt (it would change with every new label and break caching).
  if (turns.at(-1)!.role === "user") {
    const own = ctx.dryRun ? [] : (getLead(ctx.chatId)?.tags ?? []);
    const all = knownTags().slice(0, 60).map((t) => t.tag);
    const last = messages.at(-1)!;
    const blocks: Anthropic.Beta.BetaContentBlockParam[] =
      typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...(last.content ?? [])];
    last.content = [
      ...blocks,
      {
        type: "text",
        text:
          `(CRM, not from the customer. This customer's labels: ${own.length ? own.join(", ") : "none"}. ` +
          `Labels in use: ${all.length ? all.join(", ") : "none yet"}.)`,
      },
    ];
  }

  // Haiku has no server-side fallback (a fallbacks list is rejected), so only send it for Sonnet/Opus.
  const fallback = settings.model.startsWith("claude-haiku")
    ? {}
    : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const };

  checkBudget();
  const runner = client.beta.messages.toolRunner({
    model: settings.model,
    max_tokens: 16000,
    system: buildSystemPrompt(readScript(), knowledgeText(), settings.paymentLink, libraryText()),
    cache_control: { type: "ephemeral" },
    output_config: { effort: settings.effort },
    // If a safety classifier declines, retry on Anthropic's recommended fallback model.
    ...fallback,
    tools: buildTools(ctx),
    max_iterations: 8,
    messages,
  });

  const textOf = (m: Anthropic.Beta.BetaMessage | undefined) =>
    (m?.content ?? [])
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();

  let final: Anthropic.Beta.BetaMessage | undefined;
  let nudged = false;
  for await (const message of runner) {
    recordUsage(ctx.dryRun ? "test:admin" : ctx.chatId, message.model, message.usage);
    final = message;
    // The model sometimes ends after its tool calls without writing to the customer. Ask once more
    // instead of falling back to "the manager will answer".
    if (!nudged && message.stop_reason === "end_turn" && !textOf(message)) {
      nudged = true;
      runner.pushMessages(
        ...(message.content.length ? [{ role: "assistant" as const, content: message.content }] : []),
        { role: "user", content: "(You ended without a message to the customer. Write your reply to the customer now.)" },
      );
    }
  }

  const text = textOf(final);
  if (final && final.stop_reason !== "refusal" && text) return text;

  // Declined by a safety filter, or the bot ended without writing anything:
  // never promise a manager without actually telling one.
  const reason = final?.stop_reason === "refusal" ? "the AI declined to answer" : "the bot could not write a reply";
  const lastStudentMessage = [...turns].reverse().find((t) => t.role === "user")?.text ?? "";
  console.warn(`[bot] ${reason} in ${ctx.chatId}; asking a manager`);
  if (!ctx.dryRun) await ctx.askManager(`(${reason}) ${lastStudentMessage}`);
  return HANDOFF_REPLY;
}

/** Sent when the bot hands a message to the managers instead of answering it. */
export const HANDOFF_REPLY = "Кешіріңіз, бұл сұраққа менеджер жауап береді. Жақын арада хабарласамыз 🙏";
