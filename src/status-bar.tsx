import { useEffect, useState } from "react";
import { getIdentifier, getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { formatDuration, type Profile } from "./tab-state";
import { logFailure } from "./terminal-view";
import { hostPath } from "./path-links";
import { abbreviateHome, useHome } from "./home-path";
import { useGitChanges } from "./git-changes";
import { Icon } from "./icons";

/** Repeated Ctrl+clicks within this window open the folder once. */
const OPEN_FOLDER_COOLDOWN_MS = 1500;
let openFolderReadyAt = 0;

function openFolder(path: string): void {
  const now = performance.now();
  if (now < openFolderReadyAt) return;
  openFolderReadyAt = now + OPEN_FOLDER_COOLDOWN_MS;
  invoke("open_folder", { path }).catch(logFailure("open_folder"));
}

function openFolderInEditor(path: string): void {
  invoke("open_folder_in_editor", { path }).catch(logFailure("open_folder_in_editor"));
}

/** Whether Ctrl is held, tracked on the window in the capture phase (the terminal may stop key events) so the path
 * looks clickable only then. */
function useCtrlHeld(): [boolean, (held: boolean) => void] {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => setHeld(event.ctrlKey);
    const onBlur = (): void => setHeld(false);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  return [held, setHeld];
}

/**
 * Bottom bar of the window: the cwd of `tab` (home shown as `~`, full path on hover, Ctrl+click opens it in File
 * Explorer), its git branch when known, its profile label, the exit code and duration of its last command when known, a button that opens the cwd in
 * VS Code, and the app version
 * (marked DEV for the `.dev` test build). `onSlot` receives the element that hosts the
 * resume action portaled in by the visible pane. With no `tab`, only the version and the slot render.
 */
export function StatusBar({
  tab,
  profiles,
  waiting,
  done,
  onShow,
  onSlot,
}: Readonly<{
  tab: { profile: string; cwd: string | null; branch: string | null; lastExit?: number; lastDurationMs?: number; claudeBusy?: boolean } | undefined;
  profiles: Profile[];
  /** Tabs not on screen where Claude waits for an answer, and where it finished; each chip shows its first one. */
  waiting: readonly string[];
  done: readonly string[];
  onShow: (id: string) => void;
  onSlot: (element: HTMLElement | null) => void;
}>) {
  const [version, setVersion] = useState<string | null>(null);
  const [devBuild, setDevBuild] = useState(false);
  const home = useHome();
  const [ctrlHeld, setCtrlHeld] = useCtrlHeld();
  // Not in WSL, whose git is another one.
  const repository = tab === undefined || tab.profile.startsWith("wsl:") ? null : tab.cwd;
  const changes = useGitChanges(repository, tab?.branch ?? null, `${tab?.lastExit} ${tab?.lastDurationMs} ${tab?.claudeBusy}`);

  useEffect(() => {
    getVersion().then(setVersion).catch(logFailure("app_version"));
    getIdentifier()
      .then((identifier) => setDevBuild(identifier.endsWith(".dev")))
      .catch(logFailure("app_identifier"));
  }, []);

  return (
    <div className="status-bar">
      {tab !== undefined && (
        <>
          {tab.cwd !== null && (
            <span
              className={ctrlHeld ? "status-bar-path status-bar-path-link" : "status-bar-path"}
              title={`${tab.cwd}\nCtrl+click to open the folder`}
              onMouseMove={(event) => setCtrlHeld(event.ctrlKey)}
              onClick={(event) => {
                if (event.ctrlKey && tab.cwd !== null) openFolder(hostPath(tab.profile, tab.cwd));
              }}
            >
              <Icon name="folder" size={13} />
              <span>{abbreviateHome(tab.cwd, home)}</span>
            </span>
          )}
          {tab.branch !== null && (
            <span className="status-bar-branch" title={changes === null ? "Git branch" : `${changes.files} changed files since the last commit`}>
              <Icon name="branch" size={13} />
              {tab.branch}
              {changes !== null && changes.files > 0 && (
                <span className="status-bar-changes">
                  {changes.files} <i>+{changes.added}</i> <b>−{changes.removed}</b>
                </span>
              )}
            </span>
          )}
          <span className="status-bar-profile">{profiles.find(([id]) => id === tab.profile)?.[1] ?? tab.profile}</span>
          {tab.lastExit !== undefined && (
            <span className={tab.lastExit === 0 ? "status-bar-exit ok" : "status-bar-exit"} title={`Last command: exit code ${tab.lastExit}`}>
              <b>{tab.lastExit === 0 ? "✓" : `✗ ${tab.lastExit}`}</b> · {formatDuration(tab.lastDurationMs ?? 0)}
            </span>
          )}
        </>
      )}
      {waiting.length > 0 && (
        <button type="button" className="status-bar-chip waiting" title="Go to the tab where Claude waits" onClick={() => onShow(waiting[0])}>
          {waiting.length} waiting
        </button>
      )}
      {done.length > 0 && (
        <button type="button" className="status-bar-chip done" title="Go to the tab where Claude finished" onClick={() => onShow(done[0])}>
          {done.length} finished
        </button>
      )}
      <span ref={onSlot} className="status-bar-slot" />
      {tab !== undefined && tab.cwd !== null && (
        <button
          type="button"
          className="status-bar-code"
          title={`Open ${tab.cwd} in VS Code`}
          onClick={() => {
            if (tab.cwd !== null) openFolderInEditor(hostPath(tab.profile, tab.cwd));
          }}
        >
          VS Code
        </button>
      )}
      {version !== null && <span className="status-bar-version">v{version}{devBuild ? " DEV" : ""}</span>}
    </div>
  );
}
