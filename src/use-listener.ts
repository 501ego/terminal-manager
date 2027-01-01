import { useEffect } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { logFailure } from "./app-log";

/** Starts to listen once with `start`, and stops when the caller goes away; `area` names a failure in the log. */
export function useListener(area: string, start: () => Promise<UnlistenFn>): void {
  useEffect(() => {
    const listening = start();
    listening.catch(logFailure(area));
    return () => void listening.then(
      (stop) => stop(),
      () => undefined,
    );
  }, []);
}
