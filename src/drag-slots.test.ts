import { expect, test } from "vitest";
import { nearestSlot, sectionIndex, tabSlots, type TabGroup } from "./drag-slots";

const ROW = 36;
const HEAD = 32;
const rows = (...ids: string[]) => ids.map((id) => ({ id, height: ROW }));

/** No tab outside a section; A holds a1 a2 a3, B is collapsed, C is empty, D holds d1. */
const GROUPS: TabGroup[] = [
  { sectionId: null, collapsed: false, headerTop: 0, bodyTop: 0, emptyHeight: 8, rows: [] },
  { sectionId: "A", collapsed: false, headerTop: 8, bodyTop: 40, emptyHeight: ROW, rows: rows("a1", "a2", "a3") },
  { sectionId: "B", collapsed: true, headerTop: 148, bodyTop: 180, emptyHeight: ROW, rows: rows("b1") },
  { sectionId: "C", collapsed: false, headerTop: 180, bodyTop: 212, emptyHeight: ROW, rows: [] },
  { sectionId: "D", collapsed: false, headerTop: 248, bodyTop: 280, emptyHeight: ROW, rows: rows("d1") },
];

function landing(id: string, top: number): string {
  const slot = nearestSlot(tabSlots(GROUPS, id), top);
  return `${slot?.sectionId ?? "-"}:${slot?.into === true ? "into" : (slot?.beforeId ?? "end")}`;
}

test("a tab that did not move stays where it is", () => {
  expect(landing("a1", 40)).toBe("A:a2");
  expect(landing("a2", 76)).toBe("A:a3");
  expect(landing("a3", 112)).toBe("A:end");
  expect(landing("d1", 280)).toBe("D:end");
});

test("half a row is enough to swap with a neighbor", () => {
  expect(landing("a1", 40 + ROW / 2 + 1)).toBe("A:a3");
  expect(landing("a3", 112 - ROW / 2 - 1)).toBe("A:a2");
});

test("every height lands somewhere, also above the first tab and below the last one", () => {
  expect(landing("a2", -500)).toBe("-:end");
  expect(landing("a2", 5000)).toBe("D:end");
});

test("reaches collapsed and empty sections", () => {
  expect(landing("a1", 148 - ROW)).toBe("A:end");
  expect(landing("a1", 148 - ROW + HEAD / 2)).toBe("B:into");
  expect(landing("d1", 148 + HEAD / 2)).toBe("B:into");
  expect(landing("d1", 212)).toBe("C:end");
});

test("sections move one place per step, inside the list", () => {
  expect(sectionIndex(1, HEAD * 0.4, HEAD, 4)).toBe(1);
  expect(sectionIndex(1, HEAD * 0.6, HEAD, 4)).toBe(2);
  expect(sectionIndex(1, -900, HEAD, 4)).toBe(0);
  expect(sectionIndex(1, 900, HEAD, 4)).toBe(3);
});
