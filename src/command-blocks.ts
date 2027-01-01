import type { IDecoration, IDisposable, IMarker, Terminal } from "@xterm/xterm";

/** One command of the screen: where its prompt, its output and the end of that are, and the columns they start and end at. */
interface Block {
  prompt: IMarker;
  promptX: number;
  output: IMarker | null;
  end: { marker: IMarker; x: number } | null;
}

const MAX_BLOCKS = 500;
const MARK_MS = 1600;

/** Follows the commands a shell reports with OSC 133, to go from one to another and to take the output of one. */
export interface CommandBlocks extends IDisposable {
  /** The shell prints its prompt from here on, or just `printed` it alone on the screen. */
  onPrompt: (printed?: boolean) => void;
  onOutput: () => void;
  onEnd: () => void;
  /** The first line of the prompt that waits, or of the one whose program fills the screen; null when there is none. */
  lastPrompt: () => number | null;
  /** Forgets which command was shown last by `jump`. */
  release: () => void;
  /** Scrolls to the command before (-1) or after (+1) the last one shown, and marks it for a moment. */
  jump: (step: -1 | 1) => void;
  /** The output of the command shown by `jump`, else of the last one; null when there is none. */
  output: () => string | null;
}

/** The text of `term` from line `from` to column `endX` of line `to`, with wrapped lines joined. */
export function readLines(term: Pick<Terminal, "buffer">, from: number, to: number, endX: number): string {
  const buffer = term.buffer.active;
  let text = "";
  for (let index = from; index <= to; index++) {
    const line = buffer.getLine(index);
    if (line === undefined) break;
    const nextWraps = index < to && buffer.getLine(index + 1)?.isWrapped === true;
    if (index > from && !line.isWrapped) text += "\n";
    text += line.translateToString(!nextWraps, 0, index === to ? endX : undefined);
  }
  return text.replace(/\s+$/, "");
}

export function watchCommands(term: Terminal): CommandBlocks {
  let blocks: Block[] = [];
  let shown: Block | null = null;
  let mark: IDecoration | null = null;
  let timer: number | undefined;

  const alive = (): Block[] => {
    blocks = blocks.filter((block) => !block.prompt.isDisposed && block.prompt.line >= 0);
    return blocks;
  };
  const drop = (block: Block): void => {
    block.prompt.dispose();
    block.output?.dispose();
    block.end?.marker.dispose();
  };
  const unmark = (): void => {
    window.clearTimeout(timer);
    mark?.dispose();
    mark = null;
  };
  const lastLine = (block: Block): number => {
    const { baseY, cursorY } = term.buffer.active;
    return block.end?.marker.line ?? baseY + cursorY;
  };
  const show = (block: Block): void => {
    unmark();
    shown = block;
    term.scrollToLine(block.prompt.line);
    const height = Math.min(Math.max(lastLine(block) - block.prompt.line, 1), term.rows);
    mark = term.registerDecoration({ marker: block.prompt, width: term.cols, height, layer: "top" }) ?? null;
    mark?.onRender((element) => element.classList.add("tm-block-mark"));
    timer = window.setTimeout(unmark, MARK_MS);
  };

  return {
    onPrompt: (printed = false) => {
      const last = blocks.at(-1);
      // The shell draws its prompt again on a resize or Ctrl+L: still the same command.
      if (last !== undefined && last.output === null) drop(blocks.pop() as Block);
      const { cursorX, cursorY } = term.buffer.active;
      blocks.push({ prompt: term.registerMarker(printed ? -cursorY : 0), promptX: printed ? 0 : cursorX, output: null, end: null });
      if (blocks.length > MAX_BLOCKS) drop(blocks.shift() as Block);
    },
    onOutput: () => {
      const last = blocks.at(-1);
      if (last !== undefined && last.output === null) last.output = term.registerMarker(0);
    },
    onEnd: () => {
      const last = blocks.at(-1);
      if (last !== undefined && last.output !== null && last.end === null) {
        last.end = { marker: term.registerMarker(0), x: term.buffer.active.cursorX };
      }
    },
    lastPrompt: () => {
      const last = blocks.at(-1);
      if (last === undefined || last.prompt.isDisposed) return null;
      if (last.output !== null && term.buffer.active.type === "normal") return null;
      // The end of some output may share its line.
      return last.prompt.line + (last.promptX > 0 ? 1 : 0);
    },
    release: () => {
      shown = null;
    },
    jump: (step) => {
      if (term.buffer.active.type !== "normal") return;
      const ran = alive().filter((block) => block.output !== null);
      const at = shown === null ? ran.length : ran.indexOf(shown);
      const next = ran.at(Math.max(at + step, 0));
      if (at + step >= ran.length || next === undefined) {
        unmark();
        shown = null;
        term.scrollToBottom();
        return;
      }
      show(next);
    },
    output: () => {
      if (term.buffer.active.type !== "normal") return null;
      const block = shown ?? alive().filter((candidate) => candidate.output !== null).at(-1);
      if (!block || block.output === null || block.output.isDisposed) return null;
      const { cursorX } = term.buffer.active;
      const text = readLines(term, block.output.line, lastLine(block), block.end?.x ?? cursorX);
      return text === "" ? null : text;
    },
    dispose: () => {
      unmark();
      blocks.forEach(drop);
      blocks = [];
    },
  };
}
