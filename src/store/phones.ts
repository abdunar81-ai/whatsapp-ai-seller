import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { db } from "../db.js";

// WhatsApp gives most customers a privacy id ("<digits>@lid") instead of their number. WAHA's engine saves
// which number each id belongs to in its session folder (lid-mapping-<id>_reverse.json holds the number),
// although its API only returns the few in its contact store. We read those files (mounted read-only) and
// keep the number in our own database, so it survives linking WhatsApp again.

const known = new Map<string, string>();
for (const r of db.prepare("SELECT chat_id, phone FROM chats WHERE phone IS NOT NULL").all() as unknown as {
  chat_id: string;
  phone: string;
}[]) {
  known.set(r.chat_id, r.phone);
}

const savePhone = db.prepare("UPDATE chats SET phone = ? WHERE chat_id = ?");

function fromSession(lid: string): string | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(config.WAHA_SESSION_DIR, `lid-mapping-${lid}_reverse.json`), "utf8"));
    const digits = String(raw);
    return /^\d{7,15}$/.test(digits) ? digits : undefined;
  } catch {
    return undefined; // no mapping yet, or the folder isn't mounted
  }
}

/** The customer's real number (digits only), or undefined while WhatsApp hasn't told us. */
export function phoneFor(chatId: string): string | undefined {
  const plain = /^(\d{7,15})@(c\.us|s\.whatsapp\.net)$/.exec(chatId);
  if (plain) return plain[1];
  const lid = /^(\d+)@lid$/.exec(chatId)?.[1];
  if (!lid) return undefined;
  const cached = known.get(chatId);
  if (cached) return cached;
  const phone = fromSession(lid);
  // Remember it only once the chat is saved; until then the lookup is repeated.
  if (phone && savePhone.run(phone, chatId).changes) known.set(chatId, phone);
  return phone;
}

/** Numbers of all customers with a privacy id: { "<id>@lid": "7701…" }. */
export function lidPhones(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { chat_id } of db.prepare("SELECT chat_id FROM chats WHERE chat_id LIKE '%@lid'").all() as unknown as {
    chat_id: string;
  }[]) {
    const phone = phoneFor(chat_id);
    if (phone) out[chat_id] = phone;
  }
  return out;
}

/** The chat of a customer by their number, whichever id WhatsApp uses for them. */
export function chatByPhone(phone: string): string | undefined {
  const plain = db
    .prepare("SELECT chat_id FROM chats WHERE chat_id IN (?, ?)")
    .get(`${phone}@c.us`, `${phone}@s.whatsapp.net`) as { chat_id: string } | undefined;
  return plain?.chat_id ?? Object.entries(lidPhones()).find(([, p]) => p === phone)?.[0];
}
