import { expect, test } from "vitest";
import { initialState, reducer, type Action, type State } from "./tab-state";

function run(state: State, ...actions: Action[]): State {
  return actions.reduce(reducer, state);
}
const titles = (state: State): string[] => state.tabs.map((tab) => tab.title);

const THREE = run(
  initialState,
  { type: "add", profile: "bash", title: "one", cwd: "/a" },
  { type: "add", profile: "bash", title: "two", cwd: "/b" },
  { type: "add", profile: "bash", title: "three", cwd: "/c" },
);
const idOf = (title: string): string => THREE.tabs.find((tab) => tab.title === title)?.id ?? "";

test("reopens closed tabs, the last one first, in their place and folder", () => {
  const closed = run(THREE, { type: "close", id: idOf("one") }, { type: "close", id: idOf("two") });
  expect(titles(closed)).toEqual(["three"]);
  const back = run(closed, { type: "reopen" });
  expect(titles(back)).toEqual(["two", "three"]);
  expect(back.tabs[0]).toMatchObject({ cwd: "/b", restored: false });
  expect(back.activeId).toBe(back.tabs[0].id);
  expect(run(back, { type: "reopen" }, { type: "reopen" }).tabs).toHaveLength(3);
});

test("a tab of a deleted section comes back outside any section", () => {
  const section = THREE.tabs[0].sectionId ?? "";
  const back = run(THREE, { type: "close", id: idOf("one") }, { type: "sectionDelete", id: section }, { type: "reopen" });
  expect(back.tabs.find((tab) => tab.title === "one")?.sectionId).toBeNull();
});
