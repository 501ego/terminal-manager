// @vitest-environment jsdom
import { expect, test } from "vitest";
import { answerRequest } from "./agent-requests";
import { filterSessions, switchMessage, type ClaudeSession } from "./session-history";
import type { State, Tab } from "./tab-state";

const tab: Tab = {
  id: "3",
  title: "api",
  color: "#fff",
  profile: "bash",
  sectionId: "0",
  status: "running",
  unread: false,
  customTitle: false,
  cwd: "/work",
  claudeSession: "a2cf1871-b364-4162-b2fb-fb2b2551ac2f",
  claudeHistory: [],
  claudeActive: true,
  branch: null,
  restored: false,
};

const session = (id: string, profile: string | null): ClaudeSession => ({ id, title: "x", cwd: "/work", missing: false, modified: 0, profile });

test("a query finds sessions by the name of their profile", () => {
  const list = [session("a", null), session("b", "clientes")];
  expect(filterSessions(list, "clientes", "all", null, 0).map(({ id }) => id)).toEqual(["b"]);
});

test("switching the running Claude is offered only within its profile", () => {
  expect(switchMessage(tab, true)).toContain("Switch here");
  expect(switchMessage(tab, false)).not.toContain("Switch here");
});

test("a Claude session opened by another one gets its profile", () => {
  const state: State = { tabs: [tab], sections: [{ id: "0", name: "Default", collapsed: false }], groups: [], activeId: "3", renamingId: null, nextId: 4 };
  const { actions } = answerRequest(state, { id: "r", tab: "3", op: "open", cwd: "/work", claude: "tests", section: null }, () => true);
  expect(actions).toContainEqual(expect.objectContaining({ command: { kind: "named", name: "tests", like: tab.claudeSession } }));
});
