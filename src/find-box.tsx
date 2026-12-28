import { useEffect, useState, type KeyboardEvent } from "react";
import type { ISearchOptions, SearchAddon } from "@xterm/addon-search";

/** Theme colors the find box highlights matches with, all `#RRGGBB`. */
export interface FindColors {
  background: string;
  match: string;
  active: string;
}

type Toggle = "caseSensitive" | "wholeWord" | "regex";

const MATCH_MIX = 0.25;
const ACTIVE_MIX = 0.55;
const TOGGLES: readonly { key: Toggle; label: string; title: string; shortcut: string }[] = [
  { key: "caseSensitive", label: "Aa", title: "Match Case (Alt+C)", shortcut: "c" },
  { key: "wholeWord", label: "ab", title: "Match Whole Word (Alt+W)", shortcut: "w" },
  { key: "regex", label: ".*", title: "Use Regular Expression (Alt+R)", shortcut: "r" },
];

function channel(hex: string, index: number): number {
  return Number.parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
}

function mixHex(base: string, over: string, amount: number): string {
  const mixed = [0, 1, 2].map((index) =>
    Math.round(channel(base, index) * (1 - amount) + channel(over, index) * amount)
      .toString(16)
      .padStart(2, "0"),
  );
  return `#${mixed.join("")}`;
}

/**
 * Background of the active match in theme `colors`. The search addon selects the active match, so the
 * terminal shows this as its selection color while the find box is open.
 */
export function activeMatchBackground(colors: FindColors): string {
  return mixHex(colors.background, colors.match, ACTIVE_MIX);
}

function searchOptions(flags: Record<Toggle, boolean>, colors: FindColors, incremental: boolean): ISearchOptions {
  return {
    ...flags,
    incremental,
    decorations: {
      matchBackground: mixHex(colors.background, colors.match, MATCH_MIX),
      matchOverviewRuler: colors.match,
      activeMatchBackground: activeMatchBackground(colors),
      activeMatchBorder: colors.match,
      activeMatchColorOverviewRuler: colors.active,
    },
  };
}

const HIGHLIGHT_LIMIT = 1000;

function counterText(query: string, found: boolean, index: number, count: number): string {
  if (query === "") return "";
  if (!found) return "No results";
  if (index < 0 || count === 0) return `${HIGHLIGHT_LIMIT}+ matches`;
  return `${index + 1} of ${count}`;
}

/**
 * VS Code style search overlay for one terminal: incremental search with Match Case, Whole Word and Regex
 * toggles (Alt+C / Alt+W / Alt+R), a result counter, Enter / Shift+Enter or the arrows to move between
 * matches highlighted in theme `colors`, and Esc to clear and close.
 */
export function FindBox({
  search,
  colors,
  onClose,
}: Readonly<{ search: SearchAddon; colors: FindColors; onClose: () => void }>) {
  const [query, setQuery] = useState("");
  const [flags, setFlags] = useState<Record<Toggle, boolean>>({ caseSensitive: false, wholeWord: false, regex: false });
  const [results, setResults] = useState({ index: -1, count: 0 });
  const [found, setFound] = useState(false);

  useEffect(() => {
    const subscription = search.onDidChangeResults(({ resultIndex, resultCount }) => {
      setResults({ index: resultIndex, count: resultCount });
    });
    return () => subscription.dispose();
  }, [search]);

  useEffect(() => {
    if (query === "") {
      search.clearDecorations();
      setResults({ index: -1, count: 0 });
      setFound(false);
      return;
    }
    setFound(search.findNext(query, searchOptions(flags, colors, true)));
  }, [search, query, flags, colors]);

  const next = () => {
    if (query !== "") setFound(search.findNext(query, searchOptions(flags, colors, false)));
  };
  const previous = () => {
    if (query !== "") setFound(search.findPrevious(query, searchOptions(flags, colors, false)));
  };
  const close = () => {
    search.clearDecorations();
    onClose();
  };
  const toggle = (key: Toggle) => setFlags((current) => ({ ...current, [key]: !current[key] }));

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    const shortcut = TOGGLES.find((item) => event.altKey && event.key.toLowerCase() === item.shortcut);
    if (shortcut !== undefined) {
      event.preventDefault();
      toggle(shortcut.key);
    } else if (event.key === "Enter" && event.shiftKey) {
      previous();
    } else if (event.key === "Enter") {
      next();
    } else if (event.key === "Escape") {
      close();
    }
  };

  return (
    <div className="find-box">
      <div className="find-field">
        <input
          autoFocus
          placeholder="Find"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        {TOGGLES.map((item) => (
          <button
            key={item.key}
            type="button"
            className="find-toggle"
            title={item.title}
            aria-pressed={flags[item.key]}
            onClick={() => toggle(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <span className={!found && query !== "" ? "find-count empty" : "find-count"}>
        {counterText(query, found, results.index, results.count)}
      </span>
      <button type="button" className="find-button" title="Previous Match (Shift+Enter)" onClick={previous}>
        ↑
      </button>
      <button type="button" className="find-button" title="Next Match (Enter)" onClick={next}>
        ↓
      </button>
      <button type="button" className="find-button" title="Close (Esc)" onClick={close}>
        ×
      </button>
    </div>
  );
}
