/**
 * shortcut: stub of dash-feed's event log (DX-1) with its exact contract, kept in memory; the real module (persisted,
 * read by the dashboard Feed) replaces this file when dash-feed merges.
 */
export type FlockEventKind = "report" | "result" | "review" | "gate" | "question" | "answer" | "order" | "info" | "status" | "undelivered" | "takeover" | "close" | "note" | "error";
export type FlockEvent = { v: 1; ts: number; kind: FlockEventKind; level: "info" | "warn" | "error"; child?: string; re?: string; text: string; detail?: string };

const events: FlockEvent[] = [];

export function recordEvent(e: Omit<FlockEvent, "v" | "ts"> & { ts?: number }): void {
  events.push({ ...e, v: 1, ts: e.ts ?? Date.now() });
}

export function flockEvents(): readonly FlockEvent[] {
  return events;
}
