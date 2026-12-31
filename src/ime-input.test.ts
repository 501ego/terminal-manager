// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { sendCommittedText } from "./ime-input";

let term: Terminal;
let sent: string[];

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  const container = document.createElement("div");
  document.body.append(container);
  term = new Terminal();
  term.open(container);
  sent = [];
  term.onData((data) => sent.push(data));
});

afterEach(() => {
  term.dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function fire(event: Event): void {
  term.textarea?.dispatchEvent(event);
}

function key(keyCode: number): void {
  fire(new KeyboardEvent("keydown", { key: "Unidentified", keyCode, bubbles: true, cancelable: true }));
}

function insert(inputType: string, data: string | null, value: string): void {
  if (term.textarea) term.textarea.value = value;
  fire(new InputEvent("input", { inputType, data, bubbles: true, composed: true }));
}

function compose(type: string, data: string): void {
  fire(new CompositionEvent(type, { data, bubbles: true }));
}

/** The events of WebKitGTK for a dead key and a vowel, with `before` left in the textarea by earlier typing. */
async function typeAccent(accented: string, before: string): Promise<void> {
  key(229);
  compose("compositionstart", "");
  compose("compositionupdate", "´");
  insert("insertCompositionText", "´", `${before}´`);
  await settle();
  key(229);
  insert("deleteCompositionText", null, before);
  compose("compositionend", "");
  // The second end has no start, and by now the typed spaces are no-break ones.
  key(229);
  insert("insertFromComposition", accented, `${before.replaceAll(" ", "\u00a0")}${accented}`);
  compose("compositionend", accented);
  await settle();
}

test("xterm.js alone sends the gathered text again, which is why the workaround exists", async () => {
  await typeAccent("é", "  ");
  expect(sent.join("")).not.toBe("é");
});

test("sends only the accented letter, whatever the textarea had gathered", async () => {
  sendCommittedText(term);
  await typeAccent("é", "  ");
  await typeAccent("í", "  é ");
  expect(sent.filter((data) => data !== "")).toEqual(["é", "í"]);
});

test("sends once a text committed without a composition", async () => {
  sendCommittedText(term);
  key(229);
  insert("insertText", "ñ", "ñ");
  await settle();
  expect(sent.filter((data) => data !== "")).toEqual(["ñ"]);
});

test("sends nothing for a cancelled composition", async () => {
  sendCommittedText(term);
  key(229);
  compose("compositionstart", "");
  insert("insertCompositionText", "´", "´");
  insert("deleteCompositionText", null, "");
  compose("compositionend", "");
  await settle();
  expect(sent.join("")).toBe("");
});
