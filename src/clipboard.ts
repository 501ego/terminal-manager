import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./platform";

/**
 * Puts `text` on the clipboard; rejects when that fails. On Linux the backend does it, because WebKitGTK can refuse a
 * `writeText` that no key or click asked for, as the copies that a terminal program makes.
 */
export function copyText(text: string): Promise<void> {
  return IS_WINDOWS ? navigator.clipboard.writeText(text) : invoke("copy_text", { text });
}

/**
 * Saves the image on the clipboard to disk and returns its path, or null when there is none; for WebKitGTK, whose paste
 * event comes empty for an image, and which reads only PNG, while a remote desktop (xrdp) offers only BMP.
 */
export function saveClipboardImage(): Promise<string | null> {
  return invoke("save_clipboard_image");
}
