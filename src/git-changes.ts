import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { NewFile } from "./patch";
import { logFailure } from "./app-log";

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
 * write, but never while the answer before about the same folder is still on its way: a large repository can take longer than
 * that, and a folder of the network may never answer. The same answer keeps its identity.
 */
function useGit<T>(command: string, cwd: string | null, moment: string, everyMs: number): T | null {
  const [read, setRead] = useState<{ cwd: string; text: string; answer: T | null } | null>(null);
  const last = useRef({ cwd, asked: Promise.resolve() });
  useEffect(() => {
    if (cwd === null) return undefined;
    if (last.current.cwd !== cwd) last.current = { cwd, asked: Promise.resolve() };
    const chain = last.current;
    let disposed = false;
    let waiting = false;
    const ask = async (): Promise<void> => {
      if (disposed) return;
      const answer = await invoke<T | null>(command, { cwd });
      if (disposed) return;
      const text = JSON.stringify(answer);
      setRead((before) => (before?.cwd === cwd && before.text === text ? before : { cwd, text, answer }));
    };
    const update = (): void => {
      if (waiting) return;
      waiting = true;
      chain.asked = chain.asked
        .then(ask)
        .catch(logFailure(command))
        .finally(() => {
          waiting = false;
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
