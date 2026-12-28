/**
 * Joins the typed input from buffer rows spanning the anchor line to the cursor line: the first row
 * starts at `anchorX`, the last row ends at `cursorX` (both apply when they are the same row).
 */
export function inputText(rows: string[], anchorX: number, cursorX: number): string {
  const last = rows.length - 1;
  return rows
    .map((row, index) => {
      const end = index === last ? cursorX : row.length;
      const start = index === 0 ? anchorX : 0;
      return row.slice(start, end);
    })
    .join("");
}

/**
 * Returns the command to keep in the history for the `line` on screen when Enter is pressed. Returns null for a blank
 * line, for one that starts with a space (the shell convention for "do not keep this"), and for a command longer than
 * the `sent` characters typed, because a program printed part of it. `sent` is null when it cannot be counted: keys
 * such as Tab or Up, or the app itself, wrote part of the line. The trimmed command is measured, because `inputText`
 * adds a space at the end of the line for each double-width character.
 */
export function recordableCommand(line: string, sent: number | null): string | null {
  const cmd = line.trim();
  if (cmd === "" || line.startsWith(" ")) return null;
  return sent !== null && [...cmd].length > sent ? null : cmd;
}

function isPrintable(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    // C0 controls, DEL and the C1 controls (U+0080-U+009F), as Rust `char::is_control` in `record_command`.
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

/** One command run in a terminal, as stored by the app history (`record_command` / `load_history`). */
export interface HistoryRecord {
  cmd: string;
  cwd: string;
  gitRoot: string | null;
  exit: number;
  ts: number;
}

/**
 * What the typed line is completing: an npm script, an argument of an npm script, a folder after `cd`, a path
 * in the last token, the first command word, or nothing. `dir` is the token up to its last `/`, `query` the part after it.
 */
export type Context =
  | { kind: "npm-script"; query: string }
  | { kind: "npm-arg"; script: string; query: string }
  | { kind: "dir"; dir: string; query: string }
  | { kind: "path"; dir: string; query: string }
  | { kind: "command"; query: string }
  | { kind: "none" };

/** A suggestion: the full resulting `line`, the `label` shown for it and the source it comes from. */
export interface Item {
  line: string;
  label: string;
  kind: "history" | "script" | "dir" | "file" | "command";
}

interface CandidateStats {
  count: number;
  sameCwd: boolean;
  sameGit: boolean;
  ts: number;
}

const INTERRUPTED_EXIT = 130;
const W_CWD = 4;
const W_GIT = 2;
const MS_PER_DAY = 86_400_000;
const NPM_RUN = /^\s*npm\s+run\s+(\S*)$/;
const NPM_RUN_ARG = /^\s*npm\s+run\s+(\S+)\s+(\S*)$/;
const CD = /^\s*cd\s+(\S*)$/;
const SINGLE_WORD = /^\S+$/;
const UNSAFE_NAME = /[\s`$&|;<>()*?[\]{}'"\\!#~]/;
const NEXT_WORD = /^ *[^ /]*[ /]?/;

function splitToken(token: string): { dir: string; query: string } {
  const cut = token.lastIndexOf("/") + 1;
  return { dir: token.slice(0, cut), query: token.slice(cut) };
}

/** Classifies the typed `line` into the `Context` its last token completes. */
export function parseContext(line: string): Context {
  const npm = NPM_RUN.exec(line);
  if (npm !== null) return { kind: "npm-script", query: npm[1] };
  const npmArg = NPM_RUN_ARG.exec(line);
  if (npmArg !== null) return { kind: "npm-arg", script: npmArg[1], query: npmArg[2] };
  const cd = CD.exec(line);
  if (cd !== null) return { kind: "dir", ...splitToken(cd[1]) };
  const token = line.slice(line.lastIndexOf(" ") + 1);
  if (token.includes("/")) return { kind: "path", ...splitToken(token) };
  if (SINGLE_WORD.test(line)) return { kind: "command", query: line };
  return { kind: "none" };
}

/** Whether a command that ended with `exit` is worth keeping: it succeeded (0) or the user stopped it with Ctrl+C (130). */
export function isSuggestable(exit: number): boolean {
  return exit === 0 || exit === INTERRUPTED_EXIT;
}

function completion(line: string, record: HistoryRecord): string | null {
  const text = record.cmd.trimEnd();
  return isSuggestable(record.exit) && text.length > line.length && text.startsWith(line) && isPrintable(text) ? text : null;
}

function frequencyScore(count: number): number {
  return Math.log1p(count);
}

function recencyScore(ts: number, now: number): number {
  return 1 / (1 + Math.max(0, now - ts) / MS_PER_DAY);
}

function candidateScore(stats: CandidateStats, now: number): number {
  const place = (stats.sameCwd ? W_CWD : 0) + (stats.sameGit ? W_GIT : 0);
  return place + frequencyScore(stats.count) + recencyScore(stats.ts, now);
}

/**
 * Returns up to `limit` distinct successful (or Ctrl+C-interrupted, exit 130) history commands that strictly extend `line`, best first:
 * a command run in `cwd` scores `W_CWD`, one run in the same `gitRoot` scores `W_GIT`, plus
 * `frequencyScore` of its run count and `recencyScore` of its newest run relative to `now`.
 */
export function rankHistory(
  line: string,
  records: readonly HistoryRecord[],
  cwd: string | null,
  gitRoot: string | null,
  limit: number,
  now = Date.now(),
): string[] {
  const candidates = new Map<string, CandidateStats>();
  for (const record of records) {
    const text = completion(line, record);
    if (text === null) continue;
    const stats = candidates.get(text) ?? { count: 0, sameCwd: false, sameGit: false, ts: 0 };
    stats.count += 1;
    stats.sameCwd ||= record.cwd === cwd;
    stats.sameGit ||= gitRoot !== null && record.gitRoot === gitRoot;
    stats.ts = Math.max(stats.ts, record.ts);
    candidates.set(text, stats);
  }
  return [...candidates.entries()]
    .map(([text, stats]) => ({ text, score: candidateScore(stats, now), ts: stats.ts }))
    .sort((a, b) => b.score - a.score || b.ts - a.ts)
    .slice(0, limit)
    .map(({ text }) => text);
}

/**
 * Returns the ghost completion of `line`: the newest successful (or Ctrl+C-interrupted) history command that strictly extends it,
 * preferring one run in `cwd`, then one run in the same `gitRoot`, then any; `null` for an empty `line`.
 */
export function ghostFor(
  line: string,
  records: readonly HistoryRecord[],
  cwd: string | null,
  gitRoot: string | null,
): string | null {
  if (line === "") return null;
  let sameRoot: string | null = null;
  let any: string | null = null;
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    const text = completion(line, record);
    if (text === null) continue;
    if (record.cwd === cwd) return text;
    if (sameRoot === null && gitRoot !== null && record.gitRoot === gitRoot) sameRoot = text;
    any ??= text;
  }
  return sameRoot ?? any;
}

/**
 * Returns the history `records` that belong to the shell of `profile`, in order: a `wsl:<distro>` profile keeps only
 * records run under `\\wsl.localhost\<distro>\`, any other profile drops every record run under `\\wsl.localhost\`.
 */
export function historyFor(profile: string, records: readonly HistoryRecord[]): HistoryRecord[] {
  const wslRoot = "\\\\wsl.localhost\\";
  const isUnder = (record: HistoryRecord, prefix: string): boolean =>
    record.cwd.toLowerCase().startsWith(prefix.toLowerCase());
  if (profile.startsWith("wsl:")) {
    const distroRoot = `${wslRoot}${profile.slice("wsl:".length)}\\`;
    return records.filter((record) => isUnder(record, distroRoot));
  }
  return records.filter((record) => !isUnder(record, wslRoot));
}

function isOfferedName(name: string, query: string): boolean {
  return name.startsWith(query) && !UNSAFE_NAME.test(name) && (!name.startsWith(".") || query.startsWith("."));
}

function contextItems(ctx: Context, line: string, scripts: readonly string[], entries: readonly string[]): Item[] {
  if (ctx.kind === "npm-script") {
    const base = line.slice(0, line.length - ctx.query.length);
    return scripts
      .filter((name) => isOfferedName(name, ctx.query))
      .map((name): Item => ({ line: base + name, label: name, kind: "script" }));
  }
  if (ctx.kind === "dir" || ctx.kind === "path") {
    const base = line.slice(0, line.length - ctx.query.length);
    return entries
      .filter((name) => isOfferedName(name, ctx.query))
      .map((name): Item => ({ line: base + name, label: name, kind: name.endsWith("/") ? "dir" : "file" }));
  }
  return [];
}

/**
 * Builds the popup items for `line` in `ctx`, each a full resulting line: the `ranked` history first (never in a
 * `dir` or `path` context, where only real entries count), then
 * the `scripts` or directory `entries` whose names start with the context query (names with whitespace or
 * shell metacharacters never, hidden `.` names only for a `.` query), then, only when nothing else matched in
 * a command context, the `commands` extending the query. Duplicate lines and lines with control characters are dropped.
 */
export function buildItems(
  ctx: Context,
  line: string,
  ranked: readonly string[],
  scripts: readonly string[],
  entries: readonly string[],
  commands: readonly string[],
): Item[] {
  const isPathContext = ctx.kind === "dir" || ctx.kind === "path";
  const items: Item[] = [
    ...(isPathContext ? [] : ranked).map((cmd): Item => ({ line: cmd, label: cmd, kind: "history" })),
    ...contextItems(ctx, line, scripts, entries),
  ];
  if (items.length === 0 && ctx.kind === "command") {
    const query = ctx.query;
    items.push(
      ...commands
        .filter((name) => name.length > query.length && name.startsWith(query))
        .map((name): Item => ({ line: name, label: name, kind: "command" })),
    );
  }
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.line) || !isPrintable(item.line)) return false;
    seen.add(item.line);
    return true;
  });
}

/** Returns `prev` while it still strictly extends the typed `line`, otherwise `null` (always for an empty `line`). */
export function keepSuggestion(prev: string | null, line: string): string | null {
  return prev !== null && line !== "" && prev.length > line.length && prev.startsWith(line) ? prev : null;
}

/** Returns the next word of `rest`: its leading spaces, then up to and including the next space or `/`. */
export function nextWord(rest: string): string {
  return NEXT_WORD.exec(rest)?.[0] ?? "";
}

/** Returns the part of `suggestion` after `line` when `line` is its prefix, otherwise `""`. */
export function remainder(line: string, suggestion: string): string {
  return suggestion.startsWith(line) ? suggestion.slice(line.length) : "";
}
