// TG-7: the Mini App relay (miniapp/relay): third-party initData verification, Pi's bearer, the API, limits and SSE.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { TELEGRAM_PUBLIC_KEY, TELEGRAM_PUBLIC_KEY_HEX, verifyInitData } from "../miniapp/relay/initdata.ts";
import { createRelay, EXPIRE_MS, ONLINE_MS } from "../miniapp/relay/server.ts";
import { FEED_MAX } from "../miniapp/shared/snapshot.ts";
import { BOT_ID, initData, publicKey, snapshot, T0, USER } from "./miniapp-fixtures.ts";

describe("initData (third-party Ed25519 validation)", () => {
  const check = (data: string | undefined, now = T0) => verifyInitData(data, { botId: BOT_ID, allowedUserId: USER, publicKey, now });

  it("pins Telegram's production key from the doc", () => {
    assert.equal(TELEGRAM_PUBLIC_KEY_HEX, "e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d");
    assert.equal(TELEGRAM_PUBLIC_KEY.asymmetricKeyType, "ed25519");
    // Our test key is not Telegram's: without the injected key, a test signature fails.
    assert.equal(verifyInitData(initData(), { botId: BOT_ID, allowedUserId: USER, now: T0 }), undefined);
  });

  it("accepts a valid one, signed over `<bot_id>:WebAppData` and the sorted fields", () => {
    assert.equal(check(initData()), USER);
    assert.equal(check(initData({ extra: { start_param: "x", chat_type: "sender" } })), USER);
  });

  it("refuses tampered data, another bot id, an expired or future auth_date, another user, a missing or bad signature", () => {
    const good = initData();
    assert.equal(check(good.replace("query_id=AAH", "query_id=AAX")), undefined, "tampered");
    assert.equal(check(initData({ botId: "999" })), undefined, "another bot");
    assert.equal(check(initData({ authDate: T0 / 1000 - 24 * 3600 - 1 })), undefined, "older than 24 h");
    assert.equal(check(initData({ authDate: T0 / 1000 - 24 * 3600 + 60 })), USER, "within 24 h");
    assert.equal(check(initData({ authDate: T0 / 1000 + 3600 })), undefined, "from the future");
    assert.equal(check(initData({ user: { id: 43, first_name: "Eve" } })), undefined, "wrong user");
    const params = new URLSearchParams(good);
    params.delete("signature");
    assert.equal(check(params.toString()), undefined, "missing signature");
    params.set("signature", "not+base64url");
    assert.equal(check(params.toString()), undefined, "bad signature");
    assert.equal(check(`${good}&user=${encodeURIComponent(JSON.stringify({ id: USER }))}`), undefined, "a repeated key");
    for (const junk of [undefined, "", "%%%", "x".repeat(9000)]) assert.equal(check(junk), undefined);
  });
});

describe("relay API", () => {
  const SECRET = "s3cr3t-relay-token";
  let relay: ReturnType<typeof createRelay>;
  let base: string;
  let clock: number;
  let logs: string[];
  let webDir: string;

  const pi = (method: string, id: string, body?: unknown, secret = SECRET) =>
    fetch(`${base}/api/v1/pi/sessions/${id}`, { method, headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
  const app = (path: string, data = initData({ authDate: Math.floor(clock / 1000) - 60 })) => fetch(`${base}/api/v1/app/${path}`, { headers: { "x-telegram-init-data": data } });

  beforeEach(async () => {
    clock = T0;
    logs = [];
    webDir = mkdtempSync(join(tmpdir(), "flock-web-"));
    writeFileSync(join(webDir, "index.html"), "<!doctype html><title>flock</title>");
    writeFileSync(join(webDir, "app.js"), "console.log(1)");
    writeFileSync(join(webDir, "app.css"), "body{}");
    relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => clock, log: (line) => void logs.push(line), webDir, sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await relay.close();
    rmSync(webDir, { recursive: true, force: true });
  });

  it("refuses bad configuration (no values in the message)", () => {
    assert.throws(() => createRelay({ secretSha256: "abc", botId: BOT_ID, allowedUserId: USER, log: () => {} }), /FLOCK_RELAY_SECRET_SHA256 must be 64 hex/);
    assert.throws(() => createRelay({ secretSha256: "a".repeat(64), botId: "bot", allowedUserId: USER, log: () => {} }), /FLOCK_BOT_ID/);
    assert.throws(() => createRelay({ secretSha256: "a".repeat(64), botId: BOT_ID, allowedUserId: NaN, log: () => {} }), /FLOCK_ALLOWED_USER_ID/);
  });

  it("Pi: a bad, missing or longer bearer is 401 with no detail; the compare hashes both sides first (constant time)", async () => {
    for (const secret of ["wrong", "", `${SECRET}x`, SECRET.slice(0, -1), "a".repeat(10_000)]) {
      const res = await pi("PUT", "lead-1", snapshot("lead-1"), secret);
      assert.equal(res.status, 401, secret.slice(0, 20));
      assert.equal(await res.text(), "");
    }
    const none = await fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "PUT", body: "{}" });
    assert.equal(none.status, 401);
    assert.equal((await fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "DELETE", headers: { authorization: "Basic x" } })).status, 401);
  });

  it("app: no, tampered, expired or another user's initData is 401 with no detail", async () => {
    for (const data of ["", initData().replace("AAH", "AAX"), initData({ authDate: T0 / 1000 - 90_000 }), initData({ user: { id: 7 } })]) {
      const res = await app("sessions", data);
      assert.equal(res.status, 401);
      assert.equal(await res.text(), "");
    }
    assert.equal((await fetch(`${base}/api/v1/app/sessions`)).status, 401);
  });

  it("PUT, GET list and one, DELETE; online for 90 s, dropped after 24 h", async () => {
    assert.equal((await pi("PUT", "lead-1", snapshot("lead-1"))).status, 204);
    assert.equal((await pi("PUT", "lead-2", snapshot("lead-2", { title: "two", children: [], needsYou: [] }))).status, 204);
    const list = await (await app("sessions")).json();
    assert.deepEqual(list.find((row: any) => row.sessionId === "lead-1"), {
      sessionId: "lead-1", title: "ABC-1 · api", updatedAt: T0, online: true, needsYou: 1, counts: { children: 1, working: 0, asking: 1, reported: 0, done: 0, failed: 0 }, unread: 1,
      // MA-7: when the relay last heard from it, how long ago, which relay.
      receivedAt: T0, ageMs: 0, relay: { version: "dev" },
    });
    assert.deepEqual(await (await app("sessions/lead-1")).json(), { receivedAt: T0, ageMs: 0, relay: { version: "dev" }, ...snapshot("lead-1") });
    assert.equal((await app("sessions/nope")).status, 404);
    clock += ONLINE_MS + 1;
    assert.equal((await (await app("sessions")).json())[0].online, false);
    assert.equal((await pi("DELETE", "lead-2")).status, 204);
    assert.equal((await pi("DELETE", "lead-2")).status, 204, "idempotent");
    assert.deepEqual((await (await app("sessions")).json()).map((row: any) => row.sessionId), ["lead-1"]);
    clock += EXPIRE_MS;
    relay.sweep();
    assert.deepEqual(await (await app("sessions")).json(), []);
  });

  it("refuses a snapshot over 256 KB (413), malformed JSON or shape (400), another session's id (400)", async () => {
    const big = snapshot("lead-1", { feed: [{ at: T0, kind: "note", text: "x".repeat(300 * 1024) }] });
    assert.equal((await pi("PUT", "lead-1", big)).status, 413);
    const feed = Array.from({ length: FEED_MAX + 1 }, (_, i) => ({ at: T0 + i, kind: "note", text: "n" }));
    for (const body of ["{not json", { ...snapshot("lead-1"), v: 2 }, snapshot("lead-2"), snapshot("lead-1", { feed })]) {
      clock += 1_000;
      assert.equal((await pi("PUT", "lead-1", body)).status, 400);
    }
    assert.equal((await pi("PUT", "..", snapshot(".."))).status, 404);
  });

  it("rate limits: Pi PUT 2/s per session; app GETs a token bucket per user (burst 30, 10/s), 429 with Retry-After", async () => {
    const puts = [];
    for (let i = 0; i < 3; i++) puts.push((await pi("PUT", "lead-1", snapshot("lead-1"))).status);
    assert.deepEqual(puts, [204, 204, 429]);
    assert.equal((await pi("PUT", "lead-2", snapshot("lead-2"))).status, 204, "per session");
    // wo-2: opening the app with many sessions is a burst: 30 at once go, the 31st waits.
    const gets = [];
    for (let i = 0; i < 31; i++) gets.push((await app("sessions")).status);
    assert.deepEqual(gets, [...Array(30).fill(200), 429]);
    const refused = await app("sessions/lead-1");
    assert.equal(refused.status, 429, "details and the list share the bucket");
    assert.equal(refused.headers.get("retry-after"), "1");
    // 10 a second come back: 100 ms is one more, a second is ten more (never past 30).
    clock += 100;
    assert.deepEqual([(await app("sessions")).status, (await app("sessions")).status], [200, 429]);
    clock += 1_000;
    const refilled = [];
    for (let i = 0; i < 11; i++) refilled.push((await app("sessions")).status);
    assert.deepEqual(refilled, [...Array(10).fill(200), 429]);
    clock += 60_000;
    const full = [];
    for (let i = 0; i < 31; i++) full.push((await app("sessions")).status);
    assert.deepEqual(full, [...Array(30).fill(200), 429], "a full bucket holds 30, not more");
    assert.equal((await pi("PUT", "lead-1", snapshot("lead-1"))).status, 204);
  });

  it("SSE: an event when a snapshot changes, a light one (keepalive) for the same body; offline and removed too", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/v1/app/events`, { headers: { "x-telegram-init-data": initData() }, signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /text\/event-stream/);
    const reader = res.body!.getReader();
    let text = "";
    const events = () => text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
    const read = async (count: number) => {
      while (events().length < count) text += new TextDecoder().decode((await reader.read()).value);
    };
    await pi("PUT", "lead-1", snapshot("lead-1"));
    await read(1);
    clock += 1_000;
    await pi("PUT", "lead-1", snapshot("lead-1"));
    clock += 1_000;
    await pi("PUT", "lead-1", snapshot("lead-1", { updatedAt: T0 + 2_000, unread: 0 }));
    await read(3);
    // MA-7: the keepalive only says the relay heard from Pi (the app fetches nothing for it).
    assert.deepEqual(events(), [{ sessionId: "lead-1", updatedAt: T0, receivedAt: T0 }, { sessionId: "lead-1", updatedAt: T0, receivedAt: T0 + 1_000, keepalive: true }, { sessionId: "lead-1", updatedAt: T0 + 2_000, receivedAt: T0 + 2_000 }]);
    clock += ONLINE_MS + 1;
    relay.sweep();
    await read(4);
    assert.deepEqual(events()[3], { sessionId: "lead-1", updatedAt: T0 + 2_000, online: false });
    await pi("DELETE", "lead-1");
    await read(5);
    assert.deepEqual(events()[4], { sessionId: "lead-1", updatedAt: T0 + 2_000, removed: true });
    controller.abort();
  });

  it("serves the web app with security headers; /healthz; logs method, path template and status only", async () => {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-security-policy")!, /script-src 'self' https:\/\/telegram\.org;/);
    assert.match(index.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.equal(index.headers.get("x-content-type-options"), "nosniff");
    assert.equal(index.headers.get("referrer-policy"), "no-referrer");
    assert.equal((await fetch(`${base}/app.js`)).headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal((await fetch(`${base}/app.js`, { headers: { "if-none-match": index.headers.get("etag")! } })).status, 200);
    const etag = (await fetch(`${base}/app.css`)).headers.get("etag")!;
    assert.equal((await fetch(`${base}/app.css`, { headers: { "if-none-match": etag } })).status, 304);
    assert.equal((await fetch(`${base}/../../etc/passwd`)).status, 404);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    await pi("PUT", "lead-1", snapshot("lead-1"));
    await app("sessions/lead-1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const joined = logs.join("\n");
    assert.match(joined, / PUT \/api\/v1\/pi\/sessions\/:sessionId 204 /);
    assert.match(joined, / GET \/api\/v1\/app\/sessions\/:sessionId 200 /);
    assert.match(joined, / GET \/healthz 200 /);
    for (const secret of [SECRET, "lead-1", "query_id", "Ship v1", "signature"]) assert.ok(!joined.includes(secret), secret);
  });
});
