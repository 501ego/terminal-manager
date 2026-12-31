import { invoke } from "@tauri-apps/api/core";
import { logFailure } from "./terminal-view";

/** Repeated clicks within this window open the folder once. */
const OPEN_FOLDER_COOLDOWN_MS = 1500;
let openFolderReadyAt = 0;

/** Opens `path` in the file manager. */
export function openFolder(path: string): void {
  const now = performance.now();
  if (now < openFolderReadyAt) return;
  openFolderReadyAt = now + OPEN_FOLDER_COOLDOWN_MS;
  invoke("open_folder", { path }).catch(logFailure("open_folder"));
}

/** Opens `path` in VS Code. */
export function openFolderInEditor(path: string): void {
  invoke("open_folder_in_editor", { path }).catch(logFailure("open_folder_in_editor"));
}
