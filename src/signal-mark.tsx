import { Spark } from "./spark";
import type { TabSignal } from "./tab-state";

const SHAPES: Partial<Record<TabSignal["kind"], string>> = {
  waiting: "M8 4.2v4.6M8 11.6v.01",
  done: "M4.8 8.4l2.2 2.2 4.2-4.8",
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
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d={shape} />
      </svg>
    </span>
  );
}
