import { logLine } from "./terminal-view";
import { debugLog, recentTrail } from "./debug-log";

/** Timer period of the event-loop watchdog. */
const LAG_TICK_MS = 250;
/** A tick this late is written to the debug log. */
const LAG_DEBUG_MS = 500;
/** A tick this late is written to `app.log` as a WARN: the webview was stalled long enough to feel hung. */
const LAG_WARN_MS = 2000;
/** Recent app actions before a stall that the WARN line carries (beyond the stall itself). */
const LAG_TRAIL_MARGIN_MS = 2000;
/** Interval of the resource sample (JS heap and DOM size). */
const STATS_MS = 5 * 60 * 1000;
const MIB = 1024 * 1024;
const MAX_STACK_CHARS = 700;
/** `console.error` calls forwarded to `app.log` per minute at most, so a looping error cannot flood the log. */
const CONSOLE_ERROR_BUDGET = 10;
const MINUTE_MS = 60_000;

/** Long tasks kept for the stall line, newest last. */
const MAX_LONG_TASKS = 50;

type MemoryInfo = { usedJSHeapSize: number; totalJSHeapSize: number };

/** A main-thread task of 50 ms or more, as the Long Tasks API reports it (`performance.now()` clock). */
export interface LongTask {
  start: number;
  duration: number;
}

/**
 * The longest of `tasks` overlapping `[from, to]`, in whole ms; 0 when none does. A stall with no long task in it
 * was not JavaScript work: the renderer was frozen or starved from outside.
 */
export function longestTaskIn(tasks: readonly LongTask[], from: number, to: number): number {
  let longest = 0;
  for (const task of tasks) {
    if (task.start <= to && task.start + task.duration >= from) longest = Math.max(longest, task.duration);
  }
  return Math.round(longest);
}

/** Collects long tasks into a bounded list; `take` flushes pending entries first. Null when unsupported. */
function watchLongTasks(): { take: () => LongTask[] } | null {
  if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) return null;
  const tasks: LongTask[] = [];
  const keep = (entries: PerformanceEntryList): void => {
    for (const entry of entries) tasks.push({ start: entry.startTime, duration: entry.duration });
    if (tasks.length > MAX_LONG_TASKS) tasks.splice(0, tasks.length - MAX_LONG_TASKS);
  };
  const observer = new PerformanceObserver((list) => keep(list.getEntries()));
  observer.observe({ type: "longtask" });
  return {
    take: () => {
      keep(observer.takeRecords());
      return tasks;
    },
  };
}

/** One script that ran inside a long animation frame (Long Animation Frames API), reduced to what names its code. */
export interface FrameScript {
  invoker: string;
  fn: string;
  src: string;
  char: number;
  duration: number;
}

/** An animation frame of 50 ms or more with the scripts that ran in it (`performance.now()` clock). */
export interface LongFrame {
  start: number;
  duration: number;
  scripts: FrameScript[];
}

/**
 * Names the longest script of the long frames overlapping `[from, to]`: its invoker (timer, event, promise...), its
 * function name and its bundle file with the character position, for lookup in the same release's `dist` bundle.
 * `none` when no frame overlapping the window recorded a script.
 */
export function culpritIn(frames: readonly LongFrame[], from: number, to: number): string {
  let top: FrameScript | undefined;
  for (const frame of frames) {
    if (frame.start > to || frame.start + frame.duration < from) continue;
    for (const script of frame.scripts) if (top === undefined || script.duration > top.duration) top = script;
  }
  if (top === undefined) return "none";
  const file = top.src.slice(top.src.lastIndexOf("/") + 1) || "-";
  return `invoker=${top.invoker || "-"} fn=${top.fn || "-"} src=${file}:${top.char} script_ms=${Math.round(top.duration)}`;
}

type ScriptTiming = {
  invoker?: string;
  sourceFunctionName?: string;
  sourceURL?: string;
  sourceCharPosition?: number;
  duration: number;
};

/** Collects long animation frames into a bounded list; `take` flushes pending entries first. Null when unsupported. */
function watchLongFrames(): { take: () => LongFrame[] } | null {
  if (!PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")) return null;
  const frames: LongFrame[] = [];
  const keep = (entries: PerformanceEntryList): void => {
    for (const entry of entries) {
      const scripts = ((entry as PerformanceEntry & { scripts?: ScriptTiming[] }).scripts ?? []).map((script) => ({
        invoker: script.invoker ?? "",
        fn: script.sourceFunctionName ?? "",
        src: script.sourceURL ?? "",
        char: script.sourceCharPosition ?? -1,
        duration: script.duration,
      }));
      frames.push({ start: entry.startTime, duration: entry.duration, scripts });
    }
    if (frames.length > MAX_LONG_TASKS) frames.splice(0, frames.length - MAX_LONG_TASKS);
  };
  const observer = new PerformanceObserver((list) => keep(list.getEntries()));
  observer.observe({ type: "long-animation-frame" });
  return {
    take: () => {
      keep(observer.takeRecords());
      return frames;
    },
  };
}

function describe(reason: unknown): string {
  if (reason instanceof Error) return `${reason.message} | ${(reason.stack ?? "").slice(0, MAX_STACK_CHARS)}`;
  // String() throws on an object without a prototype; the tag form never throws and never dumps contents.
  const text = typeof reason === "object" && reason !== null ? Object.prototype.toString.call(reason) : String(reason);
  return text.slice(0, MAX_STACK_CHARS);
}

function heapInfo(): string {
  const memory = (performance as Performance & { memory?: MemoryInfo }).memory;
  return memory === undefined ? "js_heap_mib=n/a" : `js_heap_mib=${Math.round(memory.usedJSHeapSize / MIB)}/${Math.round(memory.totalJSHeapSize / MIB)}`;
}

/**
 * Wraps `console.error` so each call also goes to `log`, at most `CONSOLE_ERROR_BUDGET` a minute; the real console
 * still gets every call. Libraries report swallowed failures there: Tauri's channel delivers a large message through a
 * fetch ending in `.catch(console.error)`, and a message lost that way stalls a tab's output for good.
 */
export function forwardConsoleErrors(log: (message: string) => void, now: () => number = Date.now): void {
  const original = console.error.bind(console);
  let windowStart = now();
  let forwarded = 0;
  console.error = (...args: unknown[]) => {
    original(...args);
    const at = now();
    if (at - windowStart >= MINUTE_MS) {
      windowStart = at;
      forwarded = 0;
    }
    if (forwarded >= CONSOLE_ERROR_BUDGET) return;
    forwarded += 1;
    log(`console.error ${args.map(describe).join(" ")}`.slice(0, MAX_STACK_CHARS));
  };
}

/**
 * Makes webview failures visible in `app.log`: uncaught errors, rejected promises and `console.error` calls (ERROR `js`), a stalled event
 * loop (WARN `lag`, only while the window is visible, since hidden pages throttle timers, with the app's recent
 * `debugLog` lines so the cause is on record even with the debug log off), and every five minutes
 * the JS heap and DOM size (INFO `stats`). Call once at startup.
 */
export function installDiagnostics(): void {
  window.addEventListener("error", (event) => {
    void logLine("ERROR", "js", `uncaught ${event.message} at ${event.filename}:${event.lineno}:${event.colno} | ${describe(event.error)}`);
  });
  window.addEventListener("unhandledrejection", (event) => {
    void logLine("ERROR", "js", `unhandled rejection ${describe(event.reason)}`);
  });
  forwardConsoleErrors((message) => void logLine("ERROR", "js", message));
  const longTasks = watchLongTasks();
  const longFrames = watchLongFrames();
  let last = performance.now();
  window.setInterval(() => {
    const now = performance.now();
    const lag = now - last - LAG_TICK_MS;
    last = now;
    if (document.visibilityState !== "visible") return;
    if (lag >= LAG_WARN_MS) {
      const before = recentTrail(lag + LAG_TICK_MS + LAG_TRAIL_MARGIN_MS, now);
      const from = now - lag - LAG_TICK_MS;
      const task = longTasks === null ? "n/a" : String(longestTaskIn(longTasks.take(), from, now));
      const culprit = longFrames === null ? "n/a" : culpritIn(longFrames.take(), from, now);
      void logLine(
        "WARN",
        "lag",
        `webview event loop stalled ~${Math.round(lag)} ms longest_task_ms=${task} culprit: ${culprit}; before: ${before === "" ? "none" : before}`,
      );
    }
    else if (lag >= LAG_DEBUG_MS) debugLog("lag", `event loop late ~${Math.round(lag)} ms`);
  }, LAG_TICK_MS);
  window.setInterval(() => {
    void logLine("INFO", "stats", `${heapInfo()} dom_nodes=${document.getElementsByTagName("*").length}`);
  }, STATS_MS);
}
