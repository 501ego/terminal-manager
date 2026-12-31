import { useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

const GAP = 6;
const MARGIN = 8;
/** What a tip of two lines takes. */
const ROOM = 56;

/** Where the tip of `anchor` goes in a window of this size: above it when it fits, and towards the wider side. */
export function tipPlace(anchor: Pick<DOMRect, "top" | "bottom" | "left" | "right">, width: number, height: number): CSSProperties {
  return {
    ...(anchor.top > ROOM ? { bottom: height - anchor.top + GAP } : { top: anchor.bottom + GAP }),
    ...(anchor.left + anchor.right < width
      ? { left: anchor.left, maxWidth: width - anchor.left - MARGIN }
      : { right: width - anchor.right, maxWidth: anchor.right - MARGIN }),
  };
}

/**
 * A box that shows the `data-tip` of what the pointer is over. The tip is drawn on the window, as a pane of the terminal
 * would cut it. Not a `title`: the system would show it over the menu that a click opens.
 */
export function Tips({ className, children }: Readonly<{ className: string; children: ReactNode }>) {
  const [over, setOver] = useState<HTMLElement | null>(null);
  const hide = (): void => setOver(null);
  return (
    <div className={className} onMouseOver={(event) => setOver((event.target as Element).closest<HTMLElement>("[data-tip]"))} onMouseLeave={hide} onMouseDown={hide}>
      {children}
      {over !== null &&
        createPortal(
          <div className="tip" style={tipPlace(over.getBoundingClientRect(), window.innerWidth, window.innerHeight)}>
            {over.dataset.tip}
          </div>,
          document.body,
        )}
    </div>
  );
}
