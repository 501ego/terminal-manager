import { Spark } from "./spark";
import type { TabSignal } from "./tab-state";

const SHAPES: Partial<Record<TabSignal["kind"], string>> = {
  waiting: "M6 3v3.6M6 9v.01",
  done: "M3.4 6.2 5.2 8l3.4-4",
};

/** The sign of a tab: a question that waits and a finished turn have their own shape, not only a color. */
export function SignalMark({ signal }: Readonly<{ signal: TabSignal }>) {
  if (signal.kind === "working") {
    return (
      <span className="signal-spark" title={signal.title}>
        <Spark working />
      </span>
    );
  }
  const shape = SHAPES[signal.kind];
  if (shape === undefined) return <span className={`dot ${signal.kind}`} title={signal.title} />;
  return (
    <span className={`signal ${signal.kind}`} title={signal.title}>
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d={shape} />
      </svg>
    </span>
  );
}
