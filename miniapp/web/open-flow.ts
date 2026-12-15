/**
 * MA-15 rv-61: how cached data and the live load meet, without a DOM (test/miniapp-cache-rv61.test.ts). Cached data is
 * shown at once, never acted on, and always replaced: a session shown from the cache (whenever the cache read came) is
 * loaded live when opened; a failed refresh keeps what shows; a screen's banner is its own list's or session's failure;
 * a deep link's focus lands on live data only.
 */
import type { SessionSummary, Snapshot } from "../shared/snapshot.ts";
import type { Cached } from "./cache.ts";

/** MA-15 `cachedAt`: the data is the device cache's (from then), not live yet: shown, but no action on it. */
export type Loaded<T> = { data?: T; error?: "network" | "gone"; loading?: boolean; cachedAt?: number };

/**
 * A session needs a live GET: nothing yet, or only cached data; none on its way. `opened` (the user opened it): also
 * after a failure; otherwise (the shown sessions' pass on every load) a failed one waits for the next refresh.
 */
export function needsLive(loaded: Loaded<unknown> | undefined, inFlight: boolean, opened: boolean): boolean {
  if (inFlight) return false;
  if (!loaded) return true;
  if (loaded.error && !opened) return false;
  return !loaded.data || loaded.cachedAt !== undefined;
}

/** A detail GET failed: what shows now stays (cached, or one that came meanwhile), marked as not refreshed. */
export const afterFailure = <T>(now: Loaded<T> | undefined): Loaded<T> => ({ ...(now ?? {}), loading: false, error: "network" });

/** The relay is unreachable for this screen: the list's refresh failed, or the shown session's own. */
export const unreachable = (list: Loaded<unknown>, session?: Loaded<unknown>) => list.error === "network" || session?.error === "network";

/** A deep link's focus may land: the live list and the session's live snapshot (cached data could say "no longer waiting"). */
export const focusReady = (list: Loaded<unknown>, session: Loaded<unknown> | undefined) => !!list.data && list.cachedAt === undefined && !!session?.data && session.cachedAt === undefined;

/** The cache read: filled only where nothing live is; which it filled (the sessions are to be loaded live). */
export function hydrate(state: { list: Loaded<SessionSummary[]>; sessions: Map<string, Loaded<Snapshot>> }, cached: { list?: Cached<SessionSummary[]>; sessions: Map<string, Cached<Snapshot>> }): { list: boolean; sessions: string[] } {
  let list = false;
  if (cached.list && !state.list.data) {
    state.list = { ...state.list, data: cached.list.data, cachedAt: cached.list.at };
    list = true;
  }
  const sessions: string[] = [];
  for (const [id, found] of cached.sessions) {
    const now = state.sessions.get(id);
    if (now?.data) continue;
    state.sessions.set(id, { ...(now?.error ? { error: now.error } : {}), data: found.data, cachedAt: found.at });
    sessions.push(id);
  }
  return { list, sessions };
}
