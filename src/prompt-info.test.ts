import { expect, test } from "vitest";
import { isBranchName, promptInfo, shellWord } from "./prompt-info";

test("the report of the prompt is read field by field, and another text is refused", () => {
  expect(promptInfo("E|/w/app/.venv||3.10.12|v20.11.1|me@pc")).toEqual({
    venv: "/w/app/.venv",
    conda: "",
    python: "3.10.12",
    node: "20.11.1",
    user: "me@pc",
  });
  expect(promptInfo("P")).toBeNull();
  expect(promptInfo("E|a|b")).toBeNull();
  expect(promptInfo(`E|${"x".repeat(300)}||||`)).toBeNull();
});

test("a name reaches the shell as one word that runs nothing", () => {
  expect(shellWord("src/app")).toBe("src/app");
  expect(shellWord("it's $(rm x)")).toBe(String.raw`'it'\''s $(rm x)'`);
  expect(shellWord("~x")).toBe("'~x'");
  expect(shellWord("-rf")).toBe("./-rf");
  expect(shellWord("a\rb")).toBeNull();
  expect(shellWord("")).toBeNull();
});

test("only names git takes are offered as a new branch", () => {
  for (const name of ["fix/login", "v1.2", "a_b-c"]) expect(isBranchName(name)).toBe(true);
  for (const name of ["", "-x", "a b", "a..b", "a/", "x.lock", "a//b", "$(x)"]) expect(isBranchName(name)).toBe(false);
});
