import type { ActionEvent, ActionRequest } from "../shared/snapshot.ts";
import { advance, pendingView, type NeedsCard, type Pending } from "./model.ts";

/**
 * TG-7 M2 (rv-43): the app's actions, without a DOM (test/miniapp-web-actions.test.ts). Each is kept with its id and
 * body under the key of the card or bar it belongs to: a POST whose answer was lost is retried with the same id and
 * body (the relay queues an id once), events and status reads apply by id, and `reconcile()` asks the relay about every
 * outstanding one (after a reconnect: a result may have come while the stream was down), marking an id it no longer
 * has `unknown`, never sending it again.
 */

/** An action's body without its id. */
export type ActionBody = ActionRequest extends infer A ? (A extends unknown ? Omit<A, "id"> : never) : never;
/** `guard` (MA-7): what its confirm said, asked again on Retry. */
export type Tracked = Pending & { sessionId: string; body: ActionBody; card?: NeedsCard; guard?: { confirm: string; reason: string } };
export type ActionClientOptions = {
  /** The relay's origin; "" (same origin) in the app. */
  base?: string;
  headers: () => Record<string, string>;
  fetch?: typeof globalThis.fetch;
  uuid: () => string;
  /** `before`: the status it had (undefined: new). */
  onChange: (key: string, before: Pending["status"] | undefined, now: Tracked) => void;
  onNetwork?: (ok: boolean) => void;
  /**
   * MA-15 rv-61: why nothing may be sent for this session now (its data is the device cache's), checked at dispatch:
   * a new action, a fetch, a Retry. Refused, nothing is posted or tracked; `onBlocked` hears why.
   */
  blocked?: (sessionId: string) => string | undefined;
  onBlocked?: (key: string, why: string) => void;
};

export const SIGN_IN_AGAIN = "Closing the goal needs a sign-in from the last 10 min: close and reopen the app, then try again.";
const WHY: Record<number, string> = {
  401: "Your Telegram sign-in is over an hour old: close and reopen the app to act.",
  409: "Pi is offline: not sent.",
  429: "Too many actions in a minute: wait a moment.",
};

export class ActionClient {
  readonly tracked = new Map<string, Tracked>();
  private readonly o: ActionClientOptions;

  constructor(options: ActionClientOptions) {
    this.o = options;
  }

  private url(path: string): string {
    return `${this.o.base ?? ""}/api/v1/app/${path}`;
  }

  /** A new action for `key`: a new id. */
  send(key: string, sessionId: string, body: ActionBody, said: string, card?: NeedsCard, guard?: Tracked["guard"]): Promise<void> {
    if (this.refused(key, sessionId)) return Promise.resolve();
    return this.post({ id: this.o.uuid(), key, said, status: "sending", at: Date.now(), sessionId, body, ...(card ? { card } : {}), ...(guard ? { guard } : {}) });
  }

  /**
   * The failed one again, the same id and body: if the relay took it the first time, it still runs once. rv-50: `check`
   * (the app's guard, as the policy is now) first; no: nothing goes, it stays failed.
   */
  async retry(key: string, check?: (body: ActionBody, tracked: Tracked) => Promise<boolean>): Promise<void> {
    const tracked = this.tracked.get(key);
    if (tracked?.status !== "failed") return;
    if (this.refused(key, tracked.sessionId)) return;
    if (check && !(await check(tracked.body, tracked))) return;
    if (this.refused(key, tracked.sessionId)) return;
    // Still the same failed one after the check (nothing replaced it meanwhile).
    if (this.tracked.get(key) !== tracked) return;
    const { message: _message, ...rest } = tracked;
    return this.post({ ...rest, status: "sending", at: Date.now() });
  }

  /** rv-61: the session's data isn't live: refused (said why), nothing posted. */
  private refused(key: string, sessionId: string): boolean {
    const why = this.o.blocked?.(sessionId);
    if (!why) return false;
    this.o.onBlocked?.(key, why);
    return true;
  }

  drop(key: string): void {
    this.tracked.delete(key);
  }

  /** rv-52: lets `key` go only while `id` holds it (a slow download never clears what replaced it). */
  release(key: string, id: string): void {
    if (this.tracked.get(key)?.id === id) this.tracked.delete(key);
  }

  /**
   * rv-52: a fetch's `key` asked again by a tap. `busy`: one on its way, or done with its artifact still downloading
   * (released once that settles): nothing goes. `retried`: a POST whose answer was lost goes again with its own id (the
   * relay keeps one). `free`: any other settled one is let go, and the caller sends a new one.
   */
  async askAgain(key: string): Promise<"busy" | "retried" | "free"> {
    const tracked = this.tracked.get(key);
    if (!tracked) return "free";
    // rv-61: while its session is cached, nothing goes and nothing is let go.
    if (this.o.blocked?.(tracked.sessionId)) return "busy";
    if (tracked.status === "failed") {
      await this.retry(key);
      return "retried";
    }
    if (!pendingView(tracked).settled || tracked.status === "done") return "busy";
    this.tracked.delete(key);
    return "free";
  }

  /** An `event: action` from the stream, or a status read. */
  apply(event: ActionEvent): void {
    for (const [key, tracked] of this.tracked) if (tracked.id === event.id) this.update(key, tracked.id, event.status, event.message);
  }

  /**
   * Asks the relay about every action still on its way (and every failed POST: it may have landed): its status applies;
   * an outstanding id the relay doesn't know is `unknown`. `olderThanMs`: only those sent that long ago.
   */
  async reconcile(olderThanMs = 0): Promise<void> {
    const now = Date.now();
    // rv-44: `building` too: a fetch whose final event was missed would wait forever.
    await Promise.all([...this.tracked].filter(([, tracked]) => ["queued", "picked", "building", "failed"].includes(tracked.status) && now - tracked.at >= olderThanMs).map(async ([key, tracked]) => {
      let response: Response;
      try {
        response = await (this.o.fetch ?? fetch)(this.url(`sessions/${encodeURIComponent(tracked.sessionId)}/actions/${encodeURIComponent(tracked.id)}`), { headers: this.o.headers(), cache: "no-store" });
      } catch {
        return this.o.onNetwork?.(false);
      }
      // rv-51: a 5xx is a proxy in front of a relay that isn't there: no connection.
      this.o.onNetwork?.(response.status < 500);
      if (response.status === 404) {
        // A failed POST the relay never got stays failed (Retry may send it); one it took and forgot is unknown.
        if (tracked.status !== "failed") this.update(key, tracked.id, "unknown");
        return;
      }
      if (!response.ok) return;
      const event = (await response.json().catch(() => undefined)) as ActionEvent | undefined;
      if (event?.status) this.update(key, tracked.id, event.status, event.message);
    }));
  }

  private async post(tracked: Tracked): Promise<void> {
    const before = this.tracked.get(tracked.key)?.status;
    this.tracked.set(tracked.key, tracked);
    this.o.onChange(tracked.key, before, tracked);
    let response: Response;
    try {
      response = await (this.o.fetch ?? fetch)(this.url(`sessions/${encodeURIComponent(tracked.sessionId)}/actions`), {
        method: "POST", headers: { ...this.o.headers(), "content-type": "application/json" }, body: JSON.stringify({ id: tracked.id, ...tracked.body }), cache: "no-store",
      });
    } catch {
      this.o.onNetwork?.(false);
      // Ambiguous: the relay may have it. Retry sends this very id again.
      return this.update(tracked.key, tracked.id, "failed", "No answer from the relay: it may not have gone. Retry sends the same one, never twice.");
    }
    this.o.onNetwork?.(response.status < 500);
    if (response.status === 202) {
      const reply = (await response.json().catch(() => ({}))) as { status?: Pending["status"]; message?: string };
      // rv-52: an id the relay knew (a retry) comes back as it is: a done fetch with its artifact's id.
      return this.update(tracked.key, tracked.id, reply.status ?? "queued", reply.message);
    }
    const error = ((await response.json().catch(() => ({}))) as { error?: string }).error;
    // rv-55: closing the goal wants a sign-in from the last 10 min (the relay says "sign in again").
    const why = response.status === 401 && error === "sign in again" ? SIGN_IN_AGAIN : WHY[response.status];
    this.update(tracked.key, tracked.id, "failed", why ?? (error ? `Not sent: ${error}` : `Not sent (HTTP ${response.status})`));
  }

  private update(key: string, id: string, status: Pending["status"], message?: string): void {
    const tracked = this.tracked.get(key);
    if (!tracked || tracked.id !== id) return;
    const next = advance(tracked, status, message);
    if (next === tracked) return;
    const now: Tracked = { ...next, sessionId: tracked.sessionId, body: tracked.body, ...(tracked.card ? { card: tracked.card } : {}), ...(tracked.guard ? { guard: tracked.guard } : {}) };
    this.tracked.set(key, now);
    this.o.onChange(key, tracked.status, now);
  }
}

/** rv-51: how long a relay read may take before it counts as no connection. */
export const RELAY_TIMEOUT_MS = 15_000;
/** `retryAfterMs` (wo-4): a 429's `Retry-After`, when the relay sent one. */
export type RelayRead<T> = { kind: "ok"; data: T } | { kind: "gone" } | { kind: "denied" } | { kind: "unreachable" } | { kind: "error"; status: number; retryAfterMs?: number };
/**
 * rv-51: one app read from the relay. Unreachable: no answer (in `timeoutMs`), a 5xx (a proxy in front of a relay that
 * isn't up), or a 200 that isn't JSON (a proxy's page); the stale banner then blames the relay, never Pi. Another
 * status is the relay's own answer: it is there.
 */
export async function relayGet<T>(fetcher: typeof fetch, path: string, headers: Record<string, string>, timeoutMs = RELAY_TIMEOUT_MS): Promise<RelayRead<T>> {
  let response: Response;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    response = await fetcher(`/api/v1/app/${path}`, { headers, cache: "no-store", signal: abort.signal });
  } catch {
    clearTimeout(timer);
    return { kind: "unreachable" };
  }
  // The body may still be on its way (the timeout covers it too); a status alone needs none of it.
  if (response.status >= 500 || response.status === 401 || response.status === 404 || !response.ok) {
    clearTimeout(timer);
    void response.body?.cancel().catch(() => {});
    if (response.status >= 500) return { kind: "unreachable" };
    if (response.status === 401) return { kind: "denied" };
    if (response.status === 404) return { kind: "gone" };
    const after = response.status === 429 ? Number(response.headers.get("retry-after") ?? NaN) : NaN;
    return { kind: "error", status: response.status, ...(after >= 0 ? { retryAfterMs: after * 1_000 } : {}) };
  }
  try {
    return { kind: "ok", data: (await response.json()) as T };
  } catch {
    return { kind: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

/** wo-4: session details in flight at once; a 429 is asked again for this long before it is an error. */
const DETAILS_AT_ONCE = 3;
const RETRY_429_MS = 10_000;
const BACKOFF_MS = [500, 1_000, 2_000, 4_000];

/**
 * wo-4: the app's reads (relayGet), kind to the relay's per-user limit when the app opens or reconnects: identical
 * reads in flight share one request and answer, session details (`sessions/<id>`) go at most 3 at a time, and a 429
 * is asked again after its Retry-After (at least a doubling backoff) until it has lasted 10 s, then it is the answer.
 */
export class RelayReader {
  private readonly inFlight = new Map<string, Promise<RelayRead<unknown>>>();
  private details = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly o: { fetch?: typeof globalThis.fetch; headers: () => Record<string, string>; now?: () => number; sleep?: (ms: number) => Promise<void> };

  constructor(options: RelayReader["o"]) {
    this.o = options;
  }

  read<T>(path: string): Promise<RelayRead<T>> {
    let read = this.inFlight.get(path);
    if (!read) {
      read = this.retrying(path).finally(() => this.inFlight.delete(path));
      this.inFlight.set(path, read);
    }
    return read as Promise<RelayRead<T>>;
  }

  private async retrying(path: string): Promise<RelayRead<unknown>> {
    const now = this.o.now ?? Date.now;
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const started = now();
    for (let attempt = 0; ; attempt++) {
      const read = await this.limited(path, () => relayGet(this.o.fetch ?? fetch, path, this.o.headers()));
      if (read.kind !== "error" || read.status !== 429) return read;
      const wait = Math.max(read.retryAfterMs ?? 0, BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]);
      if (now() - started + wait > RETRY_429_MS) return read;
      await sleep(wait);
    }
  }

  /** A session detail waits for one of the 3 places; anything else goes at once. */
  private async limited<R>(path: string, run: () => Promise<R>): Promise<R> {
    if (!/^sessions\/[^/]+$/.test(path)) return run();
    while (this.details >= DETAILS_AT_ONCE) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.details++;
    try {
      return await run();
    } finally {
      this.details--;
      this.waiting.shift()?.();
    }
  }
}

/** rv-51: `run` once at a time: a call while one runs gets that one (one stream attempt however often Retry is tapped). */
export function oneAtATime(run: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () => (running ??= run().finally(() => (running = undefined)));
}
