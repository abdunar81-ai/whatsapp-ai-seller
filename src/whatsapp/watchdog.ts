import type { WhatsAppClient } from "./types.js";

// WAHA reconnects by itself for a while, then gives up and leaves the session FAILED until someone
// restarts it. This restarts it, waiting longer after every failed try so WhatsApp isn't hammered.
const MINUTE = 60_000;
const WAIT_AFTER_TRY = [2, 5, 10, 15, 30].map((m) => m * MINUTE); // the last one repeats
const STABLE_AFTER = 10 * MINUTE; // connected this long: the next outage starts from the short waits again

export interface Watchdog {
  /** Look at the connection once and act on it. */
  check(): Promise<void>;
}

export function createWatchdog(
  wa: Pick<WhatsAppClient, "getStatus" | "restart">,
  /** Called when WhatsApp is back; `downMs` is how long it was seen down. */
  onRecovered: (downMs: number) => Promise<void> | void,
  clock: () => number = Date.now,
): Watchdog {
  let downSince: number | undefined;
  let connectedSince: number | undefined;
  let tries = 0;
  let nextTryAt = 0;
  let busy = false;

  async function look(): Promise<void> {
    const s = await wa.getStatus();
    const t = clock();
    if (s.status === "CONNECTED") {
      connectedSince ??= t;
      if (t - connectedSince >= STABLE_AFTER) {
        tries = 0;
        nextTryAt = 0;
      }
      if (downSince !== undefined) {
        const downMs = t - downSince;
        downSince = undefined;
        console.log(`[watchdog] WhatsApp is connected again after ${Math.round(downMs / MINUTE)} min`);
        await onRecovered(downMs);
      }
      return;
    }
    connectedSince = undefined;
    // Stopped or logged out on purpose, or waiting for a QR scan: not ours to restart. `me` is the
    // linked number, so a FAILED session that has one only needs its connection back.
    if (s.status !== "FAILED") {
      if (s.status !== "STARTING") downSince = undefined;
      return;
    }
    if (!s.me?.id) return;
    downSince ??= t;
    if (t < nextTryAt) return;
    const wait = WAIT_AFTER_TRY[Math.min(tries, WAIT_AFTER_TRY.length - 1)]!;
    tries++;
    nextTryAt = t + wait;
    console.warn(`[watchdog] WhatsApp session failed; restarting it (try ${tries}, next in ${wait / MINUTE} min if needed)`);
    await wa.restart();
  }

  return {
    async check() {
      if (busy) return;
      busy = true;
      try {
        await look();
      } catch (err) {
        console.error("[watchdog] check failed", err);
      } finally {
        busy = false;
      }
    },
  };
}
