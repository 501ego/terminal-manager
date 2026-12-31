import type { PaletteItem } from "./command-palette";
import { abbreviateHome } from "./home-path";
import { ago } from "./session-history";
import { canSplit, displayTitle, groupOf, type Action, type ClaudeRecord, type Profile, type State, type Tab } from "./tab-state";
import type { PaneActions } from "./terminal-view";
import { themesFor, type ThemeId } from "./themes";

/** What the command palette offers acts on. */
export interface PaletteContext {
  state: State;
  profiles: readonly Profile[];
  home: string | null;
  /** The terminal of the active tab. */
  pane: PaneActions | undefined;
  reviewOpen: boolean;
  dispatch: (action: Action) => void;
  resume: (tab: Tab, session: string) => void;
  newWorktree: (tab: Tab) => void;
  toggleReview: () => void;
  openSettings: () => void;
  openHistory: () => void;
  setTheme: (theme: ThemeId) => void;
  /** The mode of the system that the theme follows; null when it follows none. */
  scheme: "dark" | "light" | null;
}

function openTabs({ state, home, dispatch }: PaletteContext): PaletteItem[] {
  return [...state.tabs]
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((tab) => ({
      label: displayTitle(tab),
      group: "Tabs",
      icon: tab.doc !== undefined ? "file" : tab.claudeActive === true ? "claude" : "terminal",
      detail: tab.doc ?? ([tab.cwd === null ? null : abbreviateHome(tab.cwd, home), tab.branch].filter(Boolean).join(" · ") || undefined),
      note: tab.id === state.activeId ? "current" : undefined,
      run: () => dispatch({ type: "activate", id: tab.id }),
    }));
}

function activeTab({ state, pane, dispatch }: PaletteContext, id: string): PaletteItem[] {
  const group = "This tab";
  const items: PaletteItem[] = [];
  if (canSplit(state, id)) {
    items.push(
      { label: "Split right", group, icon: "splitRight", keys: "Alt+Shift+→", run: () => dispatch({ type: "split", id, dir: "row" }) },
      { label: "Split down", group, icon: "splitDown", keys: "Alt+Shift+↓", run: () => dispatch({ type: "split", id, dir: "column" }) },
    );
  }
  const split = groupOf(state, id);
  if (split !== undefined) {
    items.push(
      { label: split.maximized === id ? "Back to split view" : "Maximize pane", group, icon: "maximize", run: () => dispatch({ type: "maximize", id }) },
      { label: "Remove from split view", group, icon: "undock", run: () => dispatch({ type: "undock", id }) },
    );
  }
  if (pane !== undefined) {
    items.push(
      { label: "Copy output of last command", group, icon: "copy", keys: "Ctrl+Shift+O", run: pane.copyOutput },
      { label: "Go to previous command", group, icon: "up", keys: "Ctrl+Shift+PgUp", run: () => pane.jump(-1) },
    );
  }
  items.push(
    { label: "Close tab", group, icon: "close", keys: "Ctrl+Shift+W", run: () => dispatch({ type: "close", id }) },
    { label: "Rename tab", group, icon: "pencil", keys: "F2", run: () => dispatch({ type: "renameStart", id }) },
  );
  return items;
}

/** The past sessions of `tab`, and Claude in a new git worktree. */
function claude({ resume, newWorktree }: PaletteContext, tab: Tab): PaletteItem[] {
  if (tab.doc !== undefined || tab.profile.startsWith("wsl:")) return [];
  const now = Date.now();
  const own: ClaudeRecord[] = tab.claudeSession !== null && tab.claudeActive !== true ? [{ id: tab.claudeSession, title: tab.claudeTitle ?? null, at: 0 }] : [];
  const items = [...own, ...tab.claudeHistory].map(({ id, title, at }): PaletteItem => ({
    label: `Resume Claude: ${title ?? id.slice(0, 8)}`,
    group: "Claude",
    icon: "claude",
    note: at > 0 ? ago(at, now) : undefined,
    run: () => resume(tab, id),
  }));
  if (tab.cwd !== null) items.push({ label: "New Claude tab in worktree…", group: "Claude", icon: "branch", run: () => newWorktree(tab) });
  return items;
}

function app({ state, profiles, reviewOpen, dispatch, toggleReview, openSettings, openHistory }: PaletteContext): PaletteItem[] {
  const group = "App";
  const closed = state.closed?.at(-1);
  return [
    ...(closed === undefined
      ? []
      : [{ label: `Reopen closed tab: ${displayTitle(closed.tab)}`, group, icon: "reopen" as const, keys: "Ctrl+Shift+T", run: () => dispatch({ type: "reopen" }) }]),
    { label: reviewOpen ? "Hide changes" : "View changes", group, icon: "changes", keys: "Ctrl+Shift+G", run: toggleReview },
    { label: "Settings", group, icon: "settings", keys: "Ctrl+,", run: openSettings },
    { label: "Session history", group, icon: "history", keys: "Ctrl+Shift+H", run: openHistory },
    ...profiles.map(([profile, title]): PaletteItem => ({ label: `New tab: ${title}`, group, icon: "plus", run: () => dispatch({ type: "add", profile, title }) })),
  ];
}

/** Everything the command palette offers besides the files of the folder. */
export function paletteItems(context: PaletteContext): PaletteItem[] {
  const { state, scheme, setTheme } = context;
  const active = state.tabs.find((tab) => tab.id === state.activeId);
  return [
    ...openTabs(context),
    ...(active === undefined ? [] : [...activeTab(context, active.id), ...claude(context, active)]),
    ...app(context),
    ...themesFor(scheme).map((theme): PaletteItem => ({ label: `Theme: ${theme.label}`, group: "Themes", icon: "palette", theme: theme.id, run: () => setTheme(theme.id) })),
  ];
}
