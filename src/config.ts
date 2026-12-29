import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().default(3000),
  CLAUDE_MODEL: z.string().default("claude-haiku-5-5"),
  CLAUDE_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),
  SCRIPT_FILE: z.string().default("data/script.md"),
  KASPI_PAYMENT_LINK: z.string().default(""),
  WHATSAPP_PROVIDER: z.enum(["baileys", "waha"]).default("waha"),
  BAILEYS_AUTH_DIR: z.string().default("auth"),
  WAHA_URL: z.string().default("http://localhost:3001"),
  WAHA_API_KEY: z.string().default(""),
  WAHA_SESSION: z.string().default("default"),
  // WAHA's folder for that session (mounted read-only): tells which number hides behind a privacy id
  WAHA_SESSION_DIR: z.string().default("waha-sessions/noweb/default"),
  ADMIN_PHONE: z.string().default(""),
  // Total the bot may spend on Claude, in dollars, counted from a moment (0 = no limit): store/budget.ts
  AI_BUDGET_USD: z.coerce.number().min(0).default(0),
  AI_BUDGET_FROM: z.string().trim().regex(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)?$/, "use 2026-12-29T12:00:00Z").default(""),
  // Admin panel (empty password = panel disabled)
  ADMIN_PASSWORD: z.string().default(""),
  // Public address of the admin panel, used in links sent to WhatsApp
  DOMAIN: z.string().default(""),
  // Whisper speech-to-text service for voice notes (empty = voice notes not supported)
  WHISPER_URL: z.string().default(""),
  // Hours from UTC for daily stats (Kazakhstan = 5)
  TZ_OFFSET_HOURS: z.coerce.number().default(5),
  SESSION_SECRET: z.string().default(""),
  // The test bot (Telegram) sends finished results to POST /api/test-result with this secret (empty = off)
  TEST_RESULT_SECRET: z.string().default(""),
  // amoCRM: students at «Передан менеджеру» become deals there (empty token = off)
  AMOCRM_TOKEN: z.string().trim().default(""),
  AMOCRM_URL: z.string().default("https://mirasacademy.amocrm.ru"),
  AMOCRM_PIPELINE_ID: z.coerce.number().default(9888990), // «2025»
  AMOCRM_STATUS_ID: z.coerce.number().default(78605954), // «Жұмысқа алдым»: the stage new deals land in
  AMOCRM_TAG: z.string().default("WhatsApp бот"),
});

export const config = schema.parse(process.env);
