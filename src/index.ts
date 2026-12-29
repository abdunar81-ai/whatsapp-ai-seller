import "./logs.js";
import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import { alertManager, HANDOFF_REPLY, replyToCustomer, type Turn } from "./ai/seller.js";
import { advanceFlow, remindFlow, runFlow, type FlowOutcome } from "./ai/flow.js";
import { BaileysClient } from "./whatsapp/baileys.js";
import { WahaClient } from "./whatsapp/waha.js";
import { createWatchdog } from "./whatsapp/watchdog.js";
import type { IncomingMessage, WhatsAppClient } from "./whatsapp/types.js";
import {
  findChatForResult,
  getChat,
  logMessage,
  markFollowUp,
  quietTestChats,
  recentHistory,
  testRefFor,
  isTechApology,
  TECH_APOLOGY,
  unansweredChats,
} from "./store/chats.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { BudgetError, budgetWarning } from "./store/budget.js";
import { getSettings } from "./store/settings.js";
import { syncCrm } from "./crm/amocrm.js";
import { phoneFor } from "./store/phones.js";
import { dueNextCards, flowNodeOf, nextCardAt, pauseAfter, readFlow, setFlowNode, setNextCardAt } from "./store/flow.js";
import { findLibrary } from "./store/library.js";
import { createQuestion, openQuestionsFor } from "./store/questions.js";
import { getLead, leadFacts, upsertLead } from "./store/leads.js";
import { transcribe, voiceEnabled } from "./ai/transcribe.js";
import { correctTranscript } from "./ai/correct.js";
import { describeAttachment } from "./ai/attachment.js";
import { mountAdmin } from "./admin/routes.js";
import { startDailyBackups } from "./backup.js";
import { maxBytesFor, readMedia, saveMedia } from "./media.js";
import type { LibraryItem } from "./store/library.js";

const MAX_HISTORY = 40;

const app = express();
app.set("trust proxy", "loopback, uniquelocal"); // behind Caddy
app.use(express.json({ limit: "16mb" })); // library uploads arrive as base64
app.get("/health", (_req, res) => res.json({ ok: true, provider: config.WHATSAPP_PROVIDER }));

const wa: WhatsAppClient =
  config.WHATSAPP_PROVIDER === "waha"
    ? new WahaClient(app, config.WAHA_URL, config.WAHA_API_KEY, config.WAHA_SESSION)
    : new BaileysClient(config.BAILEYS_AUTH_DIR);

// Messages sent from the store's number come back to us like a manager writing from the phone.
// Remember what we sent (bot replies, panel messages, alerts) so those echoes are not taken for one.
const ECHO_WINDOW_MS = 5 * 60 * 1000;
const sentTexts = new Map<string, { text: string; at: number }[]>();
// Echoes of files we sent come back as "(фото) caption" / "(файл) caption": compare the caption.
const norm = (t: string) =>
  t
    .replace(/^\((фото|стикер|видео|файл|вложение)\)\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
function rememberSent(chatId: string, text: string): void {
  const list = (sentTexts.get(chatId) ?? []).filter((s) => Date.now() - s.at < ECHO_WINDOW_MS);
  list.push({ text: norm(text), at: Date.now() });
  sentTexts.set(chatId, list);
}
let lastSentAt = 0; // when the number last sent anything: the next customer waits a moment after it
{
  const send = wa.sendText.bind(wa);
  wa.sendText = async (chatId, text) => {
    rememberSent(chatId, text);
    await send(chatId, text);
    lastSentAt = Date.now();
  };
  const sendFile = wa.sendFile.bind(wa);
  wa.sendFile = async (chatId, file, caption) => {
    rememberSent(chatId, caption ?? "");
    await sendFile(chatId, file, caption);
    lastSentAt = Date.now();
  };
}
// Kept for the whole window (not removed on the first match): a duplicate echo is still an echo.
const isEcho = (chatId: string, text: string) =>
  (sentTexts.get(chatId) ?? []).some((s) => s.text === norm(text) && Date.now() - s.at < ECHO_WINDOW_MS);

/** Send a file from the bot's library to a customer and keep it in the chat history. */
async function sendLibraryFile(chatId: string, item: LibraryItem, caption?: string): Promise<void> {
  const file = readMedia(item.file);
  if (!file) throw new Error(`library file missing: ${item.file}`);
  const ext = item.file.split(".").pop();
  await wa.sendFile(chatId, { data: file.data, mimetype: item.mimetype, filename: `${item.name}.${ext}` }, caption);
  logMessage(chatId, "out", `🖼 ${item.name}${caption ? `\n${caption}` : ""}`, undefined, undefined, item.file);
  console.log(`[bot] sent "${item.name}" to ${chatId}`);
}

/** Send a fixed message to a customer and keep it in the history. */
async function sendLogged(chatId: string, text: string): Promise<void> {
  await sendWithRetry(chatId, text);
  logMessage(chatId, "out", text);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Send to a customer, retrying for a moment if WhatsApp is briefly unavailable. */
async function sendWithRetry(chatId: string, text: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await wa.sendText(chatId, text);
    } catch (err) {
      if (attempt >= 3) throw err;
      console.warn(`[bot] send to ${chatId} failed (attempt ${attempt}), retrying`, err);
      await sleep(attempt * 3000);
    }
  }
}

/** Where alerts go: the manager's number if set, otherwise the store number's own "You" chat. */
async function alertChatId(): Promise<string | undefined> {
  const { adminPhone } = getSettings();
  return adminPhone ? wa.phoneToChatId(adminPhone) : wa.ownChatId().catch(() => undefined);
}

async function sendAlert(text: string): Promise<void> {
  const to = await alertChatId();
  if (!to) return console.warn("[alert] no manager number and WhatsApp not connected; alert only in logs");
  await wa.sendText(to, text).catch((err) => console.error("[alert] could not send", err));
}

async function notifyHuman(summary: string): Promise<void> {
  console.log(`[handoff] ${summary}`);
  await sendAlert(`🔔 ${summary}`);
}

const chatLink = (chatId: string) =>
  config.DOMAIN ? `\nЧат: https://${config.DOMAIN}/admin/chats/${encodeURIComponent(chatId).replace(/%40/g, "@")}` : "";

const prettyPhone = (chatId: string) => {
  const [id = "", domain] = chatId.split("@");
  const d = phoneFor(chatId) ?? id;
  if (domain === "lid" && d === id) return `(WhatsApp ID ${d}, номер скрыт)`;
  return /^7\d{10}$/.test(d) ? `+7 (${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7, 9)}-${d.slice(9)}` : `+${d}`;
};

/** Words of a question, for spotting the same question asked twice. */
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/\([^)]*\)/g, " ")
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 2),
  );

function sameQuestion(a: string, b: string): boolean {
  const wa = words(a), wb = words(b);
  if (!wa.size || !wb.size) return a.trim() === b.trim();
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return common / Math.min(wa.size, wb.size) >= 0.7;
}

function askManagerFor(chatId: string, senderName?: string) {
  return async (question: string): Promise<{ id: number; duplicate: boolean }> => {
    // The student repeating a question must not ping the managers again.
    const existing = openQuestionsFor(chatId).find((q) => sameQuestion(q.question, question));
    if (existing) {
      console.log(`[question #${existing.id}] asked again in ${chatId}; not re-sent`);
      return { id: existing.id, duplicate: true };
    }
    const name = getLead(chatId)?.name ?? senderName;
    const q = createQuestion(chatId, name, question);
    console.log(`[question #${q.id}] ${name ?? ""} ${chatId}: ${question}`);
    const link = config.DOMAIN ? `\nОтветить: https://${config.DOMAIN}/admin/questions/${q.id}` : "";
    await sendAlert(
      `❓ Вопрос #${q.id}\nОт: ${name ?? "без имени"} ${prettyPhone(chatId)}\n«${question}»${link}`,
    );
    return { id: q.id, duplicate: false };
  };
}

// Students often send several short messages in a row: wait this long after the
// last one and answer them together.
const REPLY_DELAY_MS = 6000;

const digits = (chatId: string) => (chatId.split("@")[0] ?? "").replace(/\D/g, "");

/** The manager's number and the store's own chat get alerts; the bot must never sell to them. */
async function isStaffChat(chatId: string): Promise<boolean> {
  if (!chatId.endsWith("@c.us") && !chatId.endsWith("@s.whatsapp.net")) return false;
  const { adminPhone } = getSettings();
  if (adminPhone && digits(chatId) === adminPhone) return true;
  const own = await wa.ownChatId().catch(() => undefined);
  return Boolean(own && digits(own) === digits(chatId));
}

// One job at a time per chat, so messages are saved and answered in order.
// A failed job must not block the jobs queued behind it.
const queues = new Map<string, Promise<void>>();

function runInChatQueue(chatId: string, job: () => Promise<void>): Promise<void> {
  const prev = queues.get(chatId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(job);
  const tracked = next.catch((err) => console.error(`[bot] job failed in ${chatId}`, err));
  queues.set(chatId, tracked);
  void tracked.finally(() => {
    if (queues.get(chatId) === tracked) queues.delete(chatId);
  });
  return tracked;
}

// One customer at a time on the whole number: the bot answers one person, then the next.
// Writing to many chats at the same moment looks like a spam bot to WhatsApp and can get the
// number banned. Customers wait their turn in order; after anything was sent there is a short,
// random pause before the next one, like a person moving between chats. A reply that hangs
// (the AI or WhatsApp not answering) must not hold everyone up: after TURN_MAX_MS the next one goes.
const TURN_GAP_MS = { min: 3000, max: 7000 };
const TURN_MAX_MS = 4 * 60 * 1000;
// A chat waits for its turn outside its own queue, so its new messages are still saved meanwhile;
// the reply, when the turn comes, reads them all. One place in line per chat.
let turn: Promise<void> = Promise.resolve();
const waitingChats = new Set<string>();

function oneCustomerAtATime(chatId: string, job: () => Promise<void>): Promise<void> {
  if (waitingChats.has(chatId)) return Promise.resolve(); // already in line: that turn answers everything
  const before = turn;
  let release!: () => void;
  turn = new Promise<void>((r) => (release = r));
  waitingChats.add(chatId);
  if (waitingChats.size > 1) console.log(`[turn] ${chatId} waits; ${waitingChats.size - 1} ahead`);
  return before.then(async () => {
    waitingChats.delete(chatId);
    const gap = TURN_GAP_MS.min + Math.random() * (TURN_GAP_MS.max - TURN_GAP_MS.min);
    await sleep(Math.max(0, lastSentAt + gap - Date.now()));
    const stuck = setTimeout(() => {
      console.warn(`[turn] ${chatId} has taken ${TURN_MAX_MS / 60_000} min; letting the next customer go`);
      release();
    }, TURN_MAX_MS);
    try {
      await job();
    } finally {
      clearTimeout(stuck);
      release();
    }
  });
}

/** The bot answers unless it is switched off, or a manager pressed Pause in this chat. */
async function botMayReply(chatId: string): Promise<boolean> {
  return getSettings().botEnabled && !getChat(chatId)?.paused;
}

// A customer writing in a paused chat: tell the manager (not on every message), so nobody is left unanswered.
const PAUSED_ALERT_EVERY_MS = 15 * 60 * 1000;
const pausedAlerts = new Map<string, number>();

async function alertPausedChat(chatId: string, text: string, senderName?: string): Promise<void> {
  if (Date.now() - (pausedAlerts.get(chatId) ?? 0) < PAUSED_ALERT_EVERY_MS) return;
  pausedAlerts.set(chatId, Date.now());
  const chat = getChat(chatId);
  const name = getLead(chatId)?.name ?? senderName ?? chat?.name ?? "";
  await sendAlert(
    `💬 Клиент ждёт ответа: ${name} ${prettyPhone(chatId)}\n«${text.slice(0, 300)}»\nБот на паузе в этом чате.${chatLink(chatId)}`,
  );
}

/** Save an incoming message (voice notes are transcribed, photos described), then schedule the reply. */
async function ingest(msg: IncomingMessage): Promise<void> {
  if (await isStaffChat(msg.chatId)) {
    if (!msg.fromMe) console.log(`[bot] ignoring message from staff chat ${msg.chatId}`);
    return;
  }

  if (msg.fromMe) {
    if (isEcho(msg.chatId, msg.text)) return;
    // A manager wrote from the phone: keep it in the history so the bot knows what was said.
    // The bot keeps talking to the customer (only the panel's Pause button stops it).
    logMessage(msg.chatId, "manual", msg.text || "🎤 (голосовое сообщение)");
    console.log(`[bot] a manager wrote in ${msg.chatId} from the phone`);
    return;
  }

  if (msg.voice) {
    const voice = msg.voice;
    if (!voiceEnabled()) {
      logMessage(msg.chatId, "in", "🎤 (голосовое сообщение)", msg.senderName);
      await sendLogged(msg.chatId, "Кешіріңіз, дауыстық хабарламаны аша алмадым. Мәтінмен жазып жіберсеңіз 🙏");
      return;
    }
    await wa.setTyping(msg.chatId, true);
    try {
      const raw = await transcribe(await voice());
      const history = recentHistory(msg.chatId, 12).map((m) => ({
        role: m.direction === "in" ? ("user" as const) : ("assistant" as const),
        text: m.text,
      }));
      const fixed = await correctTranscript(msg.chatId, raw, history);
      if (fixed !== raw) console.log(`[voice] corrected: ${fixed.slice(0, 80)}`);
      msg = { ...msg, text: `🎤 ${fixed || "(неразборчиво)"}`, rawText: raw, voice: undefined };
    } catch (err) {
      console.error("[voice] could not transcribe", err);
      logMessage(msg.chatId, "in", "🎤 (голосовое сообщение — не удалось распознать)", msg.senderName);
      await wa.setTyping(msg.chatId, false);
      await sendLogged(msg.chatId, "Кешіріңіз, дауыстық хабарламаны ести алмадым. Мәтінмен жазып жіберсеңіз 🙏");
      return;
    }
  }

  let media: string | undefined;
  if (msg.attachment) {
    const caption = msg.text;
    try {
      const file = await msg.attachment();
      if (file.data.length > maxBytesFor(file.mimetype)) throw new Error(`file too large (${file.data.length} bytes)`);
      media = saveMedia(file.data, file.mimetype); // shown in the panel; recent photos also go to the AI
      const description = await describeAttachment(msg.chatId, file);
      console.log(`[media] ${msg.chatId}: ${description.slice(0, 80)}`);
      msg = { ...msg, text: [`📷 ${description || "(фото)"}`, caption].filter(Boolean).join("\n"), attachment: undefined };
    } catch (err) {
      console.error("[media] could not read the file", err);
      msg = { ...msg, text: ["(фото)", caption].filter(Boolean).join(" "), attachment: undefined };
    }
  }

  logMessage(msg.chatId, "in", msg.text, msg.senderName, msg.rawText, media);
  failures.delete(msg.chatId);
  if (await botMayReply(msg.chatId)) {
    scheduleReply(msg.chatId, msg.senderName);
  } else if (getSettings().botEnabled) {
    await alertPausedChat(msg.chatId, msg.text, msg.senderName);
  }
}

const replyTimers = new Map<string, NodeJS.Timeout>();

function scheduleReply(chatId: string, senderName?: string, delay = REPLY_DELAY_MS): void {
  clearTimeout(replyTimers.get(chatId));
  replyTimers.set(
    chatId,
    setTimeout(() => {
      replyTimers.delete(chatId);
      void customerTurn(chatId, senderName, () => reply(chatId, senderName));
    }, delay),
  );
}

// Replies that failed (AI or WhatsApp errors) are retried a few times before the customer gets an apology.
const MAX_ATTEMPTS = 3;
// `service`: Claude itself was unavailable (no credit, overloaded…), so the chat is answered once it is back.
const failures = new Map<string, { attempts: number; service: boolean }>();

const gaveUpOn = (chatId: string) => (failures.get(chatId)?.attempts ?? 0) >= MAX_ATTEMPTS;

function isServiceDown(err: unknown): boolean {
  if (err instanceof BudgetError) return true;
  if (!(err instanceof Anthropic.APIError)) return false;
  const status = err.status as number | undefined; // none: no connection
  return status === undefined || [401, 402, 403, 408, 429].includes(status) || status >= 500 || /credit balance/i.test(err.message);
}

/** Claude answered: go back to everyone it failed for while it was down. */
function answered(chatId: string): void {
  failures.delete(chatId);
  const waiting = [...failures].filter(([, f]) => f.service).map(([id]) => id);
  if (!waiting.length) return;
  for (const id of waiting) failures.delete(id);
  console.log(`[bot] Claude is back; ${waiting.length} more chats to answer`);
  setTimeout(() => void catchUp().catch((err) => console.error("[catch-up] failed", err)), 1000);
}

/** The chat as the AI sees it. The technical apology is left out: it answered nothing. */
function chatTurns(chatId: string): Turn[] {
  return recentHistory(chatId, MAX_HISTORY)
    .filter((m) => !isTechApology(m))
    .map((m) => ({ role: m.direction === "in" ? "user" : "assistant", text: m.text, image: m.media ?? undefined }));
}

/** «Схема» mode: send what the map says, then remember the new place. A failed send leaves the place as it was. */
async function sendFlowOutcome(chatId: string, senderName: string | undefined, o: FlowOutcome): Promise<void> {
  // A card never takes a customer back from the managers.
  const keep = ["handed_over", "paid"].includes(getLead(chatId)?.stage ?? "");
  upsertLead(chatId, { whatsappName: senderName, ...o.lead, ...(o.stage && !keep ? { stage: o.stage } : {}) });
  for (const name of o.files) {
    const item = findLibrary(name);
    if (item) await sendLibraryFile(chatId, item);
    else console.warn(`[flow] no file "${name}" in the library`);
  }
  for (const text of o.messages) {
    const filled = withTestRef(chatId, text);
    await sendWithRetry(chatId, filled);
    logMessage(chatId, "out", filled);
  }
  setFlowNode(chatId, o.node);
  if (o.entered.length) setNextCardAt(chatId, o.waitSec ? Date.now() + o.waitSec * 1000 : undefined);
  else {
    // They wrote during a pause and got an answer: the waiting card still comes, but not right on top of it.
    const at = nextCardAt(chatId);
    const after = Math.min(60, pauseAfter(readFlow(), o.node)) * 1000;
    if (at) setNextCardAt(chatId, Math.max(Date.parse(at), Date.now() + after));
  }
  if (o.question) await askManagerFor(chatId, senderName)(o.question);
  if (o.human) await alertManager({ chatId, senderName, notifyHuman }, o.human);
}

/** Answer everything the student has written so far (history includes all their new messages). */
async function reply(chatId: string, senderName?: string): Promise<void> {
  if (!(await botMayReply(chatId))) return; // a human is handling it
  const history = chatTurns(chatId);
  if (history.at(-1)?.role !== "user") return; // already answered (e.g. by a manager)

  await wa.setTyping(chatId, true);
  try {
    if (getSettings().scriptMode === "flow") {
      const outcome = await runFlow({
        flow: readFlow(),
        chatId,
        node: flowNodeOf(chatId),
        history,
        lead: leadFacts(chatId),
        reset: Boolean(getChat(chatId)?.history_from),
      });
      await sendFlowOutcome(chatId, senderName, outcome);
      answered(chatId);
      return;
    }
    const text = await replyToCustomer(
      {
        chatId,
        senderName,
        notifyHuman,
        askManager: askManagerFor(chatId, senderName),
        sendFile: (item, caption) => sendLibraryFile(chatId, item, caption),
      },
      history,
    );
    if (text) {
      const filled = withTestRef(chatId, text);
      await sendWithRetry(chatId, filled);
      logMessage(chatId, "out", filled);
    }
    answered(chatId);
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      console.warn("[claude] rate limited");
    } else if (err instanceof Anthropic.APIError) {
      console.error(`[claude] API error ${err.status}:`, err.message);
    } else {
      console.error("[bot] error", err);
    }
    const attempts = (failures.get(chatId)?.attempts ?? 0) + 1;
    failures.set(chatId, { attempts, service: isServiceDown(err) });
    if (attempts < MAX_ATTEMPTS) {
      console.warn(`[bot] reply to ${chatId} failed (attempt ${attempts}); trying again in ${attempts} min`);
      scheduleReply(chatId, senderName, attempts * 60_000);
    } else {
      console.error(`[bot] giving up on ${chatId} after ${attempts} attempts`);
      // Tried again later, or after a restart: the student and the managers were already told.
      const rows = recentHistory(chatId, MAX_HISTORY);
      if (rows.slice(rows.map((m) => m.direction).lastIndexOf("in") + 1).some(isTechApology)) return;
      await notifyHuman(`Бот не смог ответить клиенту ${prettyPhone(chatId)} (техническая ошибка). Ответьте вручную.${chatLink(chatId)}`);
      await sendLogged(chatId, TECH_APOLOGY).catch(
        (e) => console.error("[bot] could not send the error message", e),
      );
    }
  } finally {
    await wa.setTyping(chatId, false);
  }
}

function enqueue(msg: IncomingMessage): Promise<void> {
  return runInChatQueue(msg.chatId, () => ingest(msg));
}

// Catch-up: answer customers whose last message got no reply (the bot was restarted or offline,
// WhatsApp was reconnecting, ...), or only the technical apology. Older ones too, up to two weeks: a late
// answer is better than none. While Claude is down, one chat per run is tried; once it works, answered() does the rest.
const CATCH_UP_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const CATCH_UP_EVERY_MS = 5 * 60 * 1000;

async function catchUp(): Promise<void> {
  if (!getSettings().botEnabled) return;
  if ((await wa.getStatus().catch(() => undefined))?.status !== "CONNECTED") return;
  const since = new Date(Date.now() - CATCH_UP_WINDOW_MS).toISOString();
  const settled = new Date(Date.now() - 60_000).toISOString(); // leave fresh messages to the normal flow
  let tried = false;
  for (const c of unansweredChats(since)) {
    if (c.last_at > settled || replyTimers.has(c.chat_id) || queues.has(c.chat_id) || waitingChats.has(c.chat_id)) continue;
    const gaveUp = gaveUpOn(c.chat_id); // the manager was told
    if (gaveUp && (!failures.get(c.chat_id)?.service || tried)) continue;
    if (await isStaffChat(c.chat_id)) continue;
    if (!(await botMayReply(c.chat_id))) continue;
    if (gaveUp) tried = true;
    console.log(`[catch-up] answering ${c.chat_id} (last message ${c.last_at})`);
    scheduleReply(c.chat_id, c.name ?? undefined, 1000);
  }
}

// Test reminders: students get a test link that "expires in 10 hours" and often never come back with
// the result. If a student stays quiet after the link, the bot writes twice (the wording is in the
// script's reminder section): about 7 hours later "have you finished the test?", and if there is
// still no result a day after that, "why did you stop?". A student quiet for over a day who never got
// reminder 1 (e.g. from before this feature) gets only reminder 2. Never at night, at most twice.
const HOUR = 60 * 60 * 1000;
const FIRST_AFTER = 7 * HOUR; // 1: did you finish? (before the link "expires" at 10 h)
const SECOND_AFTER = 24 * HOUR; // 2: why did you stop?
const GIVE_UP_AFTER = 14 * 24 * HOUR; // quiet longer than this: leave them alone
const QUIET_FROM = 22; // local time (TZ_OFFSET_HOURS): no reminders 22:00–09:00
const QUIET_UNTIL = 9;

function isQuietHours(): boolean {
  const hour = new Date(Date.now() + config.TZ_OFFSET_HOURS * HOUR).getUTCHours();
  return hour >= QUIET_FROM || hour < QUIET_UNTIL;
}

/** Find the next reminder this chat is due for, or undefined. */
function dueFollowUp(c: { followup_count: number; last_at: string }): 1 | 2 | undefined {
  const silent = Date.now() - Date.parse(c.last_at);
  if (silent >= GIVE_UP_AFTER || c.followup_count >= 2) return undefined;
  if (silent >= SECOND_AFTER) return 2;
  if (silent >= FIRST_AFTER && c.followup_count === 0) return 1;
  return undefined;
}

async function followUps(): Promise<void> {
  if (!getSettings().botEnabled || isQuietHours()) return;
  if ((await wa.getStatus().catch(() => undefined))?.status !== "CONNECTED") return;
  const since = new Date(Date.now() - GIVE_UP_AFTER).toISOString();
  for (const c of quietTestChats(since)) {
    const n = dueFollowUp(c);
    if (!n || replyTimers.has(c.chat_id) || queues.has(c.chat_id) || waitingChats.has(c.chat_id)) continue;
    if (await isStaffChat(c.chat_id)) continue;
    if (!(await botMayReply(c.chat_id))) continue;
    void customerTurn(c.chat_id, c.name ?? undefined, () => sendFollowUp(c.chat_id, n, c.name ?? undefined));
    // One reminder per run (every 5 minutes): a burst of messages to many numbers can get the
    // WhatsApp number flagged as spam.
    return;
  }
}

async function sendFollowUp(chatId: string, n: number, senderName?: string): Promise<void> {
  // Check again inside the queue: the student may have just written.
  const c = quietTestChats("").find((q) => q.chat_id === chatId);
  if (!c || dueFollowUp(c) !== n || !(await botMayReply(chatId))) return;
  markFollowUp(chatId, n); // before sending: a failure must not turn into repeated reminders
  const hours = Math.round((Date.now() - Date.parse(c.last_at)) / HOUR);
  const history = chatTurns(chatId);
  if (getSettings().scriptMode === "flow") {
    const outcome = remindFlow({ flow: readFlow(), node: flowNodeOf(chatId), history, lead: leadFacts(chatId) });
    if (!outcome) return; // no «молчит» arrow on this card
    try {
      await sendFlowOutcome(chatId, senderName, outcome);
      console.log(`[follow-up] map reminder sent to ${chatId} after ${hours}h of silence`);
    } catch (err) {
      console.error(`[follow-up] map reminder to ${chatId} failed`, err);
    }
    return;
  }
  history.push({
    role: "user",
    text:
      `(Automatic note, not from the customer: the customer got the test link and has not written for ${hours} hours, ` +
      `and hasn't sent a test result. Write reminder ${n} from the script's reminder section ` +
      `("Тест аяқталмаса — еске салу"), adapted to this customer. Reply in the language the customer wrote in before.)`,
  });
  try {
    const text = await replyToCustomer(
      {
        chatId,
        senderName,
        notifyHuman,
        askManager: askManagerFor(chatId, senderName),
        sendFile: (item, caption) => sendLibraryFile(chatId, item, caption),
      },
      history,
    );
    if (!text || text === HANDOFF_REPLY) return void console.warn(`[follow-up] no reminder written for ${chatId}`);
    const filled = withTestRef(chatId, text);
    await sendWithRetry(chatId, filled);
    logMessage(chatId, "out", filled);
    console.log(`[follow-up] reminder ${n} sent to ${chatId} after ${hours}h of silence`);
  } catch (err) {
    console.error(`[follow-up] reminder ${n} to ${chatId} failed`, err);
  }
}

// «Схема»: cards behind an arrow with a pause ("1 мин 30 сек") go out when the pause is over. A chat with
// an unanswered message is answered first. Waiting cards nobody could send for a day are dropped.
// Short pauses are waited out within the chat's turn, or a "1 second" would grow by the time spent in
// line; longer ones give the turn away and set a timer. The regular check picks up what a restart, a
// lost connection or a manager's pause left waiting.
const SHORT_PAUSE_MS = 10_000;
const HOLD_TURN_MS = 30_000; // all short pauses of one turn together: other students are waiting
const NEXT_CARDS_EVERY_MS = 10_000;
const CRM_EVERY_MS = 20_000;
const NEXT_CARD_GIVE_UP_MS = 24 * HOUR;
const nextCardFailures = new Map<string, number>();

/** One chat's turn: do the job, then send the cards that follow it after short pauses. */
function customerTurn(chatId: string, senderName: string | undefined, job: () => Promise<void>): Promise<void> {
  return oneCustomerAtATime(chatId, async () => {
    await runInChatQueue(chatId, job);
    for (let held = 0; ; ) {
      const at = nextCardAt(chatId);
      if (!at) return;
      const wait = Math.max(0, Date.parse(at) - Date.now()) + 20;
      if (wait > SHORT_PAUSE_MS || held + wait > HOLD_TURN_MS) {
        setTimeout(() => void sendNextCards().catch((err) => console.error("[flow] next cards failed", err)), wait);
        return;
      }
      await sleep(wait); // outside the chat's queue, so a message that comes now is still saved
      held += wait;
      if (replyTimers.has(chatId)) return; // they wrote: the answer goes first, in its own turn
      await runInChatQueue(chatId, () => sendNextCard(chatId, senderName));
      if (nextCardAt(chatId) === at) return; // not sent (e.g. a manager paused the chat): the regular check goes on
    }
  });
}

async function sendNextCards(): Promise<void> {
  if (!getSettings().botEnabled || getSettings().scriptMode !== "flow") return;
  const due = dueNextCards();
  if (!due.length || (await wa.getStatus().catch(() => undefined))?.status !== "CONNECTED") return;
  for (const { chat_id: chatId, name } of due) {
    if (replyTimers.has(chatId) || queues.has(chatId) || waitingChats.has(chatId) || gaveUpOn(chatId)) continue;
    if (!(await botMayReply(chatId))) continue;
    void customerTurn(chatId, name ?? undefined, () => sendNextCard(chatId, name ?? undefined));
  }
}

async function sendNextCard(chatId: string, senderName?: string): Promise<void> {
  // Check again inside the queue: the student may have written, or a manager paused the chat.
  // Nor while their message can't be answered: catchUp() tries that, and the card comes after it.
  if (replyTimers.has(chatId) || gaveUpOn(chatId) || !(await botMayReply(chatId))) return;
  const at = nextCardAt(chatId);
  if (at && Date.now() - Date.parse(at) > NEXT_CARD_GIVE_UP_MS) return setNextCardAt(chatId, undefined);
  const history = chatTurns(chatId);
  // Also when the card is no longer due: their reply may have been left to this turn.
  if (history.at(-1)?.role === "user") return reply(chatId, senderName);
  if (!at || Date.parse(at) > Date.now() || getSettings().scriptMode !== "flow") return;
  try {
    const outcome = advanceFlow({ flow: readFlow(), node: flowNodeOf(chatId), history, lead: leadFacts(chatId) });
    if (!outcome) return setNextCardAt(chatId, undefined); // the arrow was removed from the map
    await sendFlowOutcome(chatId, senderName, outcome);
    nextCardFailures.delete(chatId);
    console.log(`[flow] ${chatId}: next card after a pause (${outcome.entered.join(", ")})`);
  } catch (err) {
    const n = (nextCardFailures.get(chatId) ?? 0) + 1;
    console.error(`[flow] next card to ${chatId} failed (attempt ${n})`, err);
    if (n < MAX_ATTEMPTS) {
      nextCardFailures.set(chatId, n);
      return setNextCardAt(chatId, Date.now() + n * 60_000);
    }
    nextCardFailures.delete(chatId);
    setNextCardAt(chatId, undefined);
    await notifyHuman(`Бот не смог отправить следующую карточку клиенту ${prettyPhone(chatId)}. Напишите вручную.${chatLink(chatId)}`);
  }
}

/** Links to the test bot carry {ref}: the student's personal code, so the result finds this chat. */
function withTestRef(chatId: string, text: string): string {
  return text.includes("{ref}") ? text.replaceAll("{ref}", testRefFor(chatId)) : text;
}

// Test results sent the moment a student finishes the online test. The result goes into the chat
// like a message from the student (marked 📊), so the bot answers it right away.
//
// Two kinds of sender:
// - trusted (a server holding TEST_RESULT_SECRET): matched by personal code or phone number;
// - the test page itself, in the student's browser. A page is public, so it can't keep a secret:
//   it is matched by the personal code in its link (?ref=..., unguessable), or by phone only for a
//   student still waiting to send a result, and is rate-limited per IP.
const testResult = z.object({
  secret: z.string().optional(), // for senders that can't set an Authorization header
  ref: z.string().max(64).optional(),
  phone: z.string().max(32).optional(),
  name: z.string().max(100).optional(),
  test: z.string().max(200).optional(), // test name, e.g. "А нүктені анықтаушы деңгейлік тест (Био+Хим)"
  score: z.union([z.number(), z.string().max(20)]),
  max_score: z.union([z.number(), z.string().max(20)]).optional(),
  subjects: z.string().max(100).optional(),
  details: z.union([z.string().max(1000), z.record(z.string(), z.union([z.number(), z.string()]))]).optional(),
  time_up: z.boolean().optional(),
});

function secretMatches(given: string): boolean {
  if (!config.TEST_RESULT_SECRET) return false;
  const h = (s: string) => createHmac("sha256", "cmp").update(s).digest();
  return timingSafeEqual(h(given), h(config.TEST_RESULT_SECRET));
}

const PUBLIC_LIMIT = 10; // results per IP per hour from test pages
const publicHits = new Map<string, number[]>();
function overPublicLimit(ip: string): boolean {
  const hits = (publicHits.get(ip) ?? []).filter((t) => Date.now() - t < HOUR);
  hits.push(Date.now());
  publicHits.set(ip, hits);
  return hits.length > PUBLIC_LIMIT;
}

// Pages send text/plain (no CORS preflight, nothing to read back); servers send JSON.
app.options("/api/test-result", (_req, res) => {
  res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization" });
  res.sendStatus(204);
});
app.post("/api/test-result", express.text({ type: "text/plain", limit: "64kb" }), async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  let body: unknown = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return void res.status(400).json({ error: "bad payload" });
    }
  }
  const parsed = testResult.safeParse(body);
  const given = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || (parsed.success ? (parsed.data.secret ?? "") : "");
  const trusted = secretMatches(given);
  if (given && !trusted) return void res.status(401).json({ error: "bad secret" });
  if (!parsed.success) return void res.status(400).json({ error: "bad payload", issues: parsed.error.issues });
  if (!trusted && overPublicLimit(req.ip ?? "?")) return void res.status(429).json({ error: "too many results" });
  const r = parsed.data;

  const details =
    typeof r.details === "string" ? r.details : r.details ? Object.entries(r.details).map(([k, v]) => `${k}: ${v}`).join(", ") : "";
  const score = r.max_score !== undefined ? `${r.score}/${r.max_score}` : String(r.score);
  const summary = [
    score,
    (r.subjects || r.test) && `(${r.subjects ?? r.test})`,
    details && `— ${details}`,
    r.time_up && "— уақыт бітті",
  ]
    .filter(Boolean)
    .join(" ");

  let match = findChatForResult(r.ref, r.phone);
  if (match && match.by === "phone" && !trusted) {
    // Anyone can type a phone number into a public page: only accept it for a student who is
    // waiting to send a test result.
    const lead = getLead(match.chatId);
    const waiting = !lead?.testResult && (!lead || ["new", "qualifying", "test_sent"].includes(lead.stage));
    if (!waiting) match = undefined;
  }
  if (!match) {
    console.warn(`[test-result] no chat for ref=${r.ref ?? "-"} phone=${r.phone ?? "-"}: ${summary}`);
    await sendAlert(
      `📊 Пришёл результат теста, но чат в WhatsApp не найден: ${r.name ?? "без имени"}${r.phone ? ` ${r.phone}` : ""}\n${summary}`,
    );
    return void res.status(404).json({ error: "student not found", alerted_manager: true });
  }
  const { chatId } = match;

  const text = `📊 Тест нәтижесі (тесттен автоматты түрде келді): ${summary}`;
  const last = recentHistory(chatId, 1)[0];
  if (last?.text === text) return void res.json({ ok: true, duplicate: true }); // the sender retried
  res.json({ ok: true });
  console.log(`[test-result] ${chatId} (by ${match.by}${trusted ? "" : ", from page"}): ${summary}`);
  void runInChatQueue(chatId, async () => {
    upsertLead(chatId, {
      testResult: summary,
      ...(r.subjects ? { subjects: r.subjects } : {}),
      ...(!getLead(chatId)?.name && r.name ? { name: r.name } : {}),
    });
    logMessage(chatId, "in", text);
    failures.delete(chatId);
    if (await botMayReply(chatId)) scheduleReply(chatId, undefined, 1000);
    else if (getSettings().botEnabled) await alertPausedChat(chatId, text);
  });
});

startDailyBackups();
mountAdmin(app, wa, notifyHuman);
await wa.start(enqueue);
setTimeout(() => {
  const run = () => {
    catchUp().catch((err) => console.error("[catch-up] failed", err));
    followUps().catch((err) => console.error("[follow-up] failed", err));
    warnAboutBudget().catch((err) => console.error("[budget] warning failed", err));
  };
  void run();
  setInterval(run, CATCH_UP_EVERY_MS);
  setInterval(() => void sendNextCards().catch((err) => console.error("[flow] next cards failed", err)), NEXT_CARDS_EVERY_MS);
  setInterval(() => void syncCrm(notifyHuman).catch((err) => console.error("[amocrm] failed", err)), CRM_EVERY_MS);
}, 30_000);

// Tell the managers once when the money set aside for the AI runs low, and once when it is gone.
async function warnAboutBudget(): Promise<void> {
  const level = budgetWarning();
  if (!level) return;
  await notifyHuman(
    level === "empty"
      ? "Баланс ИИ закончился. Бот не отвечает ученикам, пока баланс не пополнят. Отвечайте вручную."
      : "Баланс ИИ заканчивается. Когда он закончится, бот перестанет отвечать ученикам. Пополните заранее.",
  );
}

// Baileys reconnects by itself; WAHA gives up after a long outage and needs a restart.
if (config.WHATSAPP_PROVIDER === "waha") {
  const watchdog = createWatchdog(wa, async (downMs) => {
    // Replies given up on while WhatsApp was down get another chance.
    failures.clear();
    const minutes = Math.round(downMs / 60_000);
    if (minutes >= 5) {
      await sendAlert(`⚠️ WhatsApp был недоступен около ${minutes} мин. Связь восстановлена автоматически, бот отвечает на пропущенные сообщения.`);
    }
    await catchUp();
  });
  setInterval(() => void watchdog.check(), 60_000);
}
app.listen(config.PORT, () => {
  console.log(`Server listening on :${config.PORT} (WhatsApp via ${config.WHATSAPP_PROVIDER})`);
});
