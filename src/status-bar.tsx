import { useEffect, useState } from "react";
import { getIdentifier, getVersion } from "@tauri-apps/api/app";
import { homeDir } from "@tauri-apps/api/path";
import { invoke } from "@tauri-apps/api/core";
import { formatDuration, type Profile } from "./tab-state";
import { logFailure } from "./terminal-view";
import { hostPath } from "./path-links";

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

const SEPARATORS = new Set(["\\", "/"]);
const DRIVE_PATTERN = /^([A-Za-z]):(.*)$/;

function homeForms(home: string): string[] {
  const windows = home.replaceAll("/", "\\").replace(/\\+$/, "");
  const drive = DRIVE_PATTERN.exec(windows);
  if (drive === null) {
    return [home.replace(/[\\/]+$/, "")];
  }
  const [, letter, rest] = drive;
  return [windows, `/${letter}${rest.replaceAll("\\", "/")}`];
}

/**
 * Replaces a leading `home` in `cwd` with `~`, matching `home` case-insensitively in its Windows form
 * (`C:\Users\me`) and its Git Bash form (`/c/Users/me`), or as it is on Linux (`/home/me`). The match must end at a path separator or at
 * the end of `cwd`; the rest of `cwd` is kept as-is. Returns `cwd` unchanged when `home` is null.
 */
export function abbreviateHome(cwd: string, home: string | null): string {
  if (home === null) {
    return cwd;
  }
  const lower = cwd.toLowerCase();
  const match = homeForms(home).find((form) => {
    const next = cwd.charAt(form.length);
    return form !== "" && lower.startsWith(form.toLowerCase()) && (next === "" || SEPARATORS.has(next));
  });
  return match === undefined ? cwd : `~${cwd.slice(match.length)}`;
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
  tab: { profile: string; cwd: string | null; branch: string | null; lastExit?: number; lastDurationMs?: number } | undefined;
  profiles: Profile[];
  /** Tabs not on screen where Claude waits for an answer, and where it finished; each chip shows its first one. */
  waiting: readonly string[];
  done: readonly string[];
  onShow: (id: string) => void;
  onSlot: (element: HTMLElement | null) => void;
}>) {
  const [version, setVersion] = useState<string | null>(null);
  const [devBuild, setDevBuild] = useState(false);
  const [home, setHome] = useState<string | null>(null);
  const [ctrlHeld, setCtrlHeld] = useCtrlHeld();

  useEffect(() => {
    getVersion().then(setVersion).catch(logFailure("app_version"));
    getIdentifier()
      .then((identifier) => setDevBuild(identifier.endsWith(".dev")))
      .catch(logFailure("app_identifier"));
    homeDir().then(setHome).catch(logFailure("home_dir"));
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
              {abbreviateHome(tab.cwd, home)}
            </span>
          )}
          {tab.branch !== null && <span className="status-bar-branch">{tab.branch}</span>}
          <span className="status-bar-profile">{profiles.find(([id]) => id === tab.profile)?.[1] ?? tab.profile}</span>
          {tab.lastExit !== undefined && <span>{`exit ${tab.lastExit} · ${formatDuration(tab.lastDurationMs ?? 0)}`}</span>}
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
