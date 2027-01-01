// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

let disk = "";
let changed = (): void => {};
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args: { text?: string }) => {
    if (command === "write_text") disk = args.text ?? "";
    return Promise.resolve(disk);
  },
}));
vi.mock("./file-watch", () => ({
  useFileChange: (_path: string, _watch: boolean, onChange: () => void) => {
    changed = onChange;
  },
}));

const { TextView } = await import("./text-view");
const host = document.createElement("div");
const root = createRoot(host);
const shown = (): string | undefined => host.querySelector("textarea")?.value;
const warned = (): boolean => host.querySelector(".pane-error") !== null;

async function type(text: string): Promise<void> {
  const area = host.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function rewrite(text: string): Promise<void> {
  disk = text;
  await act(async () => changed());
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  disk = "a";
  const nothing = (): void => {};
  const props = { path: "/a.txt", title: "a.txt", visible: true, active: true, onMenu: nothing, onClose: nothing, onDirtyChange: nothing };
  await act(async () => root.render(createElement(TextView, { ...props, key: Math.random() })));
});
afterEach(() => act(async () => root.render(null)));

test("a file that changes on disk is shown again while it has no edits", async () => {
  await rewrite("b");

  expect([shown(), warned()]).toEqual(["b", false]);
});

test("edits stay, with a warning, when the file changes on disk, and undoing them shows the new text", async () => {
  await type("a edited");
  await rewrite("b");
  expect([shown(), warned()]).toEqual(["a edited", true]);

  await type("a");

  expect([shown(), warned()]).toEqual(["b", false]);
});

test("saving the edits over the change takes the warning away", async () => {
  await type("a edited");
  await rewrite("b");

  await act(async () => (host.querySelector(".pane-header-text") as HTMLButtonElement).click());

  expect([shown(), disk, warned()]).toEqual(["a edited", "a edited", false]);
});
