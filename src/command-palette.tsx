import { invoke } from "@tauri-apps/api/core";
import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { logFailure } from "./app-log";
import { Icon, Keys, type IconName } from "./icons";
import { useListBox } from "./list-box";
import type { Theme } from "./themes";

const MAX_ROWS = 50;

/** One palette command: `label` is matched; `group` is its heading, `detail` a second line, and `run` acts on it. */
export type PaletteItem = {
  label: string;
  group: string;
  icon: IconName;
  detail?: string;
  keys?: string;
  /** A short note at the end of the row, such as an age. */
  note?: string;
  run: () => void;
  /** Theme to try while the row is selected. */
  theme?: Theme;
};

type Row = PaletteItem & { key: string; score: number };

/** Characters after which a substring match counts as a word start. */
const WORD_SEPARATORS = "/\\ -_.";

/** Span, minus the query length, of the leftmost case-insensitive subsequence match; null when there is none. */
function subsequenceGap(haystack: string, needle: string): number | null {
  let from = 0;
  let first = -1;
  for (const char of needle) {
    const at = haystack.indexOf(char, from);
    if (at < 0) return null;
    if (first < 0) first = at;
    from = at + 1;
  }
  return from - first - needle.length;
}

/**
 * Match rank of `text` for `query`, lower is better; null when it does not match. 0: text or its last path
 * segment starts with the query (also every text for an empty query); 1: substring at a word start;
 * 2: substring elsewhere; 3 and up: subsequence, worse the more spread out.
 */
export function score(text: string, query: string): number | null {
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const basename = haystack.slice(Math.max(haystack.lastIndexOf("/"), haystack.lastIndexOf("\\")) + 1);
  if (haystack.startsWith(needle) || basename.startsWith(needle)) return 0;
  const at = haystack.indexOf(needle);
  if (at > 0) return WORD_SEPARATORS.includes(haystack[at - 1]) ? 1 : 2;
  const gap = subsequenceGap(haystack, needle);
  return gap === null ? null : 3 + gap / 1000;
}

function ThemeDot({ ui }: Pick<Theme, "ui">) {
  return <span className="theme-dot" style={{ background: `linear-gradient(135deg, ${ui.bg} 50%, ${ui.accent} 50%)` }} />;
}

/** The keys that move through a list and take `action` on the selected row. */
export function PaletteFooter({ action }: Readonly<{ action: string }>) {
  return (
    <div className="palette-footer">
      <span>
        <kbd>↑</kbd> <kbd>↓</kbd> Move
      </span>
      <span>
        <kbd>Enter</kbd> {action}
      </span>
      <span>
        <kbd>Esc</kbd> Close
      </span>
    </div>
  );
}

/** Rows of `candidates` that match `query`, carrying their score. */
function scored(candidates: Omit<Row, "score">[], query: string): Row[] {
  return candidates.flatMap((row) => {
    const rank = score(row.label, query);
    return rank === null ? [] : [{ ...row, score: rank }];
  });
}

/**
 * Ctrl+K palette filtering `items` and the files under `cwd` (none when `cwd` is null) by case-insensitive
 * subsequence match, ranked by `score` with commands first on ties, at most 50 rows. Up/Down select and keep
 * the selected row scrolled into view, Enter runs the selected row, Esc (wherever the focus is) or a click on
 * the backdrop cancels; all restore the focus held before opening and call `onClose`. A file row calls `onOpenFile`
 * with its relative path and the cwd it was listed from.
 */
export function CommandPalette({
  items,
  cwd,
  onOpenFile,
  onPreview,
  onClose,
}: Readonly<{
  items: PaletteItem[];
  cwd: string | null;
  onOpenFile: (rel: string, listedCwd: string) => void;
  /** Shows the window with a theme, or with its own for null. */
  onPreview: (theme: Theme | null) => void;
  onClose: () => void;
}>) {
  const savedFocus = useRef(document.activeElement);
  const [listing, setListing] = useState<{ cwd: string; files: string[] } | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);

  useEffect(() => {
    if (cwd === null) return;
    let disposed = false;
    invoke<string[]>("list_files", { cwd })
      .then((files) => {
        if (!disposed) setListing({ cwd, files });
      })
      .catch(logFailure("list_files"));
    return () => {
      disposed = true;
    };
  }, [cwd]);

  const commandRows = scored(
    items.map((item, position) => ({ ...item, key: `item-${position}` })),
    query,
  );
  const fileRows =
    listing === null
      ? []
      : scored(
          listing.files.map((rel) => ({
            key: `file-${rel}`,
            label: rel,
            group: "Files",
            icon: "file" as const,
            run: () => onOpenFile(rel, listing.cwd),
          })),
          query,
        );
  // Stable sort: equal scores keep commands before files and each list's own order.
  const rows = [...commandRows, ...fileRows].sort((a, b) => a.score - b.score).slice(0, MAX_ROWS);
  const current = Math.min(selected, rows.length - 1);
  const selectedRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [current, query]);

  const listBox = useListBox(current);
  const theme = rows.at(current)?.theme ?? null;
  const onPreviewRef = useRef(onPreview);
  onPreviewRef.current = onPreview;
  // After a moment, so holding an arrow key does not repaint every terminal for each row.
  useEffect(() => {
    const timer = window.setTimeout(() => onPreviewRef.current(theme), 80);
    return () => window.clearTimeout(timer);
  }, [theme]);
  useEffect(() => () => onPreviewRef.current(null), []);

  const close = () => {
    if (savedFocus.current instanceof HTMLElement) savedFocus.current.focus();
    onClose();
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  // Esc must close the palette even after a click moved the focus off its input.
  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, []);

  const activate = (row: Row) => {
    close();
    row.run();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelected(Math.min(current + 1, rows.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelected(Math.max(current - 1, 0));
    } else if (event.key === "Enter" && current >= 0) {
      // Without it, the keypress of this Enter clicks the focused button of a dialog the row opens.
      event.preventDefault();
      activate(rows[current]);
    } else if (event.key === "Escape") {
      close();
    }
  };

  return (
    <div
      className={theme === null ? "close-dialog" : "close-dialog clear"}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="palette-panel" role="dialog" aria-modal="true" aria-label="Search everything">
        <input
          {...listBox.field}
          className="palette-input"
          autoFocus
          placeholder="Search tabs, commands, files and themes"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(0);
          }}
          onKeyDown={onKeyDown}
        />
        <div {...listBox.list} className="palette-list">
          {rows.length === 0 && <div className="palette-empty">Nothing matches “{query}”</div>}
          {rows.map((row, position) => (
            <Fragment key={row.key}>
              {query === "" && (position === 0 || row.group !== rows[position - 1].group) && <div className="palette-group">{row.group}</div>}
              <button
                {...listBox.row(position)}
                ref={position === current ? selectedRef : undefined}
                type="button"
                className={position === current ? "palette-item selected" : "palette-item"}
                onClick={() => activate(row)}
              >
                {row.theme === undefined ? <Icon name={row.icon} /> : <ThemeDot ui={row.theme.ui} />}
                <span className="palette-text">
                  <span className="palette-label">{row.label}</span>
                  {row.detail !== undefined && <span className="palette-detail">{row.detail}</span>}
                </span>
                {row.keys !== undefined && <Keys keys={row.keys} />}
                {row.keys === undefined && <span className="palette-hint">{row.note ?? (query === "" ? "" : row.group)}</span>}
              </button>
            </Fragment>
          ))}
        </div>
        <PaletteFooter action="Open" />
      </div>
    </div>
  );
}
