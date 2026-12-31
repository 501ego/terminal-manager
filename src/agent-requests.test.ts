import { expect, test } from "vitest";
import { answerRequest, type AgentRequest } from "./agent-requests";
import { initialState, reducer, type State, type Tab } from "./tab-state";

const quiet = (): boolean => true;
const three = ["a", "b", "c"].reduce((state, title) => reducer(state, { type: "add", profile: "bash", title }), initialState);
const [caller, other, last] = three.tabs.map((tab) => tab.id);

function having(id: string, fields: Partial<Tab>): State {
  return { ...three, tabs: three.tabs.map((tab) => (tab.id === id ? { ...tab, ...fields } : tab)) };
}

function close(state: State, ids: string[], isQuiet = quiet) {
  return answerRequest(state, { id: "r", tab: caller, op: "close", ids }, isQuiet);
}

test("Claude closes an idle tab, and the reply and the notice say so", () => {
  const { actions, reply, notice } = close(three, [other]);
  expect(actions).toEqual([{ type: "close", id: other }]);
  expect(reply).toEqual({ ok: true, closed: [other], refused: [] });
  expect(notice).toBe("Claude closed 1 tab");
});

test("a tab whose close would interrupt something stays open, with the reason", () => {
  const cases: [Partial<Tab>, RegExp][] = [
    [{ dirty: true }, /unsaved/],
    [{ claudeActive: true, claudeWaiting: true }, /waits for the user/],
    [{ claudeActive: true, claudeBusy: true }, /working/],
    [{ claudeActive: true, claudeBackground: "unknown" }, /cut short/],
    [{ claudeActive: true, claudeBackground: 1 }, /background tasks/],
    [{ commandRunning: true }, /command is running/],
    [{ profile: "cmd" }, /does not report/],
  ];
  for (const [fields, reason] of cases) {
    const { actions, reply } = close(having(other, fields), [other]);
    expect(actions).toEqual([]);
    expect(reply).toMatchObject({ ok: false, closed: [], refused: [{ id: other, reason: expect.stringMatching(reason) }] });
  }
  expect(close(three, [other], () => false).reply).toMatchObject({ refused: [{ reason: expect.stringMatching(/a moment ago/) }] });
});

test("neither its own tab nor the last one is closed, also when one request asks for all", () => {
  expect(close(three, [caller, other, last, other, "99"]).reply).toMatchObject({ closed: [other, last], refused: [{ id: caller }, { id: "99" }] });
  const alone = { ...three, tabs: three.tabs.filter((tab) => tab.id === other) };
  expect(close(alone, [other]).reply).toMatchObject({ refused: [{ reason: expect.stringMatching(/last tab/) }] });
});

test("a request that cannot be applied changes nothing and says why", () => {
  const requests: AgentRequest[] = [
    { id: "r", tab: caller, op: "move", ids: [other, "99"], section: null },
    { id: "r", tab: caller, op: "move", ids: [other], section: "99" },
    { id: "r", tab: caller, op: "rename", target: "99", name: "x" },
    { id: "r", tab: caller, op: "section-delete", section: "nope" },
  ];
  for (const request of requests) {
    expect(answerRequest(three, request, quiet)).toEqual({ actions: [], reply: { ok: false, error: expect.any(String) }, notice: null });
  }
});

test("a tab moves to a section named for the first time, which is created with it", () => {
  const { actions, reply } = answerRequest(three, { id: "r", tab: caller, op: "move", ids: [other], section: "Lab" }, quiet);
  const next = actions.reduce(reducer, three);
  const section = next.sections.find(({ name }) => name === "Lab");
  expect(next.tabs.find((tab) => tab.id === other)?.sectionId).toBe(section?.id);
  expect(reply).toMatchObject({ ok: true, moved: [other], section: { name: "Lab" } });
});
