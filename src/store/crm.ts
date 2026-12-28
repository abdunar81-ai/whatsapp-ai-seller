import { config } from "../config.js";
import { db, now } from "../db.js";

/**
 * Students on their way to amoCRM: one row per student, made when they reach «Передан менеджеру».
 * The row stays after sending, so a student is sent only once. src/crm/amocrm.ts does the sending.
 */
export interface CrmRow {
  chat_id: string;
  /** Saved as soon as the deal exists, so a retry never opens a second one. */
  lead_id: number | null;
  attempts: number;
  created_at: string;
}

const WAIT_MS = 60_000; // the cards sent right after the handoff still get into the note
const GIVE_UP_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
const at = (ms: number) => new Date(ms).toISOString();

export const crmEnabled = () => Boolean(config.AMOCRM_TOKEN);

export function queueForCrm(chatId: string): void {
  if (!crmEnabled()) return;
  db.prepare("INSERT OR IGNORE INTO crm (chat_id, created_at, next_try_at) VALUES (?, ?, ?)").run(chatId, now(), at(Date.now() + WAIT_MS));
}

export function dueForCrm(): CrmRow[] {
  return db
    .prepare("SELECT * FROM crm WHERE sent_at IS NULL AND next_try_at <= ? AND created_at > ? ORDER BY created_at LIMIT 20")
    .all(now(), at(Date.now() - GIVE_UP_AFTER_MS)) as unknown as CrmRow[];
}

export function setCrmLead(chatId: string, leadId: number): void {
  db.prepare("UPDATE crm SET lead_id = ? WHERE chat_id = ?").run(leadId, chatId);
}

export function crmSent(chatId: string): void {
  db.prepare("UPDATE crm SET sent_at = ?, error = NULL WHERE chat_id = ?").run(now(), chatId);
}

/** Try again later: after 2, 4, 8… minutes, then every hour. */
export function crmFailed(row: CrmRow, error: string): void {
  const attempts = row.attempts + 1;
  const wait = Math.min(2 ** attempts, 60) * 60_000;
  db.prepare("UPDATE crm SET attempts = ?, error = ?, next_try_at = ? WHERE chat_id = ?").run(attempts, error, at(Date.now() + wait), row.chat_id);
}
