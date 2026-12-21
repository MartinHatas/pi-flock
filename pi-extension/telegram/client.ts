import { clock, noteFlood, POLL_METHOD, readFlood } from "./flood.ts";
import { claimDispatch, isPacedMethod, MAX_PACE_WAIT_MS, pacing, reserveSlot, takeTurn, type PaceOptions } from "./pace.ts";

/**
 * TG-1: the Telegram Bot API client. `call(method, params)` POSTs JSON to `<baseUrl>/bot<token>/<method>` and returns
 * `result`. The URL holds the token, so every error it throws goes through `redact` first, and keeps no `cause`.
 * TG-8: with `dir`, it honours the shared flood gate (flood.ts): no call before its `until`, getUpdates aside.
 * TG-9: with `dir`, every call that posts to the chat waits for its slot in the chat-wide pacer (pace.ts) first.
 */

export const DEFAULT_BASE_URL = "https://api.telegram.org";
const DEFAULT_TIMEOUT_MS = 15_000;
/** rv-68: a short 429 is waited out and tried again once at most; never a loop. */
const DEFAULT_RETRIES = 1;
/** TG-8: a 429 is waited out inside the call only up to this; a longer one fails the call and the flood gate holds. */
export const MAX_RETRY_AFTER_S = 5;

/** Hosts that may be reached over plain http: the token never leaves the machine. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why `baseUrl` can't carry the token: it must be https, or http on loopback (local tests, a local proxy). */
export function baseUrlProblem(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    if (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname))) return undefined;
  } catch {}
  return "must be an https URL (http only for localhost)";
}

/** NODE_DEBUG sections (wildcards too) that make Node print fetch's request URLs, token included, before any redaction. */
export function debugLogsRequests(nodeDebug = process.env.NODE_DEBUG ?? ""): boolean {
  return nodeDebug.split(",").map((section) => section.trim()).filter(Boolean).some((section) => {
    const glob = section.replace(/[.+?^$|()[\]{}\\]/g, "\\$&").replace(/\*/g, ".*");
    const pattern = new RegExp(`^${glob}$`, "i");
    return pattern.test("undici") || pattern.test("fetch");
  });
}

/**
 * A failed call: `code` is Telegram's error_code (or the HTTP status), `retryAfter` its 429 wait in seconds. TG-8
 * `floodUntil`: the flood gate's end, on a 429 that set it and on a call refused before it went. TG-9 `paced`: not sent
 * for the chat's pacing (pace.ts `isPaced`).
 */
export class TelegramError extends Error {
  readonly method: string;
  readonly code?: number;
  readonly retryAfter?: number;
  readonly floodUntil?: number;
  readonly paced?: boolean;
  constructor(method: string, message: string, token?: string, code?: number, retryAfter?: number, floodUntil?: number, paced?: boolean) {
    super(redact(message, token));
    this.name = "TelegramError";
    this.method = method;
    if (code !== undefined) this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
    if (floodUntil !== undefined) this.floodUntil = floodUntil;
    if (paced) this.paced = true;
  }
}

/** `text` with the token, its URL-encoded form and any `bot<id>:<secret>` path segment replaced by `<token>`. */
export function redact(text: string, token?: string): string {
  let out = text;
  if (token) for (const form of new Set([token, encodeURIComponent(token)])) out = out.split(form).join("<token>");
  return out.replace(/bot\d+(:|%3A)[\w-]+/gi, "bot<token>");
}

/** TG-4: a file to upload (sendDocument): multipart form data instead of JSON. */
export type BotFile = { field: string; name: string; content: string };
/**
 * `retries`: 429 retries for this call (rv-38: a quit's restore takes none). TG-9 `pace`: how it waits for its chat
 * slot (pace.ts); its `signal` cancels the call until it is sent (aborted before, it reserves nothing), never a request
 * already on its way; `started` is told right before the request goes. rv-72 `guard`: this call's own check, run with
 * the client's before every reservation and right before the request; it throws to stop the call. rv-72 `deadline`:
 * one end (epoch ms) for the slot wait, the request and any 429 retry together (a quit's window).
 */
export type CallOptions = {
  timeoutMs?: number; signal?: AbortSignal; file?: BotFile; retries?: number; guard?: () => void; deadline?: number;
  pace?: PaceOptions & { signal?: AbortSignal; started?: () => void };
};
export type BotClient = {
  call<T = unknown>(method: string, params?: object, options?: CallOptions): Promise<T>;
};

/** Params as form fields (objects as JSON, as the Bot API reads them) plus the file. */
function formBody(params: object, file: BotFile): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  form.append(file.field, new Blob([file.content], { type: "text/markdown" }), file.name);
  return form;
}

type BotReply = { ok: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number } };

/** The whole error chain's messages, so a network error says why (`ECONNREFUSED`), not only `fetch failed`. */
const chain = (error: unknown): string => {
  const parts: string[] = [];
  for (let e = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) parts.push(e instanceof Error ? e.message : String(e));
  return parts.join(": ");
};

/** `promise`, or `signal`'s reason as soon as it aborts. */
const untilAborted = <T>(promise: Promise<T>, signal?: AbortSignal) => !signal ? promise : new Promise<T>((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason);
  const stop = () => reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  void promise.then((value) => {
    signal.removeEventListener("abort", stop);
    resolve(value);
  });
});

/** Sleeps `ms`; rejects at once when `signal` aborts. */
const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", stop);
    resolve();
  }, ms);
  const stop = () => {
    clearTimeout(timer);
    reject(signal!.reason);
  };
  signal?.addEventListener("abort", stop, { once: true });
});

export function createBotClient(options: {
  baseUrl?: string;
  token: string;
  timeoutMs?: number;
  /** 429 retries after the first try: 0 or 1 (rv-68: more are taken as 1). */
  retries?: number;
  fetch?: typeof globalThis.fetch;
  /** rv-33: runs before every attempt (a 429 retry too) and throws to stop the call: a topic's pairing check. */
  guard?: () => void;
  /** TG-8: the Telegram state dir whose `flood.json` gates every call (all processes share it); none: no gate (tests). */
  dir?: string;
}): BotClient {
  const { token, timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES, fetch = globalThis.fetch, guard, dir } = options;
  const base = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fail = (method: string, message: string, code?: number, retryAfter?: number, floodUntil?: number, paced?: boolean) => new TelegramError(method, `Telegram ${method}: ${message}`, token, code, retryAfter, floodUntil, paced);
  /**
   * TG-8: read fresh before every attempt: another process may have set the gate meanwhile. Telegram kept answering
   * getUpdates through both bans (telegram.log: not one getUpdates 429), so the poll waits only for its own 429 (`poll`).
   */
  const gate = (method: string) => {
    const flood = dir ? readFlood(dir) : undefined;
    const end = method === POLL_METHOD ? flood?.poll : flood?.until;
    if (end) throw fail(method, `flood-wait until ${clock(end)}`, 429, Math.ceil((end - Date.now()) / 1000), end);
  };
  /** The checks before a reservation and right before the request: pairing, flood gate, the call's guard, cancels. */
  const check = (method: string, callOptions: CallOptions) => {
    guard?.();
    gate(method);
    callOptions.guard?.();
    if (callOptions.signal?.aborted) throw fail(method, "aborted");
    if (callOptions.pace?.signal?.aborted) throw fail(method, "aborted while waiting for its chat send slot", undefined, undefined, undefined, true);
  };
  /**
   * TG-9: waits for this call's chat slot, then (rv-72) claims the dispatch, so overdue slots that wake together still go
   * a gap apart. A yield, a slot past the bound (a coalescing send: past its slot's gap), or a wait aborted by
   * `pace.signal` fail it as paced (counted like a flood drop); `signal` aborts it as any call. Never blocks the event loop.
   */
  const pace = async (method: string, callOptions: CallOptions) => {
    if (!dir || !isPacedMethod(method)) return;
    const options = callOptions.pace ?? {};
    const signals = [callOptions.signal, options.signal].filter((signal): signal is AbortSignal => !!signal);
    const abort = signals.length ? AbortSignal.any(signals) : undefined;
    const aborted = () => (callOptions.signal?.aborted ? fail(method, "aborted") : fail(method, "aborted while waiting for its chat send slot", undefined, undefined, undefined, true));
    const asked = Date.now();
    const maxWaitMs = Math.max(0, Math.min(options.maxWaitMs ?? MAX_PACE_WAIT_MS, (callOptions.deadline ?? Infinity) - asked));
    const late = () => fail(method, options.coalesce ? "yields to the messages queued ahead (chat pacing)" : `no chat send slot within ${Math.round(maxWaitMs / 1000)} s`, undefined, undefined, undefined, true);
    const slot = await reserveSlot(dir, { ...options, maxWaitMs }, abort).catch(() => {
      throw aborted();
    });
    if (!slot) return;
    if ("refused" in slot) throw late();
    const deadline = Math.min(options.coalesce ? slot.at + pacing.gapMs : asked + maxWaitMs, callOptions.deadline ?? Infinity);
    const turn = takeTurn(dir, slot.at);
    try {
      for (let ms = slot.at - Date.now(); ; ) {
        if (ms > 0) await wait(ms, abort).catch(() => {
          throw aborted();
        });
        // rv-72: this process's earlier slots claim first (FIFO); each of them is bounded, so this wait is too.
        await untilAborted(turn.ahead(), abort).catch(() => {
          throw aborted();
        });
        if (!options.coalesce && Date.now() > deadline) throw late();
        const more = await claimDispatch(dir, abort).catch(() => {
          throw aborted();
        });
        if (!more) return;
        // A coalescing send that finds the chat running late yields: a message whose slot came first may still be waiting.
        if (options.coalesce || Date.now() + more > deadline) throw late();
        ms = more;
      }
    } finally {
      turn.leave();
    }
  };
  /** The gate's new end after this 429; undefined without a dir or retry_after, or when flood.json can't be written. */
  const flooded = (method: string, retryAfter: number | undefined) => {
    if (!dir || retryAfter === undefined) return undefined;
    try {
      return noteFlood(dir, method, retryAfter).gate.until;
    } catch {
      return undefined;
    }
  };

  async function once(method: string, params: object, ms: number, signal?: AbortSignal, file?: BotFile): Promise<{ reply: BotReply; status: number }> {
    const problem = baseUrlProblem(base);
    if (problem) throw fail(method, `base URL ${problem}: the token is part of every request path`);
    if (debugLogsRequests()) throw fail(method, "refused while NODE_DEBUG logs undici/fetch requests: they print the request URL, which holds the bot token. Unset NODE_DEBUG (or drop undici/fetch from it) and restart pi");
    const timeout = AbortSignal.timeout(ms);
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${base}/bot${token}/${method}`, {
        method: "POST",
        ...(file ? { body: formBody(params, file) } : { headers: { "content-type": "application/json" }, body: JSON.stringify(params) }),
        // Bot API calls never redirect; following one could take the token elsewhere, or to plain http.
        redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      text = await response.text();
    } catch (error) {
      if (timeout.aborted) throw fail(method, `timed out after ${ms} ms`);
      if (signal?.aborted) throw fail(method, "aborted");
      if (/redirect/i.test(chain(error))) throw fail(method, "refused a redirect: Bot API calls never redirect");
      throw fail(method, `request failed: ${chain(error)}`);
    }
    try {
      return { reply: JSON.parse(text) as BotReply, status: response.status };
    } catch {
      // TG-3b: a filter or a wrong host answers with a page of its own: say which host, and where it is set. TG-5: a 5xx
      // is the proxy or Telegram failing, not a wrong setting; the hint is for api.telegram.org (unproxied) or a filter's 403.
      const host = new URL(base).host;
      const status = response.status;
      if (status >= 500) throw fail(method, `${host} answered HTTP ${status}: the proxy or Telegram failed (details in telegram.log)`, status);
      const hint = host === "api.telegram.org" || (status === 403 && /<html|<!doctype/i.test(text));
      throw fail(method, `${host} answered HTTP ${status} (not a Bot API reply)${hint ? ": is flock.telegram.baseUrl set to your proxy? (config.json)" : ""}`, status);
    }
  }

  return {
    async call<T>(method: string, params: object = {}, callOptions: CallOptions = {}): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        check(method, callOptions);
        await pace(method, callOptions);
        // Read again after the wait: the pairing, the gate or the caller may have changed; a slot inside a new gate is let go.
        check(method, callOptions);
        callOptions.pace?.started?.();
        const left = callOptions.deadline === undefined ? Infinity : Math.max(1, callOptions.deadline - Date.now());
        const { reply, status } = await once(method, params, Math.min(callOptions.timeoutMs ?? timeoutMs, left), callOptions.signal, callOptions.file);
        if (reply.ok) return reply.result as T;
        const code = reply.error_code ?? status;
        const retryAfter = reply.parameters?.retry_after;
        const floodUntil = code === 429 ? flooded(method, retryAfter) : undefined;
        // TG-8: only a short wait is waited out here (it ends the gate it set); a long one fails now, never in a loop.
        const retryEnd = Date.now() + (retryAfter ?? 1) * 1000;
        if (code === 429 && attempt < Math.min(callOptions.retries ?? retries, 1) && (retryAfter ?? 1) <= MAX_RETRY_AFTER_S && retryEnd < (callOptions.deadline ?? Infinity)) {
          await wait((retryAfter ?? 1) * 1000, callOptions.signal).catch(() => {
            throw fail(method, "aborted");
          });
          continue;
        }
        throw fail(method, `${code} ${reply.description ?? "failed"}`, code, retryAfter, floodUntil);
      }
    },
  };
}
