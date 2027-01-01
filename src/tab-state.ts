import type { Progress } from "./progress";
import { balance, leaves, MAX_RATIO, MIN_RATIO, removeLeaf, setRatio, splitLeaf, type Layout } from "./pane-layout";

/** One tab in the sidebar: a terminal backed by one PTY session, or a markdown or text viewer of the file `doc` (never saved). */
export interface Tab {
  id: string;
  title: string;
  color: string;
  profile: string;
  sectionId: string | null;
  status: "running" | "failed";
  unread: boolean;
  /** Whether Claude Code really finished its turn or waits for the user while the tab was not active; the sidebar blinks it. */
  attention?: boolean;
  customTitle: boolean;
  cwd: string | null;
  /** The latest Claude Code session run in this tab (saved; offered for resume after a restore). */
  claudeSession: string | null;
  /** Name of `claudeSession` (`/rename` title, else the AI title), when known (saved). */
  claudeTitle?: string | null;
  /** Earlier sessions of this tab, newest first (saved). */
  claudeHistory: ClaudeRecord[];
  /** Claude Code runs in the tab: between its SessionStart and SessionEnd hook events. */
  claudeActive?: boolean;
  /** Claude Code is mid-turn: between a submitted prompt and the end of its turn. */
  claudeBusy?: boolean;
  /** Claude Code waits for the user (a permission, a question or a subagent's input) and no answer was typed yet. */
  claudeWaiting?: boolean;
  /**
   * Background tasks (subagents, shells) Claude Code still had running when its last turn stopped; undefined for none,
   * `unknown` when the turn was cut before anything counted them.
   */
  claudeBackground?: number | "unknown";
  /** Whether some of those tasks are work of Claude itself (subagents), and not only processes it left running. */
  claudeAgents?: boolean;
  /** Transcript of the running session, used to refresh its name. */
  claudeTranscript?: string | null;
  /** A Claude command the pane types once its shell is ready. */
  startCommand?: StartCommand;
  branch: string | null;
  restored: boolean;
  doc?: string;
  /** Whether the text viewer holds edits not yet written to `doc`. */
  dirty?: boolean;
  /** The 1-based line the viewer scrolls to; a new object on each request. */
  docJump?: { line: number };
  lastExit?: number;
  lastDurationMs?: number;
  /** A shell command (Claude Code included) runs in the tab: between its OSC 133 C and the next prompt. */
  commandRunning?: boolean;
  /** The progress its program reports; null or undefined for none. */
  progress?: Progress | null;
}

/** A past Claude Code session of a tab: its id, its name when known, and when it was last seen (Unix ms). */
export interface ClaudeRecord {
  id: string;
  title: string | null;
  at: number;
}

/**
 * A Claude command for a pane to type: resume a session, start one in a new git worktree, start one with a name, or
 * switch the running Claude to another session (`/resume <id>` typed into Claude, left for the user to send). A new
 * session gets the Claude Code profile of the session `like`.
 */
export type StartCommand =
  | { kind: "resume"; session: string }
  | { kind: "worktree"; name: string; like: string | null }
  | { kind: "named"; name: string; like: string | null }
  | { kind: "switch"; session: string };

/**
 * Kinds of Claude Code hook events the app receives (see `claude-hook.mjs`). A turn ends with one of three: `stop`,
 * `failure` (an API error cut it) or `interrupt` (the user did).
 */
export type ClaudeEventKind = "start" | "prompt" | "stop" | "failure" | "interrupt" | "end" | "notify";

/** A split view: a layout tree of at least two tab ids; `maximized` is the tab shown alone, or null. */
export interface Group {
  layout: Layout;
  maximized: string | null;
}

/** A collapsible group of tabs in the sidebar. */
export interface Section {
  id: string;
  name: string;
  collapsed: boolean;
}

/** Tabs, sections, split groups and selection of the window; a tab belongs to at most one group. */
export interface State {
  tabs: Tab[];
  sections: Section[];
  groups: Group[];
  activeId: string | null;
  renamingId: string | null;
  nextId: number;
  /** Tabs closed since the app started, newest last; `reopen` brings them back one by one. */
  closed?: ClosedTab[];
}

/** A closed tab and the tab that followed it in its section, null for the last one. */
export interface ClosedTab {
  tab: Tab;
  beforeId: string | null;
}

/** Sidebar layout persisted with the workspace. */
export interface SidebarLayout {
  width: number;
  collapsed: boolean;
}

/** A tab as written to `state.json`. */
export interface SavedTab {
  id: string;
  title: string;
  customTitle: boolean;
  color: string;
  profile: string;
  sectionId: string | null;
  cwd: string | null;
  claudeSession: string | null;
  claudeTitle?: string | null;
  claudeHistory?: ClaudeRecord[];
}

/** A split group node as written to `state.json`: a tab leaf or a split of two nodes. */
export type SavedLayout =
  | { tab: string }
  | { dir: "row" | "column"; ratio: number; a: SavedLayout; b: SavedLayout };

/** The version 3 `state.json` document. */
export interface SavedWorkspace {
  version: 3;
  savedAt: number;
  tabs: SavedTab[];
  groups: SavedLayout[];
  sections: Section[];
  activeId: string | null;
  nextId: number;
  sidebar: SidebarLayout;
}

/** A validated workspace read back from `state.json`. */
export interface RestoredWorkspace {
  state: State;
  sidebar: SidebarLayout;
}

/** A shell profile reported by the `profiles` command. */
export type Profile = [id: string, label: string];

/** The eight tab colors offered in the tab menu, in display order. */
export const SWATCHES: ReadonlyArray<{ name: string; hex: string }> = [
  { name: "Blue", hex: "#61AFEF" },
  { name: "Green", hex: "#98C379" },
  { name: "Yellow", hex: "#E5C07B" },
  { name: "Orange", hex: "#D19A66" },
  { name: "Purple", hex: "#C678DD" },
  { name: "Cyan", hex: "#56B6C2" },
  { name: "Red", hex: "#E06C75" },
  { name: "Gray", hex: "#9DA5B4" },
];

/** The color `hex` a tab was given, as the theme in use paints it. */
export function tabPaint(hex: string): string {
  const swatch = SWATCHES.find((other) => other.hex === hex);
  return swatch === undefined ? hex : `var(--tab-${swatch.name.toLowerCase()}, ${hex})`;
}

/** State before any tab is opened. */
export const initialState: State = { tabs: [], sections: [], groups: [], activeId: null, renamingId: null, nextId: 0 };

/** Every state transition the reducer accepts. */
export type Action =
  | { type: "add"; profile: string; title: string; cwd?: string | null }
  | { type: "close"; id: string }
  /** Opens again the tab closed last: its folder, name, color and Claude session, in a new shell. */
  | { type: "reopen" }
  | { type: "activate"; id: string }
  | { type: "renameStart"; id: string }
  | { type: "renameCancel" }
  | { type: "rename"; id: string; title: string }
  | { type: "autoTitle"; id: string; title: string }
  /** Keeps `title` as the name of tab `id`, even when it already is its title, and leaves an open rename box alone. */
  | { type: "fixTitle"; id: string; title: string }
  | { type: "recolor"; id: string; color: string }
  | { type: "fail"; id: string }
  | { type: "unread"; id: string }
  /** A Claude Code hook event from tab `id`; At a `stop`, `background` counts the tasks still running and `agents` those of them that are work of Claude. */
  | { type: "claudeEvent"; id: string; kind: ClaudeEventKind; session: string | null; background: number; agents: number; transcript: string | null; at: number }
  /** The shell prompt is back in tab `id`, so no Claude session runs there any more. */
  | { type: "shellPrompt"; id: string }
  | { type: "claudeSettled"; id: string }
  /** The user answered what Claude asked in tab `id`, so Claude goes on with its turn. */
  | { type: "claudeAnswered"; id: string }
  | { type: "claudeTitle"; id: string; session: string; title: string | null }
  /** Hides the resume offer of tab `id`, keeping its session in the tab's history. */
  | { type: "claudeDismiss"; id: string; at: number }
  /** Of the session ids in `checked`, only those in `alive` still have a transcript. */
  | { type: "claudePrune"; checked: string[]; alive: string[] }
  | { type: "claudeRun"; id: string; command: StartCommand | null }
  /** Opens a tab of `profile` in `cwd` that types `command` once its shell is ready. */
  | { type: "addClaude"; profile: string; title: string; cwd: string | null; command: StartCommand }
  /**
   * Opens a tab of `profile` in `cwd` and section `sectionId` without showing it; it types `command`, if any, once its
   * shell is ready. A tab with a command keeps `title` as its name, since a new session has no name to read yet.
   */
  | { type: "addBackground"; profile: string; title: string; cwd: string; sectionId: string | null; command?: StartCommand }
  | { type: "move"; id: string; beforeId: string | null; sectionId: string | null }
  | { type: "moveBy"; id: string; delta: -1 | 1 }
  | { type: "sectionAdd"; name?: string }
  | { type: "sectionRename"; id: string; name: string }
  | { type: "sectionToggle"; id: string }
  | { type: "sectionDelete"; id: string }
  | { type: "sectionMove"; id: string; beforeId: string | null }
  | { type: "restore"; state: State }
  | { type: "cwd"; id: string; cwd: string }
  | { type: "branch"; id: string; branch: string | null }
  | { type: "command"; id: string; exit: number; durationMs: number }
  | { type: "commandStart"; id: string }
  | { type: "progress"; id: string; progress: Progress | null }
  | { type: "split"; id: string; dir: "row" | "column" }
  /** Opens a new shell tab like tab `id` (folder, profile, section) right below it. */
  | { type: "duplicate"; id: string }
  | { type: "dock"; id: string; targetId: string; side: "left" | "right" | "top" | "bottom" }
  | { type: "undock"; id: string }
  | { type: "ratio"; id: string; path: string; ratio: number }
  /** Gives every pane of the split view of tab `id` the same room. */
  | { type: "equalize"; id: string }
  | { type: "maximize"; id: string }
  | { type: "openDoc"; sourceId: string; path: string; line?: number }
  /** Marks the viewer tab `id` as holding unsaved edits or not. */
  | { type: "docDirty"; id: string; dirty: boolean };

const TITLE_PREFIX = "TM|";
const MAX_CWD_LENGTH = 4096;
const SIDEBAR_MIN_WIDTH = 180;
const SIDEBAR_MAX_WIDTH = 480;
const MAX_CLAUDE_HISTORY = 5;
const MAX_CLOSED_TABS = 10;
const MAX_CLAUDE_TITLE = 120;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAVED_ID_PATTERN = /^\d+$/;
const MAX_LAYOUT_DEPTH = 16;
const TRAILING_BLANK_PATTERN = /(?:\r?\n|[ \t]|\x1b\[[\d;]*[ABCDm])$/;
/** More than the longest style xterm writes. */
const TRAILING_BLANK_MAX = 128;

function updateTab(state: State, id: string, patch: Partial<Tab>): State {
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)) };
}

function patchTab(state: State, id: string, patch: Partial<Tab>): State {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (tab === undefined || (Object.keys(patch) as (keyof Tab)[]).every((key) => tab[key] === patch[key])) {
    return state;
  }
  return updateTab(state, id, patch);
}

/** Returns the split group whose layout holds `tabId`, or undefined when that tab is not in a split view. */
export function groupOf(state: State, tabId: string | null): Group | undefined {
  return tabId === null ? undefined : state.groups.find((group) => leaves(group.layout).includes(tabId));
}

/** Most panes one split view may hold. */
export const MAX_GROUP_PANES = 4;

/** Returns whether the split view of `tabId` (or `tabId` alone) can take one more pane. */
export function canGrow(state: State, tabId: string | null): boolean {
  const group = groupOf(state, tabId);
  return group === undefined || leaves(group.layout).length < MAX_GROUP_PANES;
}

/** Returns whether a split of `tabId` is allowed: both the active tab's split view and that of `tabId` can take one more pane. */
export function canSplit(state: State, tabId: string | null): boolean {
  return canGrow(state, state.activeId) && canGrow(state, tabId);
}

function replaceGroup(state: State, previous: Group, next: Group): State {
  return { ...state, groups: state.groups.map((group) => (group === previous ? next : group)) };
}

function writeGroup(state: State, previous: Group | undefined, layout: Layout): State {
  const next: Group = { layout: balance(layout), maximized: null };
  return previous === undefined ? { ...state, groups: [...state.groups, next] } : replaceGroup(state, previous, next);
}

function activateTab(current: State, id: string): State {
  if (!current.tabs.some((tab) => tab.id === id)) {
    return current;
  }
  const group = groupOf(current, id);
  const state =
    group !== undefined && group.maximized !== null && group.maximized !== id
      ? replaceGroup(current, group, { ...group, maximized: null })
      : current;
  const members = new Set(group === undefined ? [id] : leaves(group.layout));
  const flagged = (tab: Tab) => (tab.unread || tab.attention === true) && members.has(tab.id);
  if (state.activeId === id && !state.tabs.some(flagged)) {
    return state;
  }
  const tabs = state.tabs.map((tab) => (flagged(tab) ? { ...tab, unread: false, attention: false } : tab));
  return { ...state, tabs, activeId: id };
}

function insertCopy(state: State, index: number): State {
  const source = state.tabs[index];
  const tab: Tab = {
    id: String(state.nextId),
    title: source.title,
    color: SWATCHES[state.nextId % SWATCHES.length].hex,
    profile: source.profile,
    sectionId: source.sectionId,
    status: "running",
    unread: false,
    customTitle: false,
    cwd: source.cwd,
    claudeSession: null,
    claudeHistory: [],
    branch: null,
    restored: false,
  };
  const tabs = [...state.tabs.slice(0, index + 1), tab, ...state.tabs.slice(index + 1)];
  return { ...state, tabs, activeId: tab.id, nextId: state.nextId + 1 };
}

function splitTab(state: State, id: string, dir: "row" | "column"): State {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0 || !canSplit(state, id)) {
    return state;
  }
  const group = groupOf(state, id);
  const layout = splitLeaf(group?.layout ?? { kind: "pane", id }, id, dir, String(state.nextId), false);
  return writeGroup(insertCopy(state, index), group, layout);
}

function duplicateTab(state: State, id: string): State {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0 || state.tabs[index].doc !== undefined) {
    return state;
  }
  const copy = insertCopy(state, index);
  const sectionId = state.tabs[index].sectionId;
  if (sectionId === null) {
    return copy;
  }
  const sections = copy.sections.map((section) => (section.id === sectionId ? { ...section, collapsed: false } : section));
  return { ...copy, sections };
}

function undock(state: State, id: string): State {
  const group = groupOf(state, id);
  if (group === undefined) {
    return state;
  }
  const layout = removeLeaf(group.layout, id);
  const base =
    layout === null || layout.kind === "pane"
      ? { ...state, groups: state.groups.filter((candidate) => candidate !== group) }
      : replaceGroup(state, group, { ...group, layout: balance(layout), maximized: group.maximized === id ? null : group.maximized });
  return state.activeId === id && layout !== null ? activateTab(base, leaves(layout)[0]) : base;
}

function dockTab(state: State, id: string, targetId: string, side: "left" | "right" | "top" | "bottom"): State {
  const known = (tabId: string) => state.tabs.some((tab) => tab.id === tabId);
  if (id === targetId || !known(id) || !known(targetId)) {
    return state;
  }
  const base = undock(state, id);
  if (!canGrow(base, targetId)) {
    return state;
  }
  const group = groupOf(base, targetId);
  const dir = side === "left" || side === "right" ? "row" : "column";
  const layout = splitLeaf(group?.layout ?? { kind: "pane", id: targetId }, targetId, dir, id, side === "left" || side === "top");
  return activateTab(writeGroup(base, group, layout), id);
}

function resizeSplit(state: State, id: string, path: string, ratio: number): State {
  const group = groupOf(state, id);
  if (group === undefined) {
    return state;
  }
  const layout = setRatio(group.layout, path, ratio);
  return layout === group.layout ? state : replaceGroup(state, group, { ...group, layout });
}

function toggleMaximize(state: State, id: string): State {
  const group = groupOf(state, id);
  if (group === undefined) {
    return state;
  }
  const next = replaceGroup(state, group, { ...group, maximized: group.maximized === id && state.activeId === id ? null : id });
  return activateTab(next, id);
}

/** Whether two absolute paths are of the same file; only Windows takes capitals and small letters as the same. */
function sameFile(a: string, b: string): boolean {
  return a === b || (!a.startsWith("/") && a.toLowerCase() === b.toLowerCase());
}

function openDoc(state: State, sourceId: string, path: string, line?: number): State {
  const index = state.tabs.findIndex((tab) => tab.id === sourceId);
  if (index < 0) {
    return state;
  }
  const shown = state.tabs.find((tab) => tab.doc !== undefined && sameFile(tab.doc, path));
  if (shown !== undefined) {
    return activateTab(line === undefined ? state : updateTab(state, shown.id, { docJump: { line } }), shown.id);
  }
  const docJump = line === undefined ? undefined : { line };
  const title = path.split(/[\\/]/).at(-1) ?? path;
  const group = groupOf(state, sourceId);
  const viewer = group === undefined ? undefined : state.tabs.find((tab) => tab.doc !== undefined && leaves(group.layout).includes(tab.id));
  if (viewer !== undefined && viewer.dirty !== true) {
    return activateTab(updateTab(state, viewer.id, { doc: path, title, docJump, dirty: false }), viewer.id);
  }
  const source = state.tabs[index];
  const id = String(state.nextId);
  const tab: Tab = {
    id,
    title,
    color: source.color,
    profile: source.profile,
    sectionId: source.sectionId,
    status: "running",
    unread: false,
    customTitle: false,
    cwd: null,
    claudeSession: null,
    claudeHistory: [],
    branch: null,
    restored: false,
    doc: path,
    docJump,
  };
  const tabs = [...state.tabs.slice(0, index + 1), tab, ...state.tabs.slice(index + 1)];
  const next = { ...state, tabs, nextId: state.nextId + 1 };
  return canGrow(state, sourceId) ? dockTab(next, id, sourceId, "right") : activateTab(next, id);
}

function restoreTab(tab: Tab): Tab {
  return {
    ...tab,
    restored: true,
    status: "running",
    unread: false,
    attention: false,
    claudeActive: false,
    claudeBusy: false,
    claudeWaiting: false,
    claudeBackground: undefined,
    claudeTranscript: null,
    startCommand: undefined,
    progress: null,
  };
}

/** `history` with `record` first, any older copy of the same session dropped, at most five entries. */
export function rememberSession(history: ClaudeRecord[], record: ClaudeRecord): ClaudeRecord[] {
  return [record, ...history.filter((entry) => entry.id !== record.id)].slice(0, MAX_CLAUDE_HISTORY);
}

/**
 * Makes `session` the tab's current Claude session. A different previous session moves to the history,
 * so starting a new session never loses the one that was offered for resume.
 */
function adoptSession(tab: Tab, session: string, at: number): Partial<Tab> {
  if (tab.claudeSession === session) {
    return {};
  }
  const history =
    tab.claudeSession === null
      ? tab.claudeHistory
      : rememberSession(tab.claudeHistory, { id: tab.claudeSession, title: tab.claudeTitle ?? null, at });
  return { claudeSession: session, claudeTitle: null, claudeHistory: history.filter((entry) => entry.id !== session) };
}

/**
 * Whether an event of `session` belongs to another session than the one running in `tab`. While a session runs, events
 * of any other session are helpers (a `claude` launched from inside it inherits TM_TAB) or the late `end` of a replaced
 * session; neither may take the tab over.
 */
export function isForeignSession(tab: Tab, session: string | null): boolean {
  return tab.claudeActive === true && session !== null && tab.claudeSession !== null && session !== tab.claudeSession;
}

/**
 * Applies a Claude Code hook event to tab `id`. A prompt marks Claude busy until its turn or the session ends, and
 * takes back the blink of the turn before: a turn can also start by itself, when a background task or another session
 * reports. The tab blinks (when not active) only when Claude waits for the user (`notify`) or its turn really ended
 * (see `settleClaude`).
 */
function claudeEvent(state: State, action: Extract<Action, { type: "claudeEvent" }>): State {
  const tab = state.tabs.find((candidate) => candidate.id === action.id);
  if (tab === undefined) {
    return state;
  }
  if (isForeignSession(tab, action.session)) {
    return state;
  }
  const adopted = action.session === null ? {} : adoptSession(tab, action.session, action.at);
  const transcript = action.transcript ?? tab.claudeTranscript ?? null;
  const background = action.id !== state.activeId;
  switch (action.kind) {
    case "start":
      return updateTab(state, tab.id, {
        ...adopted,
        claudeActive: true,
        claudeWaiting: false,
        claudeBackground: undefined,
        claudeTranscript: transcript,
      });
    case "prompt":
      return updateTab(state, tab.id, {
        ...adopted,
        claudeActive: true,
        claudeBusy: true,
        claudeWaiting: false,
        claudeTranscript: transcript,
        attention: false,
      });
    case "stop":
    case "failure":
    case "interrupt": {
      const left = action.background > 0 ? action.background : undefined;
      return updateTab(state, tab.id, {
        ...adopted,
        claudeActive: true,
        claudeBusy: false,
        claudeWaiting: false,
        // Only a stop counts the tasks that are left, those of its own turn included.
        claudeBackground: action.kind === "stop" ? left : (tab.claudeBackground ?? "unknown"),
        claudeAgents: action.kind === "stop" ? action.agents > 0 : tab.claudeAgents,
        claudeTranscript: transcript,
      });
    }
    case "notify":
      return updateTab(state, tab.id, {
        ...adopted,
        claudeActive: true,
        claudeWaiting: true,
        claudeTranscript: transcript,
        attention: tab.attention === true || background,
      });
    case "end":
      return updateTab(state, tab.id, {
        ...adopted,
        claudeActive: false,
        claudeBusy: false,
        claudeWaiting: false,
        claudeBackground: undefined,
      });
  }
}

/**
 * Claude Code finished for real in tab `id`: its turn stopped with no subagent running and the terminal went quiet.
 * A `stop` alone never blinks the tab, since another Stop hook can block it and Claude then keeps working.
 */
function settleClaude(state: State, id: string): State {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (tab === undefined || id === state.activeId || tab.attention === true) {
    return state;
  }
  return updateTab(state, id, { attention: true });
}

function dismissClaude(state: State, id: string, at: number): State {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (tab === undefined || tab.claudeSession === null) {
    return state;
  }
  const record = { id: tab.claudeSession, title: tab.claudeTitle ?? null, at };
  return updateTab(state, id, { claudeSession: null, claudeTitle: null, claudeHistory: rememberSession(tab.claudeHistory, record) });
}

/**
 * Forgets the sessions of `checked` that are not in `alive` (no transcript: Claude exited before the first prompt, or
 * cleaned it up), so `claude -r` is never offered for them. A dead current session of a tab where Claude is not running
 * gives way to the newest live one of its history. A running session is kept: its transcript may not exist yet.
 */
function pruneClaude(state: State, checked: string[], alive: string[]): State {
  const isDead = (id: string): boolean => checked.includes(id) && !alive.includes(id);
  let next = state;
  for (const tab of state.tabs) {
    const history = tab.claudeHistory.filter((entry) => !isDead(entry.id));
    const replace = tab.claudeActive !== true && tab.claudeSession !== null && isDead(tab.claudeSession);
    if (!replace && history.length === tab.claudeHistory.length) {
      continue;
    }
    const [promoted, ...rest] = replace ? history : [];
    next = replace
      ? updateTab(next, tab.id, { claudeSession: promoted?.id ?? null, claudeTitle: promoted?.title ?? null, claudeHistory: rest })
      : updateTab(next, tab.id, { claudeHistory: history });
  }
  return next;
}

/** Whether closing tab `tab` would interrupt Claude Code: it is mid-turn or waiting for the user. */
export function claudeWorking(tab: Tab): boolean {
  return tab.claudeBusy === true || tab.claudeWaiting === true;
}

/** Enter, the number of an option, Esc, and Shift+Tab, which approves a plan. */
const ANSWER_KEY = /^(?:[\r1-9]|\x1b|\x1b\[Z)$/;

/** Whether `data`, as the terminal sends a key, is one that answers a prompt of Claude Code. */
export function isAnswerKey(data: string): boolean {
  return ANSWER_KEY.test(data);
}

/** Whether Claude Code is known to have work going on in `tab`: a turn, or subagents its last turn left running. */
export function hasClaudeWork(tab: Tab): boolean {
  return tab.claudeBusy === true || (typeof tab.claudeBackground === "number" && tab.claudeAgents === true);
}

/** Whether the shell of `tab` never tells when a command starts: always in cmd, and in WSL unless its shell is bash. */
export function hidesCommands(tab: Tab): boolean {
  return tab.profile === "cmd" || (tab.profile.startsWith("wsl:") && tab.commandRunning === undefined);
}

/** What the sidebar shows about a tab: `kind` is the CSS class of its dot or badge, `title` says it in words. */
export interface TabSignal {
  kind: "failed" | "waiting" | "done" | "unread" | "working" | "running" | "idle";
  title: string;
}

/**
 * The one sign of `tab`, the most urgent first: a failure, something for the user (Claude asks or finished), Claude at
 * work, new output, something open with nothing new, nothing running. What waits for the user goes before the work of
 * Claude, so a tab that needs an answer never looks busy.
 */
export function tabSignal(tab: Tab): TabSignal {
  if (tab.status === "failed") return { kind: "failed", title: "Process exited with error" };
  if (tab.lastExit !== undefined && tab.lastExit !== 0) {
    return { kind: "failed", title: `Last command failed (exit ${tab.lastExit})` };
  }
  if (tab.claudeWaiting === true) return { kind: "waiting", title: "Claude is waiting for your answer" };
  if (tab.attention === true) return { kind: "done", title: "Claude finished" };
  if (hasClaudeWork(tab)) {
    return { kind: "working", title: tab.claudeBusy === true ? "Claude is working" : "Subagents of Claude are working" };
  }
  if (tab.unread) return { kind: "unread", title: "New output" };
  if (tab.claudeActive === true) {
    const left = typeof tab.claudeBackground === "number";
    return { kind: "running", title: left ? "Claude finished; a process it started still runs" : "Claude is open" };
  }
  if (tab.commandRunning === true) return { kind: "running", title: "Command running" };
  return { kind: "idle", title: tab.doc === undefined && hidesCommands(tab) ? "No command reported" : "Idle" };
}

const URGENCY: readonly TabSignal["kind"][] = ["waiting", "done", "failed", "working", "unread", "running", "idle"];

/** The sign a collapsed section shows for the tabs it hides: the most urgent of theirs; null when none says anything. */
export function sectionSignal(tabs: readonly Tab[]): TabSignal | null {
  const signals = tabs.map(tabSignal).filter((signal) => signal.kind !== "idle");
  return signals.sort((a, b) => URGENCY.indexOf(a.kind) - URGENCY.indexOf(b.kind)).at(0) ?? null;
}

/** The label a tab shows: the Claude session name while Claude runs in it (unless the user renamed the tab), else its title. */
export function displayTitle(tab: Tab): string {
  return tab.claudeActive === true && !tab.customTitle && tab.claudeTitle ? tab.claudeTitle : tab.title;
}

function newShellTab(fields: Pick<Tab, "id" | "title" | "color" | "profile" | "sectionId"> & Partial<Tab>): Tab {
  return {
    status: "running",
    unread: false,
    customTitle: false,
    cwd: null,
    claudeSession: null,
    claudeHistory: [],
    branch: null,
    restored: false,
    ...fields,
  };
}

/** The folder a new tab of `profile` starts in when it follows the active one; null for a viewer or another shell. */
export function activeFolder(state: State, profile: string): string | null {
  const active = state.tabs.find((tab) => tab.id === state.activeId);
  return active?.doc === undefined && active?.profile === profile ? active.cwd : null;
}

function addBackgroundTab(state: State, action: Extract<Action, { type: "addBackground" }>): State {
  const { profile, title, cwd, sectionId, command } = action;
  const tab = newShellTab({
    id: String(state.nextId),
    title,
    color: SWATCHES[state.nextId % SWATCHES.length].hex,
    profile,
    sectionId,
    cwd,
    customTitle: command !== undefined,
    startCommand: command,
  });
  return { ...state, tabs: [...state.tabs, tab], nextId: state.nextId + 1 };
}

function addTab(state: State, profile: string, title: string, cwd: string | null = null): State {
  const color = SWATCHES[state.nextId % SWATCHES.length].hex;
  const activeTab = state.tabs.find((tab) => tab.id === state.activeId);
  const existingId = activeTab?.sectionId ?? state.sections.find((section) => section.name === "Default")?.id;
  const base = existingId === undefined ? addSection(state, "Default") : state;
  const sectionId = existingId ?? base.sections.at(-1)?.id ?? null;
  const id = String(base.nextId);
  const tab = newShellTab({ id, title, color, profile, sectionId, cwd });
  const sections = base.sections.map((section) => (section.id === sectionId ? { ...section, collapsed: false } : section));
  return { ...base, sections, tabs: [...base.tabs, tab], activeId: id, nextId: base.nextId + 1 };
}

function closeTab(current: State, id: string): State {
  const index = current.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) {
    return current;
  }
  const tab = current.tabs[index];
  const beforeId = current.tabs.slice(index + 1).find((other) => other.sectionId === tab.sectionId)?.id ?? null;
  const state = { ...current, closed: [...(current.closed ?? []), { tab, beforeId }].slice(-MAX_CLOSED_TABS) };
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  const renamingId = state.renamingId === id ? null : state.renamingId;
  if (state.activeId !== id) {
    return { ...state, tabs, renamingId };
  }
  const next = index < tabs.length ? tabs[index] : tabs.at(index - 1);
  const closed = { ...state, tabs, renamingId, activeId: null };
  return next === undefined ? closed : activateTab(closed, next.id);
}

function reopenTab(state: State): State {
  const last = state.closed?.at(-1);
  if (last === undefined) {
    return state;
  }
  const id = String(state.nextId);
  const sectionId = state.sections.some((section) => section.id === last.tab.sectionId) ? last.tab.sectionId : null;
  // Not `restored`: the scrollback of a closed tab is gone. Its unsaved edits were discarded or saved on close.
  const tab: Tab = { ...restoreTab(last.tab), id, sectionId, restored: false, dirty: false, lastExit: undefined, lastDurationMs: undefined, commandRunning: undefined };
  const sections = state.sections.map((section) => (section.id === sectionId ? { ...section, collapsed: false } : section));
  const added = { ...state, sections, tabs: [...state.tabs, tab], nextId: state.nextId + 1, closed: state.closed?.slice(0, -1) };
  return activateTab(moveTab(added, id, last.beforeId, sectionId), id);
}

function renameTab(state: State, id: string, title: string): State {
  const trimmed = title.trim();
  const current = state.tabs.find((tab) => tab.id === id);
  const unchanged = trimmed === "" || trimmed === current?.title;
  const renamed = unchanged ? state : updateTab(state, id, { title: trimmed, customTitle: true });
  return { ...renamed, renamingId: null };
}

function autoTitle(state: State, id: string, title: string): State {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (tab === undefined || tab.customTitle || tab.title === title) {
    return state;
  }
  return updateTab(state, id, { title });
}

function isSafeCwd(cwd: string): boolean {
  return cwd !== "" && cwd.length <= MAX_CWD_LENGTH && ![...cwd].some((char) => char < " " || char === "\u007f");
}

/**
 * Returns the raw cwd of a `TM|<cwd>|<branch>` terminal title. Returns null for any other title,
 * an empty cwd, a cwd holding control characters, or one longer than 4096 characters.
 */
export function titleCwd(raw: string): string | null {
  if (!raw.startsWith(TITLE_PREFIX)) {
    return null;
  }
  const rest = raw.slice(TITLE_PREFIX.length);
  // A folder may have a bar in its name; the shell takes them out of the branch.
  const separator = rest.lastIndexOf("|");
  const cwd = separator < 0 ? rest : rest.slice(0, separator);
  return isSafeCwd(cwd) ? cwd : null;
}

/**
 * Returns the branch of a `TM|<cwd>|<branch>` terminal title. Returns null when `titleCwd` rejects
 * the title or the branch is empty or absent.
 */
export function titleBranch(raw: string): string | null {
  const cwd = titleCwd(raw);
  if (cwd === null) {
    return null;
  }
  const branch = raw.slice(TITLE_PREFIX.length + cwd.length + 1);
  return branch === "" ? null : branch;
}

/**
 * Turns a `TM|<cwd>|<branch>` terminal title into a tab label: the branch when present,
 * otherwise the last cwd segment. Returns null whenever `titleCwd` rejects the title.
 */
export function dynamicTitle(raw: string): string | null {
  const cwd = titleCwd(raw);
  if (cwd === null) {
    return null;
  }
  const branch = titleBranch(raw);
  if (branch !== null) {
    return branch;
  }
  const segment = cwd.split(/[\\/]/).filter((part) => part !== "").at(-1);
  return segment === undefined || segment.endsWith(":") ? cwd : segment;
}

/**
 * Drops the empty viewport rows and the trailing cursor moves and styles a serialized scrollback ends with,
 * so each restore does not stack another screen of blank lines.
 */
export function trimScrollback(text: string): string {
  let end = text.length;
  // One at a time from the end: a pattern for all of them at once tries again from each blank of a picture made of them.
  for (;;) {
    const blank = TRAILING_BLANK_PATTERN.exec(text.slice(Math.max(0, end - TRAILING_BLANK_MAX), end));
    if (blank === null) return text.slice(0, end);
    end -= blank[0].length;
  }
}

/** Formats a duration: `350ms`, `4.2s`, `1m 40s` or `2h 5m`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function moveTab(state: State, id: string, beforeId: string | null, sectionId: string | null): State {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (tab === undefined || id === beforeId) {
    return state;
  }
  const rest = state.tabs.filter((candidate) => candidate.id !== id);
  const moved = { ...tab, sectionId };
  const index = beforeId === null ? -1 : rest.findIndex((candidate) => candidate.id === beforeId);
  const tabs = index < 0 ? [...rest, moved] : [...rest.slice(0, index), moved, ...rest.slice(index)];
  return { ...state, tabs };
}

function moveTabBy(state: State, id: string, delta: -1 | 1): State {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) {
    return state;
  }
  const sectionId = state.tabs[index].sectionId;
  const candidates = delta < 0 ? state.tabs.slice(0, index).reverse() : state.tabs.slice(index + 1);
  const neighbor = candidates.find((tab) => tab.sectionId === sectionId);
  if (neighbor === undefined) {
    return state;
  }
  const other = state.tabs.indexOf(neighbor);
  const tabs = [...state.tabs];
  tabs[other] = state.tabs[index];
  tabs[index] = neighbor;
  return { ...state, tabs };
}

function addSection(state: State, name = `Section ${state.sections.length + 1}`): State {
  const section: Section = { id: String(state.nextId), name, collapsed: false };
  return { ...state, sections: [...state.sections, section], nextId: state.nextId + 1 };
}

function updateSection(state: State, id: string, patch: (section: Section) => Partial<Section>): State {
  return {
    ...state,
    sections: state.sections.map((section) => (section.id === id ? { ...section, ...patch(section) } : section)),
  };
}

function moveSection(state: State, id: string, beforeId: string | null): State {
  const section = state.sections.find((candidate) => candidate.id === id);
  if (section === undefined || id === beforeId) {
    return state;
  }
  const rest = state.sections.filter((candidate) => candidate.id !== id);
  const index = beforeId === null ? -1 : rest.findIndex((candidate) => candidate.id === beforeId);
  const sections = index < 0 ? [...rest, section] : [...rest.slice(0, index), section, ...rest.slice(index)];
  return { ...state, sections };
}

/** Deletes section `id`; tabs still in it move to the unsectioned list at the top of the sidebar. */
function deleteSection(state: State, id: string): State {
  return {
    ...state,
    sections: state.sections.filter((section) => section.id !== id),
    tabs: state.tabs.map((tab) => (tab.sectionId === id ? { ...tab, sectionId: null } : tab)),
  };
}

/** Pure transition function for the tab and section state. */
export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "add":
      return addTab(state, action.profile, action.title, action.cwd ?? null);
    case "close":
      return closeTab(undock(state, action.id), action.id);
    case "reopen":
      return reopenTab(state);
    case "activate":
      return activateTab(state, action.id);
    case "renameStart":
      return { ...state, renamingId: action.id };
    case "renameCancel":
      return { ...state, renamingId: null };
    case "rename":
      return renameTab(state, action.id, action.title);
    case "autoTitle":
      return autoTitle(state, action.id, action.title);
    case "fixTitle":
      return patchTab(state, action.id, { title: action.title, customTitle: true });
    case "recolor":
      return updateTab(state, action.id, { color: action.color });
    case "fail":
      return updateTab(state, action.id, { status: "failed" });
    case "unread":
      return action.id === state.activeId ? state : updateTab(state, action.id, { unread: true });
    case "claudeEvent":
      return claudeEvent(state, action);
    case "shellPrompt":
      return patchTab(state, action.id, {
        claudeActive: false,
        claudeBusy: false,
        claudeWaiting: false,
        claudeBackground: undefined,
        commandRunning: false,
      });
    case "claudeSettled":
      return settleClaude(state, action.id);
    case "claudeAnswered":
      return patchTab(state, action.id, { claudeWaiting: false, claudeBusy: true });
    case "claudeTitle":
      return state.tabs.some((tab) => tab.id === action.id && tab.claudeSession === action.session)
        ? patchTab(state, action.id, { claudeTitle: action.title })
        : state;
    case "claudeDismiss":
      return dismissClaude(state, action.id, action.at);
    case "claudePrune":
      return pruneClaude(state, action.checked, action.alive);
    case "claudeRun":
      return updateTab(state, action.id, { startCommand: action.command ?? undefined });
    case "addClaude": {
      const added = addTab(state, action.profile, action.title);
      const id = added.activeId;
      return id === null ? added : updateTab(added, id, { cwd: action.cwd, startCommand: action.command });
    }
    case "addBackground":
      return addBackgroundTab(state, action);
    case "move":
      return moveTab(state, action.id, action.beforeId, action.sectionId);
    case "moveBy":
      return moveTabBy(state, action.id, action.delta);
    case "sectionAdd":
      return addSection(state, action.name);
    case "sectionRename":
      return updateSection(state, action.id, (section) => ({ name: action.name.trim() || section.name }));
    case "sectionToggle":
      return updateSection(state, action.id, (section) => ({ collapsed: !section.collapsed }));
    case "sectionDelete":
      return deleteSection(state, action.id);
    case "sectionMove":
      return moveSection(state, action.id, action.beforeId);
    case "restore":
      return { ...action.state, renamingId: null, tabs: action.state.tabs.map(restoreTab) };
    case "cwd":
      return patchTab(state, action.id, { cwd: action.cwd });
    case "branch":
      return patchTab(state, action.id, { branch: action.branch });
    case "command":
      return patchTab(state, action.id, { lastExit: action.exit, lastDurationMs: action.durationMs, commandRunning: false });
    case "commandStart":
      // A command that is still running has no result yet; the previous exit code must not keep the dot red.
      return patchTab(state, action.id, { lastExit: undefined, lastDurationMs: undefined, commandRunning: true });
    case "progress":
      return patchTab(state, action.id, { progress: action.progress });
    case "split":
      return splitTab(state, action.id, action.dir);
    case "duplicate":
      return duplicateTab(state, action.id);
    case "dock":
      return dockTab(state, action.id, action.targetId, action.side);
    case "undock":
      return undock(state, action.id);
    case "ratio":
      return resizeSplit(state, action.id, action.path, action.ratio);
    case "equalize": {
      const group = groupOf(state, action.id);
      return group === undefined ? state : replaceGroup(state, group, { ...group, layout: balance(group.layout) });
    }
    case "maximize":
      return toggleMaximize(state, action.id);
    case "openDoc":
      return openDoc(state, action.sourceId, action.path, action.line);
    case "docDirty":
      return state.tabs.some((tab) => tab.id === action.id && (tab.dirty ?? false) !== action.dirty)
        ? updateTab(state, action.id, { dirty: action.dirty })
        : state;
  }
}

function toSavedLayout(layout: Layout): SavedLayout {
  if (layout.kind === "pane") {
    return { tab: layout.id };
  }
  return { dir: layout.dir, ratio: layout.ratio, a: toSavedLayout(layout.a), b: toSavedLayout(layout.b) };
}

function withoutViewers(layout: Layout, viewerIds: string[]): Layout | null {
  return viewerIds.reduce<Layout | null>((rest, id) => (rest === null ? null : removeLeaf(rest, id)), layout);
}

function savedActiveId(state: State, savedTabs: Tab[], viewerIds: string[]): string | null {
  const active = state.tabs.find((tab) => tab.id === state.activeId);
  if (active?.doc === undefined) {
    return state.activeId;
  }
  const fallback = savedTabs.at(0)?.id ?? null;
  const group = groupOf(state, active.id);
  if (group === undefined) {
    return fallback;
  }
  const rest = withoutViewers(group.layout, viewerIds);
  return rest !== null ? leaves(rest)[0] : fallback;
}

/**
 * Converts the workspace into the plain JSON-ready `state.json` document; the caller supplies `savedAt`.
 * Markdown viewer tabs are left out, together with their panes in split groups.
 */
export function toSaved(state: State, sidebar: SidebarLayout, savedAt: number): SavedWorkspace {
  const viewerIds = state.tabs.filter((tab) => tab.doc !== undefined).map((tab) => tab.id);
  const savedTabs = state.tabs.filter((tab) => tab.doc === undefined);
  const layouts = state.groups.flatMap((group) => {
    const layout = withoutViewers(group.layout, viewerIds);
    return layout === null || layout.kind === "pane" ? [] : [layout];
  });
  return {
    version: 3,
    savedAt,
    tabs: savedTabs.map(({ id, title, customTitle, color, profile, sectionId, cwd, claudeSession, claudeTitle, claudeHistory }) => ({
      id,
      title,
      customTitle,
      color,
      profile,
      sectionId,
      cwd,
      claudeSession,
      claudeTitle: claudeTitle ?? null,
      claudeHistory,
    })),
    groups: layouts.map(toSavedLayout),
    sections: state.sections.map(({ id, name, collapsed }) => ({ id, name, collapsed })),
    activeId: savedActiveId(state, savedTabs, viewerIds),
    nextId: state.nextId,
    sidebar: { width: sidebar.width, collapsed: sidebar.collapsed },
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSavedId(value: unknown, nextId: number): value is string {
  return typeof value === "string" && SAVED_ID_PATTERN.test(value) && Number(value) < nextId;
}

function isNullOr(value: unknown, accept: (text: string) => boolean): value is string | null {
  return value === null || (typeof value === "string" && accept(value));
}

function parseList<T extends { id: string }>(value: unknown, parse: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: T[] = [];
  for (const item of value) {
    const parsed = parse(item);
    if (parsed === null) {
      return null;
    }
    items.push(parsed);
  }
  return new Set(items.map((item) => item.id)).size === items.length ? items : null;
}

function parseSection(value: unknown, nextId: number): Section | null {
  if (!isRecord(value)) {
    return null;
  }
  const { id, name, collapsed } = value;
  if (!isSavedId(id, nextId) || typeof name !== "string" || typeof collapsed !== "boolean") {
    return null;
  }
  return { id, name, collapsed };
}

function parseSplit(value: Record<string, unknown>, parseChild: (child: unknown) => Layout | null): Layout | null {
  const { dir, ratio } = value;
  if ((dir !== "row" && dir !== "column") || typeof ratio !== "number" || !(ratio >= MIN_RATIO && ratio <= MAX_RATIO)) {
    return null;
  }
  const a = parseChild(value.a);
  const b = a === null ? null : parseChild(value.b);
  return a === null || b === null ? null : { kind: "split", dir, ratio, a, b };
}

function parseV2Layout(value: unknown, nextId: number, leafs: Map<string, Record<string, unknown>>, depth: number): Layout | null {
  if (!isRecord(value) || depth > MAX_LAYOUT_DEPTH) {
    return null;
  }
  if ("pane" in value) {
    const { pane } = value;
    if (!isSavedId(pane, nextId) || leafs.has(pane)) {
      return null;
    }
    leafs.set(pane, value);
    return { kind: "pane", id: pane };
  }
  return parseSplit(value, (child) => parseV2Layout(child, nextId, leafs, depth + 1));
}

function parseGroupLayout(value: unknown, tabIds: ReadonlySet<string>, grouped: Set<string>, depth: number): Layout | null {
  if (!isRecord(value) || depth > MAX_LAYOUT_DEPTH) {
    return null;
  }
  if ("tab" in value) {
    const { tab } = value;
    if (typeof tab !== "string" || !tabIds.has(tab) || grouped.has(tab)) {
      return null;
    }
    grouped.add(tab);
    return { kind: "pane", id: tab };
  }
  return parseSplit(value, (child) => parseGroupLayout(child, tabIds, grouped, depth + 1));
}

function capGroup(group: Group): Group {
  let layout: Layout = group.layout;
  for (const id of leaves(layout).slice(MAX_GROUP_PANES)) {
    layout = removeLeaf(layout, id) ?? layout;
  }
  return layout === group.layout ? group : { ...group, layout };
}

function parseGroups(value: unknown, tabIds: ReadonlySet<string>): Group[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const grouped = new Set<string>();
  const groups: Group[] = [];
  for (const item of value) {
    const layout = parseGroupLayout(item, tabIds, grouped, 1);
    if (layout === null || layout.kind === "pane") {
      return null;
    }
    groups.push({ layout, maximized: null });
  }
  return groups;
}

function isClaudeTitle(text: string): boolean {
  return text.length <= MAX_CLAUDE_TITLE && ![...text].some((char) => char < " " || char === "\u007f");
}

/** The saved Claude history of a tab; anything malformed reads as an empty history rather than failing the restore. */
function parseClaudeHistory(value: unknown): ClaudeRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const records = value.flatMap((item): ClaudeRecord[] => {
    if (!isRecord(item)) return [];
    const { id, title, at } = item;
    const valid =
      typeof id === "string" &&
      UUID_PATTERN.test(id) &&
      isNullOr(title, isClaudeTitle) &&
      typeof at === "number" &&
      Number.isFinite(at);
    return valid ? [{ id, title, at }] : [];
  });
  return records.slice(0, MAX_CLAUDE_HISTORY);
}

function parseTabAs(
  value: Record<string, unknown>,
  id: string,
  cwd: unknown,
  claudeSession: unknown,
  sectionIds: ReadonlySet<string>,
): Tab | null {
  const { title, customTitle, color, profile, sectionId } = value;
  if (
    typeof title !== "string" ||
    typeof customTitle !== "boolean" ||
    typeof color !== "string" ||
    typeof profile !== "string" ||
    !isNullOr(sectionId, (text) => sectionIds.has(text)) ||
    !isNullOr(cwd, isSafeCwd) ||
    !isNullOr(claudeSession, (text) => UUID_PATTERN.test(text))
  ) {
    return null;
  }
  const savedTitle = value.claudeTitle;
  return {
    id,
    title,
    color,
    profile,
    sectionId,
    status: "running",
    unread: false,
    customTitle,
    cwd,
    claudeSession,
    claudeTitle: typeof savedTitle === "string" && isClaudeTitle(savedTitle) ? savedTitle : null,
    claudeHistory: parseClaudeHistory(value.claudeHistory),
    branch: null,
    restored: false,
  };
}

function parseTab(value: unknown, nextId: number, sectionIds: ReadonlySet<string>): Tab | null {
  if (!isRecord(value)) {
    return null;
  }
  const { id } = value;
  return isSavedId(id, nextId) ? parseTabAs(value, id, value.cwd, value.claudeSession, sectionIds) : null;
}

interface MigratedItem {
  id: string;
  tabs: Tab[];
  group: Group | null;
}

interface ParsedTabs {
  tabs: Tab[];
  groups: Group[];
  activeOf: Map<string, string>;
}

function parseV2Item(
  value: unknown,
  nextId: number,
  sectionIds: ReadonlySet<string>,
  leafs: Map<string, Record<string, unknown>>,
): MigratedItem | null {
  if (!isRecord(value)) {
    return null;
  }
  const { id } = value;
  const layout = parseV2Layout(value.layout, nextId, leafs, 1);
  if (!isSavedId(id, nextId) || layout === null) {
    return null;
  }
  const tabs: Tab[] = [];
  for (const leafId of leaves(layout)) {
    const leaf = leafs.get(leafId);
    const tab = leaf === undefined ? null : parseTabAs(value, leafId, leaf.cwd, leaf.claudeSession, sectionIds);
    if (tab === null) {
      return null;
    }
    tabs.push(tab);
  }
  return { id, tabs, group: layout.kind === "pane" ? null : { layout, maximized: null } };
}

function parseV2Tabs(value: unknown, nextId: number, sectionIds: ReadonlySet<string>): ParsedTabs | null {
  const leafs = new Map<string, Record<string, unknown>>();
  const items = parseList(value, (item) => parseV2Item(item, nextId, sectionIds, leafs));
  if (items === null) {
    return null;
  }
  return {
    tabs: items.flatMap((item) => item.tabs),
    groups: items.flatMap((item) => (item.group === null ? [] : [item.group])),
    activeOf: new Map(items.map((item) => [item.id, item.tabs[0].id])),
  };
}

function parseFlatTabs(doc: Record<string, unknown>, version: 1 | 3, nextId: number, sectionIds: ReadonlySet<string>): ParsedTabs | null {
  const tabs = parseList(doc.tabs, (item) => parseTab(item, nextId, sectionIds));
  if (tabs === null) {
    return null;
  }
  const groups = version === 1 ? [] : parseGroups(doc.groups, new Set(tabs.map((tab) => tab.id)));
  return groups === null ? null : { tabs, groups, activeOf: new Map(tabs.map((tab) => [tab.id, tab.id])) };
}

function parseSidebar(value: unknown): SidebarLayout | null {
  if (!isRecord(value)) {
    return null;
  }
  const { width, collapsed } = value;
  if (typeof width !== "number" || !(width >= SIDEBAR_MIN_WIDTH && width <= SIDEBAR_MAX_WIDTH)) {
    return null;
  }
  return typeof collapsed === "boolean" ? { width, collapsed } : null;
}

/**
 * Parses and validates `state.json` text; returns null when it is not a well-formed version 1, 2 or 3
 * workspace. Every pane of a version 2 tab becomes a tab whose id is the pane id, and a version 2 tab with
 * two or more panes becomes a split group of those tabs.
 */
export function fromSaved(raw: string): RestoredWorkspace | null {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(doc)) {
    return null;
  }
  const { version, savedAt, nextId, activeId } = doc;
  if ((version !== 1 && version !== 2 && version !== 3) || typeof savedAt !== "number" || !Number.isFinite(savedAt)) {
    return null;
  }
  if (typeof nextId !== "number" || !Number.isInteger(nextId) || nextId < 0) {
    return null;
  }
  const sections = parseList(doc.sections, (item) => parseSection(item, nextId));
  if (sections === null) {
    return null;
  }
  const sectionIds = new Set(sections.map((section) => section.id));
  const parsed = version === 2 ? parseV2Tabs(doc.tabs, nextId, sectionIds) : parseFlatTabs(doc, version, nextId, sectionIds);
  const sidebar = parseSidebar(doc.sidebar);
  if (parsed === null || sidebar === null || !isNullOr(activeId, (id) => parsed.activeOf.has(id))) {
    return null;
  }
  const { tabs, activeOf } = parsed;
  const groups = parsed.groups.map(capGroup);
  const restoredActive = activeId === null ? null : (activeOf.get(activeId) ?? null);
  return { state: { tabs, sections, groups, activeId: restoredActive, renamingId: null, nextId }, sidebar };
}
