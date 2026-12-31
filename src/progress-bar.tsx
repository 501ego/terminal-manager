import type { Progress } from "./progress";

/** Thin bar along the top of its container, moving when the program does not know how much is left. */
export function ProgressBar({ progress }: Readonly<{ progress: Progress }>) {
  const { kind, value } = progress;
  return (
    <div className={`progress ${kind}${value === null ? " unknown" : ""}`} role="progressbar" aria-valuenow={value ?? undefined}>
      <span style={value === null ? undefined : { width: `${value}%` }} />
    </div>
  );
}
