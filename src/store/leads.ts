import { db, now } from "../db.js";
import { queueForCrm } from "./crm.js";

export const LEAD_STAGES = [
  "new",
  "qualifying",
  "test_sent",
  "presented",
  "handed_over",
  "price_sent",
  "ready_to_pay",
  "parent_call",
  "paid",
  "not_interested",
] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];

export interface LeadData {
  whatsappName?: string;
  name?: string;
  grade?: string;
  subjects?: string;
  specialty?: string;
  startedPrep?: string;
  testResult?: string;
  targetScore?: string;
  priorities?: string;
  parentPhone?: string;
  paymentPreference?: string;
  notes?: string;
  /** Short labels the AI gives from what the customer said ("Другие предметы", "Младший класс"). */
  tags?: string[];
}

/** One spelling per label: trimmed, single spaces, first letter capital, at most 40 characters. */
export function normalizeTag(tag: string): string {
  const t = tag.replace(/\s+/g, " ").trim().slice(0, 40);
  return t ? t[0]!.toLocaleUpperCase("ru") + t.slice(1) : "";
}

/** Labels already in use, the most common first: the AI reuses them instead of making near-duplicates. */
export function knownTags(): { tag: string; n: number }[] {
  return db
    .prepare(
      `SELECT j.value AS tag, COUNT(*) AS n FROM leads, json_each(leads.data, '$.tags') j
       GROUP BY j.value ORDER BY n DESC, tag`,
    )
    .all() as { tag: string; n: number }[];
}

export interface Lead extends LeadData {
  chatId: string;
  stage: LeadStage;
  createdAt: string;
  updatedAt: string;
}

interface LeadRow {
  chat_id: string;
  stage: LeadStage;
  data: string;
  created_at: string;
  updated_at: string;
}

const toLead = (r: LeadRow): Lead => ({
  ...(JSON.parse(r.data) as LeadData),
  chatId: r.chat_id,
  stage: r.stage,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function getLead(chatId: string): Lead | undefined {
  const row = db.prepare("SELECT * FROM leads WHERE chat_id = ?").get(chatId) as LeadRow | undefined;
  return row ? toLead(row) : undefined;
}

/** What is known about the customer, without the bookkeeping fields. */
export function leadFacts(chatId: string): LeadData {
  const lead = getLead(chatId);
  if (!lead) return {};
  const { chatId: _c, stage: _s, createdAt: _a, updatedAt: _u, ...facts } = lead;
  return facts;
}

/** Merge new fields into the chat's lead; returns the lead before and after. */
export function upsertLead(
  chatId: string,
  fields: LeadData & { stage?: LeadStage; removeTags?: string[] },
): { before?: Lead; after: Lead } {
  const before = getLead(chatId);
  const { stage, tags: addTags, removeTags, ...rest } = fields;
  // Labels are added to the ones already there (never replaced wholesale), and only named ones go.
  const drop = new Set((removeTags ?? []).map((t) => normalizeTag(t).toLocaleLowerCase("ru")));
  const tags: string[] = [];
  for (const t of [...(before?.tags ?? []), ...(addTags ?? [])].map(normalizeTag)) {
    const key = t.toLocaleLowerCase("ru");
    if (t && !drop.has(key) && !tags.some((x) => x.toLocaleLowerCase("ru") === key)) tags.push(t);
  }
  const defined = Object.fromEntries(
    Object.entries(rest).filter(([, v]) => v !== undefined && v !== ""),
  ) as LeadData;
  const t = now();
  const after: Lead = {
    ...before,
    ...defined,
    ...(tags.length || before?.tags ? { tags } : {}),
    chatId,
    stage: stage ?? before?.stage ?? "new",
    createdAt: before?.createdAt ?? t,
    updatedAt: t,
  };
  const { chatId: _c, stage: s, createdAt, updatedAt, ...data } = after;
  db.prepare(
    `INSERT INTO leads (chat_id, stage, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (chat_id) DO UPDATE SET stage = excluded.stage, data = excluded.data, updated_at = excluded.updated_at`,
  ).run(chatId, s, JSON.stringify(data), createdAt, updatedAt);
  if (s === "handed_over" && before?.stage !== "handed_over") queueForCrm(chatId);
  return { before, after };
}

export function listLeads(): Lead[] {
  return (db.prepare("SELECT * FROM leads ORDER BY updated_at DESC").all() as unknown as LeadRow[]).map(toLead);
}
