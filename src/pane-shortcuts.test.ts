// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { handleShortcut, type PaneKeys } from "./pane-shortcuts";

vi.mock("@tauri-apps/api/core", () => ({ invoke: () => Promise.resolve() }));

const did: string[] = [];
afterEach(() => {
  did.length = 0;
});

/** Presses `combo` in a pane that notes in `did` what it does. */
function press(combo: string, { type = "keydown", selected = false, inClaude = false } = {}): { toShell: boolean; prevented: boolean } {
  const parts = combo.split("+");
  const key = parts.at(-1) ?? "";
  let prevented = false;
  const event = {
    type,
    key,
    code: key === "Tab" ? "Tab" : /^\d$/.test(key) ? `Digit${key}` : "",
    ctrlKey: parts.includes("ctrl"),
    altKey: parts.includes("alt"),
    shiftKey: parts.includes("shift"),
    metaKey: false,
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as KeyboardEvent;
  const pane: PaneKeys = {
    term: { hasSelection: () => selected, getSelection: () => "text", clearSelection: () => did.push("clear") },
    inClaude,
    send: (data) => did.push(`send ${JSON.stringify(data)}`),
    find: () => did.push("find"),
    split: (dir) => did.push(`split ${dir}`),
    close: () => did.push("close"),
    jump: (step) => did.push(`jump ${step}`),
    copyOutput: () => did.push("copy output"),
  };
  return { toShell: handleShortcut(event, pane), prevented };
}

test("a key of the pane acts once, when it goes down, and never reaches the shell", () => {
  const keys = {
    "ctrl+f": "find",
    "ctrl+shift+F": "find",
    "alt+shift+ArrowRight": "split row",
    "alt+shift+ArrowDown": "split column",
    "ctrl+shift+W": "close",
    "ctrl+shift+PageUp": "jump -1",
    "ctrl+shift+PageDown": "jump 1",
    "ctrl+shift+O": "copy output",
  };
  for (const [combo, action] of Object.entries(keys)) {
    for (const type of ["keydown", "keypress", "keyup"]) expect(press(combo, { type })).toEqual({ toShell: false, prevented: true });
    expect(did.splice(0)).toEqual([action]);
  }
});

test("the keys of the window and of the browser are left to them", () => {
  for (const combo of ["F2", "shift+F2", "ctrl+v", "ctrl+k", "ctrl+t", "ctrl+shift+T", "ctrl+shift+G", "ctrl+shift+H", "ctrl+Tab", "ctrl+shift+Tab", "ctrl+3", "ctrl+0", "ctrl+shift+ArrowLeft"]) {
    expect(press(combo), combo).toEqual({ toShell: false, prevented: false });
  }
  expect(did).toEqual([]);
});

test("what is not a shortcut goes to the shell", () => {
  for (const combo of ["a", "Enter", "Tab", "shift+Tab", "ctrl+c", "ctrl+z", "ctrl+r", "ctrl+w", "alt+f", "ArrowUp", "ctrl+ArrowLeft", "PageUp"]) {
    expect(press(combo), combo).toEqual({ toShell: true, prevented: false });
  }
  expect(did).toEqual([]);
});

test("Shift+Enter goes on in another line, and Ctrl+Z undoes in Claude instead of stopping it", () => {
  expect(press("shift+Enter").toShell).toBe(false);
  expect(press("ctrl+z", { inClaude: true })).toEqual({ toShell: false, prevented: true });
  expect(did).toEqual([String.raw`send "\\\r"`, String.raw`send "\u001f"`]);
});

test("Ctrl+C copies a selection instead of stopping the program", () => {
  vi.useFakeTimers();
  expect(press("ctrl+c", { selected: true })).toEqual({ toShell: false, prevented: false });
  vi.runAllTimers();
  vi.useRealTimers();
  expect(did).toEqual(["clear"]);
});

test("the Esc or Enter that closed a dialog does not reach the shell", () => {
  for (const key of ["Escape", "Enter"]) {
    expect(press(key).toShell).toBe(true);
    expect(press(key, { type: "keypress" }).toShell).toBe(false);
  }
  expect(press("a", { type: "keypress" }).toShell).toBe(true);
});
