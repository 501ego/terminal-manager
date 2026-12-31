import { useEffect } from "react";

/** Sent on the window when a dialog or a field that had the keyboard goes away; the pane in use takes it. */
export const FOCUS_BACK = "focus-back";

/** Gives the keyboard back to the pane in use once the caller is no longer `shown`. WebKit leaves it nowhere. */
export function useFocusBack(shown = true): void {
  useEffect(() => {
    if (shown) return () => void window.dispatchEvent(new Event(FOCUS_BACK));
  }, [shown]);
}

/** For the `onMouseDown` of a question: a press out of its fields leaves the focus where it is, or Esc would reach nobody. */
export function keepFocus(event: Pick<MouseEvent, "target" | "preventDefault">): void {
  if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
}
