import { invoke } from "@tauri-apps/api/core";
import { SerializeAddon } from "@xterm/addon-serialize";
import type { Terminal } from "@xterm/xterm";
import { logFailure } from "./app-log";
import { trimScrollback } from "./tab-state";

const SAVE_INTERVAL_MS = 30_000;
const savers = new Map<string, () => Promise<void>>();

/** Saves the scrollback of every mounted pane that changed since its last save; resolves once all settled. */
export async function saveAllScrollback(): Promise<void> {
  await Promise.allSettled([...savers.values()].map((save) => save()));
}

/**
 * Saves what `term` holds as the scrollback of `tab`: from time to time and whenever `saveAllScrollback` asks, if it
 * `changed` since. Without the prompt at line `lastPrompt()`, as the shell prints a new one when the tab comes back.
 */
export function keepScrollback(term: Terminal, tab: string, lastPrompt: () => number | null): { changed: () => void; dispose: () => void } {
  const serializer = new SerializeAddon();
  term.loadAddon(serializer);
  let dirty = false;
  const write = async (): Promise<void> => {
    if (!dirty) return;
    dirty = false;
    const end = lastPrompt() ?? term.buffer.normal.length;
    const text = end === 0 ? "" : trimScrollback(serializer.serialize({ range: { start: 0, end: end - 1 }, excludeAltBuffer: true, excludeModes: true }));
    try {
      await invoke("scrollback_save", { tab, text });
    } catch (error) {
      dirty = true;
      logFailure("scrollback_save")(error);
    }
  };
  // One save in flight per tab: two overlapping writes share `<tab>.scrollback.tmp`, so one rename fails.
  let saving = Promise.resolve();
  const save = (): Promise<void> => {
    saving = saving.then(write);
    return saving;
  };
  savers.set(tab, save);
  const timer = window.setInterval(() => void save(), SAVE_INTERVAL_MS);
  return {
    changed: () => {
      dirty = true;
    },
    dispose: () => {
      window.clearInterval(timer);
      savers.delete(tab);
    },
  };
}

/** Shows in `term` the scrollback saved for `tab`, with the cursor on the line under it; nothing once `cancelled`. */
export async function replayScrollback(term: Terminal, tab: string, cancelled: () => boolean): Promise<void> {
  const saved = await invoke<string | null>("scrollback_load", { tab }).catch((error: unknown) => {
    logFailure("scrollback_load")(error);
    return null;
  });
  const text = trimScrollback(saved ?? "");
  if (text === "" || cancelled()) return;
  await new Promise<void>((resolve) => term.write(`${text}\x1b[0m\r\n`, resolve));
}
