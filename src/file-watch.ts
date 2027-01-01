import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";

const POLL_MS = 1000;

/**
 * Calls `onChange` when the file at `path` is rewritten (its modified time or size changes), checking once a second
 * while `enabled` (the pane is visible) and when the window regains focus. A missing file is not a change.
 */
export function useFileChange(path: string, enabled: boolean, onChange: () => void): void {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const stampRef = useRef<string | null>(null);

  useEffect(() => {
    stampRef.current = null;
  }, [path]);

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    let waiting = false;
    const check = (): void => {
      // A file of a network that does not answer would otherwise take one more thread of the backend every second.
      if (waiting) return;
      waiting = true;
      invoke<string | null>("file_stamp", { path })
        .then((stamp) => {
          if (!current || stamp === null) return;
          const previous = stampRef.current;
          stampRef.current = stamp;
          if (previous !== null && previous !== stamp) onChangeRef.current();
        })
        .catch(() => undefined)
        .finally(() => {
          waiting = false;
        });
    };
    check();
    const timer = window.setInterval(check, POLL_MS);
    window.addEventListener("focus", check);
    return () => {
      current = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [path, enabled]);
}
