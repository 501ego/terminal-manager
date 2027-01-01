import { invoke } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { debugLog } from "./debug-log";
import { ago, filterSessions, type ClaudeSession, type HistoryChip, type HistoryScope } from "./session-history";
import { abbreviateHome } from "./home-path";
import { PaletteFooter } from "./command-palette";
import { Icon } from "./icons";
import { useListBox } from "./list-box";
import { logFailure } from "./app-log";

const MAX_ROWS = 50;
const ID_PREFIX_LENGTH = 8;
const CHIPS: { chip: HistoryChip; label: string }[] = [
  { chip: "all", label: "All" },
  { chip: "folder", label: "This folder" },
  { chip: "week", label: "Last 7 days" },
];

function displayedTitle(session: ClaudeSession): string {
  const folder = session.cwd
    ?.split(/[\\/]/)
    .filter((segment) => segment !== "")
    .at(-1);
  return session.title ?? folder ?? session.id.slice(0, ID_PREFIX_LENGTH);
}

/**
 * Session history dialog: lists past Claude Code sessions newest first, filtered by the chips (All, This folder for
 * `folder`, Last 7 days) and by the typed query; in `tab` scope only the sessions of `folder`, with no chips, and the
 * session `running` in that tab is marked and cannot be picked. Up/Down select, Enter or a click calls `onResume` with
 * the session and its displayed title, Esc (wherever the focus is) or a click on the backdrop cancels; all restore the
 * focus held before opening and call `onClose`. Sessions whose folder no longer exists are marked, and those of a Claude
 * Code profile other than the one of `claude` alone show its name.
 */
export function HistoryDialog({
  scope,
  folder,
  running,
  onResume,
  onClose,
}: Readonly<{
  scope: HistoryScope;
  folder: string | null;
  running: string | null;
  onResume: (session: ClaudeSession, title: string) => void;
  onClose: () => void;
}>) {
  const savedFocus = useRef(document.activeElement);
  const [sessions, setSessions] = useState<ClaudeSession[] | null>(null);
  const [home, setHome] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [chip, setChip] = useState<HistoryChip>("all");
  const [selected, setSelected] = useState(0);

  useEffect(() => {
    let disposed = false;
    void invoke<ClaudeSession[]>("claude_sessions")
      .catch(logFailure("claude_sessions"))
      .then((list) => {
        if (disposed) return;
        const loaded = list ?? [];
        setSessions(loaded);
        debugLog("claude", `history rows=${loaded.length}`);
      });
    homeDir().then(setHome).catch(logFailure("home_dir"));
    return () => {
      disposed = true;
    };
  }, []);

  const now = Date.now();
  const matches = filterSessions(sessions ?? [], query, scope === "tab" ? "folder" : chip, folder, now);
  const rows = matches.slice(0, MAX_ROWS);
  const current = Math.min(selected, rows.length - 1);
  const listBox = useListBox(current);
  const selectedRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [current, query, chip]);

  const close = () => {
    if (savedFocus.current instanceof HTMLElement) savedFocus.current.focus();
    onClose();
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, []);

  const resume = (session: ClaudeSession) => {
    if (session.id === running) return;
    onResume(session, displayedTitle(session));
    close();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelected(Math.max(0, Math.min(current + 1, rows.length - 1)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelected(Math.max(current - 1, 0));
    } else if (event.key === "Enter" && current >= 0) {
      // Without it, the keypress of this Enter clicks the focused button of the question `onResume` may open.
      event.preventDefault();
      resume(rows[current]);
    } else if (event.key === "Escape") {
      close();
    }
  };

  return (
    <div
      className="close-dialog"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="palette-panel" role="dialog" aria-modal="true" aria-label="Session history">
        <input
          {...listBox.field}
          className="palette-input"
          autoFocus
          placeholder="Search Claude sessions"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(0);
          }}
          onKeyDown={onKeyDown}
        />
        {scope === "tab" && folder !== null && (
          <div className="palette-empty" title={folder}>
            Sessions in {abbreviateHome(folder, home)}
          </div>
        )}
        {scope === "all" && (
          <div className="history-chips">
            {CHIPS.map((option) => (
              <button
                key={option.chip}
                type="button"
                className={option.chip === chip ? "history-chip selected" : "history-chip"}
                disabled={option.chip === "folder" && folder === null}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setChip(option.chip);
                  setSelected(0);
                }}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
        <div {...listBox.list} className="palette-list">
          {sessions === null && <div className="palette-empty">Loading sessions...</div>}
          {rows.map((session, position) => (
            <button
              key={session.id}
              {...listBox.row(position)}
              ref={position === current ? selectedRef : undefined}
              type="button"
              className={position === current ? "palette-item selected" : "palette-item"}
              disabled={session.id === running}
              onClick={() => resume(session)}
            >
              <Icon name="claude" />
              <span className="palette-text">
                <span className="palette-label">{displayedTitle(session)}</span>
                {session.cwd !== null && (
                  <span
                    className={session.missing ? "palette-detail missing" : "palette-detail"}
                    title={session.missing ? `${session.cwd}\nFolder not found` : session.cwd}
                  >
                    {abbreviateHome(session.cwd, home)}
                  </span>
                )}
              </span>
              {session.profile !== null && (
                <span className="history-profile" title={`Claude profile ${session.profile}`}>
                  {session.profile}
                </span>
              )}
              <span className="palette-hint">{session.id === running ? "running here" : ago(session.modified, now)}</span>
            </button>
          ))}
          {matches.length > rows.length && (
            <div className="palette-empty">{matches.length - rows.length} more, type to narrow</div>
          )}
        </div>
        <PaletteFooter action="Resume" />
      </div>
    </div>
  );
}
