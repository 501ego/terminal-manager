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

test("the tab shown after another closes has nothing new any more", () => {
  const marked = run(THREE, { type: "activate", id: idOf("one") }, { type: "unread", id: idOf("two") }, { type: "claudeSettled", id: idOf("two") });
  const { tabs, activeId } = run(marked, { type: "close", id: idOf("one") });
  expect(activeId).toBe(idOf("two"));
  expect(tabs[0]).toMatchObject({ unread: false, attention: false });
  const split = run(THREE, { type: "dock", id: idOf("one"), targetId: idOf("two"), side: "left" }, { type: "claudeSettled", id: idOf("two") });
  expect(run(split, { type: "undock", id: idOf("one") }).tabs.find(({ id }) => id === idOf("two"))?.attention).toBe(false);
});

test("files whose names differ only in capitals are the same one in Windows alone", () => {
  const docs = (...paths: string[]): (string | undefined)[] =>
    run(THREE, ...paths.map((path): Action => ({ type: "openDoc", sourceId: idOf("one"), path }))).tabs.flatMap(({ doc }) => doc ?? []);
  expect(docs("/p/README.md", "/p/readme.md")).toEqual(["/p/readme.md"]);
  expect(docs("C:\\p\\README.md", "c:\\p\\readme.md")).toEqual(["C:\\p\\README.md"]);
});
