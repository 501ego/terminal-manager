import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { score } from "./command-palette";
import { Icon, type IconName } from "./icons";
import { useListBox } from "./list-box";

/** One row of a chip menu, under the heading `group`. */
export interface ChipItem {
  label: string;
  group: string;
  icon: IconName;
  detail?: string;
  note?: string;
  /** The choice in use now. */
  current?: boolean;
  run: () => void;
}

const MAX_ROWS = 200;
const MARGIN = 8;
const GAP = 6;

/**
 * Menu of a chip of the prompt, beside `anchor` where there is more room: a search box and `items` (null while they
 * load), or `note` with none. Arrows move, Enter or a click chooses, Esc or a click outside closes. `extra` gives a row
 * for a search that is no item yet.
 */
export function ChipMenu({
  anchor,
  placeholder,
  items,
  note,
  extra,
  onClose,
}: Readonly<{
  anchor: DOMRect;
  placeholder: string;
  items: ChipItem[] | null;
  note?: string;
  extra?: (query: string) => ChipItem | null;
  onClose: () => void;
}>) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const [left, setLeft] = useState(anchor.left);

  const typed = query.trim();
  const found = (items ?? [])
    .flatMap((item) => {
      const rank = score(item.label, typed);
      return rank === null ? [] : [{ item, rank }];
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, MAX_ROWS)
    .map(({ item }) => item);
  const added = typed === "" || items === null ? null : (extra?.(typed) ?? null);
  const rows = added === null ? found : [...found, added];
  const current = Math.min(selected, rows.length - 1);
  const listBox = useListBox(current);

  useLayoutEffect(() => {
    const width = panelRef.current?.offsetWidth ?? 0;
    setLeft(Math.max(MARGIN, Math.min(anchor.left, window.innerWidth - width - MARGIN)));
  }, [anchor]);
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [current, query]);

  const choose = (item: ChipItem): void => {
    onClose();
    item.run();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    event.stopPropagation();
    if (event.key === "Escape") {
      onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length > 0) setSelected((current + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
    } else if (event.key === "Enter" && current >= 0) {
      event.preventDefault();
      choose(rows[current]);
    }
  };

  const above = anchor.top > window.innerHeight - anchor.bottom;
  const place = above
    ? { bottom: window.innerHeight - anchor.top + GAP, maxHeight: anchor.top - GAP - MARGIN }
    : { top: anchor.bottom + GAP, maxHeight: window.innerHeight - anchor.bottom - GAP - MARGIN };
  return createPortal(
    <div
      className="chip-menu-back"
      onMouseDown={(event) => {
        event.stopPropagation();
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
    >
      <div ref={panelRef} className="chip-menu" style={{ left, ...place }} role="dialog" aria-modal="true" aria-label={placeholder} onKeyDown={onKeyDown}>
        <input
          {...listBox.field}
          className="chip-menu-input"
          autoFocus
          placeholder={placeholder}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(0);
          }}
        />
        <div {...listBox.list} className="palette-list">
          {rows.map((item, position) => (
            <Fragment key={`${item.group} ${item.label} ${item.detail ?? ""}`}>
              {typed === "" && (position === 0 || item.group !== rows[position - 1].group) && <div className="palette-group">{item.group}</div>}
              <button
                {...listBox.row(position)}
                ref={position === current ? selectedRef : undefined}
                type="button"
                tabIndex={-1}
                className={position === current ? "palette-item selected" : "palette-item"}
                aria-current={item.current === true ? true : undefined}
                onClick={() => choose(item)}
              >
                <Icon name={item.icon} />
                <span className="palette-text">
                  <span className="palette-label">{item.label}</span>
                  {item.detail !== undefined && <span className="palette-detail">{item.detail}</span>}
                </span>
                {item.note !== undefined && <span className="palette-hint">{item.note}</span>}
                {item.current === true && <Icon name="check" />}
              </button>
            </Fragment>
          ))}
          {items !== null && rows.length === 0 && (typed !== "" || note === undefined) && (
            <div className="palette-empty">{typed === "" ? "Nothing here" : `Nothing matches “${typed}”`}</div>
          )}
        </div>
        {note !== undefined && <p className="chip-menu-note">{note}</p>}
      </div>
    </div>,
    document.body,
  );
}
