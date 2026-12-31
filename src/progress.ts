/** What a program reports of its work with OSC 9;4; `value` is a percentage, null when it does not know. */
export interface Progress {
  kind: "normal" | "error" | "paused";
  value: number | null;
}

/** Reads the data of an OSC 9: a progress, null for its end, and undefined when it is about something else. */
export function oscProgress(data: string): Progress | null | undefined {
  const match = /^4;([0-4])(?:;(\d{0,3}))?;?$/.exec(data);
  if (match === null) return undefined;
  const [, state, digits] = match;
  const value = Math.min(100, Number(digits || 0));
  switch (state) {
    case "1":
      return { kind: "normal", value };
    case "2":
      return { kind: "error", value: digits ? value : null };
    case "3":
      return { kind: "normal", value: null };
    case "4":
      return { kind: "paused", value: digits ? value : null };
    default:
      return null;
  }
}
