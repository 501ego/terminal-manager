import { expect, test } from "vitest";
import { layoutRects, paneBeside, splitLeaf, type Layout } from "./pane-layout";

/** `a` on the left; on the right `b` above `c`. */
const LAYOUT: Layout = splitLeaf(splitLeaf({ kind: "pane", id: "a" }, "a", "row", "b", false), "b", "column", "c", false);

test("goes to the pane beside, facing the middle, and nowhere at the border", () => {
  const rects = layoutRects(LAYOUT);
  expect(paneBeside(rects, "b", "left")).toBe("a");
  expect(paneBeside(rects, "c", "left")).toBe("a");
  expect(paneBeside(rects, "b", "down")).toBe("c");
  expect(paneBeside(rects, "c", "up")).toBe("b");
  expect(["b", "c"]).toContain(paneBeside(rects, "a", "right"));
  expect(paneBeside(rects, "a", "left")).toBeNull();
  expect(paneBeside(rects, "a", "up")).toBeNull();
  expect(paneBeside(rects, "c", "down")).toBeNull();
});
