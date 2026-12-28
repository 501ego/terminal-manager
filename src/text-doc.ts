const TEXT_PATH = /\.(?:txt|log)$/i;

/** Whether `path` names a `.txt` or `.log` file, case-insensitive. */
export function isTextPath(path: string): boolean {
  return TEXT_PATH.test(path);
}

/** A line ending: CRLF or LF. */
export type Eol = "\r\n" | "\n";

/** The line ending of `text`: CRLF when it holds any `\r\n`, otherwise LF. */
export function detectEol(text: string): Eol {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/** `text` with every CRLF and LF line ending rewritten as `eol`. */
export function toEol(text: string, eol: Eol): string {
  return text.replaceAll("\r\n", "\n").split("\n").join(eol);
}

/** Offset of the first character of 1-based `line` in LF `text`, clamped to `[0, text.length]`; a line below 1 is 0. */
export function lineStart(text: string, line: number): number {
  let offset = 0;
  for (let current = 1; current < line; current++) {
    const next = text.indexOf("\n", offset);
    if (next === -1) return text.length;
    offset = next + 1;
  }
  return offset;
}
