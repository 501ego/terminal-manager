import { invoke } from "@tauri-apps/api/core";

let enabled = false;

/** How many recent `debugLog` lines are kept in memory for `recentTrail`. */
const TRAIL_SIZE = 20;
const trail: { at: number; line: string }[] = [];

/** Switches the verbose trace on or off; it writes to `debug.log` in the app data folder only while on. */
export function setDebugLog(on: boolean): void {
  if (on === enabled) return;
  enabled = on;
  if (on) debugLog("debug", "debug log enabled");
}

/** Whether the debug log is on, so callers can skip building an expensive message. */
export function debugEnabled(): boolean {
  return enabled;
}

/**
 * Appends one line to `debug.log` when the debug log is on, and always keeps it in the in-memory trail that
 * `recentTrail` reads. Never put typed text or file contents in `message`.
 */
export function debugLog(area: string, message: string): void {
  trail.push({ at: performance.now(), line: `${area} ${message}` });
  if (trail.length > TRAIL_SIZE) trail.shift();
  if (!enabled) return;
  invoke("debug_log", { area, message }).catch(() => undefined);
}

/**
 * The trail lines logged in the last `windowMs`, newest first (a length cap downstream drops the oldest), each
 * prefixed with its age, joined by " | "; empty when there are none. Kept with the debug log off, so a stall logged
 * to `app.log` can say what the app was doing.
 */
export function recentTrail(windowMs: number, now = performance.now()): string {
  return trail
    .filter((entry) => now - entry.at <= windowMs)
    .reverse()
    .map((entry) => `-${Math.round(now - entry.at)}ms ${entry.line}`)
    .join(" | ");
}

/**
 * Returns a logger for one area that writes a line only when `summary` differs from its previous line, so repeated
 * states (a prompt redrawn on every keystroke) leave one line per change.
 */
export function debugOnChange(area: string): (summary: string) => void {
  let last = "";
  return (summary) => {
    if (!enabled || summary === last) return;
    last = summary;
    debugLog(area, summary);
  };
}
