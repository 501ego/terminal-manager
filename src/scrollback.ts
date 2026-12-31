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
 * Saves what `term` holds, up to `lines()` lines, as the scrollback of `tab`: from time to time and whenever
 * `saveAllScrollback` asks, if it `changed` since.
 */
export function keepScrollback(term: Terminal, tab: string, lines: () => number): { changed: () => void; dispose: () => void } {
  const serializer = new SerializeAddon();
  term.loadAddon(serializer);
  let dirty = false;
  const write = async (): Promise<void> => {
    if (!dirty) return;
    dirty = false;
    const text = trimScrollback(serializer.serialize({ scrollback: lines(), excludeAltBuffer: true, excludeModes: true }));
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

function lastContentLine(term: Terminal): number {
  const buffer = term.buffer.active;
  for (let index = buffer.length - 1; index >= 0; index--) {
    if ((buffer.getLine(index)?.translateToString(true) ?? "").trim() !== "") return index;
  }
  return -1;
}

const write = (term: Terminal, text: string): Promise<void> => new Promise((resolve) => term.write(text, resolve));

/** Shows in `term` the scrollback saved for `tab`, above a line with its date; nothing once `cancelled`. */
export async function replayScrollback(term: Terminal, tab: string, cancelled: () => boolean): Promise<void> {
  const saved = await invoke<{ text: string; savedAt: number | null } | null>("scrollback_load", { tab }).catch((error: unknown) => {
    logFailure("scrollback_load")(error);
    return null;
  });
  if (saved === null || cancelled()) return;
  await write(term, `${trimScrollback(saved.text)}\x1b[0m`);
  const last = lastContentLine(term);
  const viewportRow = Math.max(last - term.buffer.active.baseY, 0) + 1;
  const toEnd = last < 0 ? "\r" : `\x1b[${viewportRow};1H\r\n`;
  const when = saved.savedAt === null ? "" : ` ${new Date(saved.savedAt).toLocaleString()}`;
  await write(term, `${toEnd}\x1b[2m── session saved${when} ──\x1b[0m\r\n`);
}
