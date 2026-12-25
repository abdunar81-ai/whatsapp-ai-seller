import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_FLOW } from "../flow/default.js";
import { db } from "../db.js";
import { LEAD_STAGES } from "./leads.js";

/**
 * «Схема»: the sales script as a map. A card is a message the bot sends word for word; an arrow says
 * when the chat moves to the next card. src/ai/flow.ts walks it.
 */
const MAX_DELAY_SEC = 180 * 60;
const id = z.string().regex(/^[\w-]{1,40}$/);
const nodeSchema = z.object({
  id,
  type: z.enum(["question", "message", "reminder", "handoff", "end"]),
  title: z.string().trim().min(1, "У карточки нет названия").max(80),
  x: z.number().finite(),
  y: z.number().finite(),
  kk: z.string().max(4000), // sent word for word; {name}, {score}, {ref} are filled in
  ru: z.string().max(4000), // used when the customer writes Russian and the map allows it
  hint: z.string().max(1000), // for the AI only
  stage: z.union([z.literal(""), z.enum(LEAD_STAGES)]), // lead stage set on arrival
  files: z.array(z.string().max(200)).max(5), // library files sent before the text
});
const edgeFields = z.object({
  id,
  from: id,
  to: id,
  kind: z.enum(["answer", "auto", "silence"]), // the AI picks it by `when` / at once / no reply for hours
  label: z.string().max(60),
  when: z.string().max(600),
  // "auto" arrows only: seconds to wait before the next card (none = at once)
  delaySec: z.number().int("Пауза — целое число секунд").min(0).max(MAX_DELAY_SEC, `Пауза — не больше ${MAX_DELAY_SEC / 60} минут`).optional(),
  delayMin: z.number().min(0).max(MAX_DELAY_SEC / 60, `Пауза — не больше ${MAX_DELAY_SEC / 60} минут`).optional(),
});
// Pauses were first saved in whole minutes: old maps, and panels opened before the change, still send those.
const edgeSchema = edgeFields.transform(({ delayMin, ...e }) => (delayMin === undefined ? e : { ...e, delaySec: Math.round(delayMin * 60) }));
const flowSchema = z.object({
  info: z.string().max(20_000),
  language: z.enum(["kk", "auto"]),
  maxChars: z.number().int().min(50).max(2000),
  nodes: z.array(nodeSchema).min(1).max(200),
  edges: z.array(edgeSchema).max(600),
});
export type Flow = z.infer<typeof flowSchema>;
export type FlowNode = Flow["nodes"][number];
export type FlowEdge = Flow["edges"][number];

export const START = "start";

/** Checks a map from the panel; throws a readable error if the bot couldn't walk it. */
export function parseFlow(v: unknown): Flow {
  const r = flowSchema.safeParse(v);
  if (!r.success) throw new Error(`Схема не сохранена: ${r.error.issues[0]?.message ?? "ошибка в данных"}`);
  const f = r.data;
  const nodes = new Map(f.nodes.map((n) => [n.id, n]));
  if (nodes.size !== f.nodes.length || new Set(f.edges.map((e) => e.id)).size !== f.edges.length) throw new Error("Повторяются id карточек или стрелок");
  if (!nodes.has(START)) throw new Error("Нет первой карточки");
  for (const n of f.nodes) if (!n.kk.trim()) throw new Error(`Карточка «${n.title}»: нет текста на казахском`);
  for (const e of f.edges) {
    const from = nodes.get(e.from);
    if (!from || !nodes.has(e.to)) throw new Error("Стрелка ведёт к удалённой карточке");
    if (e.kind === "answer" && !e.when.trim()) throw new Error(`Стрелка из «${from.title}»: напишите, когда по ней идти`);
  }
  for (const n of f.nodes) {
    // Following "at once" arrows must end somewhere.
    const seen = new Set<string>();
    for (let at: string | undefined = n.id; at; at = f.edges.find((e) => e.from === at && e.kind === "auto")?.to) {
      if (seen.has(at)) throw new Error(`Стрелки «сразу» идут по кругу у карточки «${n.title}»`);
      seen.add(at);
    }
  }
  return f;
}

const FILE = "data/flow.json";
const HISTORY = "data/flow-history";
const KEEP = 30;

export function readFlow(): Flow {
  return existsSync(FILE) ? parseFlow(JSON.parse(readFileSync(FILE, "utf8"))) : DEFAULT_FLOW;
}

export function writeFlow(flow: Flow): void {
  const next = JSON.stringify(flow, null, 2);
  const previous = JSON.stringify(readFlow(), null, 2);
  if (existsSync(FILE) && previous === next) return;
  mkdirSync(HISTORY, { recursive: true });
  writeFileSync(join(HISTORY, `flow-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), previous);
  for (const old of listFlowVersions().slice(KEEP)) rmSync(join(HISTORY, old.name));
  writeFileSync(FILE, next);
}

export function listFlowVersions(): { name: string; savedAt: string }[] {
  if (!existsSync(HISTORY)) return [];
  return readdirSync(HISTORY)
    .filter((f) => /^flow-[\dT-]+Z\.json$/.test(f))
    .sort()
    .reverse()
    .map((name) => ({ name, savedAt: name.slice(5, -5).replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/, "T$1:$2:$3.$4Z") }));
}

export function readFlowVersion(name: string): Flow {
  if (!listFlowVersions().some((v) => v.name === name)) throw new Error("Версия не найдена");
  return parseFlow(JSON.parse(readFileSync(join(HISTORY, name), "utf8")));
}

/** The card a chat stands on; undefined before the map's first message. */
export function flowNodeOf(chatId: string): string | undefined {
  const r = db.prepare("SELECT flow_node FROM chats WHERE chat_id = ?").get(chatId) as { flow_node: string | null } | undefined;
  return r?.flow_node ?? undefined;
}

/** Forget every place on the map: chats that went on without it are located again when it is switched on. */
export function clearFlowNodes(): void {
  db.exec("UPDATE chats SET flow_node = NULL, flow_next_at = NULL WHERE flow_node IS NOT NULL OR flow_next_at IS NOT NULL");
}

export function setFlowNode(chatId: string, node: string): void {
  db.prepare("UPDATE chats SET flow_node = ? WHERE chat_id = ?").run(node, chatId);
}

/** Seconds the bot waits on this card before the next one goes out by itself (0: at once, or there is none). */
export function pauseAfter(flow: Flow, node: string): number {
  return flow.edges.find((e) => e.from === node && e.kind === "auto")?.delaySec ?? 0;
}

/** When this chat's next card goes out by itself; undefined if none is waiting. */
export function nextCardAt(chatId: string): string | undefined {
  const r = db.prepare("SELECT flow_next_at FROM chats WHERE chat_id = ?").get(chatId) as { flow_next_at: string | null } | undefined;
  return r?.flow_next_at ?? undefined;
}

/** Kept in the database, so a restart doesn't lose a waiting card. */
export function setNextCardAt(chatId: string, at: number | undefined): void {
  db.prepare("UPDATE chats SET flow_next_at = ? WHERE chat_id = ?").run(at === undefined ? null : new Date(at).toISOString(), chatId);
}

export function dueNextCards(): { chat_id: string; name: string | null }[] {
  return db.prepare("SELECT chat_id, name FROM chats WHERE flow_next_at <= ? ORDER BY flow_next_at").all(new Date().toISOString()) as {
    chat_id: string;
    name: string | null;
  }[];
}
