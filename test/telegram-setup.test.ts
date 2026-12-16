// MA-18: setup in one place. `/fl telegram setup` checks each step live (token, base URL, bot settings, pairing,
// poller, Mini App URL, relay secret, relay auth, publishing, other leads), says ✓ / ✗ / – and the exact fix, offers
// the few writes it may do (setMySettings, pair, relay-secret, on) only behind a confirm, never shows the token, and
// `--json` is the same result for machines. The app's Health maps each failing check to "Fix this".
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay } from "../miniapp/relay/server.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { POLLER_PROTO, PACKAGE_VERSION } from "../pi-extension/telegram/poller.ts";
import { checkSetup, setupJson, setupTable, SETUP_STEPS, type SetupDeps, type SetupStep } from "../pi-extension/telegram/setup.ts";
import { runTelegram, stopTelegram } from "../pi-extension/telegram/command.ts";
import { fixFor, healthView } from "../miniapp/web/model.ts";
import { BOT_ID, initData, publicKey, USER } from "./miniapp-fixtures.ts";
import { fakeBotApi, FAKE_TOKEN, type FakeBotApi } from "./telegram-fake.ts";

const RELAY_SECRET = ["relay", "secret", "for", "the", "setup", "check"].join("-");
const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
const step = (steps: SetupStep[], id: string) => steps.find((item) => item.id === id)!;

describe("MA-18: /fl telegram setup", () => {
  let api: FakeBotApi;
  let dir: string;
  let relay: ReturnType<typeof createRelay>;
  let relayUrl: string;
  let config: string;
  beforeEach(async () => {
    api = await fakeBotApi();
    api.on("getMe", () => ({ ok: true, result: { id: 777, is_bot: true, first_name: "flock", username: "flock27_bot", has_topics_enabled: true, can_join_groups: false } }));
    dir = join(mkdtempSync(join(tmpdir(), "ma18-")), "telegram");
    mkdirSync(dir, { recursive: true });
    config = join(dir, "..", "config.json");
    writeFileSync(config, "{}");
    relay = createRelay({ secretSha256: createHash("sha256").update(RELAY_SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, log: () => {}, sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    relayUrl = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await stopTelegram("reload");
    await api.close();
    await relay.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  const deps = (over: Partial<SetupDeps> = {}): SetupDeps => ({
    baseUrl: api.baseUrl, dir, sessionId: "lead-1", configPath: config, configFound: true, token: keychain, lead: true,
    miniAppUrl: relayUrl, relaySecret: async () => RELAY_SECRET, publishing: () => "on", pidAlive: () => true, ...over,
  });
  const allGood = () => savePairing(dir, { userId: USER, chatId: USER, pairedAt: "2026-12-12T00:00:00.000Z" });

  it("everything set: ten steps, all ✓; nothing written; the throwaway session is gone after the auth check", async () => {
    allGood();
    const steps = await checkSetup(deps());
    assert.deepEqual(steps.map((item) => item.id), SETUP_STEPS.map((item) => item.id));
    assert.deepEqual(steps.map((item) => [item.id, item.state]).filter(([, state]) => state !== "ok"), [["poller", "warn"]], "no poller runs in this test (said, not a failure)");
    assert.equal(step(steps, "token").detail, "keychain");
    assert.match(step(steps, "baseUrl").detail, /@flock27_bot via 127\.0\.0\.1/);
    assert.match(step(steps, "relayAuth").detail, /PUT 204, DELETE 204/);
    assert.deepEqual(api.requests.map((req) => req.method), ["getMe"], "read-only: getMe only");
    const list = await (await fetch(`${relayUrl}/api/v1/app/sessions`, { headers: { "x-telegram-init-data": initData({ authDate: Math.floor(Date.now() / 1000) - 60 }) } })).json();
    assert.deepEqual(list, [], "the throwaway snapshot was deleted");
  });

  it("✗ paths, each with its fix: no token, an HTML 403, bot settings, no pairing, an old poller, no Mini App URL (missing config.json), the relay down, no relay secret, a wrong hash, publishing off, an old lead", async () => {
    const html = await htmlServer(403, "<html>Blocked by Cato</html>");
    try {
      const none = await checkSetup(deps({ token: async () => ({ source: "none", help: "No token" }) }));
      assert.equal(step(none, "token").state, "fail");
      assert.match(step(none, "token").fix!, /security add-generic-password -a "\$USER" -s pi-flock-telegram -U -w/);
      assert.deepEqual(["baseUrl", "botSettings"].map((id) => step(none, id).state), ["skip", "skip"]);

      const blocked = await checkSetup(deps({ baseUrl: html.url }));
      assert.equal(step(blocked, "baseUrl").state, "fail");
      assert.match(step(blocked, "baseUrl").detail, /127\.0\.0\.1:\d+ answered HTTP 403/);
      assert.match(step(blocked, "baseUrl").fix!, /proxy/);
      assert.match(step(blocked, "baseUrl").fix!, /flock\.telegram\.baseUrl/);

      api.on("getMe", () => ({ ok: true, result: { id: 777, is_bot: true, first_name: "flock", username: "flock27_bot", has_topics_enabled: false, can_join_groups: true } }));
      const unset = await checkSetup(deps());
      assert.equal(step(unset, "botSettings").state, "fail");
      assert.match(step(unset, "botSettings").detail, /topics off · can join groups/);
      assert.equal(step(unset, "botSettings").offer, "setMySettings");

      assert.equal(step(unset, "pairing").state, "fail");
      assert.equal(step(unset, "pairing").offer, "pair");
      assert.match(step(unset, "pairing").fix!, /\/fl telegram pair/);

      allGood();
      writeFileSync(join(dir, "poller.lock"), JSON.stringify({ pid: process.pid, sessionId: "old-lead", heartbeatAt: Date.now(), proto: POLLER_PROTO - 1, version: "0.9.0" }));
      mkdirSync(join(dir, "topics"), { recursive: true });
      writeFileSync(join(dir, "topics", "77.json"), JSON.stringify({ sessionId: "old-lead", cwd: "/work/odds", title: "ODDS", state: "open", chatId: USER, publishing: true, pid: 4242 }));
      const old = await checkSetup(deps());
      assert.equal(step(old, "poller").state, "fail");
      assert.match(step(old, "poller").detail, new RegExp(`old-lead.*proto ${POLLER_PROTO - 1} · v0\\.9\\.0`));
      assert.match(step(old, "poller").fix!, /\/reload the lead in \/work\/odds/);
      assert.equal(step(old, "otherLeads").state, "warn");
      assert.match(step(old, "otherLeads").detail, /\/work\/odds \(old-lead, pid 4242\): an older pi-flock/);

      const noApp = await checkSetup(deps({ miniAppUrl: undefined, configFound: false }));
      assert.equal(step(noApp, "miniAppUrl").state, "fail");
      assert.match(step(noApp, "miniAppUrl").fix!, new RegExp(`${config.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} is missing`));
      assert.deepEqual(["relaySecret", "relayAuth"].map((id) => step(noApp, id).state), ["skip", "skip"]);

      const down = await checkSetup(deps({ miniAppUrl: "http://127.0.0.1:9" }));
      assert.equal(step(down, "miniAppUrl").state, "fail");
      assert.match(step(down, "miniAppUrl").fix!, /\/healthz/);

      const noSecret = await checkSetup(deps({ relaySecret: async () => undefined }));
      assert.equal(step(noSecret, "relaySecret").state, "fail");
      assert.equal(step(noSecret, "relaySecret").offer, "relaySecret");
      assert.equal(step(noSecret, "relayAuth").state, "skip");

      const wrong = await checkSetup(deps({ relaySecret: async () => "another-secret-for-the-check" }));
      assert.equal(step(wrong, "relayAuth").state, "fail");
      assert.match(step(wrong, "relayAuth").detail, /401/);
      assert.match(step(wrong, "relayAuth").fix!, new RegExp(`FLOCK_RELAY_SECRET_SHA256=${createHash("sha256").update("another-secret-for-the-check").digest("hex")}`));

      const off = await checkSetup(deps({ publishing: () => "off" }));
      assert.equal(step(off, "publishing").state, "fail");
      assert.equal(step(off, "publishing").offer, "on");
      const child = await checkSetup(deps({ lead: false }));
      assert.equal(step(child, "publishing").state, "skip");
    } finally {
      await html.close();
    }
  });

  it("the token and the relay secret never show; --json is the same result", async () => {
    const leaky = await htmlServer(403, `<html>${FAKE_TOKEN} ${RELAY_SECRET}</html>`);
    try {
      const steps = await checkSetup(deps({ baseUrl: leaky.url, relaySecret: async () => RELAY_SECRET }));
      const text = setupTable(steps);
      const json = setupJson(steps);
      for (const out of [text, JSON.stringify(json)]) {
        assert.ok(!out.includes(FAKE_TOKEN), "no token");
        assert.ok(!out.includes(RELAY_SECRET), "no relay secret");
      }
      assert.equal(json.v, 1);
      assert.equal(json.steps.length, 10);
      assert.deepEqual(Object.keys(json.steps[0]).sort(), ["detail", "id", "n", "state", "title"].sort());
      assert.deepEqual(Object.keys(json.summary).sort(), ["fail", "ok", "skip", "warn"]);
      assert.match(text, /^Telegram setup · /);
      assert.match(text, /\n ✓ {2}1 Token/);
    } finally {
      await leaky.close();
    }
  });

  it("through /fl telegram setup: offers run only after a confirm (setMySettings here); --json offers nothing", async () => {
    api.on("getMe", () => ({ ok: true, result: { id: 777, is_bot: true, first_name: "flock", username: "flock27_bot", has_topics_enabled: false, can_join_groups: true } }));
    api.on("setMySettings", () => ({ ok: true, result: true }));
    allGood();
    const notes: string[] = [];
    const asked: string[] = [];
    let yes = false;
    const ui = { notify: (text: string) => void notes.push(text), confirm: async (title: string) => (asked.push(title), yes) };
    const base = { baseUrl: api.baseUrl, dir, sessionId: "lead-1", token: keychain, configPath: config, configFound: true, miniApp: { url: relayUrl, secret: async () => RELAY_SECRET } } as never;
    await runTelegram("setup", ui, base);
    assert.ok(asked.some((title) => /setMySettings/.test(title)), "asked first");
    assert.ok(!api.requests.some((req) => req.method === "setMySettings"), "no: nothing written");
    yes = true;
    asked.length = 0;
    await runTelegram("setup", ui, base);
    const set = api.requests.find((req) => req.method === "setMySettings");
    assert.ok(set, "yes: run");
    assert.deepEqual([set!.params.has_topics_enabled, set!.params.allows_users_to_create_topics, set!.params.can_join_groups], [true, false, false]);
    api.requests.length = 0;
    asked.length = 0;
    notes.length = 0;
    await runTelegram("setup --json", ui, base);
    assert.deepEqual(asked, [], "--json asks nothing");
    assert.ok(!api.requests.some((req) => req.method === "setMySettings"));
    const json = JSON.parse(notes.at(-1)!);
    assert.equal(json.v, 1);
    assert.ok(notes.every((note) => !note.includes(FAKE_TOKEN)));
  });

  it("the relay-auth check uses a fresh throwaway id each time and deletes it", async () => {
    const seen: string[] = [];
    const spy = (async (url: string | URL, init?: RequestInit) => {
      seen.push(`${init?.method ?? "GET"} ${String(url).replace(relayUrl, "")}`);
      return fetch(url, init);
    }) as typeof fetch;
    await checkSetup(deps({ fetch: spy }));
    await checkSetup(deps({ fetch: spy }));
    const puts = seen.filter((line) => line.startsWith("PUT"));
    const deletes = seen.filter((line) => line.startsWith("DELETE"));
    assert.equal(puts.length, 2);
    assert.deepEqual(deletes.map((line) => line.replace("DELETE", "PUT")), puts, "each deleted");
    assert.notEqual(puts[0], puts[1], "a new id each time");
    assert.match(puts[0], /^PUT \/api\/v1\/pi\/sessions\/setup-check-[0-9a-f]{16}$/);
  });
});

describe("MA-18: the app's Fix this", () => {
  it("each failing check: what to do, and the setup step", () => {
    for (const id of ["relay", "pi", "polling", "proto", "build", "budget"] as const) {
      const fix = fixFor(id);
      assert.ok(fix.title && fix.steps.length, id);
      if (id !== "budget" && id !== "build") assert.ok(fix.steps.some((line) => line.includes("/fl telegram setup")), id);
    }
    assert.match(fixFor("relay").steps.join("\n"), /step 6 \(Mini App URL/);
    assert.match(fixFor("pi").steps.join("\n"), /step 9 \(Publishing/);
    assert.match(fixFor("proto").steps.join("\n"), /\/reload/);
    assert.match(fixFor("budget").steps.join("\n"), /Settings › Budget/);
  });

  it("Health rows carry the fix: build apart, the stream down, an older Pi, Pi offline, a budget alert", () => {
    const rows = healthView({
      relayVersion: "a", appBuild: "b", live: "polling", reconnects: 0,
      sessions: [{ title: "new", pi: { version: "1", proto: 5 } }, { title: "old", pi: { version: "0.9", proto: 4 }, online: false, budget: "80 % of today's budget" }],
    });
    const fixes = Object.fromEntries(rows.filter((row) => row.fix).map((row) => [row.label, row.fix]));
    assert.deepEqual(fixes, { App: "build", Stream: "polling", old: "proto", "old · Pi": "pi", "old · Budget": "budget" });
    assert.equal(healthView({ appBuild: "b", live: "offline", reconnects: 0, sessions: [] }).find((row) => row.label === "Stream")!.fix, "relay");
  });
});

async function htmlServer(status: number, body: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((_req, res) => void res.writeHead(status, { "content-type": "text/html" }).end(body));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

void PACKAGE_VERSION;
