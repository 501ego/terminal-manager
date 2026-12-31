/**
 * Stops the paste of the middle button of Linux, which WebKitGTK does even when its press is cancelled: a press by
 * accident left the last text selected, or the path of the last screenshot, in the command line.
 */
export function ignoreMiddlePaste(): void {
  let byMiddle = false;
  window.addEventListener("mousedown", (event) => (byMiddle = event.button === 1), true);
  window.addEventListener("keydown", () => (byMiddle = false), true);
  window.addEventListener(
    "paste",
    (event) => {
      if (!byMiddle) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true,
  );
}
