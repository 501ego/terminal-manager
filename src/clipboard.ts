import { invoke } from "@tauri-apps/api/core";
import { logFailure } from "./app-log";
import { debugLog } from "./debug-log";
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

/** OSC 52 text that arrived while the window had no focus, and when; written on the next focus (newer replaces older). */
let pendingCopy: { text: string; at: number } | null = null;
/** A held OSC 52 copy older than this is dropped, so it never overwrites what the user copied elsewhere since. */
const PENDING_COPY_MAX_AGE_MS = 10_000;

/**
 * Writes an OSC 52 copy to the clipboard. WebView2 refuses `writeText` while the document has no focus, so there an
 * unfocused copy waits for the window to get the focus back, for at most `PENDING_COPY_MAX_AGE_MS`.
 */
export function copyWhenFocused(text: string): void {
  if (!IS_WINDOWS || document.hasFocus()) {
    copyText(text).catch(logFailure("clipboard_osc52"));
    return;
  }
  if (pendingCopy === null) {
    window.addEventListener(
      "focus",
      () => {
        const queued = pendingCopy;
        pendingCopy = null;
        if (queued === null) return;
        const age = Date.now() - queued.at;
        if (age > PENDING_COPY_MAX_AGE_MS) {
          debugLog("clipboard", `osc52 copy dropped age_ms=${age}`);
          return;
        }
        copyText(queued.text).catch(logFailure("clipboard_osc52"));
      },
      { once: true },
    );
  }
  pendingCopy = { text, at: Date.now() };
  debugLog("clipboard", `osc52 copy deferred until focus len=${text.length}`);
}
