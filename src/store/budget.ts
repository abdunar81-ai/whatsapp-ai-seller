import { config } from "../config.js";
import { db } from "../db.js";

/**
 * The money set aside for this bot's AI: AI_BUDGET_USD in .env, counted from AI_BUDGET_FROM. A total, not
 * a monthly amount. Once it is used up the bot stops calling Claude, so it can't spend the rest of the
 * account's credit. Only the server's .env holds it: the panel, its logs and the alerts to managers must
 * not show the amounts. No AI_BUDGET_USD = no limit.
 */
export class BudgetError extends Error {}

function budget(): { limit: number; spent: number; left: number } | undefined {
  const limit = config.AI_BUDGET_USD;
  if (!limit) return undefined;
  const { spent } = db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM usage WHERE created_at >= ?").get(config.AI_BUDGET_FROM) as {
    spent: number;
  };
  return { limit, spent, left: Math.max(0, limit - spent) };
}

/** Call before every request to Claude. */
export function checkBudget(): void {
  const b = budget();
  if (b && b.left <= 0) throw new BudgetError("the AI budget is used up");
}

const LOW = 0.2; // warn when a fifth is left
const WARNED = "budgetWarned";

/** "low" or "empty" the first time this budget gets there (also across restarts), else undefined. */
export function budgetWarning(): "low" | "empty" | undefined {
  const b = budget();
  if (!b || b.left > b.limit * LOW) return undefined;
  const level = b.left <= 0 ? "empty" : "low";
  const mark = JSON.stringify(`${config.AI_BUDGET_FROM} ${b.limit} ${level}`);
  const last = db.prepare("SELECT value FROM settings WHERE key = ?").get(WARNED) as { value: string } | undefined;
  if (last?.value === mark) return undefined;
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(WARNED, mark);
  return level;
}
