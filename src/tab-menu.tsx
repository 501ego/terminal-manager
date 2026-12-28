import { useEffect, useLayoutEffect, useRef, useState, type Dispatch } from "react";
import { canGrow, canSplit, groupOf, SWATCHES, type Action, type State, type Tab } from "./tab-state";
import { leaves } from "./pane-layout";

const VIEWPORT_MARGIN = 8;

/**
 * Options panel of one tab: name, color, duplicate (shell tabs only), split, split view docking, maximize and removal, and tab close
 * (reordering and section moves are done by dragging). When `selectedCount` is given, the tab belongs to a sidebar
 * multi-selection and the menu also offers closing all of it via `onCloseSelected`. Anchored at `top`, and at `left`
 * when given (else the sidebar anchor), and kept inside the window.
 */
export function TabMenu({
  tab,
  state,
  top,
  left,
  dispatch,
  selectedCount,
  onCloseSelected,
  onClose,
}: Readonly<{
  tab: Tab;
  state: State;
  top: number;
  left?: number;
  dispatch: Dispatch<Action>;
  selectedCount?: number;
  onCloseSelected?: () => void;
  onClose: () => void;
}>) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [shownTop, setShownTop] = useState(top);

  useLayoutEffect(() => {
    const height = panelRef.current?.offsetHeight ?? 0;
    const maxTop = window.innerHeight - height - VIEWPORT_MARGIN;
    setShownTop(Math.max(VIEWPORT_MARGIN, Math.min(top, maxTop)));
  }, [top]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const onMouseDown = (event: MouseEvent) => {
      const panel = panelRef.current;
      if (panel !== null && event.target instanceof Node && !panel.contains(event.target)) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [onClose]);

  const closeTab = () => {
    dispatch({ type: "close", id: tab.id });
    onClose();
  };
  const run = (action: Action) => {
    dispatch(action);
    onClose();
  };
  const group = groupOf(state, tab.id);
  const shownGroup = groupOf(state, state.activeId);
  const shown = tab.id === state.activeId || (shownGroup !== undefined && leaves(shownGroup.layout).includes(tab.id));
  const dockTarget = shown || !canGrow(state, state.activeId) ? null : state.activeId;
  const splitAllowed = canSplit(state, tab.id);

  return (
    <div ref={panelRef} className="tab-menu" style={{ top: shownTop, left }}>
      <label className="menu-label" htmlFor="tab-menu-name">
        Tab name
      </label>
      <input
        id="tab-menu-name"
        className="menu-input"
        style={{ border: `1px solid ${tab.color}99` }}
        defaultValue={tab.title}
        onKeyDown={(event) => {
          if (event.key === "Enter") dispatch({ type: "rename", id: tab.id, title: event.currentTarget.value });
        }}
      />
      <span className="menu-label">Color</span>
      <div style={{ display: "flex", justifyContent: "space-between" }}>
        {SWATCHES.map((swatch) => (
          <button
            key={swatch.hex}
            type="button"
            className="swatch"
            aria-label={swatch.name}
            title={swatch.name}
            style={{
              background: swatch.hex,
              boxShadow: swatch.hex === tab.color ? `0 0 0 2px #323842, 0 0 0 4px ${swatch.hex}` : undefined,
            }}
            onClick={() => dispatch({ type: "recolor", id: tab.id, color: swatch.hex })}
          />
        ))}
      </div>
      <div className="divider" />
      {tab.doc === undefined && (
        <button type="button" className="mi" onClick={() => run({ type: "duplicate", id: tab.id })}>
          Duplicate tab
        </button>
      )}
      {splitAllowed && (
        <>
          <button type="button" className="mi" onClick={() => run({ type: "split", id: tab.id, dir: "row" })}>
            Split right
          </button>
          <button type="button" className="mi" onClick={() => run({ type: "split", id: tab.id, dir: "column" })}>
            Split down
          </button>
        </>
      )}
      {dockTarget !== null && (
        <button type="button" className="mi" onClick={() => run({ type: "dock", id: tab.id, targetId: dockTarget, side: "right" })}>
          Open in split view
        </button>
      )}
      {group !== undefined && (
        <>
          <button type="button" className="mi" onClick={() => run({ type: "maximize", id: tab.id })}>
            {group.maximized === tab.id && state.activeId === tab.id ? "Back to split view" : "Maximize pane"}
          </button>
          <button type="button" className="mi" onClick={() => run({ type: "undock", id: tab.id })}>
            Remove from split view
          </button>
        </>
      )}
      <div className="divider" />
      <button type="button" className="mi danger" onClick={closeTab}>
        Close tab
      </button>
      {selectedCount !== undefined && onCloseSelected !== undefined && (
        <button
          type="button"
          className="mi danger"
          onClick={() => {
            onCloseSelected();
            onClose();
          }}
        >
          Close {selectedCount} selected tabs
        </button>
      )}
    </div>
  );
}
