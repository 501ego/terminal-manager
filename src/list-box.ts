import { useId } from "react";

/**
 * The attributes that tell a screen reader which row of a list is chosen, the one at `current` (-1 for none), while the
 * focus stays in the text field that filters it.
 */
export function useListBox(current: number) {
  const id = useId();
  const rowId = (position: number): string => `${id}-${position}`;
  return {
    field: {
      role: "combobox",
      "aria-expanded": true,
      "aria-controls": id,
      "aria-activedescendant": current < 0 ? undefined : rowId(current),
    },
    list: { role: "listbox", id },
    row: (position: number) => ({ role: "option", id: rowId(position), "aria-selected": position === current }),
  } as const;
}
