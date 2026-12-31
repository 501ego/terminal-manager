import { useEffect, useState } from "react";
import { homeDir } from "@tauri-apps/api/path";
import { logFailure } from "./terminal-view";

/** The home folder of the user, null until it is known. */
export function useHome(): string | null {
  const [home, setHome] = useState<string | null>(null);
  useEffect(() => {
    homeDir().then(setHome).catch(logFailure("home_dir"));
  }, []);
  return home;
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

/** The last folder of `cwd`, or `~` for the home folder. */
export function folderName(cwd: string, home: string | null): string {
  const path = abbreviateHome(cwd, home).replace(/[\\/]+$/, "");
  return path.split(/[\\/]/).at(-1) || cwd;
}
