import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Channel, invoke } from "@tauri-apps/api/core";
import { Terminal, type IDecoration, type IDisposable } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { describeError, logFailure, logLine } from "./app-log";
import { isSuggestable, recordableCommand } from "./autocomplete";
import { stepsTo } from "./click-cursor";
import { copyText, copyWhenFocused, saveClipboardImage } from "./clipboard";
import { CloseDialog } from "./close-dialog";
import { watchCommands } from "./command-blocks";
import { recordCommand } from "./command-history";
import { debugEnabled, debugLog } from "./debug-log";
import { readWebglDim } from "./dim-text";
import { activeMatchBackground, FindBox, type FindColors } from "./find-box";
import { sendCommittedText } from "./ime-input";
import { openPath } from "./open-path";
import { osc52Text } from "./osc52";
import { noteOutput } from "./output-clock";
import { handleShortcut } from "./pane-shortcuts";
import { pasteText } from "./paste-text";
import { hostPath, registerPathLinks, type PathLink } from "./path-links";
import { IS_WINDOWS } from "./platform";
import { hasPrintableOutput } from "./printable-output";
import { oscProgress, type Progress } from "./progress";
import { PromptChips } from "./prompt-chips";
import { FOCUS_BACK } from "./focus-back";
import { promptInfo, type PromptInfo } from "./prompt-info";
import { CLEAR_LINE, killSession, pasteImage, pastePath, PLAIN_INPUT, writeInput } from "./pty-session";
import { softwareRendering } from "./rendering";
import { resizing } from "./resize-hint";
import { keepScrollback, replayScrollback } from "./scrollback";
import { fontStack, type Settings } from "./settings";
import { watchPrompt } from "./shell-prompt";
import { shellPath } from "./shell-word";
import { watchSuggest } from "./suggest";
import { SuggestPopup, type SuggestView } from "./suggest-popup";
import { dynamicTitle, isAnswerKey, titleBranch, titleCwd, type StartCommand } from "./tab-state";
import { themeOf } from "./custom-themes";

/** How much drawn output is reported at a time to the backend, which stops reading a terminal the window cannot keep up with. */
const ACK_BYTES = 128 * 1024;
/** Most output kept to be drawn later while the window is hidden, where the browser lets a page do little. */
const HIDDEN_BYTES = 32 * 1024 * 1024;
/** How long a short notice stays on screen. */
export const NOTICE_MS = 3000;
/** A notice that asks for a change in a file stays longer. */
const LOST_PROMPT_MS = 15_000;
const LOST_PROMPT =
  'One of your bash files replaces PROMPT_COMMAND, so the app cannot know the folder nor the commands of its tabs. Add to it instead: PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND;} your command"';
/** Whether the user was told, which is done once. */
let lostPromptTold = false;
/** How long the size of a pane stays shown after its last change. */
const SIZE_MS = 700;
const OVERLAY_ROOTS = ".find-box, .tab-menu, .profile-picker";
const REFUSED = "That name has characters a command cannot carry";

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
const outputDecoder = new TextDecoder();

function loadWebgl(term: Terminal): void {
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch (error) {
    logFailure("webgl renderer")(error);
  }
}

/** Whether the keyboard belongs to something over the panes. */
function overlayHasFocus(): boolean {
  if (document.querySelector('[aria-modal="true"]') !== null) return true;
  const active = document.activeElement;
  if (active === null) {
    return false;
  }
  const isField = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  return (isField && active.closest(".xterm") === null) || active.closest(OVERLAY_ROOTS) !== null;
}

interface TerminalPaneProps {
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
 * reported through `onStartCommandDone`. A `focused` pane holds the keyboard focus and regains it when the window does, or when a dialog closes.
 * Alt+Shift+ArrowRight / Alt+Shift+ArrowDown request a split through `onSplit`, Ctrl+Shift+W a close through
 * `onClosePane`. Font family and size, cursor, scrollback and theme
 * follow `settings` live; `settings` also enables copy on select and the multi-line paste confirmation.
 * Ctrl+click opens a URL in the browser, and a file path resolved against the shell cwd either as a
 * markdown viewer through `onOpenDoc` (`.md` files) or in VS Code at its line and column.
 * Commands the shell reports through OSC 133 get a separator below their output and are reported with
 * their exit code and duration through `onCommand`, and their start through `onCommandStart`. The keys that answer a
 * prompt of Claude Code (see `isAnswerKey`) are reported through `onAnswerKey`, whatever runs in the pane.
 */
export function TerminalPane(props: Readonly<TerminalPaneProps>) {
  const { profile, tab, cwd, restored, claudeSession, offerFolder, claudeTitle, claudeActive } = props;
  const { runningSessions, takenSessions, commandRunning, branch, startCommand, visible, focused, settings, resumeSlot } = props;
  /** The props of now, for what the terminal calls later. */
  const latest = useRef(props);
  latest.current = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const sessionRef = useRef<number | null>(null);
  const cwdRef = useRef(cwd);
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
  const showNotice = (text: string, ms = NOTICE_MS): void => {
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    setNotice(text);
    noticeTimer.current = window.setTimeout(() => {
      noticeTimer.current = null;
      setNotice(null);
    }, ms);
  };
  useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );
  const theme = themeOf(settings);
  const findColors = useMemo((): FindColors => ({ background: theme.terminal.background, match: theme.ui.warning, active: theme.ui.accent }), [theme]);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) {
      return;
    }

    const initial = latest.current.settings;
    const term = new Terminal({
      theme: themeOf(initial).terminal,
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
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(container);
    if (!softwareRendering()) {
      readWebglDim(term, () => ({ theme: themeOf(latest.current.settings), least: latest.current.settings.minContrast }));
      loadWebgl(term);
    }
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    let disposed = false;
    let observer: ResizeObserver | null = null;
    /** Whether the shell marks its prompts and commands with OSC 133 (a WSL shell that is not bash prints nothing). */
    const markedShell = profile === "bash" || profile.startsWith("wsl:");
    const linuxShell = !IS_WINDOWS || profile.startsWith("wsl:");
    const prompt = watchPrompt(markedShell);
    // The shell prompt is back: Claude is not running, and a pending resume ended without starting.
    const promptIsBack = (): void => {
      latest.current.onShellPrompt();
      setResuming(false);
      setShellReady(true);
    };
    const openLink = (link: PathLink): void => {
      const from = cwdRef.current;
      openPath(hostPath(profile, link.path), from === null ? null : hostPath(profile, from), latest.current.onOpenDoc, link.line, link.col)
        .then((found) => {
          if (!found) showNotice(`File not found: ${link.path}`);
        })
        .catch(logFailure("resolve_path"));
    };
    const listeners: IDisposable[] = [
      ...(IS_WINDOWS ? [] : [sendCommittedText(term)]),
      term.onTitleChange((raw) => {
        const title = dynamicTitle(raw);
        if (title !== null) latest.current.onTitle(title);
        const current = titleCwd(raw);
        debugLog("shell", `tab=${tab} title tm=${current !== null} dynamic=${title !== null} len=${raw.length}`);
        if (current !== null) {
          cwdRef.current = current;
          latest.current.onCwd(current);
          latest.current.onBranch(titleBranch(raw));
          if (prompt.onTitle()) promptIsBack();
        }
      }),
      term.onSelectionChange(() => {
        if (latest.current.settings.copyOnSelect && term.hasSelection()) {
          copyText(term.getSelection()).catch(logFailure("clipboard_write"));
        }
      }),
      registerPathLinks(term, openLink, (url) => {
        // With mouse tracking on, the click also reaches the app (Claude Code), which opens the URL itself.
        const tracking = term.modes.mouseTrackingMode !== "none";
        debugLog("link", `tab=${tab} url open tracking=${tracking}`);
        if (!tracking) invoke("open_url", { url }).catch(logFailure("open_url"));
      }, linuxShell),
    ];
    let pendingStart: number | null = null;
    let pending: { cmd: string; cwd: string } | null = null;
    // Lost-keystroke detector (open bug: "claude" ran as "laude"): characters typed since the prompt, counts only.
    let lineSent = 0;
    let lineCountable = true;
    let prompts = 0;
    /** Whether the shell ever told of a prompt: without that it would not tell of the end of a command either. */
    let prompted = false;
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
      latest.current.onProgress(next);
    };
    const send = (data: string): void => {
      if (sessionRef.current === null) return;
      lineCountable = false;
      writeInput(sessionRef.current, data);
    };
    const suggest = watchSuggest(term, {
      tab,
      profile,
      cwd: () => cwdRef.current,
      running: () => pendingStart !== null,
      send,
      onView: setSuggestView,
    });

    // The shell echoed fewer characters than were typed since its prompt: a keystroke was lost downstream of xterm.
    const checkInputLoss = (): void => {
      if (!lineCountable || lineSent === 0 || pendingStart !== null) return;
      const shown = suggest.line();
      if (shown === null || [...shown].length >= lineSent) return;
      const sinceSpawn = spawnedAt === null ? "-" : String(Math.round(performance.now() - spawnedAt));
      void logLine(
        "WARN",
        "input",
        // gap_ms: Enter right after the last key may beat a slow echo; such a line is not proof of a loss.
        `lost tab=${tab} session=${sessionRef.current} sent=${lineSent} shown=${[...shown].length} prompt=${prompts} since_spawn_ms=${sinceSpawn} gap_ms=${Math.round(performance.now() - lastKeyAt)}`,
      );
    };
    listeners.push(
      // Only keys that edit the line (Tab, arrows, Backspace) make its count unknown. onData also carries what xterm
      // sends by itself, such as mouse reports and replies to queries, and a program can ask for those at will.
      term.onKey(({ key }) => {
        if (key !== "\r" && !PLAIN_INPUT.test(key)) lineCountable = false;
      }),
      term.onData((data) => {
        blocks.release();
        if (isAnswerKey(data)) latest.current.onAnswerKey();
        if (data !== "\r") {
          if (PLAIN_INPUT.test(data)) {
            lineSent += [...data].length;
            lastKeyAt = performance.now();
          }
        } else {
          debugLog("input", `tab=${tab} enter pendingStart=${pendingStart !== null} anchor=${suggest.start() !== null}`);
          checkInputLoss();
          if (pendingStart === null) {
            const line = suggest.line();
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
          suggest.end();
        }
      }),
      suggest,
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
          // Ctrl+L cleared the line it was on.
          if (blocks.lastPrompt() === null) blocks.onPrompt();
          placeChips();
          latest.current.onChips();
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
            `tab=${tab} osc133=${data.slice(0, 12)} pendingStart=${pendingStart !== null} anchor=${suggest.start() !== null} cursor=${cursorX},${cursorY} baseY=${baseY} viewportY=${viewportY} buffer=${type}`,
          );
        }
        if (data === "C") {
          if (!prompted) {
            if (lostPromptTold) return true;
            lostPromptTold = true;
            void logLine("WARN", "shell", `tab=${tab} ${LOST_PROMPT}`);
            showNotice(LOST_PROMPT, LOST_PROMPT_MS);
            return true;
          }
          removeChips();
          if (sessionRef.current !== null) {
            pendingStart = performance.now();
            blocks.onOutput();
            latest.current.onCommandStart();
          }
          return true;
        }
        if (data === "A") {
          prompted = true;
          blocks.onPrompt();
          // A program that was cut short leaves its bar behind.
          setProgress(null);
          if (prompt.onPromptMark()) promptIsBack();
          return true;
        }
        if (data === "B") {
          if (markedShell && sessionRef.current !== null) {
            // Ctrl+L took the line the prompt was on, and printed it alone on the screen.
            if (pendingStart === null && blocks.lastPrompt() === null) blocks.onPrompt(true);
            suggest.begin();
            prompts += 1;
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
        const separator = latest.current.settings.commandSeparator;
        if (separator !== "off") {
          const afterText = term.buffer.active.cursorX > 0;
          term.registerDecoration({ marker: term.registerMarker(0), width: term.cols })?.onRender((element) => {
            element.classList.add("tm-sep", `tm-sep-${separator}`, exit === 0 ? "tm-sep-ok" : "tm-sep-fail");
            // The prompt of the app has a blank row above it.
            element.classList.toggle("tm-sep-edge", linuxShell && !ownPrompt);
            element.classList.toggle("tm-sep-below", afterText);
          });
        }
        latest.current.onCommand(exit, ms);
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
      const confirm = latest.current.settings.confirmMultilinePaste && multiline;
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
      const start = suggest.start();
      if (from === null || start === null || pendingStart !== null || !latest.current.settings.clickMovesCursor) return;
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
      const arrow = `\x1b${term.modes.applicationCursorKeysMode ? "O" : "["}${steps < 0 ? "D" : "C"}`;
      send(arrow.repeat(Math.abs(steps)));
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
        suggest.end();
        writeInput(id, `${CLEAR_LINE}${command}\r`);
        term.focus();
      },
    });

    const scrollback = keepScrollback(term, tab, blocks.lastPrompt);

    // Tauri delivers a message as `number[]` instead of an ArrayBuffer once its IPC fell back to postMessage. A throw
    // here would stop the Channel from delivering any later message to this tab, so it is caught and logged once.
    let outputFailureLogged = false;
    let undrawn = 0;
    let taken = 0;
    // Tells the backend what it may replace with more output: what was drawn or, while hidden, what came.
    const ack = (bytes: number): void => {
      taken += bytes;
      const id = sessionRef.current;
      if (taken < ACK_BYTES || id === null) return;
      invoke("pty_ack", { id, bytes: taken }).catch(logFailure("pty_ack"));
      taken = 0;
    };
    const onOutput = new Channel<ArrayBuffer | number[]>((payload) => {
      if (disposed) return;
      try {
        const bytes = new Uint8Array(payload);
        scrollback.changed();
        noteOutput(tab);
        undrawn += bytes.length;
        // A program must not wait for a window that nobody sees: there xterm draws for some milliseconds each second.
        const early = document.hidden && undrawn < HIDDEN_BYTES;
        if (early) ack(bytes.length);
        term.write(bytes, () => {
          undrawn -= bytes.length;
          if (!early) ack(bytes.length);
        });
        if (!latest.current.visible && !activityRef.current && hasPrintableOutput(outputDecoder.decode(bytes))) {
          activityRef.current = true;
          latest.current.onActivity();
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
      latest.current.onExit(code);
    });

    const input: { id: number | null; pending: string[] } = { id: null, pending: [] };
    (restored ? replayScrollback(term, tab, () => disposed) : Promise.resolve())
      .then(() => {
        if (disposed) return null;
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
        if (id === null) return;
        if (disposed) {
          killSession(id);
          return;
        }
        debugLog("pty", `tab=${tab} spawned session=${id} cols=${term.cols} rows=${term.rows}`);
        sessionRef.current = id;
        // What was drawn before there was a session to tell.
        ack(0);
        spawnedAt = performance.now();
        setSessionId(id);
        input.id = id;
        if (input.pending.length > 0) writeInput(id, input.pending.join(""));
        input.pending = [];
        if (latest.current.focused) term.focus();
        term.attachCustomKeyEventHandler((event) => {
          if (event.type === "keydown" && event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.altKey) {
            suggest.end();
          }
          if (suggest.onKey(event)) return false;
          return handleShortcut(event, {
            term,
            inClaude: latest.current.claudeActive,
            send: (data) => writeInput(id, data),
            find: () => setFindOpen(true),
            split: latest.current.onSplit,
            close: latest.current.onClosePane,
            jump: blocks.jump,
            copyOutput,
          });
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
      scrollback.dispose();
      listeners.forEach((listener) => listener.dispose());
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
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      fitRef.current?.fit();
    }
  }, [settings.fontFamily, settings.fontSize, settings.cursorStyle, settings.cursorBlink, settings.scrollback, settings.minContrast]);

  // A hidden terminal takes its colors when it is shown: while a theme is made they change many times a second.
  useEffect(() => {
    const term = termRef.current;
    if (term === null || !visible) return;
    term.options.theme = findOpen ? { ...theme.terminal, selectionBackground: activeMatchBackground(findColors) } : theme.terminal;
  }, [findOpen, findColors, theme, visible]);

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
    window.addEventListener(FOCUS_BACK, refocus);
    document.addEventListener("visibilitychange", refocusWhenShown);
    return () => {
      window.removeEventListener("focus", refocus);
      window.removeEventListener(FOCUS_BACK, refocus);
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
    latest.current.onStartCommandDone();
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
    else latest.current.onDismissClaude();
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
          onChanges={props.onChanges}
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
