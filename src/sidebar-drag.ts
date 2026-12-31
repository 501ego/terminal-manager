import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { nearestSlot, sectionIndex, tabSlots, type TabGroup, type TabSlot } from "./drag-slots";
import { reducer, type Action, type State } from "./tab-state";
import { restoreTitleFocus } from "./tab-row";
import { debugLog } from "./debug-log";

/** Pointer travel, in pixels, that turns a press into a drag. */
const DRAG_THRESHOLD = 5;
const SCROLL_EDGE = 32;
const SCROLL_STEP = 8;
const SCROLL_TICK_MS = 16;
const SLIDE_MS = 150;

/** What the panes area does with a tab dragged over it. */
export interface PaneDrop {
  /** Shows where tab `id` would dock at a window position; false when it would not. */
  over: (id: string, x: number, y: number) => boolean;
  drop: (id: string, x: number, y: number) => void;
  leave: () => void;
}

/** A drag in progress: the tab with the place it would land in, or the section with its new position. */
export type SidebarDrag =
  | { kind: "tab"; id: string; slot: TabSlot | null }
  /** `anchor` and `height`: where the collapsed list starts and the room it keeps, so nothing jumps under the pointer. */
  | { kind: "section"; id: string; index: number; anchor: number; height: number };

interface Press {
  kind: "tab" | "section";
  id: string;
  x: number;
  y: number;
  pointerId: number;
}

interface Active {
  /** Distance from the top left corner of the dragged row to the pointer. */
  grabX: number;
  grabY: number;
  /** Top of the dragged row in the sidebar when the drag began. */
  top: number;
  slots: TabSlot[];
  step: number;
  from: number;
}

/** The action that moves what `drag` holds to the place it shows; null when it is not over the sidebar. */
function dropAction(state: State, drag: SidebarDrag): Action | null {
  if (drag.kind === "tab") {
    return drag.slot === null ? null : { type: "move", id: drag.id, beforeId: drag.slot.beforeId, sectionId: drag.slot.sectionId };
  }
  const rest = state.sections.filter((section) => section.id !== drag.id);
  return { type: "sectionMove", id: drag.id, beforeId: rest[drag.index]?.id ?? null };
}

function outerHeight(element: HTMLElement): number {
  return element.offsetHeight + Number.parseFloat(getComputedStyle(element).marginBottom);
}

/** Top of `element` inside the scrolled content of `root`, whatever animation moves it. */
function topIn(root: HTMLElement, element: HTMLElement): number {
  let top = 0;
  for (let node: HTMLElement | null = element; node !== null && node !== root; node = node.offsetParent as HTMLElement | null) {
    top += node.offsetTop;
  }
  return top;
}

function readGroups(root: HTMLElement, state: State): TabGroup[] {
  const rowHeight = Number.parseFloat(getComputedStyle(root).getPropertyValue("--drag-row")) || 36;
  return [...root.querySelectorAll<HTMLElement>("[data-group]")].map((body) => {
    const sectionId = body.dataset.group || null;
    const header = body.querySelector<HTMLElement>("[data-section-head]");
    const headerTop = topIn(root, header ?? body);
    const rows = [...body.querySelectorAll<HTMLElement>("[data-tab-id]")].map((row) => ({ id: row.dataset.tabId ?? "", height: outerHeight(row) }));
    return {
      sectionId,
      collapsed: state.sections.find((section) => section.id === sectionId)?.collapsed === true,
      headerTop,
      bodyTop: headerTop + (header === null ? 0 : outerHeight(header)),
      emptyHeight: header === null ? 8 : (rows[0]?.height ?? rowHeight),
      rows,
    };
  });
}

/** Slides every `[data-slide]` element of `root` from its last place to its new one while `sliding`. */
function useSlide(root: RefObject<HTMLElement | null>, sliding: boolean, heldId: string | null): () => void {
  const places = useRef(new Map<string, number>());
  const measure = (): Map<string, number> => {
    const next = new Map<string, number>();
    const container = root.current;
    if (container === null) return next;
    for (const element of container.querySelectorAll<HTMLElement>("[data-slide]")) {
      next.set(element.dataset.slide ?? "", topIn(container, element));
    }
    return next;
  };
  const wasSliding = useRef(false);
  useLayoutEffect(() => {
    if (!sliding && !wasSliding.current) return;
    wasSliding.current = sliding;
    const before = places.current;
    places.current = measure();
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const element of root.current?.querySelectorAll<HTMLElement>("[data-slide]") ?? []) {
      const key = element.dataset.slide ?? "";
      const from = before.get(key);
      const to = places.current.get(key);
      if (key === heldId || from === undefined || to === undefined || from === to) continue;
      element.animate([{ transform: `translateY(${from - to}px)` }, { transform: "none" }], { duration: SLIDE_MS, easing: "ease-out" });
    }
  });
  return () => {
    places.current = measure();
  };
}

/**
 * Drag of tabs and sections in the sidebar `root`, with the pointer instead of the browser's drag and drop. While it
 * lasts, `shown` is the workspace as the drop would leave it, so what is on screen is what the drop does; `ghost` goes
 * on the element that follows the pointer. Esc, or the window losing the focus, puts everything back.
 */
export function useSidebarDrag(
  root: RefObject<HTMLElement | null>,
  state: State,
  dispatch: Dispatch<Action>,
  panes: PaneDrop,
): {
  drag: SidebarDrag | null;
  shown: State;
  ghost: RefObject<HTMLDivElement | null>;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
} {
  const [drag, setDrag] = useState<SidebarDrag | null>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const latest = useRef({ state, dispatch, panes });
  latest.current = { state, dispatch, panes };
  const stopRef = useRef<(() => void) | null>(null);
  // Also run after each render: the ghost mounts with the first `drag`.
  const placeGhost = useRef<(() => void) | null>(null);
  useLayoutEffect(() => placeGhost.current?.());
  const remember = useSlide(root, drag !== null, drag === null ? null : `${drag.kind}-${drag.id}`);
  useEffect(() => () => stopRef.current?.(), []);

  const begin = (press: Press): Active | null => {
    const container = root.current;
    const row = container?.querySelector<HTMLElement>(
      press.kind === "tab" ? `[data-tab-id="${press.id}"]` : `[data-section-head="${press.id}"]`,
    );
    if (container === null || !row) return null;
    const rect = row.getBoundingClientRect();
    const now = latest.current.state;
    remember();
    return {
      grabX: press.x - rect.left,
      grabY: press.y - rect.top,
      top: topIn(container, row),
      slots: press.kind === "tab" ? tabSlots(readGroups(container, now), press.id) : [],
      step: outerHeight(row),
      from: now.sections.findIndex((section) => section.id === press.id),
    };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
    if (event.button !== 0 || stopRef.current !== null || !(event.target instanceof Element)) return;
    if (event.target.closest("input, .ib") !== null) return;
    const row = event.target.closest<HTMLElement>("[data-tab-id]");
    const head = event.target.closest<HTMLElement>("[data-section-head]");
    const id = row?.dataset.tabId ?? head?.dataset.sectionHead;
    if (id === undefined) return;
    const press: Press = { kind: row === null ? "section" : "tab", id, x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    let active: Active | null = null;
    let current: SidebarDrag | null = null;
    let pointer = { x: press.x, y: press.y };

    const show = (next: SidebarDrag): void => {
      const same = JSON.stringify(next) === JSON.stringify(current);
      current = next;
      if (!same) setDrag(next);
    };
    placeGhost.current = () => {
      if (active === null || ghost.current === null) return;
      ghost.current.style.transform = `translate(${pointer.x - active.grabX}px, ${pointer.y - active.grabY}px)`;
    };
    const update = (): void => {
      const container = root.current;
      if (active === null || container === null) return;
      placeGhost.current?.();
      const bounds = container.getBoundingClientRect();
      const top = pointer.y - active.grabY - bounds.top + container.scrollTop;
      if (press.kind === "section") {
        const { sections } = latest.current.state;
        const index = sectionIndex(active.from, top - active.top, active.step, sections.length);
        // Collapsed sections take less room than before: this keeps the dragged one under the pointer.
        const list = container.querySelector<HTMLElement>("[data-sections]") ?? container;
        const { anchor, height } =
          current?.kind === "section"
            ? current
            : { anchor: Math.max(0, active.top - topIn(container, list) - active.from * active.step), height: list.offsetHeight };
        show({ kind: "section", id: press.id, index, anchor, height });
        return;
      }
      const outside = pointer.x > bounds.right && latest.current.panes.over(press.id, pointer.x, pointer.y);
      if (!outside) latest.current.panes.leave();
      show({ kind: "tab", id: press.id, slot: outside ? null : nearestSlot(active.slots, top) });
    };
    const scroll = window.setInterval(() => {
      const container = root.current;
      if (active === null || container === null) return;
      const bounds = container.getBoundingClientRect();
      if (pointer.x > bounds.right) return;
      const before = container.scrollTop;
      if (pointer.y < bounds.top + SCROLL_EDGE) container.scrollTop -= SCROLL_STEP;
      else if (pointer.y > bounds.bottom - SCROLL_EDGE) container.scrollTop += SCROLL_STEP;
      if (container.scrollTop !== before) update();
    }, SCROLL_TICK_MS);

    const finish = (commit: boolean): void => {
      stop();
      const last = current;
      if (last === null) return;
      // The click that follows the release is part of the drag, not a tab selection.
      const swallow = (click: Event): void => {
        click.stopPropagation();
        click.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      const now = latest.current;
      now.panes.leave();
      if (commit) {
        const action = dropAction(now.state, last);
        if (action !== null) now.dispatch(action);
        else now.panes.drop(press.id, pointer.x, pointer.y);
      }
      debugLog("drag", `${last.kind}=${last.id} commit=${commit} to=${JSON.stringify(last)}`);
      setDrag(null);
      restoreTitleFocus();
    };
    const onMove = (move: PointerEvent): void => {
      if (move.pointerId !== press.pointerId) return;
      pointer = { x: move.clientX, y: move.clientY };
      if (active === null) {
        if (Math.hypot(pointer.x - press.x, pointer.y - press.y) < DRAG_THRESHOLD) return;
        active = begin(press);
        if (active === null) return stop();
        root.current?.setPointerCapture(press.pointerId);
      }
      move.preventDefault();
      update();
    };
    const onUp = (up: PointerEvent): void => {
      if (up.pointerId !== press.pointerId) return;
      if (active !== null) {
        pointer = { x: up.clientX, y: up.clientY };
        update();
      }
      finish(true);
    };
    const onCancel = (): void => finish(false);
    const onKey = (key: KeyboardEvent): void => {
      if (key.key !== "Escape" || active === null) return;
      key.preventDefault();
      key.stopPropagation();
      finish(false);
    };
    function stop(): void {
      window.clearInterval(scroll);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("keydown", onKey, true);
      if (root.current?.hasPointerCapture(press.pointerId)) root.current.releasePointerCapture(press.pointerId);
      stopRef.current = null;
      placeGhost.current = null;
    }
    stopRef.current = stop;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    window.addEventListener("keydown", onKey, true);
  };

  const action = drag === null ? null : dropAction(state, drag);
  return { drag, shown: action === null ? state : reducer(state, action), ghost, onPointerDown };
}
