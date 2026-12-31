// @vitest-environment jsdom
import { expect, test } from "vitest";
import { ignoreMiddlePaste } from "./middle-paste";

test("the middle button pastes nothing, and the keyboard and the menu of the right button still do", () => {
  ignoreMiddlePaste();
  let pasted = 0;
  document.body.addEventListener("paste", () => pasted++);
  const send = (event: Event): boolean => document.body.dispatchEvent(event);
  const paste = (): boolean => send(new Event("paste", { bubbles: true, cancelable: true }));

  send(new MouseEvent("mousedown", { button: 1, bubbles: true }));
  expect(paste()).toBe(false);
  expect(pasted).toBe(0);
  send(new KeyboardEvent("keydown", { key: "v", ctrlKey: true, bubbles: true }));
  expect(paste()).toBe(true);
  send(new MouseEvent("mousedown", { button: 1, bubbles: true }));
  send(new MouseEvent("mousedown", { button: 2, bubbles: true }));
  expect(paste()).toBe(true);
  expect(pasted).toBe(2);
});
