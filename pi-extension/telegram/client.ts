/**
 * TG-1: the Telegram Bot API client. `call(method, params)` POSTs JSON to `<baseUrl>/bot<token>/<method>` and returns
 * `result`. The URL holds the token, so every error it throws goes through `redact` first, and keeps no `cause`.
 */

export const DEFAULT_BASE_URL = "https://api.telegram.org";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIES = 3;
/** Never wait longer than this on one 429, whatever retry_after says. */
const MAX_RETRY_AFTER_S = 60;

/** A failed call: `code` is Telegram's error_code (or the HTTP status), `retryAfter` its 429 wait in seconds. */
export class TelegramError extends Error {
  readonly method: string;
  readonly code?: number;
  readonly retryAfter?: number;
  constructor(method: string, message: string, token?: string, code?: number, retryAfter?: number) {
    super(redact(message, token));
    this.name = "TelegramError";
    this.method = method;
    if (code !== undefined) this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

/** `text` with the token, its URL-encoded form and any `bot<id>:<secret>` path segment replaced by `<token>`. */
export function redact(text: string, token?: string): string {
  let out = text;
  if (token) for (const form of new Set([token, encodeURIComponent(token)])) out = out.split(form).join("<token>");
  return out.replace(/bot\d+(:|%3A)[\w-]+/gi, "bot<token>");
}

export type BotClient = {
  call<T = unknown>(method: string, params?: object, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
};

type BotReply = { ok: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number } };

/** The whole error chain's messages, so a network error says why (`ECONNREFUSED`), not only `fetch failed`. */
const chain = (error: unknown): string => {
  const parts: string[] = [];
  for (let e = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) parts.push(e instanceof Error ? e.message : String(e));
  return parts.join(": ");
};

export function createBotClient(options: {
  baseUrl?: string;
  token: string;
  timeoutMs?: number;
  /** 429 retries after the first try. */
  retries?: number;
  fetch?: typeof globalThis.fetch;
}): BotClient {
  const { token, timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES, fetch = globalThis.fetch } = options;
  const base = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fail = (method: string, message: string, code?: number, retryAfter?: number) => new TelegramError(method, `Telegram ${method}: ${message}`, token, code, retryAfter);

  async function once(method: string, params: object, ms: number, signal?: AbortSignal): Promise<{ reply: BotReply; status: number }> {
    const timeout = AbortSignal.timeout(ms);
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${base}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      text = await response.text();
    } catch (error) {
      if (timeout.aborted) throw fail(method, `timed out after ${ms} ms`);
      if (signal?.aborted) throw fail(method, "aborted");
      throw fail(method, `request failed: ${chain(error)}`);
    }
    try {
      return { reply: JSON.parse(text) as BotReply, status: response.status };
    } catch {
      throw fail(method, `HTTP ${response.status}, not a Bot API reply`, response.status);
    }
  }

  return {
    async call<T>(method: string, params: object = {}, callOptions: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const { reply, status } = await once(method, params, callOptions.timeoutMs ?? timeoutMs, callOptions.signal);
        if (reply.ok) return reply.result as T;
        const code = reply.error_code ?? status;
        const retryAfter = reply.parameters?.retry_after;
        if (code === 429 && attempt < retries) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(retryAfter ?? 1, MAX_RETRY_AFTER_S) * 1000));
          continue;
        }
        throw fail(method, `${code} ${reply.description ?? "failed"}`, code, retryAfter);
      }
    },
  };
}
