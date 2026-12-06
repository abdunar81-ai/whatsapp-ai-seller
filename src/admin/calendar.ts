import { config } from "../config.js";
import { db } from "../db.js";

// The panel's Calendar: per day (Kazakhstan time), how many people wrote to the number, how many of
// them were new, and where each of them stands in the funnel. A lead's stage is the one it has NOW:
// stage changes are not kept with dates, so a day shows today's stage of the people who wrote then.

const tz = () => `${config.TZ_OFFSET_HOURS >= 0 ? "+" : ""}${config.TZ_OFFSET_HOURS} hours`;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export interface CalendarDay {
  day: string;
  /** People who wrote that day (at least one message from the customer). */
  conversations: number;
  /** Of them, writing for the first time. */
  newChats: number;
  /** Their leads' current stages; "none" = no lead saved yet. */
  stages: Record<string, number>;
}

/** Every day of the month that had a conversation; `month` is YYYY-MM (default: this month). */
export function calendarMonth(month?: string): { month: string; today: string; days: CalendarDay[] } {
  const t = tz();
  const today = (db.prepare("SELECT date('now', ?) AS d").get(t) as { d: string }).d;
  const m = month && MONTH.test(month) ? month : today.slice(0, 7);
  const from = `${m}-01`;
  const rows = db
    .prepare(
      `WITH active AS (
         SELECT DISTINCT date(created_at, ?) AS day, chat_id FROM messages
         WHERE direction = 'in' AND date(created_at, ?) BETWEEN ? AND date(?, '+1 month', '-1 day')
       )
       SELECT a.day, COALESCE(l.stage, 'none') AS stage, COUNT(*) AS n,
              SUM(CASE WHEN date(c.created_at, ?) = a.day THEN 1 ELSE 0 END) AS new_chats
       FROM active a
       LEFT JOIN leads l ON l.chat_id = a.chat_id
       LEFT JOIN chats c ON c.chat_id = a.chat_id
       GROUP BY a.day, COALESCE(l.stage, 'none')
       ORDER BY a.day`,
    )
    .all(t, t, from, from, t) as { day: string; stage: string; n: number; new_chats: number }[];

  const byDay = new Map<string, CalendarDay>();
  for (const r of rows) {
    const d = byDay.get(r.day) ?? { day: r.day, conversations: 0, newChats: 0, stages: {} };
    d.conversations += r.n;
    d.newChats += r.new_chats;
    d.stages[r.stage] = r.n;
    byDay.set(r.day, d);
  }
  return { month: m, today, days: [...byDay.values()] };
}

export interface CalendarPerson {
  chatId: string;
  name: string | null;
  stage: string;
  /** First message ever was that day. */
  isNew: boolean;
  /** Messages from the customer that day. */
  messages: number;
  /** The first and last of them (ISO). */
  firstAt: string;
  lastAt: string;
}

/** Everyone who wrote on `day` (YYYY-MM-DD), the most recent first. */
export function calendarDay(day: string): CalendarPerson[] {
  if (!DAY.test(day)) throw new Error("Неверная дата");
  const t = tz();
  const rows = db
    .prepare(
      `SELECT m.chat_id, COUNT(*) AS messages, MIN(m.created_at) AS first_at, MAX(m.created_at) AS last_at,
              c.name AS chat_name, c.created_at AS chat_created, l.stage, l.data
       FROM messages m
       LEFT JOIN chats c ON c.chat_id = m.chat_id
       LEFT JOIN leads l ON l.chat_id = m.chat_id
       WHERE m.direction = 'in' AND date(m.created_at, ?) = ?
       GROUP BY m.chat_id
       ORDER BY last_at DESC`,
    )
    .all(t, day) as {
    chat_id: string;
    messages: number;
    first_at: string;
    last_at: string;
    chat_name: string | null;
    chat_created: string | null;
    stage: string | null;
    data: string | null;
  }[];
  const created = db.prepare("SELECT date(?, ?) AS d");
  return rows.map((r) => {
    const lead = r.data ? (JSON.parse(r.data) as { name?: string; whatsappName?: string }) : {};
    const firstDay = r.chat_created ? (created.get(r.chat_created, t) as { d: string }).d : null;
    return {
      chatId: r.chat_id,
      name: lead.name || lead.whatsappName || r.chat_name,
      stage: r.stage ?? "none",
      isNew: firstDay === day,
      messages: r.messages,
      firstAt: r.first_at,
      lastAt: r.last_at,
    };
  });
}
