import { expect, test } from "vitest";
import { dynamicTitle, titleBranch, titleCwd } from "./tab-state";

test("the title a shell sets gives its folder and its branch, also in a folder with a bar in its name", () => {
  const read = (raw: string) => [titleCwd(raw), titleBranch(raw), dynamicTitle(raw)];
  expect(read("TM|/w/app|fix/x")).toEqual(["/w/app", "fix/x", "fix/x"]);
  expect(read("TM|/w/app|")).toEqual(["/w/app", null, "app"]);
  expect(read("TM|/w/a|b|main")).toEqual(["/w/a|b", "main", "main"]);
  expect(read("TM|/|")).toEqual(["/", null, "/"]);
});

test("another title, or a folder that is not safe, gives nothing", () => {
  for (const raw of ["vim notes", "TM||main", "TM|/w\u001b[2J|main", `TM|/${"a".repeat(5000)}|main`]) {
    expect([titleCwd(raw), titleBranch(raw), dynamicTitle(raw)]).toEqual([null, null, null]);
  }
});
