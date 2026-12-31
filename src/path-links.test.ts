import { expect, test } from "vitest";
import { findPathLinks, findUrlLinks, hardWrapStrip, hostPath } from "./path-links";

const found = (text: string, linux = true) => findPathLinks(text, linux).map(({ path, line, col }) => [path, line, col]);

test("finds paths with their line and column, without the punctuation around them", () => {
  expect(found("error in src/app.tsx:12:3, see ./notes.md.")).toEqual([["src/app.tsx", 12, 3], ["./notes.md", 1, 1]]);
  expect(found("(/home/x/a.rs:7) ~/b.txt")).toEqual([["/home/x/a.rs", 7, 1], ["~/b.txt", 1, 1]]);
  expect(found(String.raw`C:\w\a.ts:4 /c/w/b.ts`, false)).toEqual([[String.raw`C:\w\a.ts`, 4, 1], ["/c/w/b.ts", 1, 1]]);
});

test("a path with spaces counts only between quotes, with the position it has in the row", () => {
  const [link] = findPathLinks('open "my notes/a b.md":3 now', true);
  expect(link).toEqual({ start: 6, end: 24, path: "my notes/a b.md", line: 3, col: 1 });
});

test("neither a URL nor plain words are paths", () => {
  expect(found("see https://x.dev/a/b.html and either way")).toEqual([]);
  expect(findUrlLinks("see https://x.dev/a/b.html).").map(({ url }) => url)).toEqual(["https://x.dev/a/b.html"]);
});

test("joins a path that its program cut at the edge, and nothing else", () => {
  expect(hardWrapStrip("  read /home/me/projects/", "  app/main.ts", 40)).toBe(2);
  expect(hardWrapStrip("  read /home/me/proj", "ects/main.ts", 20)).toBe(0);
  expect(hardWrapStrip("a short line", "next/line.ts", 80)).toBeUndefined();
});

test("a path of a WSL shell is opened through its share", () => {
  expect(hostPath("wsl:Ubuntu", "/home/me")).toBe(String.raw`\\wsl.localhost\Ubuntu\home\me`);
  expect(hostPath("bash", "/home/me")).toBe("/home/me");
});
