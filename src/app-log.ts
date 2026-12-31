import { invoke } from "@tauri-apps/api/core";

/** Turns an invoke rejection into a readable message. */
export function describeError(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return JSON.stringify(error);
}

/** Appends one line to the app log; the returned promise never rejects. */
export function logLine(level: "ERROR" | "WARN" | "INFO", area: string, message: string): Promise<void> {
  return invoke("app_log", { level, area, message }).then(
    () => undefined,
    () => undefined,
  );
}

/** Returns a rejection handler that logs `command` as failed with its error. */
export function logFailure(command: string): (error: unknown) => void {
  return (error: unknown) => {
    void logLine("ERROR", "ui", `${command} failed: ${describeError(error)}`);
  };
}
