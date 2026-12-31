import { score } from "./command-palette";
import type { Tab } from "./tab-state";

/** One minute in milliseconds. */
export const MINUTE_MS = 60_000;
const WEEK_MS = 7 * 24 * 60 * MINUTE_MS;

/** A past Claude Code session as `claude_sessions` returns it. */
export interface ClaudeSession {
  id: string;
  title: string | null;
  cwd: string | null;
  missing: boolean;
  modified: number;
  /** Name of its Claude Code profile (a config folder); null for the one that `claude` alone uses. */
  profile: string | null;
}

/** Session history filter: every session, those of the active tab's folder, or those of the last 7 days. */
export type HistoryChip = "all" | "folder" | "week";

/**
 * Session history mode: `all` (sidebar button) lists every session; `tab` lists only the sessions started in the
 * active tab's folder. Either resumes a session of the active tab's folder in that tab (`resumesInTab`), any other in a
 * new tab.
 */
export type HistoryScope = "all" | "tab";

/** The mode the keyboard and palette open: `tab` for a terminal tab with a known folder, else `all`. */
export function historyScopeOf(tab: Tab | undefined): HistoryScope {
  const eligible = tab !== undefined && tab.doc === undefined && !tab.profile.startsWith("wsl:") && tab.cwd !== null;
  return eligible ? "tab" : "all";
}

/**
 * Whether `session` resumes in `tab` rather than in a new tab: `tab` is a terminal tab with a known folder (see
 * `historyScopeOf`) and the session started in that same folder. Applies to both scopes.
 */
export function resumesInTab(tab: Tab | undefined, session: ClaudeSession): tab is Tab {
  return historyScopeOf(tab) === "tab" && sameFolder(session.cwd, tab?.cwd ?? null);
}

/** Whether the Claude running in `tab` can be switched to another session: it runs and does not wait for an answer. */
export function canSwitchClaude(tab: Tab): boolean {
  return tab.claudeActive === true && tab.claudeWaiting !== true;
}

/**
 * The question asked before resuming a session in `tab` while Claude or another command runs there; `sameProfile` tells
 * whether the Claude running there can open it.
 */
export function switchMessage(tab: Tab, sameProfile: boolean): string {
  if (tab.claudeActive !== true) return "A command is running in this tab. Open the session in a new tab?";
  if (tab.claudeWaiting === true) return "Claude is waiting for an answer in this tab. Open the session in a new tab?";
  if (!sameProfile) return "Claude is running in this tab with another profile. Open the session in a new tab?";
  return "Claude is running in this tab. Open the session in a new tab, or switch this Claude to it? Switch here types /resume into Claude; press Enter to run it.";
}

/** "just now", "5m ago", "3h ago" or "2d ago" for a past Unix ms time. */
export function ago(at: number, now: number): string {
  const minutes = Math.floor((now - at) / MINUTE_MS);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

function folderKey(path: string): string {
  const slashed = path.replaceAll("\\", "/").toLowerCase();
  const drive = /^\/([a-z])(?:\/|$)/.exec(slashed);
  const absolute = drive ? `${drive[1]}:/${slashed.slice(3)}` : slashed;
  return absolute.replace(/\/+$/, "");
}

/** True when `a` and `b` name the same folder, whether written `/c/x`, `C:\x` or `C:/x`; false when either is null. */
export function sameFolder(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && folderKey(a) === folderKey(b);
}

/**
 * Sessions of `list` kept by `chip` (`folder` against `folder`, `week` against `now`) and, for a non-empty
 * `query`, matching it on title, profile and cwd, ranked by `score`; an empty query keeps the order of `list`.
 */
export function filterSessions(
  list: ClaudeSession[],
  query: string,
  chip: HistoryChip,
  folder: string | null,
  now: number,
): ClaudeSession[] {
  const kept = list.filter((session) => {
    if (chip === "folder") return sameFolder(session.cwd, folder);
    if (chip === "week") return now - session.modified <= WEEK_MS;
    return true;
  });
  if (query === "") return kept;
  return kept
    .flatMap((session) => {
      const rank = score(`${session.title ?? ""} ${session.profile ?? ""} ${session.cwd ?? ""}`, query);
      return rank === null ? [] : [{ session, rank }];
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ session }) => session);
}
