const GESTURE_MS = 400;
let resizedAt = Number.NEGATIVE_INFINITY;

const mark = (): void => {
  resizedAt = performance.now();
};
window.addEventListener("resize", mark);
window.addEventListener(
  "pointermove",
  (event) => {
    if (event.buttons !== 0 && event.target instanceof Element && event.target.closest(".pane-divider, .sidebar-resizer, .review-resizer") !== null) mark();
  },
  true,
);

/** Whether the user is resizing the window, a pane or the sidebar now, and not a pane that only came into view. */
export function resizing(): boolean {
  return performance.now() - resizedAt < GESTURE_MS;
}
