import { useEffect, useReducer, useRef, useState, type CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { quietFor, settledTabs } from "./output-clock";
import { loadRendering } from "./rendering";
import { debugLog, setDebugLog } from "./debug-log";
import { answerRequest, type AgentRequest } from "./agent-requests";
import {
  activeFolder,
  canSplit,
  claudeWorking,
  displayTitle,
  formatDuration,
  fromSaved,
  groupOf,
  initialState,
  isForeignSession,
  reducer,
  tabSignal,
  toSaved,
  type Action,
  type ClaudeEventKind,
  type ClaudeRecord,
  type Profile,
  type SidebarLayout,
  type State,
  type Tab,
  type TabSignal,
} from "./tab-state";
import { Sidebar } from "./sidebar";
import type { PaneDrop } from "./sidebar-drag";
import { TabMenu } from "./tab-menu";
import { ProgressBar } from "./progress-bar";
import { ReviewPanel } from "./review-panel";
import { useGitChanges } from "./git-changes";
import { shellPath } from "./shell-path";
import { abbreviateHome, useHome } from "./home-path";
import { describeError, logFailure, logLine, NOTICE_MS, paneActions, saveAllScrollback, TerminalPane } from "./terminal-view";
import { MarkdownView } from "./markdown-view";
import { saveTextFile, TextView } from "./text-view";
import { isTextPath } from "./text-doc";
import { hostPath } from "./path-links";
import { CloseDialog } from "./close-dialog";
import { PromptDialog } from "./prompt-dialog";
import { trapTab } from "./focus-trap";
import { SettingsDialog } from "./settings-dialog";
import { DEFAULT_SETTINGS, parseSettings, resolveProfile, zoomed, type Settings } from "./settings";
import { windowShortcut, type WindowShortcut } from "./shortcuts";
import { applyUiTheme, themeById, THEMES, type ThemeId } from "./themes";
import { CommandPalette, type PaletteItem } from "./command-palette";
import { HistoryDialog } from "./history-dialog";
import { StatusBar } from "./status-bar";
import { ago, canSwitchClaude, historyScopeOf, resumesInTab, switchMessage, type HistoryScope } from "./session-history";
import { layoutDividers, layoutRects, leaves, paneBeside, type Divider, type Rect } from "./pane-layout";

const SAVE_DELAY_MS = 500;
const DARK_QUERY = "(prefers-color-scheme: dark)";
const FULL_RECT: Rect = { left: 0, top: 0, width: 100, height: 100 };
const TAB_MENU_WIDTH = 252;
const TAB_MENU_MARGIN = 8;
const CLAUDE_POLL_MS = 1000;
/** How often the app takes one request of Claude's tab tool: one at a time, so its shells never start in a burst. */
const AGENT_POLL_MS = 1000;
/** A stopped Claude turn counts as final once its terminal printed nothing for this long (a blocked Stop resumes the spinner at once). */
const CLAUDE_QUIET_MS = 1500;
const CLAUDE_SETTLE_POLL_MS = 500;
/** How often the name of a running Claude session is re-read, so a `/rename` shows up. */
const CLAUDE_TITLE_REFRESH_MS = 5000;
/** Shorter commands never notify: the user is most likely still looking. */
const NOTIFY_AFTER_MS = 10_000;
/** How long the offer to reopen a closed tab stays on screen; the shortcut works after that too. */
const CLOSED_NOTICE_MS = 6000;
const WORKTREE_NAME = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|#\d{1,10})$/;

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

function readClaudeTitle(transcript: string): Promise<string | null> {
  return invoke<string | null>("claude_title", { transcript });
}

type DockSide = Extract<Action, { type: "dock" }>["side"];

interface DropTarget {
  targetId: string;
  side: DockSide;
  rect: Rect;
}

function persistWorkspace(state: State, sidebar: SidebarLayout): Promise<void> {
  return invoke<void>("state_save", {
    json: JSON.stringify(toSaved(state, sidebar, Date.now())),
    tabIds: state.tabs.map((tab) => tab.id),
    nextId: state.nextId,
  });
}

/** Tab ids in the order the sidebar lists them: unsectioned tabs first, then each section's tabs. */
function sidebarOrder(state: State): string[] {
  const sectionIds = [null, ...state.sections.map((section) => section.id)];
  return sectionIds.flatMap((sectionId) => state.tabs.filter((tab) => tab.sectionId === sectionId).map((tab) => tab.id));
}

/** The tab `step` places (+1 next, -1 previous) from `activeId` in sidebar order, wrapping; null with under 2 tabs. */
function cycledTab(state: State, activeId: string | null, step: number): string | null {
  const order = sidebarOrder(state);
  if (order.length < 2) return null;
  const at = activeId === null ? -1 : order.indexOf(activeId);
  return order[(at + step + order.length) % order.length];
}

function rectStyle(rect: Rect): CSSProperties {
  return { left: `${rect.left}%`, top: `${rect.top}%`, width: `${rect.width}%`, height: `${rect.height}%` };
}

function halfRect(rect: Rect, side: DockSide): Rect {
  const width = rect.width / 2;
  const height = rect.height / 2;
  switch (side) {
    case "left":
      return { ...rect, width };
    case "right":
      return { ...rect, left: rect.left + width, width };
    case "top":
      return { ...rect, height };
    case "bottom":
      return { ...rect, top: rect.top + height, height };
  }
}

function dropTarget(rects: ReadonlyMap<string, Rect>, x: number, y: number): DropTarget | null {
  for (const [targetId, rect] of rects) {
    const dx = (x - rect.left) / rect.width;
    const dy = (y - rect.top) / rect.height;
    if (dx >= 0 && dx <= 1 && dy >= 0 && dy <= 1) {
      const edges: [DockSide, number][] = [["right", 1 - dx], ["bottom", 1 - dy], ["left", dx], ["top", dy]];
      const [side] = edges.reduce((nearest, edge) => (edge[1] < nearest[1] ? edge : nearest));
      return { targetId, side, rect: halfRect(rect, side) };
    }
  }
  return null;
}

function dragRatio(container: DOMRect, divider: Divider, clientX: number, clientY: number): number {
  const { rect } = divider;
  if (divider.dir === "row") {
    const start = container.left + (container.width * rect.left) / 100;
    return (clientX - start) / ((container.width * rect.width) / 100);
  }
  const start = container.top + (container.height * rect.top) / 100;
  return (clientY - start) / ((container.height * rect.height) / 100);
}

function isButtonTarget(target: EventTarget): boolean {
  return target instanceof Element && target.closest("button") !== null;
}

async function quarantineState(): Promise<boolean> {
  try {
    await invoke("state_quarantine");
    return true;
  } catch (error: unknown) {
    logFailure("state_quarantine")(error);
    return false;
  }
}

/**
 * Root component: loads shell profiles and the saved workspace, owns the tab state, saves it on every change,
 * confirms user-initiated window closes and renders the resizable sidebar and panes. Also loads, applies and saves
 * the user settings, edited in the settings dialog opened by the sidebar gear or Ctrl+,. Ctrl+K opens the command
 * palette over tabs, pane commands, settings, profiles, themes and the files under the active terminal's cwd.
 * Applies the requests Claude sends from a tab with `tm.mjs` (open, close and group tabs) and shows a notice of each.
 */
export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const home = useHome();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profilesError, setProfilesError] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(248);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [savesEnabled, setSavesEnabled] = useState(false);
  const [closeOpen, setCloseOpen] = useState(false);
  const [pendingClose, setPendingClose] = useState<string[]>([]);
  const [pendingClaudeClose, setPendingClaudeClose] = useState<string[]>([]);
  const [worktreeFor, setWorktreeFor] = useState<Tab | null>(null);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [systemDark, setSystemDark] = useState(() => matchMedia(DARK_QUERY).matches);
  useEffect(() => {
    const query = matchMedia(DARK_QUERY);
    const onChange = (): void => setSystemDark(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  /** The settings as they apply now, with the theme of the system's mode. */
  const ownSettings = settings.followSystem && !systemDark ? { ...settings, theme: settings.lightTheme } : settings;
  const [triedTheme, setTriedTheme] = useState<ThemeId | null>(null);
  const shownSettings = triedTheme === null ? ownSettings : { ...ownSettings, theme: triedTheme };
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [historyScope, setHistoryScope] = useState<HistoryScope | null>(null);
  const [switchAsk, setSwitchAsk] = useState<{ id: string; session: string; sameProfile: boolean } | null>(null);
  const [resumeSlot, setResumeSlot] = useState<HTMLElement | null>(null);
  const [paneMenu, setPaneMenu] = useState<{ id: string; top: number; left: number } | null>(null);
  const [dropPreview, setDropPreview] = useState<DropTarget | null>(null);
  const [agentNotice, setAgentNotice] = useState<{ text: string } | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  // The tabs whose shell draws the prompt of the app.
  const [chipTabs, setChipTabs] = useState<ReadonlySet<string>>(new Set());
  const [reviewWide, setReviewWide] = useState(false);
  const [reviewShare, setReviewShare] = useState(45);
  const [closedNotice, setClosedNotice] = useState<string | null>(null);
  const [fileTarget, setFileTarget] = useState<string | null>(null);
  const lastClosed = useRef<{ entry: unknown; count: number }>({ entry: undefined, count: 0 });
  useEffect(() => {
    const closed = state.closed ?? [];
    const last = closed.at(-1);
    // The list has a maximum length, so a new last entry tells a close, unless a reopen uncovered it.
    const grew = last !== lastClosed.current.entry && closed.length >= lastClosed.current.count;
    lastClosed.current = { entry: last, count: closed.length };
    setClosedNotice(grew && last !== undefined ? displayTitle(last.tab) : null);
    if (!grew) return undefined;
    const timer = window.setTimeout(() => setClosedNotice(null), CLOSED_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [state.closed]);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  useEffect(() => setDebugLog(settings.debugLog), [settings.debugLog]);

  useEffect(() => {
    window.addEventListener("keydown", trapTab, true);
    return () => window.removeEventListener("keydown", trapTab, true);
  }, []);
  useEffect(() => {
    let stop: UnlistenFn | null = null;
    let disposed = false;
    const paneAt = (x: number, y: number): string | null =>
      document.elementFromPoint(x / devicePixelRatio, y / devicePixelRatio)?.closest<HTMLElement>("[data-pane]")?.dataset.pane ?? null;
    // From Tauri, as the page only gets the names of the files, not their paths.
    getCurrentWebview()
      .onDragDropEvent(({ payload }) => {
        const pane = payload.type === "leave" ? null : paneAt(payload.position.x, payload.position.y);
        const target = pane !== null && paneActions.has(pane) ? pane : null;
        setFileTarget(payload.type === "drop" ? null : target);
        if (payload.type !== "drop" || target === null) return;
        dispatch({ type: "activate", id: target });
        paneActions.get(target)?.pasteFiles(payload.paths);
      })
      .then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      })
      .catch(logFailure("drag_drop"));
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);
  /** Tells the user about tab `id` through the desktop when the window is not in front. */
  const notifyAway = (level: "commands" | "claude", id: string, text: string): void => {
    const allowed = settingsRef.current.notify;
    if (document.hasFocus() || allowed === "off" || (level === "claude" && allowed !== "all")) return;
    const tab = snapshot.current.state.tabs.find((candidate) => candidate.id === id);
    if (tab === undefined) return;
    invoke("notify", { tab: id, title: displayTitle(tab), body: text }).catch(logFailure("notify"));
  };
  useEffect(() => {
    let stop: UnlistenFn | null = null;
    let disposed = false;
    listen<string>("notification-open", ({ payload }) => dispatch({ type: "activate", id: payload }))
      .then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      })
      .catch(logFailure("notification_open"));
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);
  const started = useRef(false);
  // When a key that answers a prompt of Claude was last typed in each tab.
  const answeredAt = useRef(new Map<string, number>());
  const panesRef = useRef<HTMLDivElement>(null);
  const saveTimer = useRef<number | null>(null);
  const snapshot = useRef({ state, sidebar: { width: sidebarWidth, collapsed: sidebarCollapsed }, savesEnabled });
  snapshot.current = { state, sidebar: { width: sidebarWidth, collapsed: sidebarCollapsed }, savesEnabled };

  // Claude sessions with no transcript cannot be resumed (`claude -r` says "No conversation found"): forget them.
  const pruneClaude = (ids: string[]): void => {
    if (ids.length === 0) return;
    invoke<string[]>("claude_transcripts", { ids })
      .then((alive) => {
        debugLog("claude", `prune checked=${ids.length} alive=${alive.length}`);
        dispatch({ type: "claudePrune", checked: ids, alive });
      })
      .catch(logFailure("claude_transcripts"));
  };

  const saveNow = (): Promise<void> => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const current = snapshot.current;
    return current.savesEnabled ? persistWorkspace(current.state, current.sidebar) : Promise.resolve();
  };

  useEffect(() => {
    const t0 = performance.now();
    let loadFailed = false;
    const loaded = invoke<string | null>("state_load").catch((error: unknown) => {
      loadFailed = true;
      logFailure("state_load")(error);
      return null;
    });
    const loadedSettings = invoke<string | null>("settings_load")
      .catch((error: unknown) => {
        logFailure("settings_load")(error);
        return null;
      })
      .then((text) => {
        const parsed = parseSettings(text);
        setSettings(parsed);
        setSettingsLoaded(true);
        return parsed;
      });
    Promise.all([invoke<Profile[]>("profiles"), loaded, loadedSettings, loadRendering()])
      .then(async ([list, raw, initialSettings]) => {
        setProfiles(list);
        const saved = raw === null ? null : fromSaved(raw);
        const enabled = raw !== null && saved === null ? await quarantineState() : !loadFailed;
        if (saved !== null) {
          setSidebarWidth(saved.sidebar.width);
          setSidebarCollapsed(saved.sidebar.collapsed);
        }
        if (saved !== null && saved.state.tabs.length > 0) {
          dispatch({ type: "restore", state: saved.state });
          pruneClaude(
            saved.state.tabs.flatMap((tab) => [
              ...(tab.claudeSession === null ? [] : [tab.claudeSession]),
              ...tab.claudeHistory.map((entry) => entry.id),
            ]),
          );
          started.current = true;
        } else {
          const first = resolveProfile(list, initialSettings.defaultProfile);
          if (first !== undefined) {
            dispatch({ type: "add", profile: first[0], title: first[1] });
            started.current = true;
          }
        }
        invoke("app_ready", { restoreMs: Math.round(performance.now() - t0) }).catch(() => undefined);
        setSavesEnabled(enabled);
      })
      .catch((error: unknown) => {
        logFailure("profiles")(error);
        setProfilesError(describeError(error));
      });
  }, []);

  useEffect(() => {
    if (!savesEnabled) {
      return;
    }
    const timer = window.setTimeout(() => {
      saveTimer.current = null;
      saveNow().catch(logFailure("state_save"));
    }, SAVE_DELAY_MS);
    saveTimer.current = timer;
    return () => window.clearTimeout(timer);
  }, [state.tabs, state.sections, state.groups, state.activeId, sidebarWidth, sidebarCollapsed, savesEnabled]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen("close-requested", () => {
      const tabs = snapshot.current.state.tabs;
      if (settingsRef.current.confirmClose || tabs.some((tab) => tab.dirty === true || claudeWorking(tab))) {
        setCloseOpen(true);
      } else {
        confirmCloseRef.current();
      }
    })
      .then((stop) => {
        if (disposed) {
          stop();
          return Promise.resolve();
        }
        unlisten = stop;
        return invoke<void>("close_guard_arm");
      })
      .catch(logFailure("close_guard_arm"));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const setTitle = (id: string, session: string, transcript: string): void => {
      readClaudeTitle(transcript)
        .then((title) => {
          if (title !== null) dispatch({ type: "claudeTitle", id, session, title });
        })
        .catch(logFailure("claude_title"));
    };
    const flashTaskbar = (): void => {
      if (document.hasFocus()) return;
      getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(logFailure("request_attention"));
    };
    // Tabs whose turn failed, or stopped with no subagent running, waiting for their terminal to go quiet (see `settledTabs`).
    const stopped = new Set<string>();
    // When the turn of Claude in each tab began, and how long it took once it stopped.
    const began = new Map<string, number>();
    const took = new Map<string, number>();
    let polling = false;
    const poll = window.setInterval(() => {
      if (polling) return;
      polling = true;
      invoke<ClaudeHookEvent[]>("claude_events")
        .then((events) => {
          for (const event of events) {
            const { tab: id, session, background, transcript, ts } = event;
            const agents = event.agents ?? background;
            // A question answered before this poll read it: Claude goes on with its turn, as after a prompt.
            const answered = event.kind === "notify" && ts < (answeredAt.current.get(id) ?? 0);
            const kind = answered ? "prompt" : event.kind;
            const known = snapshot.current.state.tabs.find((tab) => tab.id === id);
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
              notifyAway("claude", id, "Claude is waiting for your answer");
            }
            if (kind === "end" && session !== null) pruneClaude([session]);
            if (session !== null && transcript !== null && kind !== "end") setTitle(id, session, transcript);
          }
        })
        .catch(logFailure("claude_events"))
        .finally(() => {
          polling = false;
        });
    }, CLAUDE_POLL_MS);
    const settle = window.setInterval(() => {
      for (const id of settledTabs(stopped, CLAUDE_QUIET_MS)) {
        debugLog("claude", `settled tab=${id} quiet_ms=${Math.round(quietFor(id))} focused=${document.hasFocus()}`);
        stopped.delete(id);
        dispatch({ type: "claudeSettled", id });
        flashTaskbar();
        const ms = took.get(id) ?? 0;
        notifyAway("claude", id, ms > 0 ? `Claude finished after ${formatDuration(ms)}` : "Claude finished");
      }
    }, CLAUDE_SETTLE_POLL_MS);
    const refresh = window.setInterval(() => {
      for (const tab of snapshot.current.state.tabs) {
        if (tab.claudeActive === true && tab.claudeSession !== null && tab.claudeTranscript) {
          setTitle(tab.id, tab.claudeSession, tab.claudeTranscript);
        }
      }
    }, CLAUDE_TITLE_REFRESH_MS);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(settle);
      window.clearInterval(refresh);
    };
  }, []);

  useEffect(() => {
    let polling = false;
    const poll = window.setInterval(() => {
      if (polling || !started.current) return;
      polling = true;
      invoke<AgentRequest | null>("agent_request")
        .then((request) => {
          if (request === null) return undefined;
          const isQuiet = (id: string): boolean => quietFor(id) >= CLAUDE_QUIET_MS;
          const { actions, reply, notice } = answerRequest(snapshot.current.state, request, isQuiet);
          actions.forEach((action) => dispatch(action));
          if (notice !== null) setAgentNotice({ text: notice });
          void logLine("INFO", "agent", `op=${request.op} from tab=${request.tab} ok=${reply.ok} actions=${actions.length}`);
          return invoke<void>("agent_reply", { id: request.id, json: JSON.stringify(reply) });
        })
        .catch(logFailure("agent_request"))
        .finally(() => {
          polling = false;
        });
    }, AGENT_POLL_MS);
    return () => window.clearInterval(poll);
  }, []);

  useEffect(() => {
    if (agentNotice === null) return undefined;
    const timer = window.setTimeout(() => setAgentNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [agentNotice]);

  useEffect(() => {
    // An unclean exit (logoff, shutdown) skips confirmClose; leaving the window is the last cheap save point.
    const onBlur = (): void => void saveAllScrollback();
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []);

  useEffect(() => {
    if (started.current && state.tabs.length === 0) {
      void logLine("INFO", "app", "last tab closed, closing the window");
      saveNow()
        .catch(logFailure("state_save"))
        .then(() => invoke("close_window"))
        .catch(logFailure("close_window"));
    }
  }, [state.tabs.length]);

  const confirmClose = (): void => {
    const saveStart = performance.now();
    Promise.allSettled([saveNow(), saveAllScrollback()])
      .then(async (results) => {
        results.forEach((result) => {
          if (result.status === "rejected") logFailure("saving before close")(result.reason);
        });
        await logLine("INFO", "app", `close confirmed save_ms=${Math.round(performance.now() - saveStart)}`);
        return invoke("close_window");
      })
      .catch(logFailure("close_window"));
  };
  const confirmCloseRef = useRef(confirmClose);
  confirmCloseRef.current = confirmClose;
  // Tabs whose terminal was ever on screen. A terminal pane spawns its shell on mount, so a restored tab mounts only
  // once shown: no burst of shells at startup, which an antivirus may flag.
  const everShown = useRef(new Set<string>());

  const changeSettings = (next: Settings): void => {
    setSettings(next);
    if (settingsLoaded) {
      invoke("settings_save", { json: JSON.stringify(next) }).catch(logFailure("settings_save"));
    }
  };

  useEffect(() => {
    applyUiTheme(themeById(shownSettings.theme));
  }, [shownSettings.theme]);

  useEffect(() => {
    // A drop nothing handled (e.g. a link dragged onto the status bar) must never navigate the webview.
    const block = (event: Event): void => event.preventDefault();
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, []);

  useEffect(() => {
    document.documentElement.style.setProperty("--term-font-size", `${settings.fontSize}px`);
  }, [settings.fontSize]);

  useEffect(() => {
    const activeId = state.activeId;
    const onKeyDown = (event: KeyboardEvent) => {
      // Not `key`, which WebKitGTK leaves unidentified for Shift+Tab.
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.code === "Tab") {
        event.preventDefault();
        const next = cycledTab(state, activeId, event.shiftKey ? -1 : 1);
        if (next !== null) dispatch({ type: "activate", id: next });
        return;
      }
      if (event.ctrlKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "t") {
        event.preventDefault();
        const profile = resolveProfile(profiles, settings.defaultProfile);
        if (profile !== undefined) addTab(profile[0], profile[1]);
        return;
      }
      if (event.ctrlKey && event.shiftKey && !event.altKey && event.key.toLowerCase() === "t") {
        event.preventDefault();
        dispatch({ type: "reopen" });
        return;
      }
      const shortcut = windowShortcut(event);
      if (shortcut !== null) {
        event.preventDefault();
        runShortcut.current(shortcut);
        return;
      }
      if (event.ctrlKey && event.key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
        return;
      }
      if (event.ctrlKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (event.ctrlKey && event.shiftKey && !event.altKey && event.key.toLowerCase() === "g") {
        event.preventDefault();
        setReviewOpen((open) => !open);
        return;
      }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "h") {
        event.preventDefault();
        setHistoryScope(historyScopeOf(state.tabs.find((tab) => tab.id === activeId)));
        return;
      }
      if (event.key !== "F2" || activeId === null) {
        return;
      }
      event.preventDefault();
      dispatch({ type: "renameStart", id: activeId });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state, profiles, settings.defaultProfile, settings.newTabHere]);

  const runShortcut = useRef<(shortcut: WindowShortcut) => void>(() => undefined);
  runShortcut.current = (shortcut) => {
    if (shortcut.kind === "zoom") {
      changeSettings({ ...settings, fontSize: zoomed(settings.fontSize, shortcut.step) });
      return;
    }
    const id =
      shortcut.kind === "tab"
        ? sidebarOrder(state).at(shortcut.index)
        : state.activeId === null
          ? null
          : paneBeside(shownRects, state.activeId, shortcut.direction);
    if (id) dispatch({ type: "activate", id });
  };
  const addTab = (profile: string, title: string): void =>
    dispatch({ type: "add", profile, title, cwd: settings.newTabHere ? activeFolder(state, profile) : null });
  const guardedDispatch = (action: Action): void => {
    if (action.type === "add") {
      addTab(action.profile, action.title);
      return;
    }
    const closing = action.type === "close" ? state.tabs.find((tab) => tab.id === action.id) : undefined;
    if (closing?.dirty === true) {
      setPendingClose((ids) => (ids.includes(closing.id) ? ids : [...ids, closing.id]));
    } else if (closing !== undefined && claudeWorking(closing)) {
      setPendingClaudeClose((ids) => (ids.includes(closing.id) ? ids : [...ids, closing.id]));
    } else {
      dispatch(action);
    }
  };
  // Tabs whose close waits for a confirmation because Claude Code works or waits for an answer in them.
  const pendingClaudeTabs = state.tabs.filter((tab) => pendingClaudeClose.includes(tab.id));
  const claudeCount = state.tabs.filter(claudeWorking).length;
  const claudeNote = claudeCount > 0 ? ` Claude Code has not finished its turn in ${claudeCount} tab(s).` : "";
  // Dirty tabs whose close waits for one shared Save / Discard prompt (a bulk close can queue several).
  const pendingCloseTabs = state.tabs.filter((tab) => pendingClose.includes(tab.id));
  const dirtyCount = state.tabs.filter((tab) => tab.dirty === true).length;
  const dirtyNote = dirtyCount > 0 ? ` ${dirtyCount} file(s) have unsaved changes.` : "";
  // A failed save keeps its pane open, showing the error, and cancels the close.
  const saveAndClose = (tab: Tab): void => {
    setPendingClose((ids) => ids.filter((id) => id !== tab.id));
    if (tab.doc === undefined) return;
    saveTextFile(tab.doc)
      .then((saved) => {
        if (saved) dispatch({ type: "close", id: tab.id });
      })
      .catch(logFailure("save_and_close"));
  };
  const saveAllAndClose = (): void => {
    setCloseOpen(false);
    const docs = state.tabs.flatMap((tab) => (tab.dirty === true && tab.doc !== undefined ? [tab.doc] : []));
    Promise.all(docs.map(saveTextFile))
      .then((results) => {
        if (results.every(Boolean)) confirmClose();
      })
      .catch(logFailure("save_all_and_close"));
  };

  const activeId = state.activeId;
  const sortedTabs = [...state.tabs].sort((a, b) => Number(a.id) - Number(b.id));
  const shownGroup = groupOf(state, activeId);
  const members = new Set(shownGroup === undefined ? [] : leaves(shownGroup.layout));
  const activeMaximized = shownGroup?.maximized === activeId;
  const shownRects =
    shownGroup === undefined || activeMaximized
      ? new Map<string, Rect>(activeId === null ? [] : [[activeId, FULL_RECT]])
      : layoutRects(shownGroup.layout);
  const activeTab = state.tabs.find((tab) => tab.id === activeId);
  // Not in WSL, whose git is another one.
  const repository = activeTab === undefined || activeTab.branch === null || activeTab.profile.startsWith("wsl:") ? null : activeTab.cwd;
  const gitMoment = `${activeTab?.lastExit} ${activeTab?.lastDurationMs} ${activeTab?.claudeBusy}`;
  // While Claude runs there is no prompt to show them.
  const chipsHere = activeTab !== undefined && shownSettings.promptChips && chipTabs.has(activeTab.id) && activeTab.claudeActive !== true ? shownSettings.chips : [];
  const changes = useGitChanges(chipsHere.includes("git") ? null : repository, gitMoment);
  // Claude takes a file after an @; a shell, its path.
  const attachFile = (path: string): void => {
    if (activeTab === undefined) return;
    const base = `${activeTab.cwd ?? ""}/`;
    const near = path.startsWith(base) ? path.slice(base.length) : path;
    const quoted = near.includes(" ") ? `@"${near}"` : `@${near}`;
    paneActions.get(activeTab.id)?.type(`${activeTab.claudeActive === true ? quoted : shellPath(activeTab.profile, near)} `);
  };
  const signalled = (kind: TabSignal["kind"]): string[] =>
    sidebarOrder(state).filter((id) => id !== activeId && state.tabs.some((tab) => tab.id === id && tabSignal(tab).kind === kind));
  // Sessions a resume bar must not offer: they run in some tab.
  const runningSessions = state.tabs
    .flatMap((tab) => (tab.claudeActive === true && tab.claudeSession !== null ? [tab.claudeSession] : []))
    .join(",");
  const switchTab = switchAsk === null ? undefined : state.tabs.find((tab) => tab.id === switchAsk.id);
  const paneMenuTab = state.tabs.find((tab) => tab.id === paneMenu?.id);
  const closePaneMenu = () => setPaneMenu(null);
  const openPaneMenu = (id: string, button: HTMLElement) => {
    const rect = button.getBoundingClientRect();
    setPaneMenu({ id, top: rect.top, left: Math.min(rect.left, window.innerWidth - TAB_MENU_WIDTH - TAB_MENU_MARGIN) });
  };
  /** Where tab `id` docks when dropped at a window position; null where that would change nothing. */
  const dropAt = (id: string, clientX: number, clientY: number): DropTarget | null => {
    const bounds = panesRef.current?.getBoundingClientRect();
    if (bounds === undefined) return null;
    const target = dropTarget(shownRects, ((clientX - bounds.left) / bounds.width) * 100, ((clientY - bounds.top) / bounds.height) * 100);
    if (target === null) return null;
    return reducer(state, { type: "dock", id, targetId: target.targetId, side: target.side }) === state ? null : target;
  };
  const paneDrop: PaneDrop = {
    over: (id, x, y) => {
      const next = dropAt(id, x, y);
      setDropPreview((current) => (current?.targetId === next?.targetId && current?.side === next?.side ? current : next));
      return next !== null;
    },
    drop: (id, x, y) => {
      const target = dropAt(id, x, y);
      if (target !== null) dispatch({ type: "dock", id, targetId: target.targetId, side: target.side });
    },
    leave: () => setDropPreview(null),
  };
  const paletteCwd =
    activeTab === undefined || activeTab.doc !== undefined || activeTab.cwd === null
      ? null
      : hostPath(activeTab.profile, activeTab.cwd);
  const paletteItems = (): PaletteItem[] => {
    const tabItems = sortedTabs.map((tab) => ({
      label: displayTitle(tab),
      group: "Tabs",
      icon: tab.doc !== undefined ? ("file" as const) : tab.claudeActive === true ? ("claude" as const) : ("terminal" as const),
      detail: tab.doc ?? ([tab.cwd === null ? null : abbreviateHome(tab.cwd, home), tab.branch].filter(Boolean).join(" · ") || undefined),
      note: tab.id === activeId ? "current" : undefined,
      run: () => dispatch({ type: "activate", id: tab.id }),
    }));
    const paneItems: PaletteItem[] = [];
    if (activeId !== null) {
      if (canSplit(state, activeId)) {
        paneItems.push(
          { label: "Split right", group: "This tab", icon: "splitRight", keys: "Alt+Shift+→", run: () => dispatch({ type: "split", id: activeId, dir: "row" }) },
          { label: "Split down", group: "This tab", icon: "splitDown", keys: "Alt+Shift+↓", run: () => dispatch({ type: "split", id: activeId, dir: "column" }) },
        );
      }
      if (shownGroup !== undefined) {
        paneItems.push(
          {
            label: activeMaximized ? "Back to split view" : "Maximize pane",
            group: "This tab",
            icon: "maximize",
            run: () => dispatch({ type: "maximize", id: activeId }),
          },
          { label: "Remove from split view", group: "This tab", icon: "undock", run: () => dispatch({ type: "undock", id: activeId }) },
        );
      }
      const pane = paneActions.get(activeId);
      if (pane !== undefined) {
        paneItems.push(
          { label: "Copy output of last command", group: "This tab", icon: "copy", keys: "Ctrl+Shift+O", run: pane.copyOutput },
          { label: "Go to previous command", group: "This tab", icon: "up", keys: "Ctrl+Shift+PgUp", run: () => pane.jump(-1) },
        );
      }
      paneItems.push(
        { label: "Close tab", group: "This tab", icon: "close", keys: "Ctrl+Shift+W", run: () => guardedDispatch({ type: "close", id: activeId }) },
        { label: "Rename tab", group: "This tab", icon: "pencil", keys: "F2", run: () => dispatch({ type: "renameStart", id: activeId }) },
      );
    }
    return [
      ...tabItems,
      ...paneItems,
      ...claudeItems(),
      ...(state.closed?.length
        ? [{ label: `Reopen closed tab: ${displayTitle(state.closed[state.closed.length - 1].tab)}`, group: "App", icon: "reopen" as const, keys: "Ctrl+Shift+T", run: () => dispatch({ type: "reopen" }) }]
        : []),
      { label: reviewOpen ? "Hide changes" : "View changes", group: "App", icon: "changes", keys: "Ctrl+Shift+G", run: () => setReviewOpen(!reviewOpen) },
      { label: "Settings", group: "App", icon: "settings", keys: "Ctrl+,", run: () => setSettingsOpen(true) },
      { label: "Session history", group: "App", icon: "history", keys: "Ctrl+Shift+H", run: () => setHistoryScope(historyScopeOf(activeTab)) },
      ...profiles.map(([profile, label]) => ({
        label: `New tab: ${label}`,
        group: "App",
        icon: "plus" as const,
        run: () => addTab(profile, label),
      })),
      ...THEMES.map((theme) => ({
        label: `Theme: ${theme.label}`,
        group: "Themes",
        icon: "palette" as const,
        theme: theme.id,
        run: () => changeSettings({ ...settings, [ownSettings === settings ? "theme" : "lightTheme"]: theme.id }),
      })),
    ];
  };
  // Resumes Claude session `session` in `tab`: in place when its shell is idle; with Claude or another command running
  // there, asks whether to open it in a new tab or switch the running Claude to it.
  const resumeInTab = (tab: Tab, session: string): void => {
    debugLog(
      "claude",
      `resume tab=${tab.id} session=${session.slice(0, 8)} claudeActive=${tab.claudeActive === true} waiting=${tab.claudeWaiting === true} commandRunning=${tab.commandRunning === true}`,
    );
    if (tab.claudeActive !== true && tab.commandRunning !== true) {
      dispatch({ type: "claudeRun", id: tab.id, command: { kind: "resume", session } });
      return;
    }
    const ask = (sameProfile: boolean): void => setSwitchAsk({ id: tab.id, session, sameProfile });
    if (tab.claudeActive !== true || tab.claudeSession === null) {
      ask(true);
      return;
    }
    invoke<boolean>("claude_same_profile", { a: tab.claudeSession, b: session })
      .then(ask)
      .catch((error: unknown) => {
        logFailure("claude_same_profile")(error);
        ask(true);
      });
  };
  // Resume a past session of the active tab (see `resumeInTab`), and start Claude in a new git worktree.
  const claudeItems = (): PaletteItem[] => {
    const tab = activeTab;
    if (tab === undefined || tab.doc !== undefined || tab.profile.startsWith("wsl:")) {
      return [];
    }
    const now = Date.now();
    const current: ClaudeRecord[] =
      tab.claudeSession !== null && tab.claudeActive !== true ? [{ id: tab.claudeSession, title: tab.claudeTitle ?? null, at: 0 }] : [];
    const resumeItems = [...current, ...tab.claudeHistory].map((record) => ({
      label: `Resume Claude: ${record.title ?? record.id.slice(0, 8)}`,
      group: "Claude",
      icon: "claude" as const,
      note: record.at > 0 ? ago(record.at, now) : undefined,
      run: () => resumeInTab(tab, record.id),
    }));
    const worktree = tab.cwd === null ? [] : [{ label: "New Claude tab in worktree…", group: "Claude", icon: "branch" as const, run: () => setWorktreeFor(tab) }];
    return [...resumeItems, ...worktree];
  };
  const openPaletteFile = (rel: string, listedCwd: string) => {
    invoke<string | null>("resolve_path", { path: rel, cwd: listedCwd })
      .then((abs) => {
        if (abs === null || activeId === null) return;
        const openInEditor = (): void => {
          invoke("open_in_editor", { path: abs, line: 1, col: 1 }).catch(logFailure("open_in_editor"));
        };
        if (abs.toLowerCase().endsWith(".md")) {
          dispatch({ type: "openDoc", sourceId: activeId, path: abs });
        } else if (isTextPath(abs)) {
          invoke<string>("read_text", { path: abs })
            .then(() => dispatch({ type: "openDoc", sourceId: activeId, path: abs }))
            .catch(openInEditor);
        } else {
          openInEditor();
        }
      })
      .catch(logFailure("resolve_path"));
  };

  return (
    <div className="app" style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}>
      <Sidebar
        state={state}
        profiles={profiles}
        dispatch={guardedDispatch}
        collapsed={sidebarCollapsed}
        defaultProfile={settings.defaultProfile}
        details={settings.tabDetails}
        order={sidebarOrder(state)}
        panes={paneDrop}
        onToggleCollapse={() => setSidebarCollapsed((collapsed) => !collapsed)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenHistory={() => setHistoryScope("all")}
      />
      {!sidebarCollapsed && (
        <div
          className="sidebar-resizer"
          onMouseDown={(event) => event.preventDefault()}
          onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              setSidebarWidth(Math.min(480, Math.max(180, event.clientX)));
            }
          }}
          onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)}
        />
      )}
      <div className="main">
        <div className="work">
        <div
          ref={panesRef}
          className={shownRects.size > 1 ? "panes split" : "panes"}
        >
          {profilesError === null ? (
            sortedTabs.map((tab) => {
              const rect = shownRects.get(tab.id);
              const box = rect ?? FULL_RECT;
              const shown = rect !== undefined;
              if (shown || tab.startCommand !== undefined) everShown.current.add(tab.id);
              const maximized = activeMaximized && tab.id === activeId;
              const maximizeLabel = maximized ? "Back to split view" : "Maximize pane";
              const toggleMaximize = () => dispatch({ type: "maximize", id: tab.id });
              return (
                <div
                  key={tab.id}
                  data-pane={tab.id}
                  className={["pane-slot", tab.id === activeId && "active", settings.dimPanes && shownRects.size > 1 && tab.id !== activeId && "dimmed"].filter(Boolean).join(" ")}
                  style={{
                    left: `${box.left}%`,
                    top: `${box.top}%`,
                    width: `${box.width}%`,
                    height: `${box.height}%`,
                    display: shown ? undefined : "none",
                  }}
                  onPointerDown={() => dispatch({ type: "activate", id: tab.id })}
                >
                  {tab.progress && <ProgressBar progress={tab.progress} />}
                  {members.has(tab.id) && tab.doc === undefined && (
                    <div
                      className={tab.id === activeId ? "pane-header active" : "pane-header"}
                      onMouseDown={(event) => {
                        if (!isButtonTarget(event.target)) {
                          event.preventDefault();
                        }
                      }}
                      onDoubleClick={(event) => {
                        if (!isButtonTarget(event.target)) {
                          toggleMaximize();
                        }
                      }}
                    >
                      <span className="pane-header-title" title={displayTitle(tab)}>
                        {displayTitle(tab)}
                      </span>
                      <button
                        type="button"
                        className="ib pane-header-button"
                        aria-label={maximizeLabel}
                        title={maximizeLabel}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={toggleMaximize}
                      >
                        {maximized ? "❐" : "□"}
                      </button>
                      <button
                        type="button"
                        className="ib pane-header-button"
                        aria-label="Pane options"
                        title="Pane options"
                        onClick={(event) => openPaneMenu(tab.id, event.currentTarget)}
                      >
                        …
                      </button>
                      <button
                        type="button"
                        className="ib pane-header-button"
                        aria-label="Remove from split view"
                        title="Remove from split view"
                        onClick={() => dispatch({ type: "undock", id: tab.id })}
                      >
                        ×
                      </button>
                    </div>
                  )}
                  {tab.doc === undefined && everShown.current.has(tab.id) && (
                    <TerminalPane
                      profile={tab.profile}
                      tab={tab.id}
                      cwd={tab.cwd}
                      restored={tab.restored}
                      claudeSession={tab.claudeSession}
                      offerFolder={tab.claudeHistory.length === 0}
                      claudeTitle={tab.claudeTitle ?? null}
                      claudeActive={tab.claudeActive === true}
                      runningSessions={runningSessions}
                      takenSessions={state.tabs.flatMap((other) => (other.id !== tab.id && other.claudeSession !== null ? [other.claudeSession] : [])).join(",")}
                      commandRunning={tab.commandRunning === true}
                      branch={tab.branch}
                      startCommand={tab.startCommand}
                      visible={shown}
                      focused={tab.id === activeId}
                      settings={shownSettings}
                      resumeSlot={resumeSlot}
                      onExit={(code) => dispatch(code === 0 ? { type: "close", id: tab.id } : { type: "fail", id: tab.id })}
                      onCommand={(exit, durationMs) => {
                        dispatch({ type: "command", id: tab.id, exit, durationMs });
                        // Leaving Claude also ends a command, and Claude has its own notices.
                        if (durationMs >= NOTIFY_AFTER_MS && tab.claudeActive !== true) {
                          const result = exit === 0 ? "Command finished" : `Command failed (exit ${exit})`;
                          notifyAway("commands", tab.id, `${result} after ${formatDuration(durationMs)}`);
                        }
                      }}
                      onCommandStart={() => dispatch({ type: "commandStart", id: tab.id })}
                      onActivity={() => dispatch({ type: "unread", id: tab.id })}
                      onAnswerKey={() => {
                        answeredAt.current.set(tab.id, Date.now());
                        if (tab.claudeWaiting !== true) return;
                        debugLog("claude", `answered tab=${tab.id}`);
                        dispatch({ type: "claudeAnswered", id: tab.id });
                      }}
                      onShellPrompt={() => dispatch({ type: "shellPrompt", id: tab.id })}
                      onTitle={(title) => dispatch({ type: "autoTitle", id: tab.id, title })}
                      onCwd={(cwd) => dispatch({ type: "cwd", id: tab.id, cwd })}
                      onBranch={(branch) => dispatch({ type: "branch", id: tab.id, branch })}
                      onProgress={(progress) => dispatch({ type: "progress", id: tab.id, progress })}
                      onDismissClaude={() => dispatch({ type: "claudeDismiss", id: tab.id, at: Date.now() })}
                      onStartCommandDone={() => dispatch({ type: "claudeRun", id: tab.id, command: null })}
                      onSplit={(dir) => dispatch({ type: "split", id: tab.id, dir })}
                      onClosePane={() => guardedDispatch({ type: "close", id: tab.id })}
                      onOpenDoc={(path, line) => dispatch({ type: "openDoc", sourceId: tab.id, path, line })}
                      onChips={() => setChipTabs((ids) => (ids.has(tab.id) ? ids : new Set([...ids, tab.id])))}
                      onChanges={() => setReviewOpen((open) => !open)}
                    />
                  )}
                  {tab.doc !== undefined && isTextPath(tab.doc) && (
                    <TextView
                      path={tab.doc}
                      title={tab.title}
                      visible={shown}
                      active={tab.id === activeId}
                      onMenu={(button) => openPaneMenu(tab.id, button)}
                      onClose={() => guardedDispatch({ type: "close", id: tab.id })}
                      maximized={members.has(tab.id) ? maximized : undefined}
                      onMaximize={members.has(tab.id) ? toggleMaximize : undefined}
                      jump={tab.docJump}
                      onDirtyChange={(dirty) => dispatch({ type: "docDirty", id: tab.id, dirty })}
                    />
                  )}
                  {tab.doc !== undefined && !isTextPath(tab.doc) && (
                    <MarkdownView
                      path={tab.doc}
                      title={tab.title}
                      visible={shown}
                      active={tab.id === activeId}
                      onMenu={(button) => openPaneMenu(tab.id, button)}
                      onClose={() => guardedDispatch({ type: "close", id: tab.id })}
                      maximized={members.has(tab.id) ? maximized : undefined}
                      onMaximize={members.has(tab.id) ? toggleMaximize : undefined}
                    />
                  )}
                </div>
              );
            })
          ) : (
            <div className="pane-error">{profilesError}</div>
          )}
          {dropPreview !== null && (
            <div className="drop-preview" style={rectStyle(dropPreview.rect)} />
          )}
          {profilesError === null &&
            activeId !== null &&
            shownGroup !== undefined &&
            shownGroup.maximized !== activeId &&
            layoutDividers(shownGroup.layout).map((divider) => (
              <div
                key={divider.path}
                className={`pane-divider ${divider.dir}`}
                style={
                  divider.dir === "row"
                    ? {
                        left: `${divider.rect.left + divider.rect.width * divider.ratio}%`,
                        top: `${divider.rect.top}%`,
                        height: `${divider.rect.height}%`,
                      }
                    : {
                        left: `${divider.rect.left}%`,
                        top: `${divider.rect.top + divider.rect.height * divider.ratio}%`,
                        width: `${divider.rect.width}%`,
                      }
                }
                // Keeps the focus in the terminal and the text of the panes unselected.
                onMouseDown={(event) => event.preventDefault()}
                onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
                onPointerMove={(event) => {
                  const container = panesRef.current;
                  if (container !== null && event.currentTarget.hasPointerCapture(event.pointerId)) {
                    const ratio = dragRatio(container.getBoundingClientRect(), divider, event.clientX, event.clientY);
                    dispatch({ type: "ratio", id: activeId, path: divider.path, ratio });
                  }
                }}
                onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)}
                onDoubleClick={() => dispatch({ type: "equalize", id: activeId })}
                title="Double click for equal panes"
              />
            ))}
          {fileTarget !== null && (
            <div className="drop-preview files" style={rectStyle(shownRects.get(fileTarget) ?? FULL_RECT)}>
              Drop to type the path
            </div>
          )}
          {closedNotice !== null && (
            <div className="pane-notice action" role="status">
              Closed {closedNotice}
              <button
                type="button"
                title="Ctrl+Shift+T"
                onClick={() => {
                  setClosedNotice(null);
                  dispatch({ type: "reopen" });
                }}
              >
                Reopen
              </button>
            </div>
          )}
          {agentNotice !== null && (
            <div className="pane-notice" role="status">
              {agentNotice.text}
            </div>
          )}
        </div>
        {reviewOpen && (
          <>
            {!reviewWide && (
              <div
                className="review-resizer"
                onMouseDown={(event) => event.preventDefault()}
                onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
                onPointerMove={(event) => {
                  const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
                  if (bounds === undefined || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  setReviewShare(Math.min(75, Math.max(25, ((bounds.right - event.clientX) / bounds.width) * 100)));
                }}
                onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)}
              />
            )}
            <div className={reviewWide ? "review-place wide" : "review-place"} style={reviewWide ? undefined : { width: `${reviewShare}%` }}>
              <ReviewPanel
                key={repository}
                cwd={repository}
                branch={repository === null ? null : (activeTab?.branch ?? null)}
                moment={gitMoment}
                wide={reviewWide}
                onWide={() => setReviewWide(!reviewWide)}
                onAttach={attachFile}
                onClose={() => setReviewOpen(false)}
              />
            </div>
          </>
        )}
        </div>
        <StatusBar
          tab={
            activeTab === undefined || activeTab.doc !== undefined
              ? undefined
              : {
                  profile: activeTab.profile,
                  cwd: activeTab.cwd,
                  branch: activeTab.branch,
                  lastExit: activeTab.lastExit,
                  lastDurationMs: activeTab.lastDurationMs,
                }
          }
          profiles={profiles}
          waiting={signalled("waiting")}
          done={signalled("done")}
          onShow={(id) => dispatch({ type: "activate", id })}
          onSlot={setResumeSlot}
          hideFolder={chipsHere.includes("folder")}
          hideBranch={chipsHere.includes("git")}
          changes={changes}
          onChanges={() => setReviewOpen((open) => !open)}
        />
      </div>
      {paneMenu !== null && paneMenuTab !== undefined && (
        <TabMenu
          key={paneMenuTab.id}
          tab={paneMenuTab}
          state={state}
          top={paneMenu.top}
          left={paneMenu.left}
          dispatch={guardedDispatch}
          onClose={closePaneMenu}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          settings={settings}
          profiles={profiles}
          onChange={changeSettings}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {paletteOpen && (
        <CommandPalette
          items={paletteItems()}
          cwd={paletteCwd}
          onOpenFile={openPaletteFile}
          onPreview={setTriedTheme}
          onClose={() => setPaletteOpen(false)}
        />
      )}
      {historyScope !== null && (
        <HistoryDialog
          scope={historyScope}
          folder={activeTab?.cwd ?? null}
          running={activeTab?.claudeActive === true ? activeTab.claudeSession : null}
          onResume={(session, title) => {
            if (resumesInTab(activeTab, session)) {
              resumeInTab(activeTab, session.id);
              return;
            }
            dispatch({
              type: "addClaude",
              profile: "bash",
              title,
              cwd: session.cwd,
              command: { kind: "resume", session: session.id },
            });
          }}
          onClose={() => setHistoryScope(null)}
        />
      )}
      {switchTab !== undefined && switchAsk !== null && (
        <CloseDialog
          message={switchMessage(switchTab, switchAsk.sameProfile)}
          confirmLabel="Open in new tab"
          onCancel={() => {
            debugLog("claude", `resume question tab=${switchTab.id} answer=cancel`);
            setSwitchAsk(null);
          }}
          onConfirm={() => {
            debugLog("claude", `resume question tab=${switchTab.id} answer=new-tab`);
            const command = { kind: "resume" as const, session: switchAsk.session };
            dispatch({ type: "addClaude", profile: switchTab.profile, title: switchTab.title, cwd: switchTab.cwd, command });
            setSwitchAsk(null);
          }}
          saveLabel={canSwitchClaude(switchTab) && switchAsk.sameProfile ? "Switch here" : undefined}
          onSave={() => {
            debugLog("claude", `resume question tab=${switchTab.id} answer=switch`);
            dispatch({ type: "claudeRun", id: switchTab.id, command: { kind: "switch", session: switchAsk.session } });
            setSwitchAsk(null);
          }}
        />
      )}
      {/* Last, so it stacks above the palette and settings overlays that share its z-index. */}
      {closeOpen && (
        <CloseDialog
          message={`Close Terminal Manager? ${state.tabs.filter((tab) => tab.doc === undefined).length} sessions open. Your workspace is saved and will be restored.${claudeNote}${dirtyNote}`}
          confirmLabel="Close"
          onCancel={() => setCloseOpen(false)}
          onConfirm={confirmClose}
          saveLabel={dirtyCount > 0 ? "Save all and close" : undefined}
          onSave={saveAllAndClose}
        />
      )}
      {pendingClaudeTabs.length > 0 && (
        <CloseDialog
          message={
            pendingClaudeTabs.length === 1
              ? `Claude Code has not finished its turn in ${displayTitle(pendingClaudeTabs[0])}. Close the tab anyway?`
              : `Claude Code has not finished its turn in ${pendingClaudeTabs.length} tabs: ${pendingClaudeTabs.map(displayTitle).join(", ")}. Close them anyway?`
          }
          confirmLabel={pendingClaudeTabs.length === 1 ? "Close tab" : "Close tabs"}
          onCancel={() => setPendingClaudeClose([])}
          onConfirm={() => {
            pendingClaudeTabs.forEach((tab) => dispatch({ type: "close", id: tab.id }));
            setPendingClaudeClose([]);
          }}
        />
      )}
      {worktreeFor !== null && (
        <PromptDialog
          message="Start Claude Code in a new git worktree of this folder. Name it, or give a pull request as #123."
          placeholder="feature-name or #123"
          confirmLabel="Open tab"
          validate={(value) =>
            WORKTREE_NAME.test(value) ? null : "Use letters, digits, '.', '_' or '-' (up to 64), or # and a PR number."
          }
          onCancel={() => setWorktreeFor(null)}
          onSubmit={(name) => {
            const source = worktreeFor;
            setWorktreeFor(null);
            dispatch({ type: "addClaude", profile: source.profile, title: name, cwd: source.cwd, command: { kind: "worktree", name, like: source.claudeSession } });
          }}
        />
      )}
      {pendingCloseTabs.length > 0 && (
        <CloseDialog
          message={
            pendingCloseTabs.length === 1
              ? `Save changes to ${pendingCloseTabs[0].title} before closing?`
              : `Save changes to ${pendingCloseTabs.length} files before closing? ${pendingCloseTabs.map((tab) => tab.title).join(", ")}`
          }
          confirmLabel="Discard"
          onCancel={() => setPendingClose([])}
          onConfirm={() => {
            pendingCloseTabs.forEach((tab) => dispatch({ type: "close", id: tab.id }));
            setPendingClose([]);
          }}
          saveLabel={pendingCloseTabs.length === 1 ? "Save and close" : "Save all and close"}
          onSave={() => pendingCloseTabs.forEach(saveAndClose)}
        />
      )}
    </div>
  );
}
