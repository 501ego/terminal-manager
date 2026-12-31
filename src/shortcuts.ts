import type { PaneDirection } from "./pane-layout";

/** What a key asks of the window, whatever pane has the focus. */
export type WindowShortcut =
  | { kind: "tab"; index: number }
  | { kind: "zoom"; step: -1 | 0 | 1 }
  | { kind: "pane"; direction: PaneDirection };

const ARROWS: Readonly<Record<string, PaneDirection>> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };

/**
 * Reads Ctrl+1 to Ctrl+9 (a tab by its place), Ctrl with + - 0 (font size) and Ctrl+Shift+arrows (the pane beside).
 * Ctrl+Shift+- stays with the terminal: it is the undo of bash.
 */
export function windowShortcut(event: Pick<KeyboardEvent, "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "key" | "code">): WindowShortcut | null {
  if (!event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.shiftKey && event.key in ARROWS) return { kind: "pane", direction: ARROWS[event.key] };
  if (event.key === "+" || (event.key === "=" && !event.shiftKey)) return { kind: "zoom", step: 1 };
  if (event.shiftKey) return null;
  if (event.key === "-") return { kind: "zoom", step: -1 };
  if (event.key === "0") return { kind: "zoom", step: 0 };
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
  return digit === null ? null : { kind: "tab", index: Number(digit[1]) - 1 };
}
