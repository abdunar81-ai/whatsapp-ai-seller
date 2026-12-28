import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";

mkdirSync("data", { recursive: true });
export const db = new DatabaseSync("data/bot.db");

db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  name TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  history_from TEXT,
  created_at TEXT NOT NULL,
  last_message_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out', 'manual')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_id, id);
CREATE INDEX IF NOT EXISTS messages_time ON messages (created_at);
CREATE TABLE IF NOT EXISTS leads (
  chat_id TEXT PRIMARY KEY,
  stage TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_time ON usage (created_at);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  customer_name TEXT,
  question TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'dismissed')),
  answer TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS questions_status ON questions (status, id);
CREATE TABLE IF NOT EXISTS knowledge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Students sent to amoCRM, or waiting to be (store/crm.ts).
CREATE TABLE IF NOT EXISTS crm (
  chat_id TEXT PRIMARY KEY,
  lead_id INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  next_try_at TEXT NOT NULL,
  sent_at TEXT
);
`);

// Columns added after the first release.
const messageCols = (db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map((c) => c.name);
if (!messageCols.includes("raw_text")) db.exec("ALTER TABLE messages ADD COLUMN raw_text TEXT");
// Photos: file name inside data/media.
if (!messageCols.includes("media")) db.exec("ALTER TABLE messages ADD COLUMN media TEXT");
const chatCols = (db.prepare("PRAGMA table_info(chats)").all() as { name: string }[]).map((c) => c.name);
// Why and since when the bot is paused ('handoff' = the bot called a manager, 'manager' = a manager took over),
// and when the bot last handed the chat to a manager.
// The real number (digits) of a customer WhatsApp shows only as "<id>@lid" (store/phones.ts).
if (!chatCols.includes("phone")) db.exec("ALTER TABLE chats ADD COLUMN phone TEXT");
// «Схема» mode: the card of the map this chat stands on (store/flow.ts).
if (!chatCols.includes("flow_node")) db.exec("ALTER TABLE chats ADD COLUMN flow_node TEXT");
// «Схема»: when the next card goes out by itself (an "at once" arrow with a pause).
if (!chatCols.includes("flow_next_at")) db.exec("ALTER TABLE chats ADD COLUMN flow_next_at TEXT");
if (!chatCols.includes("paused_at")) db.exec("ALTER TABLE chats ADD COLUMN paused_at TEXT");
if (!chatCols.includes("handoff_at")) db.exec("ALTER TABLE chats ADD COLUMN handoff_at TEXT");
// Reminders sent to a student who got the test link but went quiet (0, 1 or 2), and when the last one went out.
if (!chatCols.includes("followup_count")) db.exec("ALTER TABLE chats ADD COLUMN followup_count INTEGER NOT NULL DEFAULT 0");
if (!chatCols.includes("followup_at")) db.exec("ALTER TABLE chats ADD COLUMN followup_at TEXT");
// Personal code in the student's link to the test bot, so its results come back to this chat.
if (!chatCols.includes("test_ref")) db.exec("ALTER TABLE chats ADD COLUMN test_ref TEXT");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS chats_test_ref ON chats (test_ref)");
if (!chatCols.includes("paused_reason")) {
  db.exec("ALTER TABLE chats ADD COLUMN paused_reason TEXT");
  // Chats the bot paused itself before this column existed: handed over, and no manager has written since.
  const t = new Date().toISOString();
  db.prepare(
    `UPDATE chats SET paused_reason = 'handoff', paused_at = ?, handoff_at = ?
     WHERE paused = 1
       AND chat_id IN (SELECT chat_id FROM leads WHERE stage = 'handed_over')
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = chats.chat_id AND m.direction = 'manual')`,
  ).run(t, t);
}
// The bot never pauses a chat itself any more (only a manager's Pause button does): release chats
// the bot paused after a handoff in earlier versions.
db.exec("UPDATE chats SET paused = 0, paused_reason = NULL, paused_at = NULL WHERE paused = 1 AND paused_reason = 'handoff'");

export const now = () => new Date().toISOString();
