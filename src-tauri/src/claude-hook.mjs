// tm-hook-version: 8
// Claude Code hook installed by Terminal Manager. Runs for SessionStart, UserPromptSubmit, Stop, StopFailure,
// Interrupt, SessionEnd and Notification. It exits at once outside a Terminal Manager tab: with no TM_TAB in the
// environment, or in a VS Code that was started from a tab and passes the environment of that tab on. Inside one it
// drops a small JSON file per event in the folder the tab names in TM_EVENTS (the data dir of the app instance that
// owns the tab, so the installed app and the `.dev` test build never receive each other's events), else in
// ./claude-events next to this file. On SessionStart it also prints where the tab tool (`tm.mjs`) is: Claude Code adds
// that output to the session's context. It never blocks Claude: any error is swallowed and the exit code is always 0.
// The first line carries the version; an app only replaces this file with a newer one.
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join } from "node:path";

const KINDS = {
  SessionStart: "start",
  UserPromptSubmit: "prompt",
  Stop: "stop",
  // Not "stop": neither of these two says how many background tasks are left.
  StopFailure: "failure",
  Interrupt: "interrupt",
  SessionEnd: "end",
  Notification: "notify",
};
// Notifications that mean Claude waits for the user; idle reminders are left out on purpose.
const WAITING = new Set(["permission_prompt", "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"]);

// Background tasks that only run on their own: Claude's work is over while they do, unlike with a subagent.
const PROCESSES = new Set(["shell", "monitor"]);

const IN_VSCODE = process.env.TERM_PROGRAM === "vscode" || process.env.CLAUDE_CODE_ENTRYPOINT === "claude-vscode";

function eventsDir() {
  const named = process.env.TM_EVENTS;
  if (named && isAbsolute(named)) return named;
  return join(fileURLToPath(new URL(".", import.meta.url)), "claude-events");
}

/** Tells Claude about the tab tool of the app that owns `events`, when that app has it (older versions do not). */
function announceTool(tab, events) {
  const tool = join(dirname(events), "tm.mjs");
  if (!existsSync(tool)) return;
  console.log(
    `This session runs in tab ${tab} of the Terminal Manager app. When the user asks to list, open, close, rename or ` +
      `group tabs or sections of the app, or to start a named Claude session in a new tab, run: node "${tool.replaceAll("\\", "/")}" help`,
  );
}

async function main() {
  const tab = process.env.TM_TAB;
  if (!tab || !/^\d+$/.test(tab) || IN_VSCODE) return;
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw);
  const kind = KINDS[input.hook_event_name];
  if (kind === undefined) return;
  if (kind === "notify" && !WAITING.has(input.notification_type)) return;
  const tasks = Array.isArray(input.background_tasks) ? input.background_tasks : [];
  const event = {
    tab,
    kind,
    session: typeof input.session_id === "string" ? input.session_id : null,
    source: typeof input.source === "string" ? input.source : null,
    notification: typeof input.notification_type === "string" ? input.notification_type : null,
    background: tasks.length,
    agents: tasks.filter((task) => !PROCESSES.has(task?.type)).length,
    transcript: typeof input.transcript_path === "string" ? input.transcript_path : null,
    ts: Date.now(),
  };
  const dir = eventsDir();
  if (kind === "start") announceTool(tab, dir);
  mkdirSync(dir, { recursive: true });
  const name = `${tab}-${event.ts}-${process.pid}`;
  writeFileSync(join(dir, `${name}.tmp`), JSON.stringify(event));
  renameSync(join(dir, `${name}.tmp`), join(dir, `${name}.json`));
}

main().catch(() => undefined);
