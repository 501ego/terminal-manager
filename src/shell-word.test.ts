import { expect, test } from "vitest";
import { claudeFile, shellPath, shellWord } from "./shell-word";

test("a name reaches the shell as one word that runs nothing", () => {
  expect(shellWord("src/app")).toBe("src/app");
  expect(shellWord("it's $(rm x)")).toBe(String.raw`'it'\''s $(rm x)'`);
  expect(shellWord("~x")).toBe("'~x'");
  expect(shellWord("-rf")).toBe("./-rf");
  expect(shellWord("a\rb")).toBeNull();
  expect(shellWord("")).toBeNull();
});

test("quotes a dropped path only when the shell needs it", () => {
  expect(shellPath("bash", "/home/x/a-b.txt")).toBe("/home/x/a-b.txt");
  expect(shellPath("bash", "/home/x/it's mine $HOME.txt")).toBe(String.raw`'/home/x/it'\''s mine $HOME.txt'`);
  expect(shellPath("bash", String.raw`C:\a b\c.txt`)).toBe(String.raw`'C:\a b\c.txt'`);
  expect(shellPath("cmd", String.raw`C:\a b.txt`)).toBe(String.raw`"C:\a b.txt"`);
  expect(shellPath("wsl:Ubuntu", String.raw`C:\a\b.txt`)).toBe("/mnt/c/a/b.txt");
});

test("a name with a control character is never typed, whatever would read it", () => {
  const name = "a.txt\rrm -r x\r";
  for (const profile of ["bash", "cmd", "wsl:Ubuntu"]) expect(shellPath(profile, name)).toBeNull();
  expect(shellPath("bash", "a\x9b201~b")).toBeNull();
  expect(claudeFile(name)).toBeNull();
  expect(claudeFile("src/a b.ts")).toBe('@"src/a b.ts"');
  expect(claudeFile("src/a.ts")).toBe("@src/a.ts");
});
