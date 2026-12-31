import { expect, test } from "vitest";
import { windowShortcut } from "./shortcuts";

function press(key: string, code: string, mods: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean } = { ctrlKey: true }) {
  return windowShortcut({ ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, key, code, ...mods });
}

test("reads tab, zoom and pane keys", () => {
  expect(press("3", "Digit3")).toEqual({ kind: "tab", index: 2 });
  expect(press("+", "BracketRight")).toEqual({ kind: "zoom", step: 1 });
  expect(press("+", "Equal", { ctrlKey: true, shiftKey: true })).toEqual({ kind: "zoom", step: 1 });
  expect(press("-", "Slash")).toEqual({ kind: "zoom", step: -1 });
  expect(press("0", "Digit0")).toEqual({ kind: "zoom", step: 0 });
  expect(press("ArrowUp", "ArrowUp", { ctrlKey: true, shiftKey: true })).toEqual({ kind: "pane", direction: "up" });
});

test("leaves the keys of the terminal alone", () => {
  expect(press("3", "Digit3", {})).toBeNull();
  expect(press("ArrowUp", "ArrowUp")).toBeNull();
  expect(press("_", "Minus", { ctrlKey: true, shiftKey: true })).toBeNull();
  expect(press("3", "Digit3", { ctrlKey: true, altKey: true })).toBeNull();
});
