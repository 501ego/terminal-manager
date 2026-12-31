/** Split tree of a group: a single tab leaf, or two subtrees side by side (`row`) or stacked (`column`), `a` taking `ratio` of the space. */
export type Layout =
  | { kind: "pane"; id: string }
  | { kind: "split"; dir: "row" | "column"; ratio: number; a: Layout; b: Layout };

/** A box in percent of the panes container. */
export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A split node of a layout: its path, direction, own rect and ratio. */
export interface Divider {
  path: string;
  dir: "row" | "column";
  rect: Rect;
  ratio: number;
}

/** Smallest share of a split given to either side. */
export const MIN_RATIO = 0.1;

/** Largest share of a split given to either side. */
export const MAX_RATIO = 0.9;

const FULL_RECT: Rect = { left: 0, top: 0, width: 100, height: 100 };

/** Returns the leaf tab ids of `layout` left to right, `a` before `b`. */
export function leaves(layout: Layout): string[] {
  return layout.kind === "pane" ? [layout.id] : [...leaves(layout.a), ...leaves(layout.b)];
}

/**
 * Returns `layout` with the leaf `targetId` turned into an even `dir` split of itself and a new leaf `newId`;
 * the new leaf goes in `a` when `first` is true, else in `b`.
 */
export function splitLeaf(layout: Layout, targetId: string, dir: "row" | "column", newId: string, first: boolean): Layout {
  if (layout.kind === "pane") {
    if (layout.id !== targetId) {
      return layout;
    }
    const leaf: Layout = { kind: "pane", id: newId };
    return first ? { kind: "split", dir, ratio: 0.5, a: leaf, b: layout } : { kind: "split", dir, ratio: 0.5, a: layout, b: leaf };
  }
  return {
    ...layout,
    a: splitLeaf(layout.a, targetId, dir, newId, first),
    b: splitLeaf(layout.b, targetId, dir, newId, first),
  };
}

/** Returns `layout` without the leaf `id`, its sibling subtree taking the parent's place; null when that leaf is the root. */
export function removeLeaf(layout: Layout, id: string): Layout | null {
  if (layout.kind === "pane") {
    return layout.id === id ? null : layout;
  }
  const a = removeLeaf(layout.a, id);
  const b = removeLeaf(layout.b, id);
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return { ...layout, a, b };
}

function span(layout: Layout, dir: "row" | "column"): number {
  if (layout.kind === "pane") {
    return 1;
  }
  const a = span(layout.a, dir);
  const b = span(layout.b, dir);
  return layout.dir === dir ? a + b : Math.max(a, b);
}

/**
 * Returns `layout` with every split ratio set so panes share the space evenly along each split's direction,
 * clamped to [MIN_RATIO, MAX_RATIO]. A pane returns itself.
 */
export function balance(layout: Layout): Layout {
  if (layout.kind === "pane") {
    return layout;
  }
  const a = balance(layout.a);
  const b = balance(layout.b);
  const spanA = span(a, layout.dir);
  const ratio = spanA / (spanA + span(b, layout.dir));
  return { ...layout, ratio: Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio)), a, b };
}

/**
 * Returns `layout` with the ratio of the split at `path` (`""` for the root, then `a`/`b` per step) set to
 * `ratio` clamped to [MIN_RATIO, MAX_RATIO]. Returns `layout` itself for an unknown path or a non-finite ratio.
 */
export function setRatio(layout: Layout, path: string, ratio: number): Layout {
  if (layout.kind === "pane" || !Number.isFinite(ratio)) {
    return layout;
  }
  if (path === "") {
    return { ...layout, ratio: Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio)) };
  }
  const step = path.charAt(0);
  const rest = path.slice(1);
  if (step === "a") {
    const a = setRatio(layout.a, rest, ratio);
    return a === layout.a ? layout : { ...layout, a };
  }
  if (step === "b") {
    const b = setRatio(layout.b, rest, ratio);
    return b === layout.b ? layout : { ...layout, b };
  }
  return layout;
}

function splitRect(rect: Rect, dir: "row" | "column", ratio: number): [Rect, Rect] {
  if (dir === "row") {
    const width = rect.width * ratio;
    return [
      { ...rect, width },
      { ...rect, left: rect.left + width, width: rect.width - width },
    ];
  }
  const height = rect.height * ratio;
  return [
    { ...rect, height },
    { ...rect, top: rect.top + height, height: rect.height - height },
  ];
}

/** Returns the rect of every leaf of `layout`, keyed by tab id, in percent of the container. */
export function layoutRects(layout: Layout): Map<string, Rect> {
  const rects = new Map<string, Rect>();
  const visit = (node: Layout, rect: Rect): void => {
    if (node.kind === "pane") {
      rects.set(node.id, rect);
      return;
    }
    const [a, b] = splitRect(rect, node.dir, node.ratio);
    visit(node.a, a);
    visit(node.b, b);
  };
  visit(layout, FULL_RECT);
  return rects;
}

/** Returns every split node of `layout` with its path, direction, own percent rect and ratio. */
export function layoutDividers(layout: Layout): Divider[] {
  const dividers: Divider[] = [];
  const visit = (node: Layout, rect: Rect, path: string): void => {
    if (node.kind === "pane") {
      return;
    }
    dividers.push({ path, dir: node.dir, rect, ratio: node.ratio });
    const [a, b] = splitRect(rect, node.dir, node.ratio);
    visit(node.a, a, `${path}a`);
    visit(node.b, b, `${path}b`);
  };
  visit(layout, FULL_RECT, "");
  return dividers;
}

/** A way to go from a pane to the one beside it. */
export type PaneDirection = "left" | "right" | "up" | "down";

/** The pane beside `id` towards `direction`: of those past that edge, the nearest, then the one facing its middle; null at the border. */
export function paneBeside(rects: ReadonlyMap<string, Rect>, id: string, direction: PaneDirection): string | null {
  const from = rects.get(id);
  if (from === undefined) return null;
  const sideways = direction === "left" || direction === "right";
  const start = (rect: Rect): number => (sideways ? rect.left : rect.top);
  const end = (rect: Rect): number => (sideways ? rect.left + rect.width : rect.top + rect.height);
  const middle = sideways ? from.top + from.height / 2 : from.left + from.width / 2;
  // Percentages carry rounding errors.
  const slack = 0.01;
  let best: { id: string; gap: number; off: number } | null = null;
  for (const [other, rect] of rects) {
    if (other === id) continue;
    const gap = direction === "right" || direction === "down" ? start(rect) - end(from) : start(from) - end(rect);
    if (gap < -slack) continue;
    const [low, high] = sideways ? [rect.top, rect.top + rect.height] : [rect.left, rect.left + rect.width];
    const off = Math.max(low - middle, middle - high, 0);
    if (best === null || gap < best.gap - slack || (gap < best.gap + slack && off < best.off)) best = { id: other, gap, off };
  }
  return best?.id ?? null;
}
