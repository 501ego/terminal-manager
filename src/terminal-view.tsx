import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Channel, invoke } from "@tauri-apps/api/core";
import { Terminal, type IDecoration, type IDisposable, type IMarker } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { dynamicTitle, isAnswerKey, titleBranch, titleCwd, trimScrollback, type StartCommand } from "./tab-state";
import { activeMatchBackground, FindBox, type FindColors } from "./find-box";
import { CloseDialog } from "./close-dialog";
import { themeById } from "./themes";
import { fontStack, type Settings } from "./settings";
import { windowShortcut } from "./shortcuts";
import { hostPath, registerPathLinks } from "./path-links";
import { isTextPath } from "./text-doc";
import { osc52Text } from "./osc52";
import { shellPath } from "./shell-word";
import { resizing } from "./resize-hint";
import { pasteText } from "./paste-text";
import { copyText, saveClipboardImage } from "./clipboard";
import { sendCommittedText } from "./ime-input";
import { IS_WINDOWS } from "./platform";
import { createWriteQueue } from "./write-queue";
import { noteOutput } from "./output-clock";
import { softwareRendering } from "./rendering";
import { watchPrompt } from "./shell-prompt";
import { watchCommands } from "./command-blocks";
import { stepsTo } from "./click-cursor";
import { PromptChips } from "./prompt-chips";
import { promptInfo, type PromptInfo } from "./prompt-info";
import { oscProgress, type Progress } from "./progress";
import { debugEnabled, debugLog, debugOnChange } from "./debug-log";
import {
  buildItems,
  ghostFor,
  historyFor,
  inputText,
  isSuggestable,
  keepSuggestion,
  nextWord,
  parseContext,
  rankHistory,
  recordableCommand,
  remainder,
  type Context,
  type HistoryRecord,
  type Item,
} from "./autocomplete";
import { POPUP_ROWS, SuggestPopup, type SuggestView } from "./suggest-popup";

interface ProjectContext {
  gitRoot: string | null;
  scripts: string[];
}

interface GhostRow {
  marker: IMarker;
  decoration: IDecoration;
  row: HTMLElement | null;
  span: HTMLElement | null;
}

const SAVE_INTERVAL_MS = 30_000;
/** How much drawn output is reported at a time to the backend, which stops reading a terminal the window cannot keep up with. */
const ACK_BYTES = 128 * 1024;
const SUGGEST_DEBOUNCE_MS = 30;
const LIST_DEBOUNCE_MS = 100;
const MAX_HISTORY_ITEMS = 6;
const MAX_POPUP_ITEMS = 200;
const AUTO_POPUP_CONTEXTS = new Set<Context["kind"]>(["npm-script", "npm-arg", "dir", "path"]);
const AUTO_POPUP_MIN_ITEMS = 2;
/** How long a short notice stays on screen. */
export const NOTICE_MS = 3000;
/** How long the size of a pane stays shown after its last change. */
const SIZE_MS = 700;
const OVERLAY_ROOTS = ".find-box, .tab-menu, .profile-picker, .close-dialog, .chip-menu";
const REFUSED = "That name has characters a command cannot carry";
/** Goes to the end of the line and deletes it, whatever was typed. */
const CLEAR_LINE = "\x05\x15";
/** Ctrl+_, the undo of Claude Code. Its Ctrl+Z leaves it stopped behind the shell, which looks like a crash. */
const CLAUDE_UNDO = "\x1f";

/** What the window can ask of the terminal of a tab. */
export interface PaneActions {
  /** Goes to the command before (-1) or after (+1) the one shown. */
  jump: (step: -1 | 1) => void;
  copyOutput: () => void;
  /** Types the paths of files dropped on the pane. */
  pasteFiles: (paths: readonly string[]) => void;
  /** Types `words` as they are; a null among them, a name with no safe form (see `shellWord`), refuses them all. */
  type: (words: readonly (string | null)[]) => void;
  /** Runs `command` in the shell, in place of the line being typed. */
  run: (command: string) => void;
}

/** The actions of every mounted terminal, by tab id. */
export const paneActions = new Map<string, PaneActions>();
const scrollbackSavers = new Map<string, () => Promise<void>>();
let historyStore: Promise<HistoryRecord[]> | null = null;
const LINE_CONTINUATION = "\\\r";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const ESC = 0x1b;
const BEL = 0x07;
const CSI_INTRODUCER = 0x5b;
const OSC_INTRODUCER = 0x5d;
const STRING_TERMINATOR = 0x5c;
const outputDecoder = new TextDecoder();
// Focus-in/out reports (DECSET 1004, enabled by ConPTY): the shell does not need them, and after a
// focus-in the next keystroke was sometimes lost downstream of xterm.
const FOCUS_REPORT = /\x1b\[[IO]/g;
// Input with no control byte (C0, DEL, C1): what the shell echoes one character per character.
const PLAIN_INPUT = /^[^\x00-\x1f\x7f-\x9f]+$/u;

function csiEnd(text: string, from: number): number {
  for (let index = from; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) return index + 1;
  }
  return text.length;
}

function oscEnd(text: string, from: number): number {
  for (let index = from; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === BEL) return index + 1;
    if (code === ESC && text.charCodeAt(index + 1) === STRING_TERMINATOR) return index + 2;
  }
  return text.length;
}

function escapeEnd(text: string, start: number): number {
  const kind = text.charCodeAt(start + 1);
  if (kind === CSI_INTRODUCER) return csiEnd(text, start + 2);
  if (kind === OSC_INTRODUCER) return oscEnd(text, start + 2);
  return start + 2;
}

/**
 * Returns true when `text` contains at least one printable character outside escape sequences
 * (CSI, OSC, two-char ESC), C0/C1 controls, space and DEL.
 */
export function hasPrintableOutput(text: string): boolean {
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === ESC) {
      index = escapeEnd(text, index);
    } else if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      index++;
    } else {
      return true;
    }
  }
  return false;
}

/** Appends one line to the app log; the returned promise never rejects. */
export function logLine(level: "ERROR" | "WARN" | "INFO", area: string, message: string): Promise<void> {
  return invoke("app_log", { level, area, message }).then(
    () => undefined,
    () => undefined,
  );
}

/** Returns a rejection handler that logs `command` as failed with its error. */
export function logFailure(command: string): (error: unknown) => void {
  return (error: unknown) => {
    void logLine("ERROR", "ui", `${command} failed: ${describeError(error)}`);
  };
}

function loadWebgl(term: Terminal): void {
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch (error) {
    logFailure("webgl renderer")(error);
  }
}

/** Turns an invoke rejection into a readable message. */
export function describeError(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return JSON.stringify(error);
}

function isTypedChar(data: string): boolean {
  const code = data.charCodeAt(0);
  return data.length === 1 && code >= 0x20 && code !== 0x7f;
}

function hasModifier(event: KeyboardEvent): boolean {
  return event.ctrlKey || event.altKey || event.metaKey || event.shiftKey;
}

function invokeList(command: string, args: Record<string, unknown> = {}): Promise<string[]> {
  return invoke<string[]>(command, args).catch((error: unknown) => {
    logFailure(command)(error);
    return [];
  });
}

function sharedHistory(): Promise<HistoryRecord[]> {
  historyStore ??= invoke<HistoryRecord[]>("load_history").catch((error: unknown) => {
    logFailure("load_history")(error);
    return [];
  });
  return historyStore;
}

function recordCommand(cmd: string, cwd: string, exit: number): void {
  Promise.all([sharedHistory(), invoke<HistoryRecord>("record_command", { cmd, cwd, exit })])
    .then(([records, record]) => {
      records.push(record);
    })
    .catch(logFailure("record_command"));
}

function killSession(id: number): void {
  invoke("pty_kill", { id }).catch(logFailure("pty_kill"));
}

const writeOrdered = createWriteQueue((id, data) => invoke("pty_write", { id, data }).catch(logFailure("pty_write")));

function writeInput(id: number, data: string): void {
  writeOrdered(id, data.replace(FOCUS_REPORT, ""));
}

function pastePath(id: number, path: string, bracketed: boolean): void {
  writeInput(id, bracketed ? `${PASTE_START}${path}${PASTE_END}` : path);
}

/** Saves a pasted image through the backend and pastes its path into session `id`. */
async function pasteImage(id: number, image: Blob, bracketed: boolean): Promise<void> {
  try {
    const bytes = new Uint8Array(await image.arrayBuffer());
    pastePath(id, await invoke<string>("save_paste_image", bytes), bracketed);
  } catch (error) {
    logFailure("save_paste_image")(error);
  }
}

/** Saves the scrollback of every mounted pane that changed since its last save; resolves once all settled. */
export async function saveAllScrollback(): Promise<void> {
  await Promise.allSettled([...scrollbackSavers.values()].map((save) => save()));
}

interface SavedScrollback {
  text: string;
  savedAt: number | null;
}

function loadScrollback(restored: boolean, tab: string): Promise<SavedScrollback | null> {
  if (!restored) {
    return Promise.resolve(null);
  }
  return invoke<SavedScrollback | null>("scrollback_load", { tab }).catch((error: unknown) => {
    logFailure("scrollback_load")(error);
    return null;
  });
}

function lastContentLine(term: Terminal): number {
  const buffer = term.buffer.active;
  for (let index = buffer.length - 1; index >= 0; index--) {
    if ((buffer.getLine(index)?.translateToString(true) ?? "").trim() !== "") return index;
  }
  return -1;
}

/** OSC 52 text that arrived while the window had no focus, and when; written on the next focus (newer replaces older). */
let pendingCopy: { text: string; at: number } | null = null;
/** A held OSC 52 copy older than this is dropped, so it never overwrites what the user copied elsewhere since. */
const PENDING_COPY_MAX_AGE_MS = 10_000;

/**
 * Writes an OSC 52 copy to the clipboard. WebView2 refuses `writeText` while the document has no focus, so there an
 * unfocused copy waits for the window to get the focus back, for at most `PENDING_COPY_MAX_AGE_MS`.
 */
function copyWhenFocused(text: string): void {
  if (!IS_WINDOWS || document.hasFocus()) {
    copyText(text).catch(logFailure("clipboard_osc52"));
    return;
  }
  if (pendingCopy === null) {
    window.addEventListener(
      "focus",
      () => {
        const queued = pendingCopy;
        pendingCopy = null;
        if (queued === null) return;
        const age = Date.now() - queued.at;
        if (age > PENDING_COPY_MAX_AGE_MS) {
          debugLog("clipboard", `osc52 copy dropped age_ms=${age}`);
          return;
        }
        copyText(queued.text).catch(logFailure("clipboard_osc52"));
      },
      { once: true },
    );
  }
  pendingCopy = { text, at: Date.now() };
  debugLog("clipboard", `osc52 copy deferred until focus len=${text.length}`);
}

function writeRestored(term: Terminal, text: string, savedAt: number | null): Promise<void> {
  const when = savedAt === null ? "" : ` ${new Date(savedAt).toLocaleString()}`;
  return new Promise((resolve) => {
    term.write(`${trimScrollback(text)}\x1b[0m`, () => {
      const last = lastContentLine(term);
      const viewportRow = Math.max(last - term.buffer.active.baseY, 0) + 1;
      const toEnd = last < 0 ? "\r" : `\x1b[${viewportRow};1H\r\n`;
      term.write(`${toEnd}\x1b[2m── session saved${when} ──\x1b[0m\r\n`, resolve);
    });
  });
}

function overlayHasFocus(): boolean {
  const active = document.activeElement;
  if (active === null) {
    return false;
  }
  const isField = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  return (isField && active.closest(".xterm") === null) || active.closest(OVERLAY_ROOTS) !== null;
}

function isPlainCtrl(event: KeyboardEvent, key: string): boolean {
  return event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === key;
}

function handlePaneShortcut(
  event: KeyboardEvent,
  onSplit: (dir: "row" | "column") => void,
  onClosePane: () => void,
): boolean {
  const altShift = event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey;
  const ctrlShift = event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;
  let run: (() => void) | null = null;
  if (altShift && event.key === "ArrowRight") {
    run = () => onSplit("row");
  } else if (altShift && event.key === "ArrowDown") {
    run = () => onSplit("column");
  } else if (ctrlShift && event.key.toLowerCase() === "w") {
    run = onClosePane;
  }
  if (run === null) {
    return false;
  }
  if (event.type === "keydown") {
    event.preventDefault();
    run();
  }
  return true;
}

/**
 * Returns false for keys the browser must handle instead of xterm: Ctrl+V (native paste),
 * Ctrl+C with a selection (native copy), Ctrl+Shift+C (copies the selection), Shift+Enter (sent as a bash line continuation),
 * F2 (tab rename, handled by the window listener), Ctrl+F or Ctrl+Shift+F (opens the find box through `onFind`),
 * Alt+Shift+ArrowRight / Alt+Shift+ArrowDown (split through `onSplit`), Ctrl+Shift+W (closes the pane
 * through `onClosePane`), Ctrl+Shift+PageUp / PageDown (command before / after, through `onJump`), Ctrl+Shift+O (copies
 * the output of a command through `onCopyOutput`), and Ctrl+K (command palette), Ctrl+Shift+H (session history), Ctrl+T (new tab), Ctrl+Shift+T (reopen a tab) and
 * Ctrl+Tab / Ctrl+Shift+Tab (next / previous tab) and those of `windowShortcut`, all handled by the window listener.
 */
function handleShortcut(
  event: KeyboardEvent,
  term: Terminal,
  id: number,
  onFind: () => void,
  onSplit: (dir: "row" | "column") => void,
  onClosePane: () => void,
  onJump: (step: -1 | 1) => void,
  onCopyOutput: () => void,
  inClaude: boolean,
): boolean {
  if (event.key === "F2") {
    return false;
  }
  if (inClaude && isPlainCtrl(event, "z")) {
    event.preventDefault();
    if (event.type === "keydown") writeInput(id, CLAUDE_UNDO);
    return false;
  }
  if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
    const run =
      event.key === "PageUp" ? () => onJump(-1)
      : event.key === "PageDown" ? () => onJump(1)
      : event.key.toLowerCase() === "o" ? onCopyOutput
      : null;
    if (run !== null) {
      event.preventDefault();
      if (event.type === "keydown") run();
      return false;
    }
  }
  if (handlePaneShortcut(event, onSplit, onClosePane)) {
    return false;
  }
  const ctrlShiftF = event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "f";
  if (isPlainCtrl(event, "f") || ctrlShiftF) {
    event.preventDefault();
    if (event.type === "keydown") onFind();
    return false;
  }
  if (event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.altKey) {
    if (event.type === "keydown") writeInput(id, LINE_CONTINUATION);
    return false;
  }
  if (isPlainCtrl(event, "v")) {
    return false;
  }
  if (isPlainCtrl(event, "c") && term.hasSelection()) {
    if (event.type === "keydown") setTimeout(() => term.clearSelection(), 0);
    return false;
  }
  if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "c") {
    event.preventDefault();
    if (event.type === "keydown" && term.hasSelection()) {
      copyText(term.getSelection()).then(() => term.clearSelection(), logFailure("clipboard_write"));
    }
    return false;
  }
  if (isPlainCtrl(event, "k") || isPlainCtrl(event, "t")) return false;
  if (windowShortcut(event) !== null) return false;
  if (event.ctrlKey && event.shiftKey && !event.altKey && ["g", "h", "t"].includes(event.key.toLowerCase())) return false;
  if (event.ctrlKey && !event.altKey && !event.metaKey && event.code === "Tab") return false;
  return true;
}

/**
 * xterm.js pane bound to one PTY session of `profile` for tab `tab`; hidden panes stay mounted.
 * A `restored` pane first replays the scrollback saved for `tab` above a separator dated with that file's write time,
 * and the shell starts in `cwd`. Reports the shell exit code through `onExit`, output received while
 * hidden through `onActivity`, the return of the shell prompt through `onShellPrompt`, shell-reported
 * titles (see `dynamicTitle`) through `onTitle`, their cwd (see `titleCwd`) through `onCwd` and their branch (see
 * `titleBranch`) through `onBranch`. A tab with a `claudeSession`, or that never had one (`offerFolder`), offers a bar that resumes a session, shown once
 * the shell has shown its first prompt and portaled into `resumeSlot` only while the pane is `focused`:
 * that session while `cwd` is the project folder it belongs to, else the newest session of the folder of `cwd`
 * that is not in `runningSessions` nor `takenSessions` (`claude_resume_target`), or no bar when the folder has none.
 * The bar hides while a Claude session or any other command runs in the pane (`claudeActive`, `commandRunning`), so
 * its resume is never typed into a running program, and comes back as soon as it ends; a resume
 * cancelled before the session starts brings the button back when the shell prompt returns. Dismissing the tab's
 * own session calls `onDismissClaude`; dismissing another session hides it in this pane only. A pending
 * `startCommand` (resume a session, start one in a git worktree or with a name, or `/resume` typed into the running
 * Claude without Enter) is typed once the shell is ready, then
 * reported through `onStartCommandDone`. A `focused` pane holds the keyboard focus and regains it when the window does.
 * Alt+Shift+ArrowRight / Alt+Shift+ArrowDown request a split through `onSplit`, Ctrl+Shift+W a close through
 * `onClosePane`. Font family and size, cursor, scrollback and theme
 * follow `settings` live; `settings` also enables copy on select and the multi-line paste confirmation.
 * Ctrl+click opens a URL in the browser, and a file path resolved against the shell cwd either as a
 * markdown viewer through `onOpenDoc` (`.md` files) or in VS Code at its line and column.
 * Commands the shell reports through OSC 133 get a separator below their output and are reported with
 * their exit code and duration through `onCommand`, and their start through `onCommandStart`. The keys that answer a
 * prompt of Claude Code (see `isAnswerKey`) are reported through `onAnswerKey`, whatever runs in the pane.
 */
export function TerminalPane({
  profile,
  tab,
  cwd,
  restored,
  claudeSession,
  offerFolder,
  claudeTitle,
  claudeActive,
  runningSessions,
  takenSessions,
  commandRunning,
  branch,
  startCommand,
  visible,
  focused,
  settings,
  resumeSlot,
  onExit,
  onCommand,
  onCommandStart,
  onActivity,
  onAnswerKey,
  onShellPrompt,
  onTitle,
  onCwd,
  onBranch,
  onProgress,
  onDismissClaude,
  onStartCommandDone,
  onSplit,
  onClosePane,
  onOpenDoc,
  onChips,
  onChanges,
}: Readonly<{
  profile: string;
  tab: string;
  cwd: string | null;
  restored: boolean;
  claudeSession: string | null;
  /** Whether a tab without a `claudeSession` offers the newest session of its folder. */
  offerFolder: boolean;
  claudeTitle: string | null;
  claudeActive: boolean;
  /** Ids of the Claude sessions running in any tab, comma-joined; the bar never offers one of them. */
  runningSessions: string;
  /** Ids of the sessions that belong to the other tabs, running or not; the bar never offers one as that of the folder. */
  takenSessions: string;
  commandRunning: boolean;
  branch: string | null;
  startCommand: StartCommand | undefined;
  visible: boolean;
  focused: boolean;
  settings: Settings;
  resumeSlot: HTMLElement | null;
  onExit: (code: number) => void;
  onCommand: (exit: number, durationMs: number) => void;
  /** A command of the shell started running; its predecessor's exit code no longer describes the tab. */
  onCommandStart: () => void;
  onActivity: () => void;
  onAnswerKey: () => void;
  onShellPrompt: () => void;
  onTitle: (title: string) => void;
  onCwd: (cwd: string) => void;
  onBranch: (branch: string | null) => void;
  /** The progress the program in the pane reports with OSC 9;4; null when it is over. */
  onProgress: (progress: Progress | null) => void;
  onDismissClaude: () => void;
  onStartCommandDone: () => void;
  onSplit: (dir: "row" | "column") => void;
  onClosePane: () => void;
  onOpenDoc: (path: string, line?: number) => void;
  /** The shell draws the prompt of the app, with its chips. */
  onChips: () => void;
  /** The count of changes of the prompt was clicked. */
  onChanges: () => void;
}>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const sessionRef = useRef<number | null>(null);
  const cwdRef = useRef(cwd);
  const onExitRef = useRef(onExit);
  const onCommandRef = useRef(onCommand);
  const onCommandStartRef = useRef(onCommandStart);
  const onActivityRef = useRef(onActivity);
  const onAnswerKeyRef = useRef(onAnswerKey);
  const onShellPromptRef = useRef(onShellPrompt);
  const onTitleRef = useRef(onTitle);
  const onCwdRef = useRef(onCwd);
  const onBranchRef = useRef(onBranch);

  const onSplitRef = useRef(onSplit);
  const onProgressRef = useRef(onProgress);
  const claudeActiveRef = useRef(claudeActive);
  const onDismissClaudeRef = useRef(onDismissClaude);
  const onStartCommandDoneRef = useRef(onStartCommandDone);
  const onClosePaneRef = useRef(onClosePane);
  const onOpenDocRef = useRef(onOpenDoc);
  const onChipsRef = useRef(onChips);
  const visibleRef = useRef(visible);
  const focusedRef = useRef(focused);
  const settingsRef = useRef(settings);
  const activityRef = useRef(false);
  const [findOpen, setFindOpen] = useState(false);
  // The resume bar: `resuming` while a typed `claude -r` has not started yet.
  const [resuming, setResuming] = useState(false);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [shellReady, setShellReady] = useState(false);
  const [pendingPaste, setPendingPaste] = useState<string | null>(null);
  const [suggestView, setSuggestView] = useState<SuggestView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [size, setSize] = useState<string | null>(null);
  const [chipHost, setChipHost] = useState<HTMLElement | null>(null);
  const [shellInfo, setShellInfo] = useState<{ info: PromptInfo; prompts: number } | null>(null);
  useEffect(() => {
    if (size === null) return undefined;
    const timer = window.setTimeout(() => setSize(null), SIZE_MS);
    return () => window.clearTimeout(timer);
  }, [size]);
  const noticeTimer = useRef<number | null>(null);
  // Uses only the stable setter and ref, so the copy captured by the mount effect stays valid.
  const showNotice = (text: string): void => {
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    setNotice(text);
    noticeTimer.current = window.setTimeout(() => {
      noticeTimer.current = null;
      setNotice(null);
    }, NOTICE_MS);
  };
  useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );
  settingsRef.current = settings;
  const findColors = useMemo((): FindColors => {
    const theme = themeById(settings.theme);
    return { background: theme.terminal.background ?? theme.ui.bg, match: theme.ui.warning, active: theme.ui.accent };
  }, [settings.theme]);
  onExitRef.current = onExit;
  onCommandRef.current = onCommand;
  onCommandStartRef.current = onCommandStart;
  onActivityRef.current = onActivity;
  onAnswerKeyRef.current = onAnswerKey;
  onShellPromptRef.current = onShellPrompt;
  onTitleRef.current = onTitle;
  onCwdRef.current = onCwd;
  onBranchRef.current = onBranch;
  onSplitRef.current = onSplit;
  onProgressRef.current = onProgress;
  claudeActiveRef.current = claudeActive;
  onDismissClaudeRef.current = onDismissClaude;
  onStartCommandDoneRef.current = onStartCommandDone;
  onClosePaneRef.current = onClosePane;
  onOpenDocRef.current = onOpenDoc;
  onChipsRef.current = onChips;
  visibleRef.current = visible;
  focusedRef.current = focused;

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) {
      return;
    }

    const initial = settingsRef.current;
    const term = new Terminal({
      theme: themeById(initial.theme).terminal,
      windowsPty: IS_WINDOWS ? { backend: "conpty", buildNumber: 26200 } : undefined,
      fontFamily: fontStack(initial.fontFamily),
      fontSize: initial.fontSize,
      cursorStyle: initial.cursorStyle,
      cursorBlink: initial.cursorBlink,
      scrollback: initial.scrollback,
      minimumContrastRatio: initial.minContrast,
      allowProposedApi: true,
      // ConPTY + Git Bash sometimes drop the ESC of the bracketed-paste markers, leaving a literal
      // `[200~` in the command, so single-line pastes go plain; `onPaste` re-enables the markers for
      // multi-line pastes, which apps like Claude Code need to take the text as one paste.
      ignoreBracketedPasteMode: true,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    const serializer = new SerializeAddon();
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.loadAddon(serializer);
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(container);
    if (!softwareRendering()) loadWebgl(term);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    let disposed = false;
    let dirty = false;
    let observer: ResizeObserver | null = null;
    /** Whether the shell marks its prompts and commands with OSC 133 (a WSL shell that is not bash prints nothing). */
    const markedShell = profile === "bash" || profile.startsWith("wsl:");
    const linuxShell = !IS_WINDOWS || profile.startsWith("wsl:");
    const prompt = watchPrompt(markedShell);
    // The shell prompt is back: Claude is not running, and a pending resume ended without starting.
    const promptIsBack = (): void => {
      onShellPromptRef.current();
      setResuming(false);
      setShellReady(true);
    };
    const listeners: IDisposable[] = [
      ...(IS_WINDOWS ? [] : [sendCommittedText(term)]),
      term.onTitleChange((raw) => {
        const title = dynamicTitle(raw);
        if (title !== null) onTitleRef.current(title);
        const current = titleCwd(raw);
        debugLog("shell", `tab=${tab} title tm=${current !== null} dynamic=${title !== null} len=${raw.length}`);
        if (current !== null) {
          cwdRef.current = current;
          onCwdRef.current(current);
          onBranchRef.current(titleBranch(raw));
          if (prompt.onTitle()) promptIsBack();
        }
      }),
      term.onSelectionChange(() => {
        if (settingsRef.current.copyOnSelect && term.hasSelection()) {
          copyText(term.getSelection()).catch(logFailure("clipboard_write"));
        }
      }),
      registerPathLinks(term, (link) => {
        const linkCwd = cwdRef.current;
        invoke<string | null>("resolve_path", {
          path: hostPath(profile, link.path),
          cwd: linkCwd === null ? null : hostPath(profile, linkCwd),
        })
          .then((abs) => {
            if (abs === null) {
              debugLog("link", `tab=${tab} path open kind=not-found`);
              showNotice(`File not found: ${link.path}`);
              return;
            }
            if (abs.toLowerCase().endsWith(".md")) {
              debugLog("link", `tab=${tab} path open kind=markdown`);
              onOpenDocRef.current(abs);
              return;
            }
            const openInEditor = (): void => {
              invoke("open_in_editor", { path: abs, line: link.line, col: link.col }).catch(logFailure("open_in_editor"));
            };
            if (isTextPath(abs)) {
              debugLog("link", `tab=${tab} path open kind=text`);
              invoke<string>("read_text", { path: abs })
                .then(() => onOpenDocRef.current(abs, link.line))
                .catch(openInEditor);
              return;
            }
            debugLog("link", `tab=${tab} path open kind=editor`);
            openInEditor();
          })
          .catch(logFailure("resolve_path"));
      }, (url) => {
        // With mouse tracking on, the click also reaches the app (Claude Code), which opens the URL itself.
        const tracking = term.modes.mouseTrackingMode !== "none";
        debugLog("link", `tab=${tab} url open tracking=${tracking}`);
        if (!tracking) invoke("open_url", { url }).catch(logFailure("open_url"));
      }, linuxShell),
    ];
    let pendingStart: number | null = null;
    let pending: { cmd: string; cwd: string } | null = null;
    let anchor: { marker: IMarker; x: number } | null = null;
    let records: HistoryRecord[] = [];
    let project: ProjectContext = { gitRoot: null, scripts: [] };
    let commands: string[] = [];
    let typed = false;
    // Lost-keystroke detector (open bug: "claude" ran as "laude"): characters typed since the prompt, counts only.
    let lineSent = 0;
    let lineCountable = true;
    let prompts = 0;
    let spawnedAt: number | null = null;
    let lastKeyAt = 0;
    const restartCount = (): void => {
      lineSent = 0;
      lineCountable = true;
    };
    const blocks = watchCommands(term);
    const copyOutput = (): void => {
      const text = blocks.output();
      if (text === null) {
        showNotice("No command output to copy");
        return;
      }
      const lines = text.split("\n").length;
      copyText(text)
        .then(() => showNotice(`Copied ${lines} ${lines === 1 ? "line" : "lines"} of output`))
        .catch(logFailure("copy_output"));
    };
    let chips: IDecoration | undefined;
    /** Whether the shell draws the prompt of the app. */
    let ownPrompt = false;
    const removeChips = (): void => {
      chips?.dispose();
      chips = undefined;
      setChipHost(null);
    };
    // Over the line the shell printed for them, and the blank one above it unless some output ended there.
    const placeChips = (): void => {
      removeChips();
      const { baseY, cursorY, type } = term.buffer.active;
      if (type !== "normal") return;
      const blank = term.buffer.active.getLine(baseY + cursorY - 1)?.translateToString(true) === "";
      const marker = term.registerMarker(blank ? -1 : 0);
      const placed = term.registerDecoration({ marker, width: term.cols, height: blank ? 2 : 1, layer: "top" });
      chips = placed;
      placed?.onDispose(() => marker.dispose());
      placed?.onRender((element) => {
        if (chips !== placed || element.classList.contains("tm-chips")) return;
        element.classList.add("tm-chips");
        element.classList.toggle("tm-chips-blank", blank);
        // Not a selection of text, and the keyboard stays where it is.
        element.addEventListener("mousedown", (event) => {
          event.stopPropagation();
          event.preventDefault();
        });
        setChipHost(element);
      });
    };
    let progress: Progress | null = null;
    const setProgress = (next: Progress | null): void => {
      if (next?.kind === progress?.kind && next?.value === progress?.value) return;
      progress = next;
      onProgressRef.current(next);
    };
    let gen = 0;
    let lastLine: string | null = null;
    let kept: string | null = null;
    let items: Item[] = [];
    let selected = 0;
    let query = "";
    let contextId = "";
    let suppressed: string | null = null;
    let popupOpen = false;
    let popupManual = false;
    let single: string | null = null;
    let navigated = false;
    let debounce: number | undefined;
    let listTimer: number | undefined;
    const listings = new Map<string, Promise<string[]>>();
    const listed = new Map<string, string[]>();
    let ghostText = "";
    let ghost: GhostRow | null = null;
    void sharedHistory().then((loaded) => {
      if (!disposed) records = loaded;
      debugLog("suggest", `tab=${tab} history loaded records=${loaded.length}`);
    });
    void invokeList("path_commands").then((names) => {
      if (!disposed) commands = names;
      debugLog("suggest", `tab=${tab} path commands loaded count=${names.length}`);
    });
    const inputAnchor = (): { marker: IMarker; x: number } | null => {
      if (anchor === null) return null;
      const { baseY, cursorY } = term.buffer.active;
      const { marker } = anchor;
      return marker.isDisposed || marker.line < 0 || marker.line > baseY + cursorY ? null : anchor;
    };
    const markInputAnchor = (): void => {
      anchor?.marker.dispose();
      kept = null;
      listings.clear();
      listed.clear();
      const marker = term.registerMarker(0);
      const x = term.buffer.active.cursorX;
      anchor = { marker, x };
      marker.onDispose(() => {
        anchor = null;
      });
      prompts += 1;
    };
    const disposeGhost = (): void => {
      ghost?.decoration.dispose();
      ghost?.marker.dispose();
      ghost = null;
    };
    const publishView = (): void => {
      setSuggestView(
        popupOpen
          ? { open: true, items, index: selected, query, row: ghost?.row ?? null, ghost: ghost?.span ?? null }
          : null,
      );
    };
    const placeGhost = (): void => {
      if (ghost === null || ghost.row === null || ghost.span === null) return;
      ghost.span.textContent = ghostText;
      ghost.span.style.left = `${term.buffer.active.cursorX * (ghost.row.offsetWidth / term.cols)}px`;
    };
    const showGhost = (text: string): void => {
      ghostText = text;
      const cursorRow = term.buffer.active.baseY + term.buffer.active.cursorY;
      if (ghost !== null && ghost.marker.line !== cursorRow) disposeGhost();
      if (ghost !== null) {
        placeGhost();
        return;
      }
      if (text === "") return;
      const marker = term.registerMarker(0);
      const decoration = term.registerDecoration({ marker, x: 0, width: term.cols, layer: "top" });
      if (decoration === undefined) {
        marker.dispose();
        return;
      }
      const created: GhostRow = { marker, decoration, row: null, span: null };
      ghost = created;
      decoration.onRender((element) => {
        if (created.row !== element) {
          element.classList.add("suggest-row-deco");
          const span = document.createElement("span");
          span.className = "suggest-ghost";
          span.style.fontFamily = term.options.fontFamily ?? "";
          span.style.fontSize = `${term.options.fontSize}px`;
          span.style.lineHeight = element.style.height;
          element.replaceChildren(span);
          created.row = element;
          created.span = span;
          if (ghost === created) publishView();
        }
        if (ghost === created) placeGhost();
      });
    };
    const render = (): void => {
      if (lastLine === null) {
        publishView();
        return;
      }
      const choice = popupOpen ? (items.at(selected)?.line ?? null) : (kept ?? single);
      showGhost(choice === null ? "" : remainder(lastLine, choice));
      publishView();
    };
    const openPopup = (): void => {
      updateSuggest();
      if (lastLine === null || items.length === 0) return;
      popupOpen = true;
      popupManual = true;
      navigated = false;
      selected = 0;
      render();
    };
    const closePopup = (): void => {
      popupOpen = false;
      popupManual = false;
      navigated = false;
      render();
    };
    const hideSuggest = (): void => {
      popupOpen = false;
      popupManual = false;
      navigated = false;
      lastLine = null;
      disposeGhost();
      publishView();
    };
    const dropAnchor = (): void => {
      hideSuggest();
      kept = null;
      anchor?.marker.dispose();
    };
    // Debug log: one line per change of suggestion state, so "no suggestions" can be explained.
    const traceChange = debugOnChange("suggest");
    const traceSuggest = (summary: string): void => traceChange(`tab=${tab} ${summary}`);
    const currentLine = (): string | null => {
      const buffer = term.buffer.active;
      const current = inputAnchor();
      if (!markedShell) return null;
      if (current === null) return hiddenBy(anchor === null ? "no-anchor" : "stale-anchor");
      if (buffer.type === "alternate") return hiddenBy("alternate-screen");
      if (pendingStart !== null) return hiddenBy("command-running");
      if (buffer.viewportY !== buffer.baseY) return hiddenBy("scrolled-up");
      const cursorLine = buffer.baseY + buffer.cursorY;
      if ((buffer.getLine(cursorLine)?.translateToString(true, buffer.cursorX) ?? "") !== "") return hiddenBy("text-after-cursor");
      const rows: string[] = [];
      for (let index = current.marker.line; index <= cursorLine; index++) {
        const row = buffer.getLine(index);
        if (row === undefined) return hiddenBy("missing-row");
        rows.push(row.translateToString(false));
      }
      return inputText(rows, current.x, buffer.cursorX);
    };
    // The shell echoed fewer characters than were typed since its prompt: a keystroke was lost downstream of xterm.
    const checkInputLoss = (): void => {
      if (!lineCountable || lineSent === 0 || pendingStart !== null) return;
      const shown = currentLine();
      if (shown === null || [...shown].length >= lineSent) return;
      const sinceSpawn = spawnedAt === null ? "-" : String(Math.round(performance.now() - spawnedAt));
      void logLine(
        "WARN",
        "input",
        // gap_ms: Enter right after the last key may beat a slow echo; such a line is not proof of a loss.
        `lost tab=${tab} session=${sessionRef.current} sent=${lineSent} shown=${[...shown].length} prompt=${prompts} since_spawn_ms=${sinceSpawn} gap_ms=${Math.round(performance.now() - lastKeyAt)}`,
      );
    };
    const hiddenBy = (why: string): null => {
      traceSuggest(`hidden:${why}`);
      return null;
    };
    const scheduleSuggest = (): void => {
      window.clearTimeout(debounce);
      debounce = window.setTimeout(updateSuggest, SUGGEST_DEBOUNCE_MS);
    };
    const requestListing = (key: string, dir: string, foldersOnly: boolean): void => {
      window.clearTimeout(listTimer);
      listTimer = window.setTimeout(() => {
        const requested = inputAnchor();
        const current = cwdRef.current;
        if (disposed || requested === null || current === null || listings.has(key)) {
          debugLog("suggest", `tab=${tab} listing skipped disposed=${disposed} anchor=${requested !== null} cwd=${current !== null} inflight=${listings.has(key)}`);
          return;
        }
        const requestedGen = gen;
        const listing = invokeList("list_dir", { cwd: hostPath(profile, current), dir, foldersOnly });
        listings.set(key, listing);
        debugLog("suggest", `tab=${tab} listing requested foldersOnly=${foldersOnly}`);
        void listing.then((names) => {
          const dropped = disposed || inputAnchor() !== requested;
          debugLog("suggest", `tab=${tab} listing done names=${names.length} dropped=${dropped}`);
          if (dropped) return;
          listed.set(key, names);
          if (gen === requestedGen) scheduleSuggest();
        });
      }, LIST_DEBOUNCE_MS);
    };
    const entriesFor = (ctx: Context): string[] => {
      if (ctx.kind !== "dir" && ctx.kind !== "path") return [];
      const foldersOnly = ctx.kind === "dir";
      const key = `${ctx.dir}|${foldersOnly}`;
      const names = listed.get(key);
      if (names !== undefined) return names;
      if (!listings.has(key)) requestListing(key, ctx.dir, foldersOnly);
      return [];
    };
    const updateSuggest = (): void => {
      if (disposed) return;
      const line = currentLine();
      if (line === null) {
        hideSuggest();
        return;
      }
      if (line !== lastLine) {
        lastLine = line;
        gen += 1;
        selected = 0;
      }
      const ctx = parseContext(line);
      contextId = ctx.kind === "dir" || ctx.kind === "path" ? `${ctx.kind}|${ctx.dir}` : ctx.kind;
      if (suppressed !== contextId) suppressed = null;
      const history = historyFor(profile, records);
      const cwd = cwdRef.current;
      const here = cwd === null ? null : hostPath(profile, cwd);
      const ranked = rankHistory(line, history, here, project.gitRoot, MAX_HISTORY_ITEMS);
      items = buildItems(ctx, line, ranked, project.scripts, entriesFor(ctx), commands).slice(0, MAX_POPUP_ITEMS);
      if (ctx.kind === "dir" || ctx.kind === "path") {
        const previous = keepSuggestion(kept, line);
        kept = items.some((item) => item.line === previous) ? previous : (items.at(0)?.line ?? null);
      } else {
        kept = keepSuggestion(kept, line) ?? ghostFor(line, history, here, project.gitRoot);
      }
      query = ctx.kind === "none" ? "" : ctx.query;
      const autoContext = AUTO_POPUP_CONTEXTS.has(ctx.kind);
      single = autoContext && items.length === 1 ? items[0].line : null;
      if (items.length === 0 || (popupOpen && !popupManual && items.length < AUTO_POPUP_MIN_ITEMS)) {
        popupOpen = false;
        popupManual = false;
        navigated = false;
      } else if (!popupOpen && typed && suppressed === null && autoContext && items.length >= AUTO_POPUP_MIN_ITEMS) {
        popupOpen = true;
        navigated = false;
      }
      selected = Math.min(selected, Math.max(items.length - 1, 0));
      traceSuggest(
        `shown ctx=${ctx.kind} items=${items.length} popup=${popupOpen} ghost=${(kept ?? single) !== null} cwd=${here === null ? "unknown" : "known"} suppressed=${suppressed !== null}`,
      );
      render();
    };
    const fastGhost = (): void => {
      const base = kept ?? single;
      if (disposed || popupOpen || base === null) return;
      const line = currentLine();
      const next = line === null ? null : keepSuggestion(base, line);
      if (line === null || next === null) {
        showGhost("");
        return;
      }
      if (line !== lastLine) {
        lastLine = line;
        gen += 1;
        selected = 0;
      }
      showGhost(remainder(line, next));
    };
    const onScreenChange = (): void => {
      fastGhost();
      scheduleSuggest();
    };
    const fetchProject = (): void => {
      const requested = inputAnchor();
      const current = cwdRef.current;
      if (requested === null || current === null) return;
      invoke<ProjectContext>("project_context", { cwd: hostPath(profile, current) })
        .then((next) => {
          if (disposed || anchor !== requested) return;
          project = next;
          scheduleSuggest();
        })
        .catch(logFailure("project_context"));
    };
    const accept = (id: number, text: string): void => {
      debugLog("suggest", `tab=${tab} accept len=${text.length}`);
      typed = text.endsWith("/");
      closePopup();
      lineCountable = false;
      writeInput(id, text);
    };
    const consume = (event: KeyboardEvent, run: () => void): true => {
      event.preventDefault();
      if (event.type === "keydown") run();
      return true;
    };
    const popupKey = (event: KeyboardEvent, id: number): boolean => {
      if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && event.key === " ") {
        return consume(event, openPopup);
      }
      const jumpPage = (jump: number): true =>
        consume(event, () => {
          selected = Math.min(Math.max(selected + jump, 0), items.length - 1);
          navigated = true;
          render();
        });
      const isCtrlOnly = event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey;
      if (popupOpen && isCtrlOnly && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        return jumpPage(event.key === "ArrowUp" ? -POPUP_ROWS : POPUP_ROWS);
      }
      if (!popupOpen || hasModifier(event)) return false;
      const acceptSelected = (): void => {
        const choice = items.at(selected);
        if (choice !== undefined && lastLine !== null) accept(id, remainder(lastLine, choice.line));
      };
      if (event.key === "Tab" || (event.key === "Enter" && navigated)) return consume(event, acceptSelected);
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const step = event.key === "ArrowUp" ? -1 : 1;
        return consume(event, () => {
          selected = (selected + step + items.length) % items.length;
          navigated = true;
          render();
        });
      }
      if (event.key === "PageUp" || event.key === "PageDown") {
        return jumpPage(event.key === "PageUp" ? -POPUP_ROWS : POPUP_ROWS);
      }
      if (event.key === "Escape") {
        return consume(event, () => {
          debugLog("suggest", `tab=${tab} escape suppresses context=${contextId.split("|")[0]}`);
          suppressed = contextId;
          closePopup();
        });
      }
      if (event.key === "Enter" && event.type === "keydown") closePopup();
      return false;
    };
    const ghostKey = (event: KeyboardEvent, id: number): boolean => {
      const rest = ghost !== null && lastLine !== null && currentLine() === lastLine ? ghostText : "";
      if (rest === "") return false;
      if (!hasModifier(event) && (event.key === "ArrowRight" || event.key === "End" || event.key === "Tab")) {
        return consume(event, () => accept(id, rest));
      }
      if (event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey && event.key === "ArrowRight") {
        return consume(event, () => accept(id, nextWord(rest)));
      }
      return false;
    };
    listeners.push(
      // Only keys that edit the line (Tab, arrows, Backspace) make its count unknown. onData also carries what xterm
      // sends by itself, such as mouse reports and replies to queries, and a program can ask for those at will.
      term.onKey(({ key }) => {
        if (key !== "\r" && !PLAIN_INPUT.test(key)) lineCountable = false;
      }),
      term.onData((data) => {
        blocks.release();
        typed = isTypedChar(data);
        if (isAnswerKey(data)) onAnswerKeyRef.current();
        if (data !== "\r") {
          if (PLAIN_INPUT.test(data)) {
            lineSent += [...data].length;
            lastKeyAt = performance.now();
          }
        } else {
          debugLog("input", `tab=${tab} enter pendingStart=${pendingStart !== null} anchor=${anchor !== null}`);
          checkInputLoss();
          if (pendingStart === null) {
            const line = currentLine();
            const sent = lineCountable ? lineSent : null;
            const cmd = line === null ? null : recordableCommand(line, sent);
            const at = cwdRef.current;
            pending = cmd === null || at === null ? null : { cmd, cwd: hostPath(profile, at) };
            if (line !== null && line !== "" && cmd === null) {
              debugLog("suggest", `tab=${tab} command not kept len=${line.length} sent=${sent ?? "-"} space=${line.startsWith(" ")}`);
            }
          }
          // Also here, because a program that prints its own marks decides when a D mark comes.
          restartCount();
          dropAnchor();
        }
      }),
      term.onWriteParsed(onScreenChange),
      term.onCursorMove(onScreenChange),
      term.buffer.onBufferChange(hideSuggest),
      term.onResize(() => {
        typed = false;
        hideSuggest();
        scheduleSuggest();
      }),
    );
    listeners.push(
      // OSC 52 clipboard write (e.g. Claude Code's own selection copy); reads ("?") are ignored.
      term.parser.registerOscHandler(52, (data) => {
        const text = osc52Text(data);
        if (text !== null) copyWhenFocused(text);
        return true;
      }),
      blocks,
      term.parser.registerOscHandler(9, (data) => {
        const next = oscProgress(data);
        if (next === undefined) return false;
        setProgress(next);
        return true;
      }),
      // The prompt of the app: what it knows of the shell, then where its first line is. Not from a running program.
      term.parser.registerOscHandler(7771, (data) => {
        if (pendingStart !== null) return true;
        if (data === "P") {
          ownPrompt = true;
          placeChips();
          onChipsRef.current();
          return true;
        }
        const info = promptInfo(data);
        if (info !== null) setShellInfo((last) => ({ info, prompts: (last?.prompts ?? 0) + 1 }));
        return true;
      }),
      term.parser.registerOscHandler(133, (data) => {
        if (debugEnabled()) {
          const { cursorX, cursorY, baseY, viewportY, type } = term.buffer.active;
          debugLog(
            "shell",
            `tab=${tab} osc133=${data.slice(0, 12)} pendingStart=${pendingStart !== null} anchor=${anchor !== null} cursor=${cursorX},${cursorY} baseY=${baseY} viewportY=${viewportY} buffer=${type}`,
          );
        }
        if (data === "C") {
          removeChips();
          if (sessionRef.current !== null) {
            pendingStart = performance.now();
            blocks.onOutput();
            onCommandStartRef.current();
          }
          return true;
        }
        if (data === "A") {
          blocks.onPrompt();
          // A program that was cut short leaves its bar behind.
          setProgress(null);
          if (prompt.onPromptMark()) promptIsBack();
          return true;
        }
        if (data === "B") {
          if (markedShell && sessionRef.current !== null) {
            markInputAnchor();
            fetchProject();
          }
          return true;
        }
        if (data !== "D" && !data.startsWith("D;")) return true;
        // A new line starts here and not at the B mark, which readline prints again when it redraws a line (Ctrl+L).
        // Keys typed before the shell's first prompt still count for its first line: readline echoes them there.
        if (prompts > 0) restartCount();
        const start = pendingStart;
        pendingStart = null;
        blocks.onEnd();
        const taken = pending;
        pending = null;
        const payload = data.slice(2);
        if (start === null || !/^\d+$/.test(payload)) return true;
        const exit = Number(payload);
        if (taken !== null && isSuggestable(exit)) recordCommand(taken.cmd, taken.cwd, exit);
        const ms = performance.now() - start;
        void logLine("INFO", "ui", `command session=${sessionRef.current} exit=${exit} ms=${Math.round(ms)}`);
        const separator = settingsRef.current.commandSeparator;
        if (separator !== "off") {
          const afterText = term.buffer.active.cursorX > 0;
          term.registerDecoration({ marker: term.registerMarker(0), width: term.cols })?.onRender((element) => {
            element.classList.add("tm-sep", `tm-sep-${separator}`, exit === 0 ? "tm-sep-ok" : "tm-sep-fail");
            // The prompt of the app has a blank row above it.
            element.classList.toggle("tm-sep-edge", linuxShell && !ownPrompt);
            element.classList.toggle("tm-sep-below", afterText);
          });
        }
        onCommandRef.current(exit, ms);
        return true;
      }),
    );
    const onPaste = (event: ClipboardEvent): void => {
      // xterm's own handler would send the text as it was copied, so every paste goes through here.
      event.preventDefault();
      event.stopPropagation();
      const copied = event.clipboardData?.getData("text/plain") ?? "";
      const items = Array.from(event.clipboardData?.items ?? []);
      if (copied === "") {
        // No text: save a pasted image to disk and paste its path, which Claude Code attaches as an
        // image. Its own clipboard read needs PowerShell, which this app never relies on.
        const image = items.find((item) => item.kind === "file" && item.type.startsWith("image/"))?.getAsFile();
        const id = sessionRef.current;
        if (id === null) return;
        lineCountable = false;
        if (image) {
          void pasteImage(id, image, term.modes.bracketedPasteMode);
        } else if (!IS_WINDOWS) {
          saveClipboardImage()
            .then((path) => {
              debugLog("paste", `tab=${tab} clipboard image=${path !== null}`);
              if (path !== null && !disposed) pastePath(id, path, term.modes.bracketedPasteMode);
            })
            .catch(logFailure("save_clipboard_image"));
        }
        return;
      }
      const text = pasteText(copied);
      if (!PLAIN_INPUT.test(text)) lineCountable = false;
      const multiline = /[\r\n]/.test(text);
      const confirm = settingsRef.current.confirmMultilinePaste && multiline;
      debugLog(
        "paste",
        `tab=${tab} len=${text.length} removed=${copied.length - text.length} multiline=${multiline} bracketedMode=${term.modes.bracketedPasteMode} confirm=${confirm} session=${sessionRef.current}`,
      );
      term.options.ignoreBracketedPasteMode = !multiline;
      if (confirm) setPendingPaste(text);
      else if (text !== "") term.paste(text);
    };
    container.addEventListener("paste", onPaste, { capture: true });

    // A click on the line being typed moves the shell cursor there, with arrow keys as if typed. Not the click that
    // brings the focus to the pane, nor one that selects text or goes to a program that reads the mouse.
    let press: { x: number; y: number } | null = null;
    const onPress = (event: MouseEvent): void => {
      const plain = event.button === 0 && event.detail === 1 && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey;
      const hadFocus = document.hasFocus() && document.activeElement === term.textarea;
      const onChip = event.target instanceof Element && event.target.closest(".tm-chips") !== null;
      press = plain && !onChip && hadFocus && !term.hasSelection() ? { x: event.clientX, y: event.clientY } : null;
    };
    const onRelease = (event: MouseEvent): void => {
      const from = press;
      press = null;
      const start = inputAnchor();
      const id = sessionRef.current;
      if (from === null || start === null || id === null || pendingStart !== null || !settingsRef.current.clickMovesCursor) return;
      if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > 3 || term.hasSelection()) return;
      const buffer = term.buffer.active;
      if (buffer.type !== "normal" || term.modes.mouseTrackingMode !== "none") return;
      const screen = container.querySelector(".xterm-screen")?.getBoundingClientRect();
      if (screen === undefined) return;
      const target = {
        x: Math.round(((from.x - screen.left) / screen.width) * term.cols - 0.25),
        y: buffer.viewportY + Math.floor(((from.y - screen.top) / screen.height) * term.rows),
      };
      const cursor = { x: buffer.cursorX, y: buffer.baseY + buffer.cursorY };
      const steps = stepsTo(buffer, term.cols, { x: start.x, y: start.marker.line }, cursor, target);
      if (steps === 0) return;
      lineCountable = false;
      const arrow = `\x1b${term.modes.applicationCursorKeysMode ? "O" : "["}${steps < 0 ? "D" : "C"}`;
      writeInput(id, arrow.repeat(Math.abs(steps)));
    };
    container.addEventListener("mousedown", onPress, { capture: true });
    container.addEventListener("mouseup", onRelease);
    const type: PaneActions["type"] = (words) => {
      const id = sessionRef.current;
      if (id === null || words.length === 0) return;
      if (words.includes(null)) {
        showNotice(REFUSED);
        return;
      }
      lineCountable = false;
      pastePath(id, `${words.join(" ")} `, term.modes.bracketedPasteMode);
      term.focus();
    };
    paneActions.set(tab, {
      jump: blocks.jump,
      copyOutput,
      pasteFiles: (paths) => type(paths.map((path) => shellPath(profile, path))),
      type,
      run: (command) => {
        const id = sessionRef.current;
        // A program that runs would take it as its input.
        if (id === null || pendingStart !== null || !PLAIN_INPUT.test(command)) return;
        dropAnchor();
        writeInput(id, `${CLEAR_LINE}${command}\r`);
        term.focus();
      },
    });

    const writeScrollback = (): Promise<void> => {
      if (!dirty) {
        return Promise.resolve();
      }
      dirty = false;
      const text = trimScrollback(
        serializer.serialize({
          scrollback: settingsRef.current.scrollback,
          excludeAltBuffer: true,
          excludeModes: true,
        }),
      );
      return invoke<void>("scrollback_save", { tab, text }).catch(
        (error: unknown) => {
          dirty = true;
          logFailure("scrollback_save")(error);
        },
      );
    };
    // One save in flight per tab: two overlapping writes share `<tab>.scrollback.tmp`, so one rename fails.
    let saving = Promise.resolve();
    const saveScrollback = (): Promise<void> => {
      saving = saving.then(writeScrollback);
      return saving;
    };
    scrollbackSavers.set(tab, saveScrollback);
    const saveTimer = window.setInterval(() => {
      void saveScrollback();
    }, SAVE_INTERVAL_MS);

    // Tauri delivers a message as `number[]` instead of an ArrayBuffer once its IPC fell back to postMessage. A throw
    // here would stop the Channel from delivering any later message to this tab, so it is caught and logged once.
    let outputFailureLogged = false;
    let drawn = 0;
    const ack = (bytes: number): void => {
      drawn += bytes;
      const id = sessionRef.current;
      if (drawn < ACK_BYTES || id === null) return;
      invoke("pty_ack", { id, bytes: drawn }).catch(logFailure("pty_ack"));
      drawn = 0;
    };
    const onOutput = new Channel<ArrayBuffer | number[]>((payload) => {
      if (disposed) return;
      try {
        const bytes = new Uint8Array(payload);
        dirty = true;
        noteOutput(tab);
        term.write(bytes, () => ack(bytes.length));
        if (!visibleRef.current && !activityRef.current && hasPrintableOutput(outputDecoder.decode(bytes))) {
          activityRef.current = true;
          onActivityRef.current();
        }
      } catch (error) {
        if (outputFailureLogged) return;
        outputFailureLogged = true;
        logFailure(`pty output tab=${tab}`)(error);
      }
    });
    const exitChannel = new Channel<number>((code) => {
      debugLog("pty", `tab=${tab} exit code=${code}`);
      sessionRef.current = null;
      // A command that ends the shell (e.g. `exit 0`) never reports OSC 133 D, so record it here.
      if (code === 0 && pending !== null) recordCommand(pending.cmd, pending.cwd, 0);
      pending = null;
      if (disposed) return;
      if (code !== 0) term.write(`\r\n\x1b[31m[process exited with code ${code}]\x1b[0m\r\n`);
      onExitRef.current(code);
    });

    const input: { id: number | null; pending: string[] } = { id: null, pending: [] };
    loadScrollback(restored, tab)
      .then((saved) => (saved !== null && !disposed ? writeRestored(term, saved.text, saved.savedAt) : undefined))
      .then(() => {
        listeners.push(
          term.onData((data) => {
            if (input.id === null) input.pending.push(data);
            else writeInput(input.id, data);
          }),
        );
        return invoke<number>("pty_spawn", {
          profile,
          tab,
          cwd,
          cols: term.cols,
          rows: term.rows,
          prompt: `${initial.promptChips ? "c" : ""}${initial.autoVenv ? "v" : ""}`,
          onOutput,
          onExit: exitChannel,
        });
      })
      .then((id) => {
        if (disposed) {
          killSession(id);
          return;
        }
        debugLog("pty", `tab=${tab} spawned session=${id} cols=${term.cols} rows=${term.rows}`);
        sessionRef.current = id;
        spawnedAt = performance.now();
        setSessionId(id);
        input.id = id;
        if (input.pending.length > 0) writeInput(id, input.pending.join(""));
        input.pending = [];
        if (focusedRef.current) term.focus();
        term.attachCustomKeyEventHandler((event) => {
          if (event.type === "keydown" && event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.altKey) {
            dropAnchor();
          }
          if (popupKey(event, id) || ghostKey(event, id)) return false;
          return handleShortcut(
            event,
            term,
            id,
            () => setFindOpen(true),
            (dir) => onSplitRef.current(dir),
            () => onClosePaneRef.current(),
            blocks.jump,
            copyOutput,
            claudeActiveRef.current,
          );
        });
        listeners.push(
          term.onResize(({ cols, rows }) => {
            if (resizing()) setSize(`${cols} × ${rows}`);
            invoke("pty_resize", { id, cols, rows }).catch(logFailure("pty_resize"));
          }),
        );
        observer = new ResizeObserver(() => {
          if (container.clientWidth > 0 && container.clientHeight > 0) {
            fit.fit();
          }
        });
        observer.observe(container);
      })
      .catch((error: unknown) => {
        logFailure("pty_spawn")(error);
        term.write(`\x1b[31m${describeError(error)}\x1b[0m\r\n`);
      });

    return () => {
      disposed = true;
      window.clearInterval(saveTimer);
      window.clearTimeout(debounce);
      window.clearTimeout(listTimer);
      scrollbackSavers.delete(tab);
      listeners.forEach((listener) => listener.dispose());
      anchor?.marker.dispose();
      disposeGhost();
      container.removeEventListener("paste", onPaste, { capture: true });
      container.removeEventListener("mousedown", onPress, { capture: true });
      container.removeEventListener("mouseup", onRelease);
      paneActions.delete(tab);
      observer?.disconnect();
      if (sessionRef.current !== null) {
        killSession(sessionRef.current);
      }
      term.dispose();
    };
  }, []);

  useEffect(() => {
    const term = termRef.current;
    const container = containerRef.current;
    if (term === null || container === null) {
      return;
    }
    term.options.fontFamily = fontStack(settings.fontFamily);
    term.options.fontSize = settings.fontSize;
    term.options.cursorStyle = settings.cursorStyle;
    term.options.cursorBlink = settings.cursorBlink;
    term.options.scrollback = settings.scrollback;
    term.options.minimumContrastRatio = settings.minContrast;
    term.options.theme = themeById(settings.theme).terminal;
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      fitRef.current?.fit();
    }
  }, [settings.fontFamily, settings.fontSize, settings.cursorStyle, settings.cursorBlink, settings.scrollback, settings.minContrast, settings.theme]);

  useEffect(() => {
    const term = termRef.current;
    if (term === null) return;
    const base = themeById(settings.theme).terminal;
    term.options.theme = findOpen ? { ...base, selectionBackground: activeMatchBackground(findColors) } : base;
  }, [findOpen, findColors, settings.theme]);

  useEffect(() => {
    const container = containerRef.current;
    if (!visible || container === null) {
      return;
    }
    activityRef.current = false;
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      fitRef.current?.fit();
    }
  }, [visible]);

  useEffect(() => {
    if (!focused) {
      return;
    }
    termRef.current?.focus();
    const refocus = (): void => {
      if (!overlayHasFocus()) termRef.current?.focus();
    };
    const refocusWhenShown = (): void => {
      if (document.visibilityState === "visible") refocus();
    };
    window.addEventListener("focus", refocus);
    document.addEventListener("visibilitychange", refocusWhenShown);
    return () => {
      window.removeEventListener("focus", refocus);
      document.removeEventListener("visibilitychange", refocusWhenShown);
    };
  }, [focused]);

  useEffect(() => {
    if (claudeActive) setResuming(false);
  }, [claudeActive]);

  // `claude -r <id>` resumes the conversation in the shell's current folder, whatever project it came from, so
  // the bar offers this tab's session only inside its own folder; elsewhere it offers that folder's newest session
  // not running in some tab (`claude_resume_target`), as does a tab that never had one. Checked again when Claude exits, since a session has no
  // transcript before its first prompt.
  const [target, setTarget] = useState<{ key: string; id: string; title: string | null } | null>(null);
  // A session of another tab whose offer the user dismissed in this pane.
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const resumeKey = cwd === null || (claudeSession === null && !offerFolder) ? null : `${claudeSession ?? ""}\n${cwd}\n${runningSessions}\n${takenSessions}`;
  useEffect(() => {
    if (cwd === null || resumeKey === null || claudeActive) return;
    let stale = false;
    const exclude = [
      ...runningSessions.split(","),
      // Its own session, if another tab also has it, is still its own.
      ...takenSessions.split(",").filter((id) => id !== claudeSession),
    ];
    invoke<{ id: string; title: string | null } | null>("claude_resume_target", {
      session: claudeSession,
      cwd: hostPath(profile, cwd),
      exclude,
    })
      .then((found) => {
        const kind = found === null ? "none" : found.id === claudeSession ? "own" : "folder";
        debugLog("claude", `tab=${tab} resume target=${kind} session=${found?.id.slice(0, 8) ?? "-"}`);
        if (!stale) setTarget(found === null ? null : { key: resumeKey, id: found.id, title: found.title });
      })
      .catch((error: unknown) => {
        logFailure("claude_resume_target")(error);
        if (!stale) setTarget(claudeSession === null ? null : { key: resumeKey, id: claudeSession, title: null });
      });
    return () => {
      stale = true;
    };
  }, [claudeSession, cwd, resumeKey, runningSessions, takenSessions, claudeActive, profile, tab]);
  const offer = target !== null && target.key === resumeKey && target.id !== dismissedId ? target : null;
  const offerTitle = offer === null ? null : offer.id === claudeSession ? claudeTitle : offer.title;

  useEffect(() => {
    // A start command waits for the shell's first prompt, so the typed line is not eaten by its startup.
    if (startCommand === undefined || sessionId === null || !shellReady) {
      return;
    }
    if (startCommand.kind === "resume") {
      setResuming(true);
      invoke("claude_resume", { id: sessionId, session: startCommand.session }).catch(logFailure("claude_resume"));
    } else if (startCommand.kind === "switch") {
      // No Enter: a draft or an open Claude menu would take it; the user sends the line after seeing it.
      writeInput(sessionId, `/resume ${startCommand.session}`);
      termRef.current?.focus();
    } else if (startCommand.kind === "named") {
      invoke("claude_named", { id: sessionId, name: startCommand.name, like: startCommand.like }).catch(logFailure("claude_named"));
    } else {
      invoke("claude_worktree", { id: sessionId, name: startCommand.name, like: startCommand.like }).catch(logFailure("claude_worktree"));
    }
    onStartCommandDoneRef.current();
  }, [startCommand, sessionId, shellReady]);

  const resumeClaude = (): void => {
    const id = sessionRef.current;
    if (id === null || offer === null || resuming) {
      return;
    }
    setResuming(true);
    invoke("claude_resume", { id, session: offer.id }).catch(logFailure("claude_resume"));
    termRef.current?.focus();
  };

  const dismissClaude = (): void => {
    // The tab's own session goes to its history; another tab's session is only hidden in this pane.
    if (offer !== null && offer.id !== claudeSession) setDismissedId(offer.id);
    else onDismissClaudeRef.current();
    termRef.current?.focus();
  };

  const confirmPaste = (text: string): void => {
    termRef.current?.paste(text);
    setPendingPaste(null);
    termRef.current?.focus();
  };

  const cancelPaste = (): void => {
    setPendingPaste(null);
    termRef.current?.focus();
  };

  return (
    <div className="pane" style={{ display: visible ? undefined : "none" }}>
      <div ref={containerRef} className="terminal-view" />
      {suggestView !== null && termRef.current !== null && <SuggestPopup term={termRef.current} view={suggestView} />}
      {focused &&
        offer !== null &&
        !claudeActive &&
        !commandRunning &&
        shellReady &&
        resumeSlot !== null &&
        createPortal(
          <div className="status-bar-resume" role="status">
            <span className="status-bar-resume-icon" aria-hidden="true">
              ✳
            </span>
            <span className="status-bar-resume-text" title={offerTitle ?? undefined}>
              {offerTitle ? `Previous Claude session: ${offerTitle}` : "Previous Claude session"}
            </span>
            <button type="button" className="status-bar-resume-go" onClick={resumeClaude} disabled={resuming}>
              {resuming ? "Starting…" : "Resume"}
            </button>
            <button
              type="button"
              className="status-bar-resume-close"
              aria-label="Dismiss"
              title="Dismiss"
              onClick={dismissClaude}
            >
              ×
            </button>
          </div>,
          resumeSlot,
        )}
      {findOpen && searchRef.current !== null && (
        <FindBox
          search={searchRef.current}
          colors={findColors}
          onClose={() => {
            setFindOpen(false);
            termRef.current?.clearSelection();
            termRef.current?.focus();
          }}
        />
      )}
      {settings.promptChips && shellInfo !== null && cwd !== null && (
        <PromptChips
          host={visible ? chipHost : null}
          shown={settings.chips}
          cwd={cwd}
          branch={branch}
          info={shellInfo.info}
          moment={String(shellInfo.prompts)}
          onRun={(command) => paneActions.get(tab)?.run(command)}
          onRefused={() => showNotice(REFUSED)}
          onChanges={onChanges}
          onLeave={() => termRef.current?.focus()}
        />
      )}
      {size !== null && <div className="pane-size">{size}</div>}
      {notice !== null && (
        <div className="pane-notice" role="status">
          {notice}
        </div>
      )}
      {pendingPaste !== null && (
        <CloseDialog
          message="Paste text with multiple lines into the terminal?"
          confirmLabel="Paste"
          onCancel={cancelPaste}
          onConfirm={() => confirmPaste(pendingPaste)}
        />
      )}
    </div>
  );
}
