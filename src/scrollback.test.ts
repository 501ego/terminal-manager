// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { expect, test, vi } from "vitest";
import { readLines, watchCommands } from "./command-blocks";
import { keepScrollback, replayScrollback, saveAllScrollback } from "./scrollback";
import { trimScrollback } from "./tab-state";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, { tab, text }: { tab: string; text: string }) => (command === "scrollback_save" ? void files.set(tab, text) : (files.get(tab) ?? null)),
}));

const PROMPT = "\r\n\x1b[2m~/app git:(main)\r\n\x1b[32;1;22m❯\x1b[39m ";

/** A tab with its shell: `use` gets its terminal, and it is saved and closed at the end. */
async function session(tab: string, use: (shell: { write: (text: string) => Promise<void>; run: (command: string, output: string) => Promise<void> }) => Promise<void>): Promise<string> {
  const term = new Terminal({ cols: 40, rows: 12, allowProposedApi: true });
  const write = (text: string): Promise<void> => new Promise((resolve) => term.write(text, resolve));
  await replayScrollback(term, tab, () => false);
  const blocks = watchCommands(term);
  const kept = keepScrollback(term, tab, blocks.lastPrompt);
  const prompt = async (): Promise<void> => {
    blocks.onPrompt();
    await write(PROMPT);
  };
  await prompt();
  await use({
    write,
    run: async (command, output) => {
      await write(`${command}\x1b[0m\r\n`);
      blocks.onOutput();
      await write(output);
      blocks.onEnd();
      await prompt();
    },
  });
  const seen = readLines(term, 0, term.buffer.normal.length, 40);
  kept.changed();
  await saveAllScrollback();
  kept.dispose();
  blocks.dispose();
  term.dispose();
  return seen;
}

test("a tab opened again and again shows its history and one prompt", async () => {
  await session("1", ({ run }) => run("ls", "a.txt\r\n"));
  const expected = "\n~/app git:(main)\n❯ ls\na.txt\n\n~/app git:(main)\n❯";
  for (let times = 0; times < 3; times++) expect(await session("1", async () => undefined)).toBe(expected);
});

test("a tab nobody used keeps nothing, nor what was being typed, nor its styles", async () => {
  await session("2", ({ write }) => write("not sent\x1b[H\x1b[2J\x1b[1m\r\n"));
  expect(files.get("2")).toBe("");
  await session("2", ({ write }) => write("not sent"));
  expect(files.get("2")).toBe("");
  expect(await session("2", async () => undefined)).toBe("\n~/app git:(main)\n❯");
});

test("output without a line end stays, and so does that of a command that was still running", async () => {
  await session("3", ({ run }) => run("printf hi", "hi"));
  expect(files.get("3")).toMatch(/printf hi\r\nhi$/);
  const term = new Terminal({ cols: 40, rows: 12, allowProposedApi: true });
  const blocks = watchCommands(term);
  const kept = keepScrollback(term, "4", blocks.lastPrompt);
  blocks.onPrompt();
  await new Promise<void>((resolve) => term.write(`${PROMPT}build\r\n`, resolve));
  blocks.onOutput();
  await new Promise<void>((resolve) => term.write("step 1\r\n", resolve));
  kept.changed();
  await saveAllScrollback();
  expect(files.get("4")).toMatch(/build\r\nstep 1$/);
  // A program that fills the screen, such as Claude, leaves nothing to show.
  await new Promise<void>((resolve) => term.write("\x1b[?1049hfull screen", resolve));
  kept.changed();
  await saveAllScrollback();
  expect(files.get("4")).toBe("");
  kept.dispose();
});

test("a prompt printed again by Ctrl+L, which takes the line it was on, is not kept either", async () => {
  const term = new Terminal({ cols: 40, rows: 12, allowProposedApi: true });
  const write = (text: string): Promise<void> => new Promise((resolve) => term.write(text, resolve));
  const blocks = watchCommands(term);
  const kept = keepScrollback(term, "5", blocks.lastPrompt);
  await write("old\r\n".repeat(20));
  for (const prompt of ["$ ", "~/app\r\n$ "]) {
    blocks.onPrompt();
    await write(`${prompt}\x1b[H\x1b[2J${prompt}`);
    expect(blocks.lastPrompt()).toBeNull();
    blocks.onPrompt(true);
    expect(blocks.lastPrompt()).toBe(term.buffer.normal.baseY);
    kept.changed();
    await saveAllScrollback();
    expect(files.get("5")).toMatch(/old$/);
    await write("\r\n");
  }
  kept.dispose();
  term.dispose();
});

test("the blanks at the end go, styles included, and those of a picture in the middle stay and cost nothing", () => {
  expect(trimScrollback("a b\x1b[0m \t\r\n\x1b[3B\x1b[1;38;2;255;255;255;48;2;255;255;255m  \n")).toBe("a b");
  expect(trimScrollback(" \x1b[m\r\n")).toBe("");
  const picture = Array.from({ length: 20_000 }, (_, at) => `\x1b[48;2;${at % 256};0;0m `).join("");
  const started = performance.now();
  expect(trimScrollback(`${picture}x`)).toBe(`${picture}x`);
  expect(trimScrollback(picture)).toBe("");
  expect(performance.now() - started).toBeLessThan(500);
});
