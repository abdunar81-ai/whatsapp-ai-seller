import { config } from "../config.js";
import { db } from "../db.js";

// The panel's Calendar: per day (Kazakhstan time), how many people wrote to the number, how many of
// them were new, where each of them stands, and how far they got with the test. Everything is as it
// is NOW: stage changes are not kept with dates, so a day shows today's state of the people who
// wrote then.

const tz = () => `${config.TZ_OFFSET_HOURS >= 0 ? "+" : ""}${config.TZ_OFFSET_HOURS} hours`;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** The line the server writes into the chat when a test page sends a result (see /api/test-result). */
const AUTO_RESULT = "📊 Тест нәтижесі (тесттен автоматты%";
/** The test pages; the bot's message with one of them is "the test link". */
const TEST_LINK = "%glucose-tests%";

/**
 * How far a person got with the test:
 * - `auto`: the result came straight from the test page;
 * - `self`: a result is saved, but not from the page (they sent a screenshot or typed it);
 * - `waiting`: they got the test link (or the lead is at "test sent") and no result yet.
 */
export type TestState = "auto" | "self" | "waiting" | null;

export interface CalendarDay {
  day: string;
  /** People who wrote that day (at least one message from the customer). */
  conversations: number;
  /** Of them, writing for the first time. */
  newChats: number;
  /** Their leads' current stages; "none" = no lead saved yet. */
  stages: Record<string, number>;
  /** Wrote only one message ever, and the test as above. */
  once: number;
  test: { auto: number; self: number; waiting: number };
}

// Per chat: every message it ever had, not only that day's.
const CHAT_FACTS = `
  SELECT chat_id,
         SUM(direction = 'in') AS ins,
         MAX(direction = 'in' AND text LIKE '${AUTO_RESULT}') AS auto,
         MAX(direction = 'out' AND text LIKE '${TEST_LINK}') AS link
  FROM messages GROUP BY chat_id`;

const testState = (auto: number, testResult: string | null, link: number, stage: string | null): TestState =>
  auto ? "auto" : testResult ? "self" : link || stage === "test_sent" ? "waiting" : null;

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
       ),
       facts AS (${CHAT_FACTS})
       SELECT a.day, l.stage, json_extract(l.data, '$.testResult') AS test_result,
              f.ins, f.auto, f.link, date(c.created_at, ?) = a.day AS is_new
       FROM active a
       JOIN facts f ON f.chat_id = a.chat_id
       LEFT JOIN leads l ON l.chat_id = a.chat_id
       LEFT JOIN chats c ON c.chat_id = a.chat_id
       ORDER BY a.day`,
    )
    .all(t, t, from, from, t) as {
    day: string;
    stage: string | null;
    test_result: string | null;
    ins: number;
    auto: number;
    link: number;
    is_new: number;
  }[];

  const byDay = new Map<string, CalendarDay>();
  for (const r of rows) {
    const d = byDay.get(r.day) ?? {
      day: r.day,
      conversations: 0,
      newChats: 0,
      stages: {},
      once: 0,
      test: { auto: 0, self: 0, waiting: 0 },
    };
    const stage = r.stage ?? "none";
    d.conversations += 1;
    d.newChats += r.is_new ? 1 : 0;
    d.stages[stage] = (d.stages[stage] ?? 0) + 1;
    d.once += r.ins === 1 ? 1 : 0;
    const test = testState(r.auto, r.test_result, r.link, r.stage);
    if (test) d.test[test] += 1;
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
  /** Wrote only one message ever. */
  once: boolean;
  test: TestState;
  testResult: string | null;
  /** That day: messages from the customer, the bot's replies, a manager's. */
  messages: number;
  bot: number;
  manager: number;
  /** The first and last of them (ISO). */
  firstAt: string;
  lastAt: string;
}

/** Messages of the day on the whole number, by who wrote them. */
export interface DayMessages {
  /** From clients (test results from the test pages included). */
  in: number;
  /** The bot's replies and reminders. */
  out: number;
  /** A manager's, from the panel or the phone. */
  manual: number;
  /** Test results that came from the test pages that day. */
  autoResults: number;
}

function dayMessages(day: string, t: string): DayMessages {
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(direction = 'in'), 0) AS i, COALESCE(SUM(direction = 'out'), 0) AS o,
              COALESCE(SUM(direction = 'manual'), 0) AS m,
              COALESCE(SUM(direction = 'in' AND text LIKE '${AUTO_RESULT}'), 0) AS a
       FROM messages WHERE date(created_at, ?) = ?`,
    )
    .get(t, day) as { i: number; o: number; m: number; a: number };
  return { in: r.i, out: r.o, manual: r.m, autoResults: r.a };
}

/** The day's messages, and everyone who wrote on `day` (YYYY-MM-DD), the most recent first. */
export function calendarDay(day: string): { messages: DayMessages; people: CalendarPerson[] } {
  if (!DAY.test(day)) throw new Error("Неверная дата");
  const t = tz();
  const rows = db
    .prepare(
      `WITH facts AS (${CHAT_FACTS})
       SELECT m.chat_id, SUM(m.direction = 'in') AS messages,
              SUM(m.direction = 'out') AS bot, SUM(m.direction = 'manual') AS manager,
              MIN(CASE WHEN m.direction = 'in' THEN m.created_at END) AS first_at,
              MAX(CASE WHEN m.direction = 'in' THEN m.created_at END) AS last_at,
              c.name AS chat_name, date(c.created_at, ?) = ? AS is_new, l.stage, l.data,
              f.ins, f.auto, f.link
       FROM messages m
       JOIN facts f ON f.chat_id = m.chat_id
       LEFT JOIN chats c ON c.chat_id = m.chat_id
       LEFT JOIN leads l ON l.chat_id = m.chat_id
       WHERE date(m.created_at, ?) = ?
       GROUP BY m.chat_id
       HAVING SUM(m.direction = 'in') > 0
       ORDER BY last_at DESC`,
    )
    .all(t, day, t, day) as {
    chat_id: string;
    messages: number;
    bot: number;
    manager: number;
    first_at: string;
    last_at: string;
    chat_name: string | null;
    is_new: number;
    stage: string | null;
    data: string | null;
    ins: number;
    auto: number;
    link: number;
  }[];
  const people = rows.map((r) => {
    const lead = r.data ? (JSON.parse(r.data) as { name?: string; whatsappName?: string; testResult?: string }) : {};
    return {
      chatId: r.chat_id,
      name: lead.name || lead.whatsappName || r.chat_name,
      stage: r.stage ?? "none",
      isNew: Boolean(r.is_new),
      once: r.ins === 1,
      test: testState(r.auto, lead.testResult ?? null, r.link, r.stage),
      testResult: lead.testResult ?? null,
      messages: r.messages,
      bot: r.bot,
      manager: r.manager,
      firstAt: r.first_at,
      lastAt: r.last_at,
    };
  });
  return { messages: dayMessages(day, t), people };
}
