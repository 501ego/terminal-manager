import { useEffect, useState } from "react";
import { getIdentifier, getVersion } from "@tauri-apps/api/app";
import { formatDuration, type Profile } from "./tab-state";
import { logFailure } from "./app-log";
import { hostPath } from "./path-links";
import { abbreviateHome, useHome } from "./home-path";
import { ChangesButton, VIEW_CHANGES } from "./changes-button";
import type { GitChanges } from "./git-changes";
import { openFolder, openFolderInEditor } from "./open-folder";
import { Icon } from "./icons";

/** Whether Ctrl is held, tracked on the window in the capture phase (the terminal may stop key events) so the path
 * looks clickable only then. */
function useCtrlHeld(): [boolean, (held: boolean) => void] {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    // The event of Ctrl itself does not tell the same in every system whether it is held.
    const onKey = (event: KeyboardEvent): void => setHeld(event.key === "Control" ? event.type === "keydown" : event.ctrlKey);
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
  hideFolder,
  hideBranch,
  changes,
  onChanges,
}: Readonly<{
  tab: { profile: string; cwd: string | null; branch: string | null; lastExit?: number; lastDurationMs?: number } | undefined;
  profiles: Profile[];
  /** Tabs not on screen where Claude waits for an answer, and where it finished; each chip shows its first one. */
  waiting: readonly string[];
  done: readonly string[];
  onShow: (id: string) => void;
  onSlot: (element: HTMLElement | null) => void;
  /** The prompt of the tab already shows them. */
  hideFolder: boolean;
  hideBranch: boolean;
  /** How much the repository of the tab changed; null outside one. */
  changes: GitChanges | null;
  onChanges: () => void;
}>) {
  const [version, setVersion] = useState<string | null>(null);
  const [devBuild, setDevBuild] = useState(false);
  const home = useHome();
  const [ctrlHeld, setCtrlHeld] = useCtrlHeld();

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
          {tab.cwd !== null && !hideFolder && (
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
          {tab.branch !== null && !hideBranch && (
            <span className="status-bar-branch" title="Git branch">
              <Icon name="branch" size={13} />
              {tab.branch}
              {changes !== null && <ChangesButton changes={changes} title={VIEW_CHANGES} onClick={onChanges} />}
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
