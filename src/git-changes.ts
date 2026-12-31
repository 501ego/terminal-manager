import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { NewFile } from "./patch";
import { logFailure } from "./terminal-view";

export interface GitChanges {
  files: number;
  added: number;
  removed: number;
}

export interface GitDiff {
  root: string;
  patch: string;
  truncated: boolean;
  newFiles: NewFile[];
}

/**
 * The answer of `command` about the repository of `cwd`; null until it comes, outside a repository or with no `cwd`.
 * Asked again whenever `moment` changes, and every `everyMs` while the window is in front, for what Claude and editors
 * write. The same answer keeps its identity.
 */
function useGit<T>(command: string, cwd: string | null, moment: string, everyMs: number): T | null {
  const [read, setRead] = useState<{ cwd: string; text: string; answer: T | null } | null>(null);
  useEffect(() => {
    if (cwd === null) return undefined;
    let disposed = false;
    let busy = false;
    const update = (): void => {
      if (busy) return;
      busy = true;
      invoke<T | null>(command, { cwd })
        .then((answer) => {
          if (disposed) return;
          const text = JSON.stringify(answer);
          setRead((last) => (last?.cwd === cwd && last.text === text ? last : { cwd, text, answer }));
        })
        .catch(logFailure(command))
        .finally(() => {
          busy = false;
        });
    };
    update();
    const poll = window.setInterval(() => {
      if (document.hasFocus()) update();
    }, everyMs);
    return () => {
      disposed = true;
      window.clearInterval(poll);
    };
  }, [command, cwd, moment, everyMs]);
  return read !== null && read.cwd === cwd ? read.answer : null;
}

/** How much the repository of `cwd` changed since its last commit. */
export function useGitChanges(cwd: string | null, moment: string): GitChanges | null {
  return useGit("git_changes", cwd, moment, 10_000);
}

/** What the repository of `cwd` changed since its last commit. */
export function useGitDiff(cwd: string | null, moment: string): GitDiff | null {
  return useGit("git_diff", cwd, moment, 4_000);
}
