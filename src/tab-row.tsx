import { useRef, type CSSProperties, type Dispatch, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { ProgressBar } from "./progress-bar";
import { Icon } from "./icons";
import { Spark } from "./spark";
import { SignalMark, SignalShape } from "./signal-mark";
import { displayTitle, tabSignal, type Action, type Tab } from "./tab-state";

let focusBeforeTitle: Element | null = null;

/**
 * Gives the keyboard focus back to the element that held it when a tab title was last pressed (the terminal, usually),
 * when that element is still in the page and is not a tab title; then forgets it. Called on the title click and at the
 * end of a drag.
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
 * member, and `held` the row being dragged, shown as the empty place it would take.
 */
export function TabRow({
  tab,
  active,
  selected,
  grouped,
  renaming,
  held,
  detail,
  number,
  dispatch,
  onSelect,
  onOpenMenu,
}: Readonly<{
  tab: Tab;
  active: boolean;
  selected: boolean;
  grouped: boolean;
  renaming: boolean;
  held: boolean;
  /** The second line of the row; null for none. */
  detail: string | null;
  /** The digit that goes to this tab with Ctrl, shown while Ctrl is held; null for none. */
  number: number | null;
  dispatch: Dispatch<Action>;
  onSelect: (event: MouseEvent) => void;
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

  // What Claude does shows in the icon of the tab, and what the shell does as a dot at the end of the row.
  const calls = signal.kind === "waiting" || signal.kind === "done";
  const glyph = (): ReactNode => {
    if (calls) return <SignalShape kind={signal.kind} />;
    if (tab.claudeActive === true) return <Spark working={signal.kind === "working"} />;
    return <Icon name={tab.doc === undefined ? "terminal" : "file"} size={14} />;
  };
  const icon = number !== null ? <span className="tab-icon number">{number}</span> : <span className={calls ? `tab-icon ${signal.kind}` : "tab-icon"}>{glyph()}</span>;
  const className = ["tab-row", active && "active", tab.attention === true && `attention ${signal.kind}`, selected && "selected", signal.kind === "working" && "working", held && "held"]
    .filter(Boolean)
    .join(" ");
  const inIcon = calls || signal.kind === "working" || (signal.kind === "running" && tab.claudeActive === true);
  const status = !inIcon && signal.kind !== "idle" && <SignalMark signal={signal} />;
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
      data-slide={`tab-${tab.id}`}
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
            onFocus={(event) => event.currentTarget.select()}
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
          title={`${displayTitle(tab)}\n${signal.title}`}
          onMouseDown={() => {
            focusBeforeTitle = document.activeElement;
          }}
          onClick={(event) => {
            restoreTitleFocus();
            onSelect(event);
          }}
        >
          {icon}
          <span className="tab-text" onDoubleClick={() => dispatch({ type: "renameStart", id: tab.id })}>
            <span className="tab-title">{displayTitle(tab)}</span>
            {detail !== null && <span className="tab-detail">{detail}</span>}
          </span>
          {splitMark}
          {status}
        </button>
      )}
      {tab.progress && <ProgressBar progress={tab.progress} />}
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
