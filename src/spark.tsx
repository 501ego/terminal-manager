/** Every spark counts its steps from this moment, so all of them change in the same frame: each frame repaints the window. */
function inStep(element: Element | null): void {
  for (const animation of element?.getAnimations?.({ subtree: true }) ?? []) animation.startTime = 0;
}

/** The mark of Claude in a tab: a still star, or one that turns and breathes while Claude works. */
export function Spark({ working }: Readonly<{ working: boolean }>) {
  return (
    <svg key={String(working)} ref={inStep} className={working ? "spark working" : "spark"} width="14" height="14" viewBox="-8 -8 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M0-5.6V5.6M-4.85-2.8 4.85 2.8M4.85-2.8-4.85 2.8" />
    </svg>
  );
}
