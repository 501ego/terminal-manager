import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./platform";

/**
 * Puts `text` on the clipboard; rejects when that fails. On Linux the backend does it, because WebKitGTK can refuse a
 * `writeText` that no key or click asked for, as the copies that a terminal program makes.
 */
export function copyText(text: string): Promise<void> {
  return IS_WINDOWS ? navigator.clipboard.writeText(text) : invoke("copy_text", { text });
}

/** The PNG image on the clipboard, or null; for WebKitGTK, whose paste event comes empty for an image. */
export async function clipboardImage(): Promise<Blob | null> {
  const item = (await navigator.clipboard.read()).find(({ types }) => types.includes("image/png"));
  return item === undefined ? null : item.getType("image/png");
}
