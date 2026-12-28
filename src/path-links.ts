import type { IBuffer, IBufferCellPosition, IBufferRange, IDisposable, ILink, Terminal } from "@xterm/xterm";

/** A file path candidate found in one terminal row: columns `[start, end)`, raw path text, 1-based line and column. */
export interface PathLink {
  start: number;
  end: number;
  path: string;
  line: number;
  col: number;
}

const URL_PATTERN = /https?:\/\/\S+/g;
/** Same as `@xterm/addon-web-links`' default: stops before trailing punctuation and brackets. */
const WEB_LINK_PATTERN = /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/g;
const PATH_PATTERN =
  /(?<=^|[\s('"])([A-Za-z]:[\\/][^\s"'<>|?*:]+|\/[A-Za-z]\/[^\s"'<>|?*:]*|~[\\/][^\s"'<>|?*:]+|(?:\.{1,2}[\\/])?[\w.-]+(?:[\\/][\w.-]+)*)(?::(\d+)(?::(\d+))?)?/g;
const LINUX_PATH_PATTERN =
  /(?<=^|[\s('"])([A-Za-z]:[\\/][^\s"'<>|?*:]+|\/[^\s"'<>|?*:]+|~[\\/][^\s"'<>|?*:]+|(?:\.{1,2}[\\/])?[\w.-]+(?:[\\/][\w.-]+)*)(?::(\d+)(?::(\d+))?)?/g;
const QUOTED_PATH_PATTERN = /(["'])((?:[A-Za-z]:[\\/])?[^"'<>|?*:\r\n]* [^"'<>|?*:\r\n]*)\1(?::(\d+)(?::(\d+))?)?/g;
const ABSOLUTE_START = /^(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/|~[\\/])/;
const RELATIVE_HINT = /[\\/]|\.\w+$/;
const TRAILING_PUNCTUATION = /[.,;)\]'"]+$/;
const MAX_JOINED_ROWS = 8;
const HARD_WRAP_END = /[\w.:~-][\\/]$/;
const HARD_WRAP_START = /^( *)[\w.~-]/;
/** Columns a program may leave free at the right edge when it wraps a line itself (hypothesis for Claude Code). */
const WRAP_MARGIN = 4;
const PATH_SEPARATOR = /[\\/]/;
const PATH_TAIL_END = /[\w.~-]$/;
const FILE_EXTENSION_END = /\.\w+[.,;:)]*$/;

interface RowSegment {
  row: number;
  offset: number;
  strip: number;
}

function looksLikePath(path: string): boolean {
  return ABSOLUTE_START.test(path) || RELATIVE_HINT.test(path);
}

/** Quoted path candidates holding a space; `spans` are the whole matches, quotes and suffix included. */
function quotedPathLinks(text: string): { links: PathLink[]; spans: [number, number][] } {
  const links: PathLink[] = [];
  const spans: [number, number][] = [];
  for (const match of text.matchAll(QUOTED_PATH_PATTERN)) {
    const path = match[2];
    if (path !== path.trim() || !looksLikePath(path)) continue;
    const line: string | undefined = match[3];
    const start = match.index + 1;
    const end = line === undefined ? start + path.length : match.index + match[0].length;
    links.push({ start, end, path, line: Number(line ?? 1), col: Number(match[4] ?? 1) });
    spans.push([match.index, match.index + match[0].length]);
  }
  return { links, spans };
}

/**
 * Finds Windows (`C:\...`), Git Bash (`/c/...`), home (`~/...`) and relative path candidates in one row of terminal text,
 * each with an optional `:line[:col]` suffix; http(s) URLs never match. A path with spaces is found only inside
 * `"..."` or `'...'` (the suffix then follows the closing quote). When `linux` is true, any `/`-rooted Linux path
 * (`/home/...`) matches as well.
 */
export function findPathLinks(text: string, linux = false): PathLink[] {
  const withoutUrls = text.replace(URL_PATTERN, (url) => " ".repeat(url.length));
  const quoted = quotedPathLinks(withoutUrls);
  const scrubbed = quoted.spans.reduce(
    (current, [from, to]) => current.slice(0, from) + " ".repeat(to - from) + current.slice(to),
    withoutUrls,
  );
  const links: PathLink[] = [...quoted.links];
  for (const match of scrubbed.matchAll(linux ? LINUX_PATH_PATTERN : PATH_PATTERN)) {
    const line: string | undefined = match[2];
    const col: string | undefined = match[3];
    const path = line === undefined ? match[1].replace(TRAILING_PUNCTUATION, "") : match[1];
    if (!looksLikePath(path)) continue;
    const start = match.index;
    const end = start + (line === undefined ? path.length : match[0].length);
    links.push({ start, end, path, line: Number(line ?? 1), col: Number(col ?? 1) });
  }
  return links.sort((a, b) => a.start - b.start);
}

/** An http(s) URL found in one row of terminal text: columns `[start, end)`. */
export interface UrlLink {
  start: number;
  end: number;
  url: string;
}

/** Finds http(s) URLs in one row of terminal text, without trailing punctuation. */
export function findUrlLinks(text: string): UrlLink[] {
  return [...text.matchAll(WEB_LINK_PATTERN)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    url: match[0],
  }));
}

/**
 * Maps a `/`-rooted `path` seen in a `wsl:<distro>` tab to its Windows host path `\\wsl.localhost\<distro>\...`;
 * any other profile or a path not rooted at `/` is returned unchanged.
 */
export function hostPath(profile: string, path: string): string {
  if (!profile.startsWith("wsl:") || !path.startsWith("/")) return path;
  return `\\\\wsl.localhost\\${profile.slice("wsl:".length)}${path.replaceAll("/", "\\")}`;
}

function setDecorations(link: ILink, visible: boolean): void {
  if (link.decorations !== undefined) {
    link.decorations.underline = visible;
    link.decorations.pointerCursor = visible;
  }
}

function lastToken(text: string): string {
  return text.slice(text.lastIndexOf(" ") + 1);
}

/** Whether `row`, filled to the edge, was cut by its program in the middle of a path token continued by `next`. */
function isMidPathCut(row: string, next: string, cols: number): boolean {
  const tail = lastToken(row);
  const head = next.trimStart().split(" ")[0];
  return (
    row.length >= cols - WRAP_MARGIN &&
    PATH_SEPARATOR.test(tail) &&
    PATH_TAIL_END.test(tail) &&
    (PATH_SEPARATOR.test(head) || FILE_EXTENSION_END.test(head))
  );
}

/**
 * Indentation to strip from `next` when it continues `row` after a hard wrap a program made itself (a real newline,
 * so the terminal does not mark `next` as wrapped); undefined when it does not. A wrap counts when `row` ends with a
 * path separator, or when `row` reaches within `WRAP_MARGIN` columns of `cols` and is cut mid-path, as Claude Code
 * wraps long paths.
 */
export function hardWrapStrip(row: string, next: string, cols: number): number | undefined {
  const indent = HARD_WRAP_START.exec(next)?.[1].length;
  if (indent === undefined) return undefined;
  return HARD_WRAP_END.test(row) || isMidPathCut(row, next, cols) ? indent : undefined;
}

function continuation(buffer: IBuffer, row: number): number | undefined {
  const next = buffer.getLine(row + 1);
  if (next === undefined) return undefined;
  if (next.isWrapped) return 0;
  const text = buffer.getLine(row)?.translateToString(true) ?? "";
  return hardWrapStrip(text, next.translateToString(true), buffer.getLine(row)?.length ?? 0);
}

function logicalLine(buffer: IBuffer, row: number): { text: string; segments: RowSegment[] } {
  let first = row;
  while (row - first < MAX_JOINED_ROWS && first > 0 && continuation(buffer, first - 1) !== undefined) first -= 1;
  const segments: RowSegment[] = [];
  let text = "";
  let strip: number | undefined = 0;
  for (let current = first; strip !== undefined; current += 1) {
    segments.push({ row: current, offset: text.length, strip });
    text += (buffer.getLine(current)?.translateToString(true) ?? "").slice(strip);
    strip = current - row < MAX_JOINED_ROWS ? continuation(buffer, current) : undefined;
  }
  return { text, segments };
}

function toCell(segments: RowSegment[], offset: number): IBufferCellPosition {
  let segment = segments[0];
  for (const entry of segments) {
    if (entry.offset <= offset) segment = entry;
  }
  return { x: offset - segment.offset + segment.strip + 1, y: segment.row + 1 };
}

interface HoverState {
  link?: ILink;
  ctrl: boolean;
}

/** Shows `link` as clickable only while Ctrl is held; xterm installs its decorations setter after `hover` returns. */
function hoverLink(link: ILink, event: MouseEvent, hovered: HoverState): void {
  hovered.link = link;
  const visible = event.ctrlKey || hovered.ctrl;
  setDecorations(link, visible);
  queueMicrotask(() => setDecorations(link, visible));
}

function toLink(range: IBufferRange, text: string, onActivate: () => void, hovered: HoverState): ILink {
  const link: ILink = {
    range,
    text,
    decorations: { underline: false, pointerCursor: false },
    activate(event) {
      if (event.ctrlKey) onActivate();
    },
    hover(event) {
      hoverLink(link, event, hovered);
    },
    leave() {
      if (hovered.link === link) hovered.link = undefined;
      setDecorations(link, false);
    },
  };
  return link;
}

/** The link under the mouse, read from xterm's private linkifier (absent if a future xterm renames it). */
function hoveredXtermLink(term: Terminal): ILink | undefined {
  const core = (term as unknown as { _core?: { linkifier?: { currentLink?: { link: ILink } } } })._core;
  return core?.linkifier?.currentLink?.link;
}

/**
 * Registers a link provider on `term` that marks path candidates (see `findPathLinks`) and http(s) URLs in each row,
 * and handles OSC 8 hyperlinks (which xterm would otherwise open through a `confirm()` dialog and `window.open`).
 * Every link is underlined with a pointer cursor only while Ctrl is held on hover, and only a Ctrl+click opens it:
 * a path goes to `onActivate`, a URL to `onUrl`; a plain click does nothing. `linux` enables `/`-rooted Linux paths.
 */
export function registerPathLinks(
  term: Terminal,
  onActivate: (link: PathLink) => void,
  onUrl: (url: string) => void,
  linux = false,
): IDisposable {
  const hovered: HoverState = { ctrl: false };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== "Control") return;
    hovered.ctrl = event.type === "keydown";
    if (hovered.link !== undefined) setDecorations(hovered.link, hovered.ctrl);
  };
  const onBlur = (): void => {
    hovered.ctrl = false;
    if (hovered.link !== undefined) setDecorations(hovered.link, false);
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKey, true);
  window.addEventListener("blur", onBlur);
  const provider = term.registerLinkProvider({
    provideLinks(y, callback) {
      const { text, segments } = logicalLine(term.buffer.active, y - 1);
      const rangeOf = (start: number, end: number): IBufferRange => ({ start: toCell(segments, start), end: toCell(segments, end - 1) });
      const onRow = (range: IBufferRange): boolean => range.start.y <= y && range.end.y >= y;
      const paths = findPathLinks(text, linux)
        .map((match) => ({ match, range: rangeOf(match.start, match.end) }))
        .filter(({ range }) => onRow(range))
        .map(({ match, range }) => toLink(range, match.path, () => onActivate(match), hovered));
      const urls = findUrlLinks(text)
        .map((match) => ({ match, range: rangeOf(match.start, match.end) }))
        .filter(({ range }) => onRow(range))
        .map(({ match, range }) => toLink(range, match.url, () => onUrl(match.url), hovered));
      const links = [...paths, ...urls];
      callback(links.length > 0 ? links : undefined);
    },
  });
  term.options.linkHandler = {
    activate(event, uri) {
      if (event.ctrlKey) onUrl(uri);
    },
    hover(event, _uri, range) {
      const link = hoveredXtermLink(term);
      if (link?.range === range) hoverLink(link, event, hovered);
    },
    leave() {
      if (hovered.link !== undefined) setDecorations(hovered.link, false);
      hovered.link = undefined;
    },
  };
  return {
    dispose() {
      provider.dispose();
      term.options.linkHandler = null;
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
      window.removeEventListener("blur", onBlur);
    },
  };
}
