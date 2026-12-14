// TG-7: the Pi side of the Mini App (pi-extension/telegram/miniapp.ts and its wiring in topic.ts and command.ts): pushes
// to a real relay (miniapp/relay), throttled and only on change, a keepalive, DELETE at quit, nothing when not publishing
// or not configured; the chat's menu button and the card's dashboard button; status and relay-secret.
import "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay } from "../miniapp/relay/server.ts";
import type { Snapshot } from "../miniapp/shared/snapshot.ts";
import { pairingDone, runTelegram, stopPairing, stopTelegram, telegramIndicator, telegramOut, type TelegramDeps } from "../pi-extension/telegram/command.ts";
import { telegramFailing, telegramOk } from "../pi-extension/telegram/health.ts";
import { forgetRelaySecret, MiniAppPusher, relaySecret, secretHash } from "../pi-extension/telegram/miniapp.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { stopPoller } from "../pi-extension/telegram/poller.ts";
import type { TopicHost, TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, until, type FakeBotApi } from "./telegram-fake.ts";

const SECRET = "relay-secret-for-tests-0123456789";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function snapshot(unread = 0, now = Date.now()): Snapshot {
  return { v: 1, sessionId: "lead-1", title: "api", cwd: "api", updatedAt: now, switches: { flock: true, autospawn: false, autoclose: false, review: "ask", telegram: "on" }, children: [], feed: [], unread, needsYou: [] };
}

describe("Mini App push (TG-7)", () => {
  let relay: ReturnType<typeof createRelay>;
  let url: string;
  let calls: string[];
  let logs: string[];
  const pi = () => calls.filter((line) => line.includes("/api/v1/pi/"));

  beforeEach(async () => {
    calls = [];
    logs = [];
    telegramOk("miniapp");
    relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: "1", allowedUserId: 42, log: (line) => void calls.push(line.split(" ").slice(1, 4).join(" ")), webDir: tmpdir() });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    telegramOk("miniapp");
    await relay.close();
  });

  describe("the pusher", () => {
    let pushers: MiniAppPusher[];
    beforeEach(() => void (pushers = []));
    afterEach(() => pushers.forEach((pusher) => pusher.stop()));
    const pusher = (over: Partial<ConstructorParameters<typeof MiniAppPusher>[0]> = {}) => {
      let current = snapshot();
      const made = new MiniAppPusher({ url, sessionId: "lead-1", active: () => true, build: () => current, secret: async () => SECRET, everyMs: 300, keepaliveMs: 60_000, log: (line) => void logs.push(line), ...over });
      pushers.push(made);
      return { pusher: made, set: (next: Snapshot) => void (current = next) };
    };

    it("pushes at once, then at most once per interval with a trailing push for the latest; nothing when unchanged", async () => {
      const { pusher: p, set } = pusher();
      p.changed();
      await until(() => pi().length === 1, 3_000, "first push");
      set(snapshot(1));
      p.changed();
      set(snapshot(2));
      p.changed();
      p.changed();
      await sleep(150);
      assert.equal(pi().length, 1, "inside the wait");
      await until(() => pi().length === 2, 3_000, "trailing push");
      // The same flock later (only its clock moved) is no change.
      set(snapshot(2, Date.now() + 15_000));
      await sleep(350);
      p.changed();
      await sleep(400);
      assert.deepEqual(pi(), ["PUT /api/v1/pi/sessions/:sessionId 204", "PUT /api/v1/pi/sessions/:sessionId 204"]);
      assert.ok(p.lastPushAt && !p.lastError);
    });

    it("cuts the relay secret and the bot token out of a body before it goes", async () => {
      const sent: string[] = [];
      const fetch = async (_url: string | URL | Request, init?: RequestInit) => (sent.push(String(init?.body ?? "")), new Response(null, { status: 204 }));
      const { pusher: p } = pusher({ fetch: fetch as typeof globalThis.fetch, build: () => ({ ...snapshot(), title: `${SECRET} BOT-TOKEN-123` }), secrets: () => ["BOT-TOKEN-123"] });
      p.changed();
      await until(() => sent.length === 1, 3_000, "push");
      assert.equal(JSON.parse(sent[0]).title, "‹redacted› ‹redacted›");
    });

    it("rv-40: after a failed PUT, a keepalive sends the current snapshot, never the stale one, and only its success clears the error", async () => {
      const bodies: Array<{ unread: number; status: number }> = [];
      const statuses = [204, 500];
      const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
        const status = statuses.shift() ?? 204;
        bodies.push({ unread: JSON.parse(String(init?.body)).unread, status });
        return new Response(null, { status });
      };
      const { pusher: p, set } = pusher({ fetch: fetch as typeof globalThis.fetch, everyMs: 50, keepaliveMs: 150 });
      p.start();
      await until(() => bodies.length === 1, 3_000, "first push");
      set(snapshot(1));
      await sleep(60);
      p.changed();
      await until(() => bodies.length === 2, 3_000, "failed push");
      assert.ok(p.lastError);
      await until(() => bodies.length === 3, 3_000, "keepalive");
      assert.deepEqual(bodies, [{ unread: 0, status: 204 }, { unread: 1, status: 500 }, { unread: 1, status: 204 }]);
      assert.equal(p.lastError, undefined);
      await until(() => bodies.length === 4, 3_000, "next keepalive");
      assert.equal(bodies[3].unread, 1, "unchanged: the same body again");
    });

    it("a keepalive repeats the last body, so the relay keeps it online", async () => {
      const { pusher: p } = pusher({ keepaliveMs: 700 }); // the relay takes 2 PUTs per second
      p.start();
      await until(() => pi().length >= 3, 3_000, "keepalives");
      assert.ok(pi().every((line) => line === "PUT /api/v1/pi/sessions/:sessionId 204"), pi().join("\n"));
    });

    it("nothing while not publishing; DELETE at quit only once pushed", async () => {
      // Event driven (wo-18): no keepalive or wall-clock margins; remove() waits for a push on its way, so the DELETE comes after it.
      let active = false;
      const { pusher: p } = pusher({ active: () => active });
      p.start();
      p.changed();
      await p.remove();
      assert.deepEqual(pi(), []);
      active = true;
      p.start();
      // Its push reached the relay; remove() waits for its answer (rv-49), so the DELETE comes after it.
      await until(() => pi().length === 1, 3_000, "the push");
      await p.remove();
      assert.deepEqual(pi(), ["PUT /api/v1/pi/sessions/:sessionId 204", "DELETE /api/v1/pi/sessions/:sessionId 204"]);
      assert.equal((p as any).keepalive, undefined, "no keepalive after remove");
    });

    it("a push on its way at quit never lands after the DELETE (it is dropped, or waited for)", async () => {
      let release!: () => void;
      let held = false;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { pusher: p, set } = pusher({ everyMs: 0, secret: async () => (held ? (await gate, SECRET) : SECRET) });
      p.start();
      await until(() => pi().length === 1, 3_000, "the first push");
      held = true;
      set(snapshot(1));
      p.changed();
      const removing = p.remove();
      release();
      await removing;
      assert.deepEqual(pi(), ["PUT /api/v1/pi/sessions/:sessionId 204", "DELETE /api/v1/pi/sessions/:sessionId 204"]);
    });

    it("errors never throw: redacted, logged once, the switch's error colour until the next success", async () => {
      let secret = "wrong-secret-value";
      const { pusher: p, set } = pusher({ secret: async () => secret, everyMs: 50 });
      p.changed();
      await until(() => !!p.lastError, 3_000, "failure");
      assert.match(p.lastError!, /answered HTTP 401 \(does FLOCK_RELAY_SECRET_SHA256 match/);
      assert.equal(telegramFailing(), true);
      set(snapshot(1));
      await sleep(100);
      p.changed();
      await sleep(200);
      assert.equal(logs.length, 1, "the same failure is logged once");
      assert.ok(!logs.join().includes(secret));
      secret = SECRET;
      set(snapshot(2));
      p.changed();
      await until(() => !p.lastError, 3_000, "recovered");
      assert.equal(telegramFailing(), false);
      const none = pusher({ secret: async () => undefined }).pusher;
      none.changed();
      await until(() => !!none.lastError, 3_000, "no secret");
      assert.match(none.lastError!, /No relay secret: \/fl telegram relay-secret/);
      const plain = pusher({ url: "http://relay.example.com" }).pusher;
      plain.changed();
      await until(() => !!plain.lastError, 3_000, "http refused");
      assert.match(plain.lastError!, /must be an https URL/);
    });
  });

  describe("wired into the topic", () => {
    let api: FakeBotApi;
    let dir: string;
    let notes: string[];
    let flock: Snapshot;
    const ui = { notify: (text: string) => void notes.push(text) };
    const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
    function host(): TopicHost {
      const saves: TopicState[] = [];
      return { sessionId: "lead-1", cwd: "/r/api", ticket: () => undefined, card: () => ["card"], summary: () => "bye", saved: () => saves.at(-1), save: (state) => void saves.push(state), snapshot: () => flock };
    }
    const deps = (over: Partial<TelegramDeps> = {}): TelegramDeps => ({
      baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-1", timing: FAST, topic: host(), cardEveryMs: 60_000, publish: { gapMs: 10 },
      miniApp: { url, secret: async () => SECRET, everyMs: 100, keepaliveMs: 60_000 }, ...over,
    });
    const sent = (method: string) => api.requests.filter((req) => req.method === method);

    beforeEach(async () => {
      api = await fakeBotApi();
      api.on("setChatMenuButton", () => ({ ok: true, result: true }));
      dir = join(mkdtempSync(join(tmpdir(), "flock-tg7-")), "telegram");
      savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-13T00:00:00.000Z" });
      notes = [];
      flock = snapshot();
    });
    afterEach(async () => {
      stopPairing();
      await pairingDone();
      await stopTelegram("reload");
      await stopPoller();
      await api.close();
      rmSync(join(dir, ".."), { recursive: true, force: true });
    });

    it("on: the chat's menu button and the card's 📊 dashboard button open the app; the snapshot goes; changes follow; quit DELETEs", async () => {
      const config = deps();
      telegramOut.snapshot();
      await sleep(150);
      assert.deepEqual(pi(), [], "nothing before on");
      await runTelegram("on", ui, config);
      assert.deepEqual(sent("setChatMenuButton").map((req) => req.params), [{ chat_id: 42, menu_button: { type: "web_app", text: "Flock", web_app: { url: `${url}/` } } }]);
      const card = sent("sendMessage").find((req) => req.params.parse_mode === "HTML")!;
      assert.deepEqual(card.params.reply_markup, { inline_keyboard: [[{ text: "📊 dashboard", web_app: { url: `${url}/?session=lead-1` } }]] });
      await until(() => pi().length === 1, 3_000, "first push");
      flock = snapshot(3);
      telegramOut.snapshot();
      await until(() => pi().length === 2, 3_000, "a change");
      await runTelegram("status", ui, config);
      assert.match(notes.at(-1)!, new RegExp(`mini app  127\\.0\\.0\\.1:\\d+ · last push \\d+ s ago`));
      await stopTelegram("quit");
      assert.deepEqual(pi(), ["PUT /api/v1/pi/sessions/:sessionId 204", "PUT /api/v1/pi/sessions/:sessionId 204", "DELETE /api/v1/pi/sessions/:sessionId 204"]);
    });

    it("off stops pushing; a reload stops without a DELETE", async () => {
      const config = deps();
      await runTelegram("on", ui, config);
      await until(() => pi().length === 1, 3_000, "first push");
      await runTelegram("off", ui, config);
      flock = snapshot(5);
      telegramOut.snapshot();
      await sleep(300);
      assert.equal(pi().length, 1);
      await stopTelegram("reload");
      assert.equal(pi().length, 1);
    });

    it("not configured: no menu button, a card without a keyboard, no push; status says how", async () => {
      const config = deps({ miniApp: undefined });
      await runTelegram("on", ui, config);
      telegramOut.snapshot();
      await sleep(300);
      assert.equal(sent("setChatMenuButton").length, 0);
      assert.equal(sent("sendMessage").find((req) => req.params.parse_mode === "HTML")!.params.reply_markup, undefined);
      assert.deepEqual(pi(), []);
      await runTelegram("status", ui, config);
      assert.match(notes.at(-1)!, /mini app  off · set flock\.telegram\.miniApp\.url in config\.json/);
      assert.equal(telegramIndicator(dir), "on");
    });

    it("relay-secret: 32 random bytes into the Keychain through stdin; only the hash is shown", async () => {
      const runs: Array<{ file: string; args: string[]; input: string }> = [];
      await runTelegram("relay-secret", ui, deps({ relaySecretExec: async (file, args, input) => (runs.push({ file, args, input }), "") }));
      assert.equal(runs.length, 1);
      assert.deepEqual([runs[0].file, runs[0].args], ["security", ["-i"]], "never the secret in argv");
      const secret = runs[0].input.match(/ -s pi-flock-relay -U -w ([0-9a-f]{64})\n$/)![1];
      const shown = notes.at(-1)!;
      assert.ok(!shown.includes(secret));
      assert.match(shown, new RegExp(`FLOCK_RELAY_SECRET_SHA256=${secretHash(secret)}`));
      assert.equal(secretHash(secret), createHash("sha256").update(secret).digest("hex"));
      assert.equal(await relaySecret(), secret, "this process uses the new one");
      forgetRelaySecret();
      await runTelegram("relay-secret", ui, deps({ relaySecretExec: async () => { throw new Error(`security failed: ... -w ${"a".repeat(64)}`); } }));
      assert.match(notes.at(-1)!, /Keychain refused it/);
      assert.ok(!notes.at(-1)!.includes("a".repeat(64)));
    });

    it("the relay secret: Keychain first, then PI_FLOCK_RELAY_SECRET; never config", async () => {
      forgetRelaySecret();
      assert.equal(await relaySecret({ exec: async () => "from-keychain\n", env: { PI_FLOCK_RELAY_SECRET: "from-env" } }), "from-keychain");
      forgetRelaySecret();
      assert.equal(await relaySecret({ exec: async () => { throw new Error("not found"); }, env: { PI_FLOCK_RELAY_SECRET: "from-env" } }), "from-env");
      forgetRelaySecret();
      assert.equal(await relaySecret({ exec: async () => "", env: {} }), undefined);
      forgetRelaySecret();
    });
  });
});

describe("rv-49: quit's DELETE comes last, in time", () => {
  /** A fake relay: PUTs answer when released (or abort), DELETEs at once; what happened, in order. */
  function relayDouble(opts: { hold: (n: number) => boolean }) {
    const log: string[] = [];
    let puts = 0;
    const held: Array<() => void> = [];
    const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const n = ++puts;
        log.push(`PUT ${n} sent`);
        if (opts.hold(n)) {
          await new Promise<void>((resolve, reject) => {
            held.push(resolve);
            init.signal?.addEventListener("abort", () => (log.push(`PUT ${n} aborted`), reject(new Error("aborted"))));
          });
        }
        log.push(`PUT ${n} applied`);
        return new Response(null, { status: 204 });
      }
      log.push(`${init?.method}`);
      return new Response(null, { status: 204 });
    };
    return { log, fetch: fetch as typeof globalThis.fetch, release: () => held.shift()?.() };
  }

  it("a keepalive that finds a push on its way doesn't make quit forget it: PUT, then DELETE, never a PUT after", async () => {
    const relay = relayDouble({ hold: (n) => n === 2 });
    let n = 0;
    const p = new MiniAppPusher({ url: "http://127.0.0.1:9", sessionId: "lead-1", active: () => true, build: () => snapshot(n), secret: async () => SECRET, everyMs: 0, keepaliveMs: 10, fetch: relay.fetch });
    p.start();
    await until(() => relay.log.includes("PUT 1 applied"), 3_000, "the first push");
    n = 1;
    p.changed();
    await until(() => relay.log.includes("PUT 2 sent"), 3_000, "the second push, held");
    // Keepalives run (and skip: a push is on its way) while it is held.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const removing = p.remove();
    setTimeout(() => relay.release(), 30);
    await removing;
    assert.deepEqual(relay.log.filter((line) => line !== "PUT 1 sent"), ["PUT 1 applied", "PUT 2 sent", "PUT 2 applied", "DELETE"]);
  });

  it("a hung PUT at quit is aborted in time: the DELETE still goes, within the deadline, with the cached secret", async () => {
    const relay = relayDouble({ hold: (n) => n === 2 });
    let n = 0;
    let lookups = 0;
    const p = new MiniAppPusher({ url: "http://127.0.0.1:9", sessionId: "lead-1", active: () => true, build: () => snapshot(n), secret: async () => (lookups++, SECRET), everyMs: 0, keepaliveMs: 60_000, fetch: relay.fetch, quitMs: 600, deleteReserveMs: 200 });
    p.start();
    await until(() => relay.log.includes("PUT 1 applied"), 3_000, "the first push");
    n = 1;
    p.changed();
    await until(() => relay.log.includes("PUT 2 sent"), 3_000, "the hung push");
    const before = lookups;
    const started = Date.now();
    await p.remove();
    const took = Date.now() - started;
    assert.ok(took <= 600, `${took} ms`);
    assert.deepEqual(relay.log.slice(-2), ["PUT 2 aborted", "DELETE"]);
    assert.equal(lookups, before, "no new secret lookup at quit");
  });
});
