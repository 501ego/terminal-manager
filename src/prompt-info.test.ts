import { expect, test } from "vitest";
import { isBranchName, promptInfo } from "./prompt-info";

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

test("only names git takes are offered as a new branch", () => {
  for (const name of ["fix/login", "v1.2", "a_b-c"]) expect(isBranchName(name)).toBe(true);
  for (const name of ["", "-x", "a b", "a..b", "a/", "x.lock", "a//b", "$(x)"]) expect(isBranchName(name)).toBe(false);
});
