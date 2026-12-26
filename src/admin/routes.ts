import express, { type Express, type Request, type Response } from "express";
import os from "node:os";
import { statfs } from "node:fs/promises";
import { config } from "../config.js";
import { db } from "../db.js";
import { recentLogs } from "../logs.js";
import { replyToCustomer, type Turn } from "../ai/seller.js";
import { chatMessages, getChat, listChats, logMessage, resetHistory, setPaused } from "../store/chats.js";
import { LEAD_STAGES, listLeads, upsertLead, type LeadStage, type LeadData } from "../store/leads.js";
import {
  EFFORTS,
  MODELS,
  getSettings,
  listScriptVersions,
  readScript,
  readScriptVersion,
  updateSettings,
  writeScript,
  SCRIPT_MODES,
  type Effort,
  type ScriptMode,
} from "../store/settings.js";
import type { WhatsAppClient } from "../whatsapp/types.js";
import {
  addKnowledge,
  answerQuestion,
  deleteKnowledge,
  dismissQuestion,
  getQuestion,
  listKnowledge,
  listQuestions,
  openQuestionCount,
  updateKnowledge,
} from "../store/questions.js";
import { voiceEnabled } from "../ai/transcribe.js";
import { advanceFlow, remindFlow, runFlow } from "../ai/flow.js";
import { clearFlowNodes, listFlowVersions, parseFlow, readFlow, readFlowVersion, writeFlow } from "../store/flow.js";
import { readMedia } from "../media.js";
import { lidPhones, phoneFor } from "../store/phones.js";
import { addToLibrary, deleteLibrary, listLibrary, updateLibrary } from "../store/library.js";
import { login, logout, requireAuth, isAuthed } from "./auth.js";
import { calendarDay, calendarMonth } from "./calendar.js";
import { FORMATS, buildFile, exportMeta, exportPreview, fileName, parseFields, parseFilter, selectPeople, type Format } from "./export.js";

const startedAt = Date.now();

/** Wraps async handlers so errors become JSON 500s instead of crashing. */
const h =
  (fn: (req: Request, res: Response) => Promise<unknown> | unknown) =>
  async (req: Request, res: Response) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out ?? { ok: true });
    } catch (err) {
      console.error("[admin]", err);
      if (!res.headersSent) res.status(500).json({ error: (err as Error).message });
    }
  };

function stats() {
  const tz = `${config.TZ_OFFSET_HOURS >= 0 ? "+" : ""}${config.TZ_OFFSET_HOURS} hours`;
  const today = db.prepare(`SELECT date('now', ?) AS d`).get(tz) as { d: string };
  const one = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as T;

  const since = (days: number) => `date(created_at, '${tz}') > date('now', '${tz}', '-${days} days')`;

  const totals = {
    chats: one<{ n: number }>("SELECT COUNT(*) n FROM chats").n,
    leads: one<{ n: number }>("SELECT COUNT(*) n FROM leads").n,
    messagesToday: one<{ n: number }>(`SELECT COUNT(*) n FROM messages WHERE direction='in' AND ${since(1)}`).n,
    newChatsToday: one<{ n: number }>(`SELECT COUNT(*) n FROM chats WHERE ${since(1)}`).n,
    readyToPay: one<{ n: number }>(`SELECT COUNT(*) n FROM leads WHERE stage IN ('handed_over','ready_to_pay','paid')`).n,
    paused: one<{ n: number }>("SELECT COUNT(*) n FROM chats WHERE paused = 1").n,
    openQuestions: openQuestionCount(),
  };

  const cost = (days: number) =>
    one<{ usd: number | null; calls: number; input: number | null; output: number | null; cache_read: number | null }>(
      `SELECT SUM(cost_usd) usd, COUNT(*) calls, SUM(input_tokens + cache_write_tokens) input,
              SUM(output_tokens) output, SUM(cache_read_tokens) cache_read
       FROM usage WHERE ${since(days)}`,
    );

  const stages = db.prepare("SELECT stage, COUNT(*) n FROM leads GROUP BY stage").all() as {
    stage: string;
    n: number;
  }[];

  const daily = db
    .prepare(
      `WITH RECURSIVE days(d) AS (
         SELECT date('now', ?, '-13 days') UNION ALL SELECT date(d, '+1 day') FROM days WHERE d < date('now', ?)
       )
       SELECT d AS day,
         (SELECT COUNT(*) FROM messages WHERE direction='in' AND date(created_at, ?) = d) AS incoming,
         (SELECT COUNT(*) FROM chats WHERE date(created_at, ?) = d) AS new_chats,
         (SELECT COUNT(*) FROM leads WHERE stage IN ('handed_over','ready_to_pay','paid') AND date(updated_at, ?) = d) AS ready,
         (SELECT COALESCE(SUM(cost_usd), 0) FROM usage WHERE date(created_at, ?) = d) AS cost
       FROM days`,
    )
    .all(tz, tz, tz, tz, tz, tz);

  return {
    today: today.d,
    totals,
    cost: { today: cost(1), week: cost(7), month: cost(30) },
    stages: LEAD_STAGES.map((s) => ({ stage: s, n: stages.find((x) => x.stage === s)?.n ?? 0 })),
    daily,
  };
}

const cleanTurns = (v: unknown): Turn[] =>
  (Array.isArray(v) ? (v as Turn[]) : [])
    .filter((t) => (t?.role === "user" || t?.role === "assistant") && typeof t.text === "string")
    .map((t) => ({ role: t.role, text: t.text }))
    .slice(-40);

function csvEscape(v: unknown): string {
  let s = v == null ? "" : String(v);
  // Text from students must never run as an Excel formula.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function mountAdmin(app: Express, wa: WhatsAppClient, notifyHuman: (s: string) => Promise<void>): void {
  if (!config.ADMIN_PASSWORD) {
    console.warn("[admin] ADMIN_PASSWORD is not set: the admin panel is disabled.");
    app.get("/admin", (_req, res) => res.status(503).send("Панель отключена: задайте ADMIN_PASSWORD в .env"));
    return;
  }

  app.get("/", (_req, res) => res.redirect("/admin/"));
  app.use("/admin", express.static("public/admin", { index: "index.html" }));

  const api = express.Router();
  app.use("/admin/api", api);

  // Panel pages: /admin/chats, /admin/chats/<id>, /admin/leads?stage=..., etc. all load the same app.
  const PAGES = /^\/admin(\/(overview|export|calendar|chats|leads|handed|questions|tuning|whatsapp|server)(\/[^/]*)?)?\/?$/;
  app.get(PAGES, (_req, res) => res.sendFile("index.html", { root: "public/admin" }));

  api.post("/login", login);
  api.post("/logout", logout);
  api.get("/me", (req, res) => res.json({ authed: isAuthed(req) }));
  api.use(requireAuth);

  // --- overview ---
  api.get("/stats", h(() => stats()));

  // --- export: the customers' numbers as a sheet, and as a file ---
  api.get("/export/meta", h(() => exportMeta()));
  api.get("/export/preview", h((req) => exportPreview(parseFilter(req.query), parseFields(req.query.fields))));
  api.get("/export/download", (req, res) => {
    const format = String(req.query.format ?? "csv") as Format;
    if (!(format in FORMATS)) return res.status(400).json({ error: "Неизвестный формат файла" });
    const body = buildFile(format, selectPeople(parseFilter(req.query)), parseFields(req.query.fields));
    res.setHeader("Content-Type", FORMATS[format].type);
    res.setHeader("Content-Disposition", `attachment; filename="${fileName(format)}"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(body);
  });

  // --- calendar: conversations and lead stages per day ---
  api.get("/calendar", h((req) => calendarMonth(req.query.month ? String(req.query.month) : undefined)));
  api.get("/calendar/:day", h((req) => calendarDay(String(req.params.day))));

  // --- conversations ---
  api.get("/phones", h(() => lidPhones()));
  api.get("/chats", h(() => listChats()));
  api.get("/chats/:id/messages", h((req) => ({ chat: getChat(String(req.params.id)), messages: chatMessages(String(req.params.id)) })));
  api.get("/media/:name", (req, res) => {
    const img = readMedia(String(req.params.name));
    if (!img) return res.sendStatus(404);
    res.setHeader("Content-Type", img.mimetype);
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.send(img.data);
  });
  api.post(
    "/chats/:id/pause",
    h((req) => setPaused(String(req.params.id), Boolean(req.body?.paused))),
  );
  api.post(
    "/chats/:id/reset",
    h((req) => resetHistory(String(req.params.id))),
  );
  api.post(
    "/chats/:id/send",
    h(async (req) => {
      const chatId = String(req.params.id);
      const text = String(req.body?.text ?? "").trim();
      if (!text) throw new Error("Пустое сообщение");
      await wa.sendText(chatId, text);
      logMessage(chatId, "manual", text); // the bot sees it in the history and keeps replying
    }),
  );

  // --- leads ---
  api.get("/leads", h(() => listLeads()));
  api.post(
    "/leads/:id/stage",
    h((req) => {
      const stage = String(req.body?.stage) as LeadStage;
      if (!LEAD_STAGES.includes(stage)) throw new Error("Неизвестный этап");
      return upsertLead(String(req.params.id), { stage }).after;
    }),
  );
  // ?stage=handed_over: only the leads on that stage
  api.get("/leads.csv", (req, res) => {
    const cols = [
      "phone", "chatId", "name", "whatsappName", "grade", "subjects", "specialty", "startedPrep", "testResult", "targetScore",
      "priorities", "parentPhone", "paymentPreference", "tags", "stage", "notes", "createdAt", "updatedAt",
    ] as const;
    const stage = LEAD_STAGES.find((s) => s === req.query.stage);
    const rows = listLeads().filter((l) => !stage || l.stage === stage).map((l) =>
      cols
        .map((c) =>
          csvEscape(
            c === "phone" ? phoneFor(l.chatId) : c === "tags" ? (l.tags ?? []).join("; ") : (l as unknown as Record<string, unknown>)[c],
          ),
        )
        .join(","),
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${stage ?? "leads"}.csv"`);
    res.send("﻿" + [cols.join(","), ...rows].join("\n"));
  });

  // --- questions the bot couldn't answer + knowledge base ---
  api.get("/questions", h((req) => ({ questions: listQuestions(req.query.status ? String(req.query.status) : undefined), open: openQuestionCount() })));
  api.post(
    "/questions/:id/answer",
    h(async (req) => {
      const q = getQuestion(Number(req.params.id));
      if (!q) throw new Error("Вопрос не найден");
      const answer = String(req.body?.answer ?? "").trim();
      if (!answer) throw new Error("Напишите ответ");
      if (req.body?.sendToCustomer !== false) {
        await wa.sendText(q.chat_id, answer);
        logMessage(q.chat_id, "manual", answer); // the bot sees it in the history; it keeps replying
      }
      answerQuestion(q.id, answer);
      if (req.body?.addToKnowledge) addKnowledge(String(req.body?.question ?? q.question).trim() || q.question, answer);
    }),
  );
  api.post("/questions/:id/dismiss", h((req) => dismissQuestion(Number(req.params.id))));

  api.get("/knowledge", h(() => ({ items: listKnowledge() })));
  api.post(
    "/knowledge",
    h((req) => {
      const q = String(req.body?.question ?? "").trim(), a = String(req.body?.answer ?? "").trim();
      if (!q || !a) throw new Error("Нужны и вопрос, и ответ");
      return addKnowledge(q, a);
    }),
  );
  api.put(
    "/knowledge/:id",
    h((req) => {
      const q = String(req.body?.question ?? "").trim(), a = String(req.body?.answer ?? "").trim();
      if (!q || !a) throw new Error("Нужны и вопрос, и ответ");
      updateKnowledge(Number(req.params.id), q, a);
    }),
  );
  api.delete("/knowledge/:id", h((req) => deleteKnowledge(Number(req.params.id))));

  // --- tuning: script, settings, test chat ---
  api.get("/script", h(() => ({ script: readScript() })));
  api.put(
    "/script",
    h((req) => {
      const script = String(req.body?.script ?? "");
      if (script.trim().length < 20) throw new Error("Скрипт слишком короткий");
      writeScript(script);
      console.log("[admin] sales script updated");
    }),
  );
  api.get("/script/versions", h(() => ({ versions: listScriptVersions() })));
  api.get("/script/versions/:name", h((req) => ({ script: readScriptVersion(String(req.params.name)) })));
  api.get("/flow", h(() => ({ flow: readFlow(), mode: getSettings().scriptMode, versions: listFlowVersions(), files: listLibrary().map((i) => i.name) })));
  api.put(
    "/flow",
    h((req) => {
      writeFlow(parseFlow(req.body?.flow));
      console.log("[admin] script map updated");
      return { versions: listFlowVersions() };
    }),
  );
  api.get("/flow/versions/:name", h((req) => ({ flow: readFlowVersion(String(req.params.name)) })));
  // Walk the map as sent by the panel (unsaved changes included). The panel keeps the place and the lead.
  api.post(
    "/flow/test",
    h(async (req) => {
      const flow = parseFlow(req.body?.flow);
      const node = req.body?.node ? String(req.body.node) : undefined;
      const lead = (req.body?.lead ?? {}) as LeadData;
      const history = cleanTurns(req.body?.history);
      if (req.body?.next) return { outcome: advanceFlow({ flow, node, lead, history }) ?? null };
      if (req.body?.silence) return { outcome: remindFlow({ flow, node, lead, history }) ?? null };
      return { outcome: await runFlow({ flow, chatId: "test:admin", node, history, lead }) };
    }),
  );
  api.get("/settings", h(() => ({ settings: getSettings(), efforts: EFFORTS, models: MODELS })));
  api.put(
    "/settings",
    h((req) => {
      const b = req.body ?? {};
      if (b.effort !== undefined && !EFFORTS.includes(b.effort)) throw new Error("Неизвестное значение effort");
      if (b.model !== undefined && !(MODELS as readonly string[]).includes(b.model)) throw new Error("Неизвестная модель");
      if (b.scriptMode !== undefined && !SCRIPT_MODES.includes(b.scriptMode)) throw new Error("Неизвестный режим скрипта");
      if (b.scriptMode === "flow" && getSettings().scriptMode !== "flow") {
        readFlow(); // must be readable before students depend on it
        clearFlowNodes();
      }
      const s = updateSettings({
        scriptMode: b.scriptMode as ScriptMode | undefined,
        botEnabled: b.botEnabled === undefined ? undefined : Boolean(b.botEnabled),
        effort: b.effort as Effort | undefined,
        model: b.model as string | undefined,
        paymentLink: b.paymentLink === undefined ? undefined : String(b.paymentLink).trim(),
        adminPhone: b.adminPhone === undefined ? undefined : String(b.adminPhone).replace(/\D/g, ""),
      });
      console.log("[admin] settings updated");
      return { settings: s };
    }),
  );
  api.post(
    "/test",
    h(async (req) => {
      const clean = cleanTurns(req.body?.history);
      const files: string[] = [];
      const reply = await replyToCustomer(
        { chatId: "test:admin", dryRun: true, notifyHuman, askManager: async () => ({ id: 0, duplicate: false }), testFiles: files },
        clean,
      );
      return { reply, files };
    }),
  );

  // --- images and PDFs the bot can send ---
  api.get("/library", h(() => ({ items: listLibrary() })));
  api.post(
    "/library",
    h((req) => {
      const b = req.body ?? {};
      const data = Buffer.from(String(b.data ?? ""), "base64");
      if (!data.length) throw new Error("Выберите файл");
      const item = addToLibrary(String(b.name ?? ""), String(b.description ?? ""), data, String(b.mimetype ?? ""));
      console.log(`[admin] library: added "${item.name}"`);
      return item;
    }),
  );
  api.put(
    "/library/:id",
    h((req) => updateLibrary(Number(req.params.id), String(req.body?.name ?? ""), String(req.body?.description ?? ""))),
  );
  api.delete("/library/:id", h((req) => deleteLibrary(Number(req.params.id))));

  // --- WhatsApp connection ---
  api.get("/whatsapp", h(() => wa.getStatus()));
  api.get(
    "/whatsapp/qr",
    h(async () => ({ qr: await wa.getQr() })),
  );
  api.post("/whatsapp/connect", h(() => wa.connect()));
  api.post(
    "/whatsapp/pairing-code",
    h(async (req) => ({ code: await wa.requestPairingCode(String(req.body?.phone ?? "")) })),
  );
  api.post("/whatsapp/logout", h(() => wa.logout()));
  api.post("/whatsapp/restart", h(() => wa.restart()));

  // --- server ---
  api.get(
    "/server",
    h(async () => {
      const disk = await statfs("data");
      return {
        provider: config.WHATSAPP_PROVIDER,
        model: getSettings().model,
        voice: voiceEnabled(),
        node: process.version,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        hostUptimeSec: Math.round(os.uptime()),
        load: os.loadavg(),
        cpus: os.cpus().length,
        memory: { total: os.totalmem(), free: os.freemem(), process: process.memoryUsage().rss },
        disk: { total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize },
      };
    }),
  );
  api.get("/logs", h(() => ({ lines: recentLogs() })));
  api.post("/restart", (_req, res) => {
    res.json({ ok: true });
    console.warn("[admin] restart requested from the panel");
    // Docker's restart policy brings the bot back up.
    setTimeout(() => process.exit(0), 300);
  });
}
