/**
 * MA-19: removing inactive sessions by hand, without a DOM (test/miniapp-forget-web.test.ts). The relay is
 * authoritative: it removes a session only while it is offline by its own clock (409 for one back online), and Clear
 * offline names what it removed. The app removes exactly that (state, routes and device cache); a row only the device
 * cache shows (the relay didn't answer) is removed from this device alone, once its storage removed it. A 409, a
 * failure or a timeout removes nothing. rv-67: what goes out is what the confirm said (asked again when that changed
 * under it), and one removal runs at a time, single or bulk.
 */
import type { SessionSummary, Snapshot } from "../shared/snapshot.ts";
import type { Route } from "./model.ts";
import type { Loaded } from "./open-flow.ts";

/** "relay": offline in the relay's live list; "local": only this device's cache shows it. */
export type RemoveKind = "relay" | "local";
export type RemoveOutcome =
  | { kind: "removed"; ids: string[]; where: RemoveKind; cacheFailed: boolean }
  | { kind: "online" } | { kind: "failed"; storage?: true }
  | { kind: "declined" } | { kind: "nothing" } | { kind: "busy" };
type Answer = { kind: "removed"; ids: string[] } | { kind: "online" } | { kind: "failed" };
const FAILED = { kind: "failed" } as const;
const TIMEOUT_MS = 10_000;
/** A confirm whose subject changed under it is asked again, this many times at most. */
const ASKS_MAX = 3;

/** Which Remove a listed session gets: none while a cached list waits for the live one, or for one online. */
export function removeKind(list: Loaded<SessionSummary[]>, id: string): RemoveKind | undefined {
  const row = list.data?.find((item) => item.sessionId === id);
  if (!row) return undefined;
  if (list.cachedAt !== undefined) return list.loading ? undefined : "local";
  return row.online ? undefined : "relay";
}

/** Settings' Clear offline: the live list's offline sessions (a cached list's are the device's guess, not the relay's). */
export const offlineIds = (list: Loaded<SessionSummary[]>): string[] => (list.cachedAt === undefined ? (list.data ?? []).filter((row) => !row.online).map((row) => row.sessionId) : []);

/**
 * The app's state without these sessions (by id): their rows and snapshots, and every route on them (rv-67: Back never
 * opens one; the Feed tab's filter on one goes too). True when the stack changed.
 */
export function dropFrom(state: { list: Loaded<SessionSummary[]>; sessions: Map<string, Loaded<Snapshot>>; stack: Route[] }, ids: readonly string[]): boolean {
  const gone = new Set(ids);
  for (const id of ids) state.sessions.delete(id);
  if (state.list.data) state.list = { ...state.list, data: state.list.data.filter((row) => !gone.has(row.sessionId)) };
  let changed = false;
  const stack = state.stack.flatMap((route): Route[] => {
    if ("id" in route && gone.has(route.id)) return (changed = true), [];
    if (route.view === "tabs" && route.feedSession && gone.has(route.feedSession)) {
      const { feedSession: _gone, ...rest } = route;
      return (changed = true), [rest];
    }
    return [route];
  });
  if (changed) state.stack = stack.length ? stack : [{ view: "tabs", tab: "sessions" }];
  return changed;
}

export const removeConfirmText = (kind: RemoveKind, title: string) => (kind === "local"
  ? `Remove ${title} from this device? The relay isn't answering; if the session is still there, it shows up again.`
  : `Remove ${title}? It's offline; if its Pi comes back, it shows up again.`);
export const clearConfirmText = (n: number) => `Remove the ${n === 1 ? "offline session" : `${n} offline sessions`}? Any whose Pi comes back shows up again.`;

type Toast = { text: string; tone: "success" | "warning" | "error" };
const CACHE_NOTE = " This device's cached copy couldn't be cleared: Settings › Clear cache.";
const BUSY: Toast = { text: "Another removal is still running: try again in a moment.", tone: "error" };
/** What a Remove says (nothing when declined or there was nothing to remove). */
export function removeToast(outcome: RemoveOutcome, title: string): Toast | undefined {
  switch (outcome.kind) {
    case "removed": return outcome.where === "local" ? { text: `Removed ${title} from this device.`, tone: "success" } : outcome.cacheFailed ? { text: `Removed ${title}.${CACHE_NOTE}`, tone: "warning" } : { text: `Removed ${title}.`, tone: "success" };
    case "online": return { text: `${title} came back online: kept.`, tone: "warning" };
    case "failed": return { text: outcome.storage ? `Couldn't remove ${title} from this device's storage. Try again.` : `Couldn't remove ${title}. Try again.`, tone: "error" };
    case "busy": return BUSY;
    default: return undefined;
  }
}
/** What Clear offline says: what the relay removed (rv-67: never a guess about the others). */
export function clearToast(outcome: RemoveOutcome): Toast | undefined {
  switch (outcome.kind) {
    case "removed": {
      const n = outcome.ids.length;
      const text = n ? `Removed ${n} offline ${n === 1 ? "session" : "sessions"}.` : "No session was offline any more: nothing removed.";
      return outcome.cacheFailed ? { text: `${text}${CACHE_NOTE}`, tone: "warning" } : { text, tone: "success" };
    }
    case "online":
    case "failed": return { text: "Couldn't clear the offline sessions. Try again.", tone: "error" };
    case "busy": return BUSY;
    default: return undefined;
  }
}

export type RemoverDeps = {
  fetch: typeof fetch;
  headers: () => Record<string, string>;
  /** The session list as it is now (read again after every await). */
  list: () => Loaded<SessionSummary[]>;
  confirm: (text: string) => Promise<boolean>;
  /** Off this device's storage; true once it is gone. */
  forget: (ids: readonly string[]) => Promise<boolean>;
  /** Off the app: state and routes. */
  drop: (ids: readonly string[]) => void;
  /** The running removal changed (a render). */
  changed?: () => void;
  timeoutMs?: number;
};

/** One removal at a time, single or bulk, from its confirm to its last write (rv-67). */
export class Remover {
  private readonly deps: RemoverDeps;
  /** The running removal: a session's id, or "*" for Clear offline. */
  current: string | undefined;

  constructor(deps: RemoverDeps) {
    this.deps = deps;
  }

  /** A session's Remove: confirmed for the kind that goes out (asked again if that changed), then relay or device. */
  removeOne(id: string): Promise<RemoveOutcome> {
    return this.exclusive(id, async () => {
      if (!removeKind(this.deps.list(), id)) return { kind: "nothing" };
      const title = () => this.deps.list().data?.find((row) => row.sessionId === id)?.title ?? id;
      const kind = await this.confirmed(() => removeKind(this.deps.list(), id), (now) => removeConfirmText(now, title()));
      if (typeof kind !== "string") return kind ?? { kind: this.deps.list().data?.find((row) => row.sessionId === id)?.online ? "online" : "nothing" };
      if (kind === "local") {
        // The device's storage decides: the row goes only once its copy is gone.
        if (!(await this.deps.forget([id]))) return { kind: "failed", storage: true };
        this.deps.drop([id]);
        return { kind: "removed", ids: [id], where: "local", cacheFailed: false };
      }
      return this.fromRelay(await this.ask(id));
    });
  }

  /** Clear offline: confirmed for the count shown now (asked again if it changed); the relay names what it removed. */
  clearOffline(): Promise<RemoveOutcome> {
    return this.exclusive("*", async () => {
      const count = () => offlineIds(this.deps.list()).length || undefined;
      const n = await this.confirmed(count, clearConfirmText);
      if (typeof n !== "number") return n ?? { kind: "nothing" };
      return this.fromRelay(await this.ask(undefined));
    });
  }

  /** Confirms what `read` says now; changed meanwhile: asked again; gone: undefined; declined: declined. */
  private async confirmed<T extends string | number>(read: () => T | undefined, text: (now: T) => string): Promise<T | undefined | { kind: "declined" }> {
    let asked = read();
    for (let i = 0; i < ASKS_MAX && asked !== undefined; i++) {
      if (!(await this.deps.confirm(text(asked)))) return { kind: "declined" };
      const now = read();
      if (now === asked) return now;
      asked = now;
    }
    return undefined;
  }

  /** The relay removed these: off the app at once, then off the device (a storage failure is said apart). */
  private async fromRelay(answer: Answer): Promise<RemoveOutcome> {
    if (answer.kind !== "removed") return answer;
    if (!answer.ids.length) return { ...answer, where: "relay", cacheFailed: false };
    this.deps.drop(answer.ids);
    return { ...answer, where: "relay", cacheFailed: !(await this.deps.forget(answer.ids)) };
  }

  private async exclusive(key: string, run: () => Promise<RemoveOutcome>): Promise<RemoveOutcome> {
    if (this.current !== undefined) return { kind: "busy" };
    this.current = key;
    this.deps.changed?.();
    try {
      return await run();
    } finally {
      this.current = undefined;
      this.deps.changed?.();
    }
  }

  /** The relay's answer: DELETE one (`id`) or POST clear-offline. 404: it doesn't have it (only this device did). */
  private async ask(id: string | undefined): Promise<Answer> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs ?? TIMEOUT_MS);
    try {
      const res = await this.deps.fetch(id === undefined ? "/api/v1/app/sessions/clear-offline" : `/api/v1/app/sessions/${encodeURIComponent(id)}`, { method: id === undefined ? "POST" : "DELETE", headers: this.deps.headers(), cache: "no-store", signal: controller.signal });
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
}
