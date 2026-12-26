import { randomBytes } from "node:crypto";
import { db, now } from "../db.js";
import { chatByPhone } from "./phones.js";

export type Direction = "in" | "out" | "manual";
/** "handoff": the bot called a manager; "manager": a manager took the chat over. */
export type PauseReason = "handoff" | "manager";

export interface ChatRow {
  chat_id: string;
  name: string | null;
  paused: number;
  history_from: string | null;
  paused_reason: PauseReason | null;
  paused_at: string | null;
  handoff_at: string | null;
  followup_count: number;
  followup_at: string | null;
  created_at: string;
  last_message_at: string | null;
}

export interface MessageRow {
  id: number;
  chat_id: string;
  direction: Direction;
  text: string;
  /** Voice notes: what the recognizer heard before the AI correction. */
  raw_text: string | null;
  /** Photos: file name inside data/media. */
  media: string | null;
  created_at: string;
}

const upsertChat = db.prepare(`
  INSERT INTO chats (chat_id, name, created_at, last_message_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (chat_id) DO UPDATE SET
    name = COALESCE(excluded.name, chats.name),
    last_message_at = excluded.last_message_at
`);
const insertMessage = db.prepare(
  "INSERT INTO messages (chat_id, direction, text, raw_text, media, created_at) VALUES (?, ?, ?, ?, ?, ?)",
);

export function logMessage(
  chatId: string,
  direction: Direction,
  text: string,
  name?: string,
  rawText?: string,
  media?: string,
): void {
  const t = now();
  upsertChat.run(chatId, name ?? null, t, t);
  insertMessage.run(chatId, direction, text, rawText ?? null, media ?? null, t);
}

export function getChat(chatId: string): ChatRow | undefined {
  return db.prepare("SELECT * FROM chats WHERE chat_id = ?").get(chatId) as ChatRow | undefined;
}

export function setPaused(chatId: string, paused: boolean, reason: PauseReason = "manager"): void {
  db.prepare("UPDATE chats SET paused = ?, paused_reason = ?, paused_at = ? WHERE chat_id = ?").run(
    paused ? 1 : 0,
    paused ? reason : null,
    paused ? now() : null,
    chatId,
  );
}

/** Whether a manager has written in this chat (panel or phone) since `since`. */
export function managerWroteSince(chatId: string, since: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM messages WHERE chat_id = ? AND direction = 'manual' AND created_at > ? LIMIT 1")
      .get(chatId, since),
  );
}

/** Sent when the bot couldn't answer. It is not an answer: the bot comes back to the student later. */
export const TECH_APOLOGY = "Кешіріңіз, қазір техникалық ақау болып тұр. Менеджер жақын арада жауап береді 🙏";
export const isTechApology = (m: Pick<MessageRow, "direction" | "text">) => m.direction === "out" && m.text === TECH_APOLOGY;

/** Chats whose latest message (since a history reset) is from the customer and arrived after `since`. */
export function unansweredChats(since: string): { chat_id: string; name: string | null; last_id: number; last_at: string }[] {
  return db
    .prepare(
      `SELECT c.chat_id, c.name, m.id AS last_id, m.created_at AS last_at
       FROM chats c
       JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE chat_id = c.chat_id AND NOT (direction = 'out' AND text = ?))
       WHERE m.direction = 'in' AND m.created_at > ? AND m.created_at >= COALESCE(c.history_from, '')`,
    )
    .all(TECH_APOLOGY, since) as { chat_id: string; name: string | null; last_id: number; last_at: string }[];
}

/**
 * Students who got the test link (lead stage test_sent, no result yet) and went quiet: the latest
 * message is ours (bot or manager) and was sent after `since`. Fewer than 2 reminders sent so far.
 */
export function quietTestChats(since: string): {
  chat_id: string;
  name: string | null;
  followup_count: number;
  last_at: string;
}[] {
  return db
    .prepare(
      `SELECT c.chat_id, c.name, c.followup_count, m.created_at AS last_at
       FROM chats c
       JOIN leads l ON l.chat_id = c.chat_id
       JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE chat_id = c.chat_id)
       WHERE l.stage = 'test_sent'
         AND COALESCE(json_extract(l.data, '$.testResult'), '') = ''
         AND m.direction != 'in'
         AND m.created_at > ? AND m.created_at >= COALESCE(c.history_from, '')
         AND c.followup_count < 2`,
    )
    .all(since) as { chat_id: string; name: string | null; followup_count: number; last_at: string }[];
}

export function markFollowUp(chatId: string, count: number): void {
  db.prepare("UPDATE chats SET followup_count = ?, followup_at = ? WHERE chat_id = ?").run(count, now(), chatId);
}

/** The chat's personal code for test-bot links (created on first use). */
export function testRefFor(chatId: string): string {
  const row = db.prepare("SELECT test_ref FROM chats WHERE chat_id = ?").get(chatId) as { test_ref: string | null } | undefined;
  if (row?.test_ref) return row.test_ref;
  // 10 characters a-z0-9: short enough for a Telegram /start parameter, impossible to guess.
  const ref = randomBytes(8).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "").padEnd(10, "0").slice(0, 10);
  db.prepare("UPDATE chats SET test_ref = ? WHERE chat_id = ?").run(ref, chatId);
  return ref;
}

/** Find the chat a test result belongs to: by the personal code, or else by phone number. */
export function findChatForResult(ref?: string, phone?: string): { chatId: string; by: "ref" | "phone" } | undefined {
  if (ref) {
    const r = db.prepare("SELECT chat_id FROM chats WHERE test_ref = ?").get(ref.trim().toLowerCase()) as
      | { chat_id: string }
      | undefined;
    if (r) return { chatId: r.chat_id, by: "ref" };
  }
  let d = (phone ?? "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("8")) d = `7${d.slice(1)}`; // 8 707 ... -> 7 707 ...
  if (d.length === 10 && d.startsWith("7")) d = `7${d}`; // 707 ... without the country code
  if (d.length < 10) return undefined;
  const chatId = chatByPhone(d);
  return chatId ? { chatId, by: "phone" } : undefined;
}

/** Start the bot's memory over for this chat (the message log is kept). */
export function resetHistory(chatId: string): void {
  db.prepare("UPDATE chats SET history_from = ?, followup_count = 0, followup_at = NULL, flow_node = NULL, flow_next_at = NULL WHERE chat_id = ?").run(now(), chatId);
}

/** The most recent messages the bot should remember, oldest first. */
export function recentHistory(chatId: string, limit: number): MessageRow[] {
  const chat = getChat(chatId);
  const rows = db
    .prepare(
      `SELECT * FROM messages WHERE chat_id = ? AND created_at >= ? ORDER BY id DESC LIMIT ?`,
    )
    .all(chatId, chat?.history_from ?? "", limit) as unknown as MessageRow[];
  return rows.reverse();
}

export function listChats(): unknown[] {
  return db
    .prepare(
      `SELECT c.chat_id, c.name, c.paused, c.last_message_at,
              l.stage, json_extract(l.data, '$.name') AS lead_name,
              (SELECT text FROM messages m WHERE m.chat_id = c.chat_id ORDER BY id DESC LIMIT 1) AS last_text,
              (SELECT direction FROM messages m WHERE m.chat_id = c.chat_id ORDER BY id DESC LIMIT 1) AS last_direction,
              (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.chat_id) AS message_count
       FROM chats c LEFT JOIN leads l ON l.chat_id = c.chat_id
       ORDER BY c.last_message_at DESC LIMIT 500`,
    )
    .all();
}

export function chatMessages(chatId: string): MessageRow[] {
  return db
    .prepare("SELECT * FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 500")
    .all(chatId)
    .reverse() as unknown as MessageRow[];
}
