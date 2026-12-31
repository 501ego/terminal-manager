// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test } from "vitest";
import { trapTab } from "./focus-trap";

const MODAL = '<div role="dialog" aria-modal="true"><button id="first"></button><button disabled></button><input id="last"></div>';

beforeEach(() => window.addEventListener("keydown", trapTab, true));
afterEach(() => {
  window.removeEventListener("keydown", trapTab, true);
  document.body.replaceChildren();
});

/** Presses Tab with `from` focused; returns the id then focused and whether the browser would still move the focus. */
function tab(from: string, shiftKey = false): [string | undefined, boolean] {
  document.getElementById(from)?.focus();
  const moves = window.dispatchEvent(new KeyboardEvent("keydown", { key: shiftKey ? "Unidentified" : "Tab", code: "Tab", shiftKey, cancelable: true }));
  return [document.activeElement?.id, moves];
}

test("wraps at both ends of the modal and leaves the steps between to the browser", () => {
  document.body.innerHTML = `<button id="behind"></button>${MODAL}`;
  expect(tab("last")).toEqual(["first", false]);
  expect(tab("first", true)).toEqual(["last", false]);
  expect(tab("first")).toEqual(["first", true]);
});

test("brings back a focus that is behind the modal", () => {
  document.body.innerHTML = `<button id="behind"></button>${MODAL}`;
  expect(tab("behind")).toEqual(["first", false]);
});

test("follows the topmost of two modals", () => {
  document.body.innerHTML = `${MODAL}<div aria-modal="true"><button id="top"></button></div>`;
  expect(tab("last")).toEqual(["top", false]);
});

test("does nothing without a modal", () => {
  document.body.innerHTML = '<button id="behind"></button>';
  expect(tab("behind")).toEqual(["behind", true]);
});
