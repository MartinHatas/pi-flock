/**
 * MA-19: removing inactive sessions by hand, without a DOM (test/miniapp-forget-web.test.ts). The relay is
 * authoritative: it removes a session only while it is offline by its own clock (409 for one back online), and Clear
 * offline names what it removed. The app removes exactly that (state and device cache); a row only the device cache
 * shows (the relay didn't answer) is removed from this device alone. A 409, a failure or a timeout removes nothing.
 */
import type { SessionSummary, Snapshot } from "../shared/snapshot.ts";
import type { Loaded } from "./open-flow.ts";

/** "relay": offline in the relay's live list; "local": only this device's cache shows it. */
export type RemoveKind = "relay" | "local";
export type Forgotten = { kind: "removed"; ids: string[] } | { kind: "online" } | { kind: "failed" };
const FAILED: Forgotten = { kind: "failed" };
const TIMEOUT_MS = 10_000;

/** Which Remove a listed session gets: none while a cached list waits for the live one, or for one online. */
export function removeKind(list: Loaded<SessionSummary[]>, id: string): RemoveKind | undefined {
  const row = list.data?.find((item) => item.sessionId === id);
  if (!row) return undefined;
  if (list.cachedAt !== undefined) return list.loading ? undefined : "local";
  return row.online ? undefined : "relay";
}

/** Settings' Clear offline: the live list's offline sessions (a cached list's are the device's guess, not the relay's). */
export const offlineIds = (list: Loaded<SessionSummary[]>): string[] => (list.cachedAt === undefined ? (list.data ?? []).filter((row) => !row.online).map((row) => row.sessionId) : []);

/** The app's state without these sessions (by id). */
export function dropFrom(state: { list: Loaded<SessionSummary[]>; sessions: Map<string, Loaded<Snapshot>> }, ids: readonly string[]): void {
  const gone = new Set(ids);
  for (const id of ids) state.sessions.delete(id);
  if (state.list.data) state.list = { ...state.list, data: state.list.data.filter((row) => !gone.has(row.sessionId)) };
}

type Deps = { fetch: typeof fetch; headers: () => Record<string, string>; drop: (ids: readonly string[]) => Promise<void>; timeoutMs?: number };

/** The relay's answer: DELETE one (`id`) or POST clear-offline. 404: it doesn't have it (only this device did). */
async function ask(id: string | undefined, deps: Deps): Promise<Forgotten> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? TIMEOUT_MS);
  try {
    const res = await deps.fetch(id === undefined ? "/api/v1/app/sessions/clear-offline" : `/api/v1/app/sessions/${encodeURIComponent(id)}`, { method: id === undefined ? "POST" : "DELETE", headers: deps.headers(), cache: "no-store", signal: controller.signal });
    if (id !== undefined) return res.status === 204 || res.status === 404 ? { kind: "removed", ids: [id] } : res.status === 409 ? { kind: "online" } : FAILED;
    if (res.status !== 200) return FAILED;
    const removed = ((await res.json()) as { removed?: unknown } | null)?.removed;
    return Array.isArray(removed) && removed.every((one) => typeof one === "string") ? { kind: "removed", ids: removed } : FAILED;
  } catch {
    return FAILED;
  } finally {
    clearTimeout(timer);
  }
}

/** Remove one session (`id`) or every offline one: on the relay, or (`local`) this device's copy only; then `drop` exactly what went. */
export async function forgetSessions(what: { kind: RemoveKind; id?: string }, deps: Deps): Promise<Forgotten> {
  const outcome: Forgotten = what.kind === "local" ? (what.id === undefined ? FAILED : { kind: "removed", ids: [what.id] }) : await ask(what.id, deps);
  if (outcome.kind === "removed" && outcome.ids.length) await deps.drop(outcome.ids);
  return outcome;
}
