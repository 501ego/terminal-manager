import type { Terminal } from "@xterm/xterm";
import { logFailure } from "./app-log";
import { copyText } from "./clipboard";
import { windowShortcut } from "./shortcuts";

/** Ctrl+_, the undo of Claude Code. Its Ctrl+Z leaves it stopped behind the shell, which looks like a crash. */
const CLAUDE_UNDO = "\x1f";
const LINE_CONTINUATION = "\\\r";
/** Keys left to the browser, which pastes, and to the window: palette, new tab, changes, history and reopen. */
const NOT_FOR_THE_SHELL = new Set(["ctrl+v", "ctrl+k", "ctrl+t", "ctrl+shift+g", "ctrl+shift+h", "ctrl+shift+t"]);

/** The terminal of a pane and what its keys can do. */
export interface PaneKeys {
  term: Pick<Terminal, "hasSelection" | "getSelection" | "clearSelection">;
  /** Whether Claude Code runs in it. */
  inClaude: boolean;
  send: (data: string) => void;
  find: () => void;
  split: (dir: "row" | "column") => void;
  close: () => void;
  /** Goes to the command before (-1) or after (+1) the one shown. */
  jump: (step: -1 | 1) => void;
  copyOutput: () => void;
}

/** `event` as text, as in `ctrl+shift+f`. */
function comboOf(event: KeyboardEvent): string {
  const modifiers = [event.ctrlKey && "ctrl", event.altKey && "alt", event.shiftKey && "shift", event.metaKey && "meta"];
  return [...modifiers.filter(Boolean), event.key.toLowerCase()].join("+");
}

function actionOf(combo: string, pane: PaneKeys): (() => void) | null {
  switch (combo) {
    case "ctrl+f":
    case "ctrl+shift+f":
      return pane.find;
    case "alt+shift+arrowright":
      return () => pane.split("row");
    case "alt+shift+arrowdown":
      return () => pane.split("column");
    case "ctrl+shift+w":
      return pane.close;
    case "ctrl+shift+pageup":
      return () => pane.jump(-1);
    case "ctrl+shift+pagedown":
      return () => pane.jump(1);
    case "ctrl+shift+o":
      return pane.copyOutput;
    case "ctrl+shift+c":
      return () => {
        if (pane.term.hasSelection()) copyText(pane.term.getSelection()).then(() => pane.term.clearSelection(), logFailure("clipboard_write"));
      };
    case "ctrl+z":
      return pane.inClaude ? () => pane.send(CLAUDE_UNDO) : null;
    default:
      return null;
  }
}

/**
 * Runs what `event` asks of its pane; true when the key is for the shell instead. Besides `actionOf`: Shift+Enter
 * continues the line in bash, and Ctrl+C copies the selection when there is one, as the browser does it.
 */
export function handleShortcut(event: KeyboardEvent, pane: PaneKeys): boolean {
  // WebKit gives the keypress to what has the focus after the keydown, so the Esc that closed a menu would interrupt
  // Claude. Of its own keys, the terminal takes these two at the keydown.
  if (event.type === "keypress" && (event.key === "Escape" || event.key === "Enter")) return false;
  const pressed = event.type === "keydown";
  const combo = comboOf(event);
  const action = actionOf(combo, pane);
  if (action !== null) {
    event.preventDefault();
    if (pressed) action();
    return false;
  }
  if (combo === "shift+enter") {
    if (pressed) pane.send(LINE_CONTINUATION);
    return false;
  }
  if (combo === "ctrl+c" && pane.term.hasSelection()) {
    if (pressed) setTimeout(() => pane.term.clearSelection(), 0);
    return false;
  }
  // By `code`, as WebKitGTK leaves the `key` of Shift+Tab unidentified.
  const switchesTab = event.code === "Tab" && event.ctrlKey && !event.altKey && !event.metaKey;
  const renamesTab = event.key === "F2";
  return !switchesTab && !renamesTab && !NOT_FOR_THE_SHELL.has(combo) && windowShortcut(event) === null;
}
