import { useEffect, type Dispatch } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { logFailure } from "./app-log";
import { debugLog } from "./debug-log";
import { quietFor, settledTabs } from "./output-clock";
import { formatDuration, isForeignSession, type Action, type ClaudeEventKind, type Tab } from "./tab-state";

const POLL_MS = 1000;
/** A stopped Claude turn counts as final once its terminal printed nothing for this long (a blocked Stop resumes the spinner at once). */
export const CLAUDE_QUIET_MS = 1500;
const SETTLE_POLL_MS = 500;
/** How often the name of a running Claude session is re-read, so a `/rename` shows up. */
const TITLE_REFRESH_MS = 5000;

/** A Claude Code hook event as `claude_events` returns it. */
interface ClaudeHookEvent {
  tab: string;
  kind: ClaudeEventKind;
  session: string | null;
  background: number;
  agents: number | null;
  transcript: string | null;
  ts: number;
}

/** What the events of Claude act on. The functions are those of the first render, so they must read the state of now. */
interface ClaudeEventsTarget {
  tabs: () => readonly Tab[];
  dispatch: Dispatch<Action>;
  /** When a key that answers a prompt of Claude was last typed in each tab. */
  answeredAt: ReadonlyMap<string, number>;
  /** Tells the user something about a tab while they are away. */
  notify: (tab: string, text: string) => void;
  /** Forgets the given sessions if they left no transcript. */
  prune: (sessions: string[]) => void;
}

function flashTaskbar(): void {
  if (document.hasFocus()) return;
  getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(logFailure("request_attention"));
}

/** Follows what Claude Code does in each tab: its hook events, when a turn really ended, and the name of its session. */
export function useClaudeEvents({ tabs, dispatch, answeredAt, notify, prune }: ClaudeEventsTarget): void {
  useEffect(() => {
    // Tabs whose turn failed, or stopped with no subagent running, waiting for their terminal to go quiet (see `settledTabs`).
    const stopped = new Set<string>();
    // When the turn of Claude in each tab began, and how long it took once it stopped.
    const began = new Map<string, number>();
    const took = new Map<string, number>();

    const readTitle = (id: string, session: string, transcript: string): void => {
      invoke<string | null>("claude_title", { transcript })
        .then((title) => {
          if (title !== null) dispatch({ type: "claudeTitle", id, session, title });
        })
        .catch(logFailure("claude_title"));
    };
    const take = (event: ClaudeHookEvent): void => {
      const { tab: id, session, background, transcript, ts } = event;
      const agents = event.agents ?? background;
      // A question answered before this poll read it: Claude goes on with its turn, as after a prompt.
      const answered = event.kind === "notify" && ts < (answeredAt.get(id) ?? 0);
      const kind = answered ? "prompt" : event.kind;
      const known = tabs().find((tab) => tab.id === id);
      debugLog(
        "claude",
        `event tab=${id} kind=${event.kind} answered=${answered} session=${session?.slice(0, 8) ?? "-"} bg=${background} agents=${agents} current=${known?.claudeSession?.slice(0, 8) ?? "-"} active=${known?.claudeActive === true} foreign=${known === undefined ? "unknown-tab" : isForeignSession(known, session)} age_ms=${Date.now() - ts}`,
      );
      dispatch({ type: "claudeEvent", id, kind, session, background, agents, transcript, at: ts });
      if (event.kind === "prompt") began.set(id, ts);
      else if (kind === "stop" || kind === "failure") took.set(id, ts - (began.get(id) ?? ts));
      if ((kind === "stop" && agents === 0) || kind === "failure") stopped.add(id);
      else stopped.delete(id);
      if (kind === "notify") {
        flashTaskbar();
        notify(id, "Claude is waiting for your answer");
      }
      if (kind === "end" && session !== null) prune([session]);
      if (session !== null && transcript !== null && kind !== "end") readTitle(id, session, transcript);
    };

    let polling = false;
    const poll = window.setInterval(() => {
      if (polling) return;
      polling = true;
      invoke<ClaudeHookEvent[]>("claude_events")
        .then((events) => events.forEach(take))
        .catch(logFailure("claude_events"))
        .finally(() => {
          polling = false;
        });
    }, POLL_MS);
    const settle = window.setInterval(() => {
      for (const id of settledTabs(stopped, CLAUDE_QUIET_MS)) {
        debugLog("claude", `settled tab=${id} quiet_ms=${Math.round(quietFor(id))} focused=${document.hasFocus()}`);
        stopped.delete(id);
        // Its tab may be closed by now.
        if (!tabs().some((tab) => tab.id === id)) continue;
        dispatch({ type: "claudeSettled", id });
        flashTaskbar();
        const ms = took.get(id) ?? 0;
        notify(id, ms > 0 ? `Claude finished after ${formatDuration(ms)}` : "Claude finished");
      }
    }, SETTLE_POLL_MS);
    const refresh = window.setInterval(() => {
      for (const tab of tabs()) {
        if (tab.claudeActive === true && tab.claudeSession !== null && tab.claudeTranscript) readTitle(tab.id, tab.claudeSession, tab.claudeTranscript);
      }
    }, TITLE_REFRESH_MS);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(settle);
      window.clearInterval(refresh);
    };
  }, []);
}
