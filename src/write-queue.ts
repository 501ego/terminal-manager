/**
 * Ordered writes per session. Concurrent Tauri `invoke` calls can reach the backend out of order (fast typing
 * arrived as "ecoh" for "echo"), so at most one write per session is in flight; input queued meanwhile is sent
 * as one batch when it completes.
 */
export function createWriteQueue(send: (id: number, data: string) => Promise<unknown>): (id: number, data: string) => void {
  // Input waiting per session; a session has an entry only while one of its writes is in flight.
  const waiting = new Map<number, string>();

  const flush = (id: number, data: string): void => {
    waiting.set(id, "");
    void send(id, data)
      .catch(() => undefined)
      .finally(() => {
        const next = waiting.get(id) ?? "";
        if (next === "") waiting.delete(id);
        else flush(id, next);
      });
  };

  return (id, data) => {
    if (data === "") return;
    const queued = waiting.get(id);
    if (queued === undefined) flush(id, data);
    else waiting.set(id, queued + data);
  };
}
