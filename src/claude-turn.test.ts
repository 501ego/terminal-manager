import { expect, test } from "vitest";
import { hasClaudeWork, reducer, tabSignal, type State } from "./tab-state";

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
