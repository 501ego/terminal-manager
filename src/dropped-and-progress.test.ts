import { expect, test } from "vitest";
import { oscProgress } from "./progress";
import { shellPath } from "./shell-path";

test("quotes a dropped path only when the shell needs it", () => {
  expect(shellPath("bash", "/home/x/a-b.txt")).toBe("/home/x/a-b.txt");
  expect(shellPath("bash", "/home/x/it's mine $HOME.txt")).toBe(String.raw`'/home/x/it'\''s mine $HOME.txt'`);
  expect(shellPath("bash", String.raw`C:\a b\c.txt`)).toBe(String.raw`'C:\a b\c.txt'`);
  expect(shellPath("cmd", String.raw`C:\a b.txt`)).toBe(String.raw`"C:\a b.txt"`);
  expect(shellPath("wsl:Ubuntu", String.raw`C:\a\b.txt`)).toBe("/mnt/c/a/b.txt");
});

test("reads OSC 9;4 and leaves other OSC 9 alone", () => {
  expect(oscProgress("4;1;42")).toEqual({ kind: "normal", value: 42 });
  expect(oscProgress("4;1;400")).toEqual({ kind: "normal", value: 100 });
  expect(oscProgress("4;3")).toEqual({ kind: "normal", value: null });
  expect(oscProgress("4;2;80")).toEqual({ kind: "error", value: 80 });
  expect(oscProgress("4;0;")).toBeNull();
  expect(oscProgress("a message")).toBeUndefined();
});
