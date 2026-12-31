/** Tabs listed together in the sidebar, as they are on screen when a drag starts: a section, or the ones outside any. */
export interface TabGroup {
  sectionId: string | null;
  collapsed: boolean;
  /** Top of the section header; same as `bodyTop` for the tabs outside any section. */
  headerTop: number;
  /** Top of the first row. */
  bodyTop: number;
  /** Height the group's body takes when it has no tab. */
  emptyHeight: number;
  /** Its tabs in order, each with the distance to the next one. */
  rows: readonly { id: string; height: number }[];
}

/** A place where a dragged tab can land, and the top its row would have there. */
export interface TabSlot {
  top: number;
  beforeId: string | null;
  sectionId: string | null;
  /** The slot is a collapsed section: the tab goes to its end, out of sight. */
  into: boolean;
}

/** Every place where tab `draggedId` can land, top to bottom, measured as if its row were not in the list. */
export function tabSlots(groups: readonly TabGroup[], draggedId: string): TabSlot[] {
  const slots: TabSlot[] = [];
  let removed = 0;
  for (const { sectionId, collapsed, headerTop, bodyTop, emptyHeight, rows } of groups) {
    if (collapsed) {
      // Half a header down: at its top, the end of the group above would always win.
      slots.push({ top: (headerTop + bodyTop) / 2 - removed, beforeId: null, sectionId, into: true });
      continue;
    }
    const rest = rows.filter((row) => row.id !== draggedId);
    let top = bodyTop - removed;
    for (const row of rest) {
      slots.push({ top, beforeId: row.id, sectionId, into: false });
      top += row.height;
    }
    slots.push({ top, beforeId: null, sectionId, into: false });
    const dragged = rows.find((row) => row.id === draggedId);
    if (dragged !== undefined) removed += dragged.height - (rest.length === 0 ? emptyHeight : 0);
  }
  return slots;
}

/** The slot whose top is nearest to `top`, the top of the dragged row: any height has one, even above or below all. */
export function nearestSlot(slots: readonly TabSlot[], top: number): TabSlot | null {
  return slots.reduce<TabSlot | null>(
    (best, slot) => (best === null || Math.abs(slot.top - top) < Math.abs(best.top - top) ? slot : best),
    null,
  );
}

/** The position, from 0 to `count - 1`, of a section that was at `from` and moved `distance`, all taking `step`. */
export function sectionIndex(from: number, distance: number, step: number, count: number): number {
  return Math.min(count - 1, Math.max(0, from + Math.round(distance / step)));
}
