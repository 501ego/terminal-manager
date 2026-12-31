const FOCUSABLE = "button, input, select, textarea, [href], [tabindex]";

/** Keeps Tab and Shift+Tab inside the topmost open modal, the last one in the document; does nothing with none open. */
export function trapTab(event: KeyboardEvent): void {
  // Not `key`, which WebKitGTK leaves unidentified for Shift+Tab.
  if (event.code !== "Tab" || event.ctrlKey || event.altKey || event.metaKey) return;
  const modal = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].at(-1);
  if (modal === undefined) return;
  const stops = [...modal.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => element.tabIndex >= 0 && !element.matches(":disabled"),
  );
  const edge = event.shiftKey ? stops[0] : stops.at(-1);
  const active = document.activeElement;
  if (active !== edge && modal.contains(active)) return;
  event.preventDefault();
  (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
}
