import { useRef, type CSSProperties, type Dispatch, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { displayTitle, tabSignal, type Action, type Tab } from "./tab-state";

/** Drop callback shared by rows, section headers and drop areas of the sidebar. */
export type DropTab = (event: DragEvent, beforeId: string | null, sectionId: string | null) => void;

/** Which edge of a row or section a drag would land on. */
export type DropEdge = "before" | "after";

/** Edge of `rect` nearest to the vertical position `y`: its upper half is "before", its lower half "after". */
export function edgeAt(rect: Readonly<{ top: number; height: number }>, y: number): DropEdge {
  return y < rect.top + rect.height / 2 ? "before" : "after";
}

/** Edge of the hovered element nearest to the pointer (see `edgeAt`). */
export function edgeOf(event: DragEvent): DropEdge {
  return edgeAt(event.currentTarget.getBoundingClientRect(), event.clientY);
}

/** A sidebar row's tab id and its vertical extent on screen. */
type RowSpan =Readonly<{ id: string; top: number; bottom: number }>;

/**
 * The row nearest to the vertical position `y` (distance 0 inside a row) and the edge of it a drop at `y` lands on;
 * `null` when there are no rows.
 */
export function nearestSlot(rows: readonly RowSpan[], y: number): { id: string; edge: DropEdge } | null {
  let nearest: RowSpan | null = null;
  let nearestDistance = Infinity;
  for (const row of rows) {
    const distance = Math.max(row.top - y, y - row.bottom, 0);
    if (distance < nearestDistance) {
      nearest = row;
      nearestDistance = distance;
    }
  }
  return nearest === null ? null : { id: nearest.id, edge: edgeAt({ top: nearest.top, height: nearest.bottom - nearest.top }, y) };
}

let focusBeforeTitle: Element | null = null;

/**
 * Gives the keyboard focus back to the element that held it when a tab title was last pressed (the terminal, usually),
 * when that element is still in the page and is not a tab title; then forgets it. Called on the title click, at the
 * end of a row drag, and after a tab drop.
 */
export function restoreTitleFocus(): void {
  const previous = focusBeforeTitle;
  focusBeforeTitle = null;
  if (previous instanceof HTMLElement && previous.isConnected && !previous.classList.contains("tab-select")) {
    previous.focus();
  }
}

/**
 * One sidebar row: drag grip, selectable title with inline rename, split view mark when `grouped`, status dot and
 * options button. `onSelect` handles title clicks (with their modifier keys), `selected` marks a multi-selection
 * member, and `dropEdge` draws the drop line above or below the row while a drag hovers it.
 */
export function TabRow({
  tab,
  active,
  selected,
  grouped,
  renaming,
  dropEdge,
  dispatch,
  onSelect,
  onDragOver,
  onDrop,
  onDragEnd,
  onOpenMenu,
}: Readonly<{
  tab: Tab;
  active: boolean;
  selected: boolean;
  grouped: boolean;
  renaming: boolean;
  dropEdge: DropEdge | null;
  dispatch: Dispatch<Action>;
  onSelect: (event: MouseEvent) => void;
  onDragOver: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
  onDragEnd: () => void;
  onOpenMenu: (top: number) => void;
}>) {
  const rowRef = useRef<HTMLDivElement>(null);
  const signal = tabSignal(tab);

  const commit = (title: string) => dispatch({ type: "rename", id: tab.id, title });
  const onRenameKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      commit(event.currentTarget.value);
    } else if (event.key === "Escape") {
      event.currentTarget.value = tab.title;
      dispatch({ type: "renameCancel" });
    }
  };
  const openMenu = () => {
    if (rowRef.current !== null) {
      onOpenMenu(rowRef.current.getBoundingClientRect().top);
    }
  };

  const icon = (
    <span className="tab-icon">
      <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d={tab.doc === undefined ? "M2 3 4.5 5.5 2 8M6 8.5h3" : "M2.5 1h4L9 3.5V10h-6.5zM6.5 1v2.5H9"} />
      </svg>
    </span>
  );
  const className = ["tab-row", active && "active", tab.attention === true && "attention", selected && "selected", dropEdge !== null && `drop-${dropEdge}`]
    .filter(Boolean)
    .join(" ");
  const status = <span className={`dot ${signal.kind}`} title={signal.title} />;
  const splitMark = grouped && (
    <span className="tab-split" title="In split view">
      <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke="currentColor" strokeWidth="1.2">
        <rect x="1" y="1.5" width="9" height="8" rx="1" />
        <path d="M5.5 1.5v8" />
      </svg>
    </span>
  );

  return (
    <div
      ref={rowRef}
      className={className}
      style={{ "--tab-color": tab.color } as CSSProperties}
      data-tab-id={tab.id}
      draggable={!renaming}
      onDragStart={(event) => event.dataTransfer.setData("text/plain", tab.id)}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={() => {
        restoreTitleFocus();
        onDragEnd();
      }}
    >
      <span className="grip">
        <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor">
          <circle cx="2" cy="3" r="1.2" />
          <circle cx="6" cy="3" r="1.2" />
          <circle cx="2" cy="7" r="1.2" />
          <circle cx="6" cy="7" r="1.2" />
          <circle cx="2" cy="11" r="1.2" />
          <circle cx="6" cy="11" r="1.2" />
        </svg>
      </span>
      {renaming ? (
        <div className="tab-select">
          {icon}
          <input
            className="menu-input tab-title"
            style={{ height: 24 }}
            autoFocus
            defaultValue={tab.title}
            onKeyDown={onRenameKey}
            onBlur={(event) => commit(event.currentTarget.value)}
          />
          {splitMark}
          {status}
        </div>
      ) : (
        <button
          type="button"
          className="tab-select"
          title={displayTitle(tab)}
          onMouseDown={() => {
            focusBeforeTitle = document.activeElement;
          }}
          onClick={(event) => {
            restoreTitleFocus();
            onSelect(event);
          }}
        >
          {icon}
          <span className="tab-title" onDoubleClick={() => dispatch({ type: "renameStart", id: tab.id })}>
            {displayTitle(tab)}
          </span>
          {splitMark}
          {status}
        </button>
      )}
      <button type="button" className="ib tab-more" aria-label="Tab options" title="Tab options" onClick={openMenu}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="12" cy="5" r="1.7" />
          <circle cx="12" cy="12" r="1.7" />
          <circle cx="12" cy="19" r="1.7" />
        </svg>
      </button>
    </div>
  );
}
