import { useLayoutEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import type { Item } from "./autocomplete";

/**
 * Suggestions for the typed line: the `items` list when `open`, with `index` selected and the typed
 * `query` highlighted, placed at `row`, the decoration element of the cursor row, and `ghost`, the ghost
 * text span drawn at the cursor.
 */
export interface SuggestView {
  open: boolean;
  items: Item[];
  index: number;
  query: string;
  row: HTMLElement | null;
  ghost: HTMLElement | null;
}

type Placement = { left: number; top: number } | { left: number; bottom: number };

const KIND_TAGS: Record<Item["kind"], string> = {
  history: "history",
  script: "script",
  dir: "dir",
  file: "file",
  command: "cmd",
};

/** Rows visible at once; longer lists scroll with the selection. */
export const POPUP_ROWS = 12;

/** Returns the first visible row: `first` moved the least that keeps `index` inside the `POPUP_ROWS` window over `total` rows. */
export function scrollWindow(first: number, index: number, total: number): number {
  const moved = index < first ? index : Math.max(first, index - POPUP_ROWS + 1);
  return Math.max(0, Math.min(moved, total - POPUP_ROWS));
}

function measurePlacement(pane: Element, row: HTMLElement, ghost: HTMLElement | null, height: number): Placement {
  const paneRect = pane.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const left = (ghost ?? row).getBoundingClientRect().left - paneRect.left;
  const top = rowRect.bottom - paneRect.top;
  return top + height > paneRect.height ? { left, bottom: paneRect.bottom - rowRect.top } : { left, top };
}

/**
 * Presentational, never focusable suggestion list for `term`, rendered inside its `.pane` while `view`
 * is open: measured after layout, it opens below the cursor row at the ghost text (above the row near
 * the pane bottom), each row showing its label with the typed query highlighted and its kind, with
 * `index` highlighted and a key hint footer.
 */
export function SuggestPopup({ term, view }: Readonly<{ term: Terminal; view: SuggestView }>) {
  const popupRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Placement | null>(null);
  const shown = view.open && view.row !== null && view.row.isConnected;
  const firstRef = useRef(0);
  const first = scrollWindow(firstRef.current, view.index, view.items.length);
  firstRef.current = first;

  useLayoutEffect(() => {
    const popup = popupRef.current;
    const pane = term.element?.closest(".pane");
    if (!shown || popup === null || !pane || view.row === null) return;
    setPlace(measurePlacement(pane, view.row, view.ghost, popup.offsetHeight));
  }, [shown, view, term]);

  if (!shown) {
    return null;
  }
  return (
    <div
      ref={popupRef}
      className="suggest-popup"
      style={{
        fontFamily: term.options.fontFamily,
        fontSize: term.options.fontSize,
        ...(place ?? { left: 0, top: 0 }),
        visibility: place === null ? "hidden" : undefined,
      }}
    >
      {view.items.slice(first, first + POPUP_ROWS).map((item, offset) => {
        const split = item.label.startsWith(view.query) ? view.query.length : 0;
        return (
          <div key={item.line} className={first + offset === view.index ? "suggest-row selected" : "suggest-row"}>
            <span className="suggest-query">{item.label.slice(0, split)}</span>
            <span className="suggest-rest">{item.label.slice(split)}</span>
            <span className="suggest-kind">{KIND_TAGS[item.kind]}</span>
          </div>
        );
      })}
      <div className="suggest-footer">
        Tab accept · ↑↓ select · Esc close
        {view.items.length > POPUP_ROWS ? ` · ^↑↓ page · ${view.index + 1}/${view.items.length}` : ""}
      </div>
    </div>
  );
}
