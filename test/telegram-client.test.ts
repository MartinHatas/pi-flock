// TG-1: the Bot API client (pi-extension/telegram/client.ts) and the token sources (token.ts), against a local fake Bot API.
import "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { baseUrlProblem, createBotClient, redact, TelegramError } from "../pi-extension/telegram/client.ts";
import { forgetToken, getToken, loadToken, TOKEN_SERVICE } from "../pi-extension/telegram/token.ts";
import { FAKE_TOKEN, fakeBotApi, type FakeBotApi } from "./telegram-fake.ts";

/** Every way the token could leak out of an error: message, stack, cause, String(). */
const leaks = (error: unknown) => {
  const e = error as Error & { cause?: unknown };
  return [e.message, e.stack, String(e), String(e.cause ?? ""), JSON.stringify(e)].some((text) =>
    text?.includes(FAKE_TOKEN) || text?.includes(encodeURIComponent(FAKE_TOKEN)) || text?.includes(FAKE_TOKEN.split(":")[1]));
};
/** Run `fn`, expect it to throw, and return the error. */
const thrown = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (error) {
    return error as TelegramError;
  }
  assert.fail("expected a throw");
};

describe("Telegram Bot API client (TG-1)", () => {
  let api: FakeBotApi;
  before(async () => { api = await fakeBotApi(); });
  after(() => api.close());

  it("POSTs JSON to <baseUrl>/bot<token>/<method> and returns result", async () => {
    const client = createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN });
    const me = await client.call<{ username: string }>("getMe");
    assert.equal(me.username, "flock27_bot");
    await client.call("sendMessage", { chat_id: 42, text: "hi" });
    const sent = api.requests.at(-1)!;
    assert.equal(sent.token, FAKE_TOKEN);
    assert.equal(sent.method, "sendMessage");
    assert.deepEqual(sent.params, { chat_id: 42, text: "hi" });
    assert.match(sent.contentType ?? "", /application\/json/);
  });

  it("a trailing slash on the base URL is fine", async () => {
    const client = createBotClient({ baseUrl: `${api.baseUrl}/`, token: FAKE_TOKEN });
    assert.equal((await client.call<{ username: string }>("getMe")).username, "flock27_bot");
  });

  it("ok:false throws a TelegramError with the method, code and description", async () => {
    api.on("getChat", () => ({ ok: false, error_code: 400, description: "Bad Request: chat not found" }));
    const error = await thrown(() => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("getChat", { chat_id: 1 }));
    assert.ok(error instanceof TelegramError);
    assert.equal(error.code, 400);
    assert.equal(error.method, "getChat");
    assert.match(error.message, /getChat.*400.*Bad Request: chat not found/);
  });

  it("429 waits retry_after seconds and tries again", async () => {
    let calls = 0;
    api.on("sendChatAction", () => (++calls === 1 ? { ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } } : { ok: true, result: true }));
    const started = Date.now();
    assert.equal(await createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("sendChatAction", { chat_id: 1, action: "typing" }), true);
    assert.equal(calls, 2);
    assert.ok(Date.now() - started >= 900, "waited retry_after");
  });

  it("429 past the retries throws with code 429 and retryAfter", async () => {
    let calls = 0;
    api.on("editMessageText", () => (calls++, { ok: false, error_code: 429, description: "Too Many Requests: retry after 0", parameters: { retry_after: 0 } }));
    const error = await thrown(() => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN, retries: 2 }).call("editMessageText", {}));
    assert.equal(error.code, 429);
    assert.equal(error.retryAfter, 0);
    assert.equal(calls, 2, "rv-68: first try + one retry at most, whatever `retries` says");
  });

  it("times out a request that never answers", async () => {
    api.on("getFile", () => "hang");
    const error = await thrown(() => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN, timeoutMs: 150 }).call("getFile", {}));
    assert.match(error.message, /getFile.*timed out after 150 ms/);
    assert.ok(!leaks(error));
  });

  it("a per-call timeout overrides the default (long polls)", async () => {
    api.on("getChatMember", () => "hang");
    const error = await thrown(() => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN, timeoutMs: 60_000 }).call("getChatMember", {}, { timeoutMs: 100 }));
    assert.match(error.message, /timed out after 100 ms/);
  });

  it("a non-JSON reply (proxy error page) throws with the HTTP status", async () => {
    api.on("getMyName", () => ({ status: 502, text: `<html>502 Bad Gateway /bot${FAKE_TOKEN}/getMyName</html>` }));
    const error = await thrown(() => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("getMyName"));
    assert.match(error.message, /getMyName.*HTTP 502/);
    assert.ok(!leaks(error));
  });
});

describe("transport (rv-25)", () => {
  it("baseUrlProblem: https anywhere, http only on loopback", () => {
    for (const ok of ["https://api.telegram.org", "https://tg.hat.monster/", "http://localhost:8080", "http://127.0.0.1:9", "http://[::1]:9"]) assert.equal(baseUrlProblem(ok), undefined, ok);
    for (const bad of ["http://tg.hat.monster", "http://10.0.0.1", "http://localhost.evil.com", "ftp://x", "tg.hat.monster", "http://exa mple"]) assert.match(baseUrlProblem(bad) ?? "", /https/, bad);
  });

  it("the client refuses a remote http base before any request: the token would cross in cleartext", async () => {
    let fetched = false;
    const client = createBotClient({ baseUrl: "http://tg.hat.monster", token: FAKE_TOKEN, fetch: async () => { fetched = true; return new Response("{}"); } });
    const error = await thrown(() => client.call("getMe"));
    assert.match(error.message, /getMe.*https/);
    assert.equal(fetched, false);
    assert.ok(!leaks(error));
  });

  it("refuses redirects: the target is never asked", async () => {
    const api = await fakeBotApi();
    try {
      api.on("moved", () => ({ status: 302, text: "", headers: { location: `${api.baseUrl}/bot${FAKE_TOKEN}/getMe` } }));
      const error = await thrown(() => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("moved"));
      assert.match(error.message, /moved.*redirect/i);
      assert.ok(!leaks(error), error.message);
      assert.deepEqual(api.requests.map((req) => req.method), ["moved"]);
    } finally {
      await api.close();
    }
  });

  it("refuses token-bearing calls while NODE_DEBUG logs fetch/undici requests (raw URL, token in it)", async () => {
    const saved = process.env.NODE_DEBUG;
    let fetched = false;
    const client = createBotClient({ baseUrl: "https://api.example", token: FAKE_TOKEN, fetch: async () => { fetched = true; return new Response('{"ok":true,"result":1}'); } });
    try {
      for (const debug of ["undici", "fetch", "net,UNDICI", "*", "und*"]) {
        process.env.NODE_DEBUG = debug;
        const error = await thrown(() => client.call("getMe"));
        assert.match(error.message, /NODE_DEBUG/, debug);
        assert.equal(fetched, false, debug);
      }
      process.env.NODE_DEBUG = "net,http";
      assert.equal(await client.call("getMe"), 1);
    } finally {
      if (saved === undefined) delete process.env.NODE_DEBUG;
      else process.env.NODE_DEBUG = saved;
    }
  });

  it("an abort stops a 429 wait", async () => {
    const api = await fakeBotApi();
    try {
      // TG-8: only a short retry_after (≤ 5 s) is waited out in the call; that wait is what an abort stops.
      api.on("slow", () => ({ ok: false, error_code: 429, description: "Too Many Requests: retry after 5", parameters: { retry_after: 5 } }));
      const abort = new AbortController();
      const started = Date.now();
      setTimeout(() => abort.abort(), 100);
      const error = await thrown(() => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("slow", {}, { signal: abort.signal }));
      assert.match(error.message, /aborted/);
      assert.ok(Date.now() - started < 4_000);
    } finally {
      await api.close();
    }
  });
});

describe("token redaction (TG-1)", () => {
  it("redact() hides the token, its URL-encoded form and any bot<id>:<secret> path", () => {
    assert.equal(redact(`GET https://x/bot${FAKE_TOKEN}/getMe`, FAKE_TOKEN), "GET https://x/bot<token>/getMe");
    assert.equal(redact(`x ${encodeURIComponent(FAKE_TOKEN)} y`, FAKE_TOKEN), "x <token> y");
    assert.equal(redact("https://x/bot999:ZZZ-other_secret/getMe"), "https://x/bot<token>/getMe");
    assert.equal(redact("nothing to hide", FAKE_TOKEN), "nothing to hide");
  });

  it("no thrown message carries the token: network errors, bad URLs, refused connections, ok:false echoes", async () => {
    const api = await fakeBotApi();
    try {
      api.on("echo", () => ({ ok: false, error_code: 401, description: `Unauthorized: ${FAKE_TOKEN}` }));
      const echo = await thrown(() => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("echo"));
      assert.equal(echo.code, 401);
      assert.ok(!leaks(echo), echo.message);
    } finally {
      await api.close();
    }
    // Nothing listens on port 9: fetch fails with the URL somewhere in its error chain.
    const refused = await thrown(() => createBotClient({ baseUrl: "http://127.0.0.1:9", token: FAKE_TOKEN }).call("getMe"));
    assert.match(refused.message, /getMe/);
    assert.ok(!leaks(refused), refused.message);
    // An unparsable URL: fetch's own message quotes the whole URL, token included.
    const badUrl = await thrown(() => createBotClient({ baseUrl: "http://exa mple.invalid", token: FAKE_TOKEN }).call("getMe"));
    assert.ok(!leaks(badUrl), badUrl.message);
    // A fetch that throws the URL back (as undici does on some failures).
    const echoing = createBotClient({ baseUrl: "https://api.example", token: FAKE_TOKEN, fetch: async (url) => { throw new TypeError(`fetch failed: ${url}`, { cause: new Error(`connect ECONNRESET ${url}`) }); } });
    const fetchError = await thrown(() => echoing.call("getMe"));
    assert.match(fetchError.message, /bot<token>\/getMe/);
    assert.match(fetchError.message, /ECONNRESET/);
    assert.ok(!leaks(fetchError), fetchError.message);
  });
});

describe("token sources (TG-1)", () => {
  const exec = (stdout: string | Error) => {
    const calls: Array<{ file: string; args: string[] }> = [];
    return { calls, run: async (file: string, args: string[]) => { calls.push({ file, args }); if (stdout instanceof Error) throw stdout; return stdout; } };
  };

  it("Keychain first: security find-generic-password -s pi-flock-telegram -w, no shell", async () => {
    const keychain = exec(`${FAKE_TOKEN}\n`);
    assert.deepEqual(await loadToken({ exec: keychain.run, env: { PI_FLOCK_TELEGRAM_TOKEN: "env-token" } }), { source: "keychain", token: FAKE_TOKEN });
    assert.equal(TOKEN_SERVICE, "pi-flock-telegram");
    assert.deepEqual(keychain.calls, [{ file: "security", args: ["find-generic-password", "-s", "pi-flock-telegram", "-w"] }]);
  });

  it("then PI_FLOCK_TELEGRAM_TOKEN when Keychain has none or fails", async () => {
    assert.deepEqual(await loadToken({ exec: exec(new Error("could not be found")).run, env: { PI_FLOCK_TELEGRAM_TOKEN: ` ${FAKE_TOKEN} ` } }), { source: "env", token: FAKE_TOKEN });
    assert.deepEqual(await loadToken({ exec: exec("\n").run, env: { PI_FLOCK_TELEGRAM_TOKEN: FAKE_TOKEN } }), { source: "env", token: FAKE_TOKEN });
  });

  it("none: says how to store it", async () => {
    const none = await loadToken({ exec: exec(new Error("not found")).run, env: {} });
    assert.equal(none.source, "none");
    assert.equal(none.token, undefined);
    assert.match(none.help!, /security add-generic-password -a "\$USER" -s pi-flock-telegram -U -w/);
    assert.match(none.help!, /PI_FLOCK_TELEGRAM_TOKEN/);
  });

  it("getToken caches a found token in memory; none is asked again", async () => {
    forgetToken();
    const missing = exec(new Error("not found"));
    assert.equal((await getToken({ exec: missing.run, env: {} })).source, "none");
    assert.equal((await getToken({ exec: missing.run, env: {} })).source, "none");
    assert.equal(missing.calls.length, 2);
    const keychain = exec(FAKE_TOKEN);
    assert.equal((await getToken({ exec: keychain.run, env: {} })).source, "keychain");
    assert.equal((await getToken({ exec: keychain.run, env: {} })).token, FAKE_TOKEN);
    assert.equal(keychain.calls.length, 1);
    forgetToken();
  });
});
