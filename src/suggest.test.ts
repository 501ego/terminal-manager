// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { beforeEach, expect, test, vi } from "vitest";
import type { SuggestView } from "./suggest-popup";
import { watchSuggest } from "./suggest";

const answers: Record<string, unknown> = {
  load_history: [{ cmd: "git status", cwd: "/w", exit: 0, ts: 2, git_root: null }],
  path_commands: [],
  project_context: { gitRoot: null, scripts: [] },
  list_dir: ["docs/", "src/"],
};
vi.mock("@tauri-apps/api/core", () => ({ invoke: (command: string) => Promise.resolve(answers[command]) }));

const written = (term: Terminal, text: string): Promise<void> => new Promise((resolve) => term.write(text, resolve));
/** Longer than the pauses the suggestions wait for. */
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 200));

let view: SuggestView | null;
let sent: string[];
let running: boolean;
beforeEach(() => {
  view = null;
  sent = [];
  running = false;
});

async function prompt() {
  const term = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
  const suggest = watchSuggest(term, {
    tab: "1",
    profile: "bash",
    cwd: () => "/w",
    running: () => running,
    send: (text) => sent.push(text),
    onView: (next) => {
      view = next;
    },
  });
  await written(term, "$ ");
  suggest.begin();
  return { term, suggest };
}

function key(name: string, mods: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return { type: "keydown", key: name, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, preventDefault: () => undefined, ...mods } as KeyboardEvent;
}

test("reads what was typed after the prompt, and nothing while a command runs or in a program of the whole screen", async () => {
  const { term, suggest } = await prompt();
  await written(term, "echo hi");
  expect(suggest.line()).toBe("echo hi");
  running = true;
  expect(suggest.line()).toBeNull();
  running = false;
  await written(term, "\x1b[?1049h");
  expect(suggest.line()).toBeNull();
  await written(term, "\x1b[?1049l");
  suggest.end();
  expect(suggest.start()).toBeNull();
  suggest.dispose();
});

test("the popup lists the folders after cd, moves with the arrows and types the rest of the choice", async () => {
  const { term, suggest } = await prompt();
  await written(term, "cd ");
  await settled();
  expect(suggest.onKey(key(" ", { ctrlKey: true }))).toBe(true);
  expect(view?.items.map((item) => item.line)).toEqual(["cd docs/", "cd src/"]);
  expect(suggest.onKey(key("ArrowDown"))).toBe(true);
  expect(view?.index).toBe(1);
  expect(suggest.onKey(key("Enter"))).toBe(true);
  expect(sent).toEqual(["src/"]);
  expect(view).toBeNull();
  suggest.dispose();
});

test("Escape closes the popup, and without one the keys are for the shell", async () => {
  const { term, suggest } = await prompt();
  await written(term, "cd ");
  await settled();
  suggest.onKey(key(" ", { ctrlKey: true }));
  expect(suggest.onKey(key("Escape"))).toBe(true);
  expect(view).toBeNull();
  for (const name of ["Escape", "ArrowUp", "Enter", "a"]) expect(suggest.onKey(key(name)), name).toBe(false);
  suggest.dispose();
});
