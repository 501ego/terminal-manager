import { invoke } from "@tauri-apps/api/core";
import { logFailure } from "./app-log";
import { debugLog } from "./debug-log";
import { isTextPath } from "./text-doc";

/**
 * Opens the file `path`, relative to the folder `cwd`, at `line` and `col`: Markdown and text in a tab of the app through
 * `onDoc`, anything else in VS Code. False when there is no such file.
 */
export async function openPath(path: string, cwd: string | null, onDoc: (path: string, line?: number) => void, line = 1, col = 1): Promise<boolean> {
  const found = await invoke<string | null>("resolve_path", { path, cwd });
  if (found === null) return false;
  const markdown = found.toLowerCase().endsWith(".md");
  // One that is too long or not really text goes to the editor.
  const readable = markdown || (isTextPath(found) && (await invoke("read_text", { path: found }).then(() => true, () => false)));
  debugLog("link", `path open kind=${markdown ? "markdown" : readable ? "text" : "editor"}`);
  if (markdown) onDoc(found);
  else if (readable) onDoc(found, line);
  else invoke("open_in_editor", { path: found, line, col }).catch(logFailure("open_in_editor"));
  return true;
}
