import { invoke } from "@tauri-apps/api/core";
import type { IDecoration, IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { logFailure } from "./app-log";
import {
  buildItems,
  ghostFor,
  historyFor,
  inputText,
  keepSuggestion,
  nextWord,
  parseContext,
  rankHistory,
  remainder,
  type Context,
  type HistoryRecord,
  type Item,
} from "./autocomplete";
import { commandHistory } from "./command-history";
import { debugLog, debugOnChange } from "./debug-log";
import { hostPath } from "./path-links";
import { POPUP_ROWS, type SuggestView } from "./suggest-popup";

const SUGGEST_DEBOUNCE_MS = 30;
const LIST_DEBOUNCE_MS = 100;
const MAX_HISTORY_ITEMS = 6;
const MAX_POPUP_ITEMS = 200;
const AUTO_POPUP_CONTEXTS = new Set<Context["kind"]>(["npm-script", "npm-arg", "dir", "path"]);
const AUTO_POPUP_MIN_ITEMS = 2;

interface ProjectContext {
  gitRoot: string | null;
  scripts: string[];
}

interface GhostRow {
  marker: IMarker;
  decoration: IDecoration;
  row: HTMLElement | null;
  span: HTMLElement | null;
}

/** Where the line being typed starts. */
interface LineStart {
  marker: IMarker;
  x: number;
}

/** What the suggestions know of their pane. */
interface SuggestPane {
  tab: string;
  profile: string;
  /** The folder of the shell. */
  cwd: () => string | null;
  /** Whether a command runs in it. */
  running: () => boolean;
  /** Types the rest of a suggestion that the user took. */
  send: (text: string) => void;
  /** What the popup shows; null while it is closed. */
  onView: (view: SuggestView | null) => void;
}

interface Suggest extends IDisposable {
  /** The shell printed its prompt: what is typed starts at the cursor. */
  begin: () => void;
  /** The line was sent or left. */
  end: () => void;
  /** Where the line being typed starts; null when unknown. */
  start: () => LineStart | null;
  /** The text typed so far; null when it cannot be read, as while a command runs or in a program of the whole screen. */
  line: () => string | null;
  /** Takes the keys of the popup and of the gray text; true when `event` was one. */
  onKey: (event: KeyboardEvent) => boolean;
}

function isTypedChar(data: string): boolean {
  const code = data.charCodeAt(0);
  return data.length === 1 && code >= 0x20 && code !== 0x7f;
}

function isPlainCtrl(event: KeyboardEvent): boolean {
  return event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey;
}

function hasModifier(event: KeyboardEvent): boolean {
  return event.ctrlKey || event.altKey || event.metaKey || event.shiftKey;
}

function invokeList(command: string, args: Record<string, unknown> = {}): Promise<string[]> {
  return invoke<string[]>(command, args).catch((error: unknown) => {
    logFailure(command)(error);
    return [];
  });
}

let pathCommands: Promise<string[]> | null = null;

/** The names of the commands on PATH, which the app reads once. */
function commandNames(): Promise<string[]> {
  pathCommands ??= invokeList("path_commands");
  return pathCommands;
}

/**
 * Suggests how to go on with the line typed in `term`: in gray after the cursor the likeliest command of the history or
 * file, and in a popup all the choices, which opens by itself where few are likely, or with Ctrl+Space.
 */
export function watchSuggest(term: Terminal, pane: SuggestPane): Suggest {
  const { tab, profile } = pane;
  let disposed = false;

  // What there is to suggest.
  let records: HistoryRecord[] = [];
  let commands: string[] = [];
  let project: ProjectContext = { gitRoot: null, scripts: [] };
  const listings = new Map<string, Promise<string[]>>();
  const listed = new Map<string, string[]>();

  // The line, and what is suggested for it. `gen` counts its changes.
  let anchor: LineStart | null = null;
  let lastLine: string | null = null;
  let gen = 0;
  let typed = false;
  let items: Item[] = [];
  let query = "";
  let kept: string | null = null;
  let single: string | null = null;

  // The popup. `suppressed` is the context where Escape closed it, and `navigated` whether Enter takes its choice.
  let popupOpen = false;
  let popupManual = false;
  let navigated = false;
  let selected = 0;
  let contextId = "";
  let suppressed: string | null = null;

  let ghostText = "";
  let ghost: GhostRow | null = null;
  let debounce: number | undefined;
  let listTimer: number | undefined;

  // Debug log: one line per change of suggestion state, so "no suggestions" can be explained.
  const traceChange = debugOnChange("suggest");
  const trace = (summary: string): void => traceChange(`tab=${tab} ${summary}`);

  void commandHistory().then((loaded) => {
    if (!disposed) records = loaded;
    debugLog("suggest", `tab=${tab} history loaded records=${loaded.length}`);
  });
  void commandNames().then((names) => {
    if (!disposed) commands = names;
    debugLog("suggest", `tab=${tab} path commands loaded count=${names.length}`);
  });

  const start = (): LineStart | null => {
    if (anchor === null) return null;
    const { baseY, cursorY } = term.buffer.active;
    const { marker } = anchor;
    return marker.isDisposed || marker.line < 0 || marker.line > baseY + cursorY ? null : anchor;
  };

  const hiddenBy = (why: string): null => {
    trace(`hidden:${why}`);
    return null;
  };
  const line = (): string | null => {
    const buffer = term.buffer.active;
    const from = start();
    if (from === null) return hiddenBy(anchor === null ? "no-anchor" : "stale-anchor");
    if (buffer.type === "alternate") return hiddenBy("alternate-screen");
    if (pane.running()) return hiddenBy("command-running");
    if (buffer.viewportY !== buffer.baseY) return hiddenBy("scrolled-up");
    const cursorLine = buffer.baseY + buffer.cursorY;
    if ((buffer.getLine(cursorLine)?.translateToString(true, buffer.cursorX) ?? "") !== "") return hiddenBy("text-after-cursor");
    const rows: string[] = [];
    for (let index = from.marker.line; index <= cursorLine; index++) {
      const row = buffer.getLine(index);
      if (row === undefined) return hiddenBy("missing-row");
      rows.push(row.translateToString(false));
    }
    return inputText(rows, from.x, buffer.cursorX);
  };

  const disposeGhost = (): void => {
    ghost?.decoration.dispose();
    ghost?.marker.dispose();
    ghost = null;
  };
  const publishView = (): void => {
    pane.onView(popupOpen ? { open: true, items, index: selected, query, row: ghost?.row ?? null, ghost: ghost?.span ?? null } : null);
  };
  const placeGhost = (): void => {
    if (ghost === null || ghost.row === null || ghost.span === null) return;
    ghost.span.textContent = ghostText;
    ghost.span.style.left = `${term.buffer.active.cursorX * (ghost.row.offsetWidth / term.cols)}px`;
  };
  const showGhost = (text: string): void => {
    ghostText = text;
    const cursorRow = term.buffer.active.baseY + term.buffer.active.cursorY;
    if (ghost !== null && ghost.marker.line !== cursorRow) disposeGhost();
    if (ghost !== null) {
      placeGhost();
      return;
    }
    if (text === "") return;
    const marker = term.registerMarker(0);
    const decoration = term.registerDecoration({ marker, x: 0, width: term.cols, layer: "top" });
    if (decoration === undefined) {
      marker.dispose();
      return;
    }
    const created: GhostRow = { marker, decoration, row: null, span: null };
    ghost = created;
    decoration.onRender((element) => {
      if (created.row !== element) {
        element.classList.add("suggest-row-deco");
        const span = document.createElement("span");
        span.className = "suggest-ghost";
        span.style.fontFamily = term.options.fontFamily ?? "";
        span.style.fontSize = `${term.options.fontSize}px`;
        span.style.lineHeight = element.style.height;
        element.replaceChildren(span);
        created.row = element;
        created.span = span;
        if (ghost === created) publishView();
      }
      if (ghost === created) placeGhost();
    });
  };
  const render = (): void => {
    if (lastLine !== null) {
      const choice = popupOpen ? (items.at(selected)?.line ?? null) : (kept ?? single);
      showGhost(choice === null ? "" : remainder(lastLine, choice));
    }
    publishView();
  };

  const setPopup = (open: boolean, manual = false): void => {
    popupOpen = open;
    popupManual = manual;
    navigated = false;
  };
  const closePopup = (): void => {
    setPopup(false);
    render();
  };
  const openPopup = (): void => {
    update();
    if (lastLine === null || items.length === 0) return;
    setPopup(true, true);
    selected = 0;
    render();
  };
  const hide = (): void => {
    setPopup(false);
    lastLine = null;
    disposeGhost();
    publishView();
  };

  const requestListing = (key: string, dir: string, foldersOnly: boolean): void => {
    window.clearTimeout(listTimer);
    listTimer = window.setTimeout(() => {
      const requested = start();
      const cwd = pane.cwd();
      if (disposed || requested === null || cwd === null || listings.has(key)) {
        debugLog("suggest", `tab=${tab} listing skipped disposed=${disposed} anchor=${requested !== null} cwd=${cwd !== null} inflight=${listings.has(key)}`);
        return;
      }
      const requestedGen = gen;
      const listing = invokeList("list_dir", { cwd: hostPath(profile, cwd), dir, foldersOnly });
      listings.set(key, listing);
      debugLog("suggest", `tab=${tab} listing requested foldersOnly=${foldersOnly}`);
      void listing.then((names) => {
        const dropped = disposed || start() !== requested;
        debugLog("suggest", `tab=${tab} listing done names=${names.length} dropped=${dropped}`);
        if (dropped) return;
        listed.set(key, names);
        if (gen === requestedGen) schedule();
      });
    }, LIST_DEBOUNCE_MS);
  };
  const entriesFor = (ctx: Context): string[] => {
    if (ctx.kind !== "dir" && ctx.kind !== "path") return [];
    const foldersOnly = ctx.kind === "dir";
    const key = `${ctx.dir}|${foldersOnly}`;
    const names = listed.get(key);
    if (names !== undefined) return names;
    if (!listings.has(key)) requestListing(key, ctx.dir, foldersOnly);
    return [];
  };
  const fetchProject = (): void => {
    const requested = start();
    const cwd = pane.cwd();
    if (requested === null || cwd === null) return;
    invoke<ProjectContext>("project_context", { cwd: hostPath(profile, cwd) })
      .then((next) => {
        if (disposed || anchor !== requested) return;
        project = next;
        schedule();
      })
      .catch(logFailure("project_context"));
  };

  const setLine = (next: string): void => {
    if (next === lastLine) return;
    lastLine = next;
    gen += 1;
    selected = 0;
  };
  const update = (): void => {
    if (disposed) return;
    const current = line();
    if (current === null) {
      hide();
      return;
    }
    setLine(current);
    const ctx = parseContext(current);
    contextId = ctx.kind === "dir" || ctx.kind === "path" ? `${ctx.kind}|${ctx.dir}` : ctx.kind;
    if (suppressed !== contextId) suppressed = null;
    const history = historyFor(profile, records);
    const cwd = pane.cwd();
    const here = cwd === null ? null : hostPath(profile, cwd);
    const ranked = rankHistory(current, history, here, project.gitRoot, MAX_HISTORY_ITEMS);
    items = buildItems(ctx, current, ranked, project.scripts, entriesFor(ctx), commands).slice(0, MAX_POPUP_ITEMS);
    if (ctx.kind === "dir" || ctx.kind === "path") {
      const previous = keepSuggestion(kept, current);
      kept = items.some((item) => item.line === previous) ? previous : (items.at(0)?.line ?? null);
    } else {
      kept = keepSuggestion(kept, current) ?? ghostFor(current, history, here, project.gitRoot);
    }
    query = ctx.kind === "none" ? "" : ctx.query;
    const autoContext = AUTO_POPUP_CONTEXTS.has(ctx.kind);
    single = autoContext && items.length === 1 ? items[0].line : null;
    if (items.length === 0 || (popupOpen && !popupManual && items.length < AUTO_POPUP_MIN_ITEMS)) {
      setPopup(false);
    } else if (!popupOpen && typed && suppressed === null && autoContext && items.length >= AUTO_POPUP_MIN_ITEMS) {
      setPopup(true);
    }
    selected = Math.min(selected, Math.max(items.length - 1, 0));
    trace(
      `shown ctx=${ctx.kind} items=${items.length} popup=${popupOpen} ghost=${(kept ?? single) !== null} cwd=${here === null ? "unknown" : "known"} suppressed=${suppressed !== null}`,
    );
    render();
  };
  const schedule = (): void => {
    window.clearTimeout(debounce);
    debounce = window.setTimeout(update, SUGGEST_DEBOUNCE_MS);
  };
  // The gray text follows each key at once; the rest waits for a pause.
  const followGhost = (): void => {
    const base = kept ?? single;
    if (disposed || popupOpen || base === null) return;
    const current = line();
    const next = current === null ? null : keepSuggestion(base, current);
    if (current === null || next === null) {
      showGhost("");
      return;
    }
    setLine(current);
    showGhost(remainder(current, next));
  };
  const onScreenChange = (): void => {
    followGhost();
    schedule();
  };

  const accept = (text: string): void => {
    debugLog("suggest", `tab=${tab} accept len=${text.length}`);
    typed = text.endsWith("/");
    closePopup();
    pane.send(text);
  };
  const consume = (event: KeyboardEvent, run: () => void): true => {
    event.preventDefault();
    if (event.type === "keydown") run();
    return true;
  };
  const select = (index: number): void => {
    selected = index;
    navigated = true;
    render();
  };
  const popupKey = (event: KeyboardEvent): boolean => {
    if (isPlainCtrl(event) && event.key === " ") return consume(event, openPopup);
    const jump = (rows: number): true => consume(event, () => select(Math.min(Math.max(selected + rows, 0), items.length - 1)));
    if (popupOpen && isPlainCtrl(event) && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      return jump(event.key === "ArrowUp" ? -POPUP_ROWS : POPUP_ROWS);
    }
    if (!popupOpen || hasModifier(event)) return false;
    if (event.key === "Tab" || (event.key === "Enter" && navigated)) {
      return consume(event, () => {
        const choice = items.at(selected);
        if (choice !== undefined && lastLine !== null) accept(remainder(lastLine, choice.line));
      });
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const step = event.key === "ArrowUp" ? -1 : 1;
      return consume(event, () => select((selected + step + items.length) % items.length));
    }
    if (event.key === "PageUp" || event.key === "PageDown") return jump(event.key === "PageUp" ? -POPUP_ROWS : POPUP_ROWS);
    if (event.key === "Escape") {
      return consume(event, () => {
        debugLog("suggest", `tab=${tab} escape suppresses context=${contextId.split("|")[0]}`);
        suppressed = contextId;
        closePopup();
      });
    }
    if (event.key === "Enter" && event.type === "keydown") closePopup();
    return false;
  };
  const ghostKey = (event: KeyboardEvent): boolean => {
    const rest = ghost !== null && lastLine !== null && line() === lastLine ? ghostText : "";
    if (rest === "") return false;
    if (!hasModifier(event) && (event.key === "ArrowRight" || event.key === "End" || event.key === "Tab")) {
      return consume(event, () => accept(rest));
    }
    if (event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey && event.key === "ArrowRight") {
      return consume(event, () => accept(nextWord(rest)));
    }
    return false;
  };

  const listeners = [
    term.onData((data) => {
      typed = isTypedChar(data);
    }),
    term.onWriteParsed(onScreenChange),
    term.onCursorMove(onScreenChange),
    term.buffer.onBufferChange(hide),
    term.onResize(() => {
      typed = false;
      hide();
      schedule();
    }),
  ];
  return {
    begin: () => {
      anchor?.marker.dispose();
      kept = null;
      listings.clear();
      listed.clear();
      const marker = term.registerMarker(0);
      anchor = { marker, x: term.buffer.active.cursorX };
      marker.onDispose(() => {
        anchor = null;
      });
      fetchProject();
    },
    end: () => {
      hide();
      kept = null;
      anchor?.marker.dispose();
    },
    start,
    line,
    onKey: (event) => popupKey(event) || ghostKey(event),
    dispose: () => {
      disposed = true;
      window.clearTimeout(debounce);
      window.clearTimeout(listTimer);
      listeners.forEach((listener) => listener.dispose());
      anchor?.marker.dispose();
      disposeGhost();
    },
  };
}
