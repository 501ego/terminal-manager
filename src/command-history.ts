import { invoke } from "@tauri-apps/api/core";
import { logFailure } from "./app-log";
import type { HistoryRecord } from "./autocomplete";

let store: Promise<HistoryRecord[]> | null = null;

/** The commands run in every tab, in one list that `recordCommand` adds to. */
export function commandHistory(): Promise<HistoryRecord[]> {
  store ??= invoke<HistoryRecord[]>("load_history").catch((error: unknown) => {
    logFailure("load_history")(error);
    return [];
  });
  return store;
}

/** Adds `cmd`, which ended with `exit` in the folder `cwd`. */
export function recordCommand(cmd: string, cwd: string, exit: number): void {
  Promise.all([commandHistory(), invoke<HistoryRecord>("record_command", { cmd, cwd, exit })])
    .then(([records, record]) => {
      records.push(record);
    })
    .catch(logFailure("record_command"));
}
