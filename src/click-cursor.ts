import type { IBuffer, IBufferLine } from "@xterm/xterm";

interface Cell {
  x: number;
  /** Line of the buffer, scrollback included. */
  y: number;
}

/** Whether lines `from` to `to` are one line of text that wrapped. */
function sameLine(buffer: IBuffer, from: number, to: number): boolean {
  for (let y = from + 1; y <= to; y++) {
    if (buffer.getLine(y)?.isWrapped !== true) return false;
  }
  return true;
}

/** Columns `line` takes up to its last character: not its length as text, where a wide character counts as one. */
function usedColumns(line: IBufferLine | undefined): number {
  for (let x = (line?.length ?? 0) - 1; x >= 0; x--) {
    const cell = line?.getCell(x);
    if (cell !== undefined && cell.getChars().trim() !== "") return x + cell.getWidth();
  }
  return 0;
}

/** The end of the text typed from `start`: past its last character, in the last wrapped line that holds any. */
function textEnd(buffer: IBuffer, start: Cell, cursor: Cell): Cell {
  let end = cursor;
  for (let y = start.y; y === start.y || buffer.getLine(y)?.isWrapped === true; y++) {
    const x = usedColumns(buffer.getLine(y));
    if (x > 0 && (y > end.y || (y === end.y && x > end.x))) end = { x, y };
  }
  return end;
}

/**
 * How many characters the shell cursor must move, negative to the left, to go from `cursor` to the clicked cell
 * `target` in the line typed from `start`; 0 when the click is not on that line. A click past the text goes to its end.
 */
export function stepsTo(buffer: IBuffer, cols: number, start: Cell, cursor: Cell, target: Cell): number {
  const before = (a: Cell, b: Cell): boolean => a.y < b.y || (a.y === b.y && a.x < b.x);
  const end = textEnd(buffer, start, cursor);
  if (before(target, start) || target.y > end.y || !sameLine(buffer, start.y, end.y)) return 0;
  const goal = before(end, target) ? end : target;
  const [low, high] = before(goal, cursor) ? [goal, cursor] : [cursor, goal];
  let steps = 0;
  for (let y = low.y; y <= high.y; y++) {
    const line = buffer.getLine(y);
    const to = y === high.y ? high.x : cols;
    // The second cell of a wide character has width 0.
    for (let x = y === low.y ? low.x : 0; x < to; x++) if (line?.getCell(x)?.getWidth() !== 0) steps++;
  }
  return before(goal, cursor) ? -steps : steps;
}
