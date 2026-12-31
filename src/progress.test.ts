import { expect, test } from "vitest";
import { oscProgress } from "./progress";

test("reads OSC 9;4 and leaves other OSC 9 alone", () => {
  expect(oscProgress("4;1;42")).toEqual({ kind: "normal", value: 42 });
  expect(oscProgress("4;1;400")).toEqual({ kind: "normal", value: 100 });
  expect(oscProgress("4;3")).toEqual({ kind: "normal", value: null });
  expect(oscProgress("4;2;80")).toEqual({ kind: "error", value: 80 });
  expect(oscProgress("4;0;")).toBeNull();
  expect(oscProgress("a message")).toBeUndefined();
});
