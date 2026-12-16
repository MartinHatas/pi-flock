// rv-63 (MA-18 review): setup writes nothing to the relay (its auth check is a read: an empty actions poll of a
// random session with the real bearer), `--json` included; a legacy open route without `publishing` is listed for
// review, not taken for "none publishing"; Health shows "Pi offline" (with Fix this) from the session list alone.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay } from "../miniapp/relay/server.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { checkSetup, type SetupDeps } from "../pi-extension/telegram/setup.ts";
import { runTelegram, stopTelegram } from "../pi-extension/telegram/command.ts";
import { healthView } from "../miniapp/web/model.ts";
import { BOT_ID, publicKey, USER } from "./miniapp-fixtures.ts";
import { fakeBotApi, FAKE_TOKEN, type FakeBotApi } from "./telegram-fake.ts";
import { webModule } from "./miniapp-web-source.ts";

const RELAY_SECRET = ["relay", "secret", "for", "the", "rv63", "check"].join("-");
const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });

describe("rv-63: setup writes nothing to the relay", () => {
  let api: FakeBotApi;
  let dir: string;
  let relay: ReturnType<typeof createRelay>;
  let relayUrl: string;
  let seen: string[];
  const spy = (async (url: string | URL, init?: RequestInit) => {
    seen.push(`${init?.method ?? "GET"} ${String(url).replace(relayUrl, "")}`);
    return fetch(url, init);
  }) as typeof fetch;
  beforeEach(async () => {
    api = await fakeBotApi();
    api.on("getMe", () => ({ ok: true, result: { id: 777, is_bot: true, first_name: "flock", username: "flock27_bot", has_topics_enabled: true, can_join_groups: false } }));
    dir = join(mkdtempSync(join(tmpdir(), "rv63-")), "telegram");
    mkdirSync(dir, { recursive: true });
    savePairing(dir, { userId: USER, chatId: USER, pairedAt: "2026-12-12T00:00:00.000Z" });
    relay = createRelay({ secretSha256: createHash("sha256").update(RELAY_SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, log: () => {}, sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    relayUrl = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
    seen = [];
  });
  afterEach(async () => {
    await stopTelegram("reload");
    await api.close();
    await relay.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  const deps = (over: Partial<SetupDeps> = {}): SetupDeps => ({
    baseUrl: api.baseUrl, dir, sessionId: "lead-1", configFound: true, token: keychain, lead: true, miniAppUrl: relayUrl,
    relaySecret: async () => RELAY_SECRET, publishing: () => "on", pidAlive: () => true, fetch: spy, ...over,
  });
  const writes = () => seen.filter((line) => !line.startsWith("GET"));

  it("the auth check is a read: an empty poll of a random session's actions with the real bearer (200 ok, 401 wrong hash)", async () => {
    const good = await checkSetup(deps());
    const auth = good.find((step) => step.id === "relayAuth")!;
    assert.equal(auth.state, "ok");
    assert.match(auth.detail, /read-only: GET 200/);
    const polls = seen.filter((line) => line.includes("/actions?wait=0"));
    assert.equal(polls.length, 1);
    assert.match(polls[0], /^GET \/api\/v1\/pi\/sessions\/setup-check-[0-9a-f]{16}\/actions\?wait=0$/);
    assert.deepEqual(writes(), [], "no PUT, no DELETE: nothing published, nothing to clean up");
    const wrong = await checkSetup(deps({ relaySecret: async () => "another-secret-for-the-rv63-check" }));
    const refused = wrong.find((step) => step.id === "relayAuth")!;
    assert.equal(refused.state, "fail");
    assert.match(refused.detail, /401/);
    assert.match(refused.fix!, new RegExp(`FLOCK_RELAY_SECRET_SHA256=${createHash("sha256").update("another-secret-for-the-rv63-check").digest("hex")}`));
    assert.deepEqual(writes(), []);
  });

  it("--json (and the table) send no PUT or DELETE through /fl telegram setup", async () => {
    const notes: string[] = [];
    const base = { baseUrl: api.baseUrl, dir, sessionId: "lead-1", token: keychain, configFound: true, miniApp: { url: relayUrl, secret: async () => RELAY_SECRET, fetch: spy } } as never;
    await runTelegram("setup --json", { notify: (text) => void notes.push(text) }, base);
    assert.equal(JSON.parse(notes.at(-1)!).steps.find((step: { id: string }) => step.id === "relayAuth").state, "ok");
    await runTelegram("setup", { notify: (text) => void notes.push(text), confirm: async () => false }, base);
    assert.deepEqual(writes(), []);
    assert.ok(seen.length >= 4, "it did read: /healthz and the poll, twice");
  });
});

describe("rv-63: a legacy open route needs review", () => {
  it("an open route without `publishing` (an older pi-flock: it doesn't say) is listed, never 'none publishing'", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "rv63-routes-")), "telegram");
    try {
      mkdirSync(join(dir, "topics"), { recursive: true });
      writeFileSync(join(dir, "topics", "88.json"), JSON.stringify({ sessionId: "legacy-lead", cwd: "/work/legacy", title: "OLD", state: "open", chatId: USER }));
      writeFileSync(join(dir, "topics", "89.json"), JSON.stringify({ sessionId: "off-lead", cwd: "/work/off", title: "OFF", state: "open", chatId: USER, publishing: false, pid: 1, proto: 1 }));
      const steps = await checkSetup({ baseUrl: "https://api.telegram.org", dir, sessionId: "lead-1", token: async () => ({ source: "none", help: "" }), relaySecret: async () => undefined, lead: false, pidAlive: () => true });
      const others = steps.find((step) => step.id === "otherLeads")!;
      assert.equal(others.state, "warn");
      assert.match(others.detail, /\/work\/legacy \(legacy-lead\): an older pi-flock: its route doesn't say whether it publishes/);
      assert.ok(!others.detail.includes("/work/off"), "explicitly off: not listed");
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("rv-63: Health's Pi offline without a snapshot", () => {
  it("from the session list alone: the offline row and its Fix this; no 'older pi-flock' guess for an unloaded one", () => {
    const rows = healthView({ appBuild: "b", relayVersion: "b", live: "live", reconnects: 0, sessions: [{ title: "DOCS-12", online: false, loaded: false }, { title: "ABC-1", online: true, loaded: false }] });
    const docs = rows.filter((row) => row.label.startsWith("DOCS-12"));
    assert.deepEqual(docs.map((row) => [row.label, row.value, row.fix]), [["DOCS-12 · Pi", "offline", "pi"]]);
    assert.deepEqual(rows.filter((row) => row.label.startsWith("ABC-1")), [], "online and not loaded: nothing to say");
  });

  it("the app passes every listed session, loaded or not", () => {
    const app = webModule("screens/settings.ts");
    assert.match(app, /sessions: loadedSessions\(\)\.map\(\(\{ summary, snapshot \}\) => \(\{ title: summary\.title, loaded: !!snapshot/);
  });
});
