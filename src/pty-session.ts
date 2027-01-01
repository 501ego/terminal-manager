import { invoke } from "@tauri-apps/api/core";
import { logFailure } from "./app-log";
import { createWriteQueue } from "./write-queue";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
// Focus-in/out reports (DECSET 1004, enabled by ConPTY): the shell does not need them, and after a
// focus-in the next keystroke was sometimes lost downstream of xterm.
const FOCUS_REPORT = /\x1b\[[IO]/g;
/**
 * Deletes the line, whatever was typed and wherever its cursor is: with the keys of emacs, then with those of vi, which
 * end in the mode to type again and mean nothing to emacs.
 */
export const CLEAR_LINE = "\x0b\x15\x1b0Di\x15";
/** Input with no control byte (C0, DEL, C1): what the shell echoes one character per character. */
export const PLAIN_INPUT = /^[^\x00-\x1f\x7f-\x9f]+$/u;

const writeOrdered = createWriteQueue((id, data) => invoke("pty_write", { id, data }).catch(logFailure("pty_write")));

/** Types `data` into session `id`, after what was typed before. */
export function writeInput(id: number, data: string): void {
  writeOrdered(id, data.replace(FOCUS_REPORT, ""));
}

/** Types `path` into session `id`, as a paste when its program tells them apart (`bracketed`). */
export function pastePath(id: number, path: string, bracketed: boolean): void {
  writeInput(id, bracketed ? `${PASTE_START}${path}${PASTE_END}` : path);
}

/** Saves a pasted image through the backend and pastes its path into session `id`. */
export async function pasteImage(id: number, image: Blob, bracketed: boolean): Promise<void> {
  try {
    const bytes = new Uint8Array(await image.arrayBuffer());
    pastePath(id, await invoke<string>("save_paste_image", bytes), bracketed);
  } catch (error) {
    logFailure("save_paste_image")(error);
  }
}

export function killSession(id: number): void {
  invoke("pty_kill", { id }).catch(logFailure("pty_kill"));
}
