import { useEffect, useLayoutEffect, useRef, useState, type Dispatch } from "react";
import { canGrow, canSplit, groupOf, SWATCHES, tabPaint, type Action, type State, type Tab } from "./tab-state";
import { leaves } from "./pane-layout";
import { Icon, Keys, type IconName } from "./icons";

const VIEWPORT_MARGIN = 8;

function Item({ icon, label, keys, danger, onClick }: Readonly<{ icon: IconName; label: string; keys?: string; danger?: boolean; onClick: () => void }>) {
  return (
    <button type="button" className={danger === true ? "mi danger" : "mi"} onClick={onClick}>
      <Icon name={icon} />
      <span className="mi-label">{label}</span>
      {keys !== undefined && <Keys keys={keys} />}
    </button>
  );
}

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
      <div className="swatches" role="group" aria-label="Color">
        {SWATCHES.map((swatch) => (
          <button
            key={swatch.hex}
            type="button"
            className="swatch"
            aria-label={swatch.name}
            title={swatch.name}
            style={{
              background: tabPaint(swatch.hex),
              boxShadow: swatch.hex === tab.color ? `0 0 0 2px var(--surface), 0 0 0 4px ${tabPaint(swatch.hex)}` : undefined,
            }}
            onClick={() => dispatch({ type: "recolor", id: tab.id, color: swatch.hex })}
          />
        ))}
      </div>
      <div className="divider" />
      <div className="mi-group">
        <Item icon="pencil" label="Rename" keys="F2" onClick={() => run({ type: "renameStart", id: tab.id })} />
        {tab.doc === undefined && <Item icon="duplicate" label="Duplicate" onClick={() => run({ type: "duplicate", id: tab.id })} />}
        {splitAllowed && (
          <>
            <Item icon="splitRight" label="Split right" keys="Alt+Shift+→" onClick={() => run({ type: "split", id: tab.id, dir: "row" })} />
            <Item icon="splitDown" label="Split down" keys="Alt+Shift+↓" onClick={() => run({ type: "split", id: tab.id, dir: "column" })} />
          </>
        )}
        {dockTarget !== null && (
          <Item icon="splitRight" label="Open beside this tab" onClick={() => run({ type: "dock", id: tab.id, targetId: dockTarget, side: "right" })} />
        )}
        {group !== undefined && (
          <>
            <Item
              icon="maximize"
              label={group.maximized === tab.id && state.activeId === tab.id ? "Back to split view" : "Maximize pane"}
              onClick={() => run({ type: "maximize", id: tab.id })}
            />
            <Item icon="undock" label="Remove from split view" onClick={() => run({ type: "undock", id: tab.id })} />
          </>
        )}
      </div>
      <div className="divider" />
      <div className="mi-group">
        <Item icon="close" label="Close tab" keys="Ctrl+Shift+W" danger onClick={closeTab} />
        {selectedCount !== undefined && onCloseSelected !== undefined && (
          <Item
            icon="close"
            label={`Close ${selectedCount} selected tabs`}
            danger
            onClick={() => {
              onCloseSelected();
              onClose();
            }}
          />
        )}
      </div>
    </div>
  );
}
