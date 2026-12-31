import { expect, test } from "vitest";
import { formatDuration, hasClaudeWork, reducer, tabSignal, type State } from "./tab-state";

const base = reducer({ tabs: [], sections: [], groups: [], activeId: null, renamingId: null, nextId: 1 } as unknown as State, {
  type: "add",
  profile: "bash",
  title: "Bash",
} as never);

function after(background: number, agents: number): State {
  const id = base.tabs[0].id;
  const event = { type: "claudeEvent", id, session: "s", transcript: null, at: 1 } as const;
  const working = reducer(base, { ...event, kind: "prompt", background: 0, agents: 0 });
  expect(tabSignal(working.tabs[0]).kind).toBe("working");
  return reducer(working, { ...event, kind: "stop", background, agents });
}

test("a process Claude left running does not keep its tab working, a subagent does", () => {
  const left = after(1, 0).tabs[0];
  expect(hasClaudeWork(left)).toBe(false);
  expect(tabSignal(left).kind).toBe("running");
  // Closing the tab from another one would still end that process.
  expect(left.claudeBackground).toBe(1);
  expect(tabSignal(after(2, 1).tabs[0]).kind).toBe("working");
});

test("a duration reads in the units a person would use", () => {
  expect([350, 4_200, 100_400, 119_700, 7_500_000].map(formatDuration)).toEqual(["350ms", "4.2s", "1m 40s", "2m 0s", "2h 5m"]);
});

test("a question marks the tab until it is answered, and the end of the turn calls only from another tab", () => {
  const id = base.tabs[0].id;
  const event = { type: "claudeEvent", id, session: "s", transcript: null, at: 1, background: 0, agents: 0 } as const;
  const kind = (state: State) => tabSignal(state.tabs[0]).kind;
  const asked = reducer(reducer(base, { ...event, kind: "prompt" }), { ...event, kind: "notify" });
  expect(kind(asked)).toBe("waiting");
  const answered = reducer(asked, { type: "claudeAnswered", id });
  expect(kind(answered)).toBe("working");
  const stopped = reducer(answered, { ...event, kind: "stop" });
  expect(kind(reducer(stopped, { type: "claudeSettled", id }))).toBe("running");
  const away = reducer({ ...stopped, activeId: null }, { type: "claudeSettled", id });
  expect(kind(away)).toBe("done");
  expect(kind(reducer(away, { ...event, kind: "prompt" }))).toBe("working");
  expect(reducer(away, { ...event, kind: "end" }).tabs[0]).toMatchObject({ claudeActive: false, claudeSession: "s" });
});

test("another session does not take over the tab of one that runs, but a new one does once it ends", () => {
  const id = base.tabs[0].id;
  const event = { type: "claudeEvent", id, transcript: null, at: 1, background: 0, agents: 0 } as const;
  const running = reducer(base, { ...event, kind: "start", session: "first" });
  expect(reducer(running, { ...event, kind: "end", session: "helper" })).toBe(running);
  const ended = reducer(running, { ...event, kind: "end", session: "first" });
  const next = reducer(ended, { ...event, kind: "start", session: "second" }).tabs[0];
  expect(next.claudeSession).toBe("second");
  expect(next.claudeHistory.map((entry) => entry.id)).toEqual(["first"]);
});
