/** When each tab's PTY last produced output; Claude Code repaints its spinner for as long as it works. */
const lastOutputAt = new Map<string, number>();

/** Records output from tab `tab` at `now`. */
export function noteOutput(tab: string, now: number = Date.now()): void {
  lastOutputAt.set(tab, now);
}

/** Milliseconds since tab `tab` last printed anything; Infinity when it never did. */
export function quietFor(tab: string, now: number = Date.now()): number {
  const last = lastOutputAt.get(tab);
  return last === undefined ? Number.POSITIVE_INFINITY : now - last;
}

/** Forgets tab `tab` once it is closed. */
export function forgetOutput(tab: string): void {
  lastOutputAt.delete(tab);
}

/**
 * Tabs from `pending` whose terminal has been silent for at least `quietMs`: Claude Code really finished.
 * A `stop` event alone is not proof, because another Stop hook can block it and make Claude keep going.
 */
export function settledTabs(pending: Iterable<string>, quietMs: number, now: number = Date.now()): string[] {
  return [...pending].filter((tab) => quietFor(tab, now) >= quietMs);
}
