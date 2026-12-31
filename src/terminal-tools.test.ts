// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { expect, test } from "vitest";
import { stepsTo } from "./click-cursor";
import { readLines, watchCommands } from "./command-blocks";

function write(term: Terminal, text: string): Promise<void> {
  return new Promise((resolve) => term.write(text, resolve));
}

const newTerm = (cols = 20): Terminal => new Terminal({ cols, rows: 6, allowProposedApi: true });

test("counts the characters between the cursor and a click", async () => {
  const term = newTerm();
  await write(term, "$ echo año 日本 fin");
  const buffer = term.buffer.active;
  const start = { x: 2, y: 0 };
  const cursor = { x: buffer.cursorX, y: 0 };
  expect(cursor.x).toBe(19);
  expect(stepsTo(buffer, 20, start, cursor, { x: 2, y: 0 })).toBe(-15);
  expect(stepsTo(buffer, 20, start, { x: 2, y: 0 }, { x: 11, y: 0 })).toBe(9);
  expect(stepsTo(buffer, 20, start, { x: 2, y: 0 }, { x: 19, y: 0 })).toBe(15);
  expect(stepsTo(buffer, 20, start, cursor, { x: 0, y: 0 })).toBe(0);
  expect(stepsTo(buffer, 20, start, cursor, { x: 3, y: 4 })).toBe(0);
});

test("counts across a wrapped line", async () => {
  const term = newTerm(10);
  await write(term, "$ 12345678901234");
  const buffer = term.buffer.active;
  const cursor = { x: buffer.cursorX, y: buffer.baseY + buffer.cursorY };
  expect(cursor).toEqual({ x: 6, y: 1 });
  expect(stepsTo(buffer, 10, { x: 2, y: 0 }, cursor, { x: 5, y: 0 })).toBe(-11);
  expect(stepsTo(buffer, 10, { x: 2, y: 0 }, { x: 5, y: 0 }, { x: 9, y: 1 })).toBe(11);
});

test("takes the output of the last command, without the prompt, joining wrapped lines", async () => {
  const term = newTerm(10);
  const blocks = watchCommands(term);
  const run = async (command: string, output: string): Promise<void> => {
    blocks.onPrompt();
    await write(term, `$ ${command}\r\n`);
    blocks.onOutput();
    await write(term, output);
    blocks.onEnd();
  };
  expect(blocks.output()).toBeNull();
  await run("a", "one\r\n");
  await run("b", "123456789012\r\ntwo\r\n");
  blocks.onPrompt();
  await write(term, "$ ");
  expect(blocks.output()).toBe("123456789012\ntwo");
  blocks.onPrompt();
  await run("c", "no newline");
  expect(blocks.output()).toBe("no newline");
  expect(readLines(term, 0, 0, 3)).toBe("$ a");
});
