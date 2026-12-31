import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { logFailure } from "./terminal-view";

export interface GitChanges {
  files: number;
  added: number;
  removed: number;
}

const POLL_MS = 10_000;

/**
 * What the working tree of `cwd` has changed since its last commit; null outside a repository (no `branch`). Read again
 * whenever `moment` changes, and every few seconds while the window is in front, for what Claude and editors write.
 */
export function useGitChanges(cwd: string | null, branch: string | null, moment: string): GitChanges | null {
  const [read, setRead] = useState<{ cwd: string; changes: GitChanges | null } | null>(null);
  useEffect(() => {
    if (cwd === null || branch === null) return undefined;
    let disposed = false;
    let busy = false;
    const update = (): void => {
      if (busy) return;
      busy = true;
      invoke<GitChanges | null>("git_changes", { cwd })
        .then((changes) => {
          if (!disposed) setRead({ cwd, changes });
        })
        .catch(logFailure("git_changes"))
        .finally(() => {
          busy = false;
        });
    };
    update();
    const poll = window.setInterval(() => {
      if (document.hasFocus()) update();
    }, POLL_MS);
    return () => {
      disposed = true;
      window.clearInterval(poll);
    };
  }, [cwd, branch, moment]);
  return branch !== null && read?.cwd === cwd ? (read?.changes ?? null) : null;
}
