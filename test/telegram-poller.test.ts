// TG-2: the shared poller (pi-extension/telegram/poller.ts): one getUpdates consumer per bot across lead sessions, lock with
// heartbeat and takeover, offset continuity, 409 and network backoff, when it runs at all. Against a local fake Bot API.
import "./helpers.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { registerTopic } from "../pi-extension/telegram/inbox.ts";
import { savePairing, writePendingPair, newPairCode } from "../pi-extension/telegram/pairing.ts";
import { ALLOWED_UPDATES, Poller, pollWanted, readLock, startPoller, stopPoller } from "../pi-extension/telegram/poller.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, topicMessage, until, type FakeBotApi } from "./telegram-fake.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

const mode = (path: string) => statSync(path).mode & 0o777;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ids = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).update_id) : []);

describe("Telegram shared poller (TG-2)", () => {
  let api: FakeBotApi;
  let dir: string;
  let pollers: Poller[];
  const client = () => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN });
  const poller = (sessionId: string, extra: object = {}) => {
    const created = new Poller({ client: client(), sessionId, dir, timing: FAST, ...extra });
    pollers.push(created);
    return created;
  };
  const getUpdates = () => api.requests.filter((req) => req.method === "getUpdates");
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg2-")), "telegram");
    pollers = [];
    savePairing(dir, { userId: 42, chatId: 42, username: "hat", pairedAt: new Date().toISOString() });
    registerTopic(dir, 11, { sessionId: "s1", cwd: "/r/a", title: "A", state: "open" });
  });
  afterEach(async () => {
    await Promise.all(pollers.map((item) => item.stop()));
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("the first poller takes the lock (0600 in a 0700 dir) and long-polls with timeout 25 and the four update types", async () => {
    const first = poller("a").start();
    await until(() => getUpdates().length > 0);
    assert.equal(first.isOwner, true);
    const lock = readLock(dir)!;
    assert.equal(lock.sessionId, "a");
    assert.equal(lock.pid, process.pid);
    assert.ok(Date.now() - lock.heartbeatAt < 1_000);
    assert.equal(mode(join(dir, "poller.lock")), 0o600);
    assert.equal(mode(dir), 0o700);
    assert.equal(getUpdates()[0].params.timeout, 25);
    assert.deepEqual(getUpdates()[0].params.allowed_updates, ALLOWED_UPDATES);
    assert.deepEqual(ALLOWED_UPDATES, ["message", "edited_message", "callback_query", "message_reaction"]);
    // Heartbeats keep it fresh.
    const before = readLock(dir)!.heartbeatAt;
    await until(() => readLock(dir)!.heartbeatAt > before);
  });

  it("three pollers in one process: one polls, never two getUpdates at once; the others take over in turn as owners stop", async () => {
    const all = ["a", "b", "c"].map((id) => poller(id).start());
    await until(() => getUpdates().length > 3);
    await sleep(300);
    assert.equal(all.filter((item) => item.isOwner).length, 1);
    const owner = all.find((item) => item.isOwner)!;
    await owner.stop();
    await until(() => all.some((item) => item !== owner && item.isOwner), 3_000, "a takeover");
    const second = all.find((item) => item.isOwner)!;
    await second.stop();
    await until(() => all.some((item) => item !== owner && item !== second && item.isOwner), 3_000, "a second takeover");
    await sleep(200);
    assert.equal(api.maxPolls(), 1);
    assert.equal(existsSync(join(dir, "poller.lock")), true);
  });

  it("forced-stale takeover race: the lock aged in place while its owner runs; still never two getUpdates at once", async () => {
    const all = ["a", "b", "c"].map((id) => poller(id).start());
    await until(() => all.some((item) => item.isOwner));
    for (let round = 0; round < 5; round++) {
      const lock = readLock(dir)!;
      writeFileSync(join(dir, "poller.lock"), JSON.stringify({ ...lock, heartbeatAt: 0 }));
      await sleep(250);
    }
    await sleep(300);
    assert.equal(api.maxPolls(), 1);
    assert.equal(all.filter((item) => item.isOwner).length, 1);
  });

  it("takes over a lock whose owner stopped heartbeating, only once it is 20 s (here staleMs) old", async () => {
    writeFileSync(join(dir, "poller.lock"), JSON.stringify({ pid: process.pid, sessionId: "frozen", heartbeatAt: Date.now() }), { mode: 0o600 });
    const started = Date.now();
    const taker = poller("b").start();
    await until(() => taker.isOwner, 3_000, "takeover");
    assert.ok(Date.now() - started >= FAST.staleMs, `took over after ${Date.now() - started} ms`);
    await until(() => getUpdates().length > 0);
    assert.equal(readLock(dir)!.sessionId, "b");
  });

  it("takes over at once from a dead pid", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(dir, "poller.lock"), JSON.stringify({ pid: dead, sessionId: "gone", heartbeatAt: Date.now() }), { mode: 0o600 });
    const started = Date.now();
    const taker = poller("b").start();
    await until(() => taker.isOwner, 3_000, "takeover");
    assert.ok(Date.now() - started < FAST.staleMs, "did not wait for the heartbeat to age");
  });

  it("releases the lock on stop: marked released (the generation stays), the next poller takes it at once with the next generation", async () => {
    const first = poller("a").start();
    await until(() => first.isOwner);
    const generation = readLock(dir)!.generation!;
    assert.ok(generation >= 1);
    await first.stop();
    assert.equal(readLock(dir)!.released, true);
    assert.equal(readLock(dir)!.generation, generation);
    const started = Date.now();
    const next = poller("b").start();
    await until(() => next.isOwner && getUpdates().length > 1);
    assert.ok(Date.now() - started < 500, "a released lock needs no wait");
    assert.equal(readLock(dir)!.generation, generation + 1);
  });

  it("offset continuity: a takeover resumes from offset.json, nothing lost, nothing twice (de-duplicated by update_id)", async () => {
    const a = poller("a").start();
    await until(() => a.isOwner);
    for (let i = 0; i < 3; i++) api.push(topicMessage(`m${i}`, 11));
    const inbox = join(dir, "inbox", "s1.jsonl");
    await until(() => ids(inbox).length === 3, 3_000, "3 routed");
    assert.equal(JSON.parse(readFileSync(join(dir, "offset.json"), "utf8")).offset, 1003);
    assert.equal(mode(join(dir, "offset.json")), 0o600);
    await a.stop();
    // A crash after the inbox write and before offset.json: the next owner reads the same updates again.
    writeFileSync(join(dir, "offset.json"), JSON.stringify({ offset: 1001 }));
    const b = poller("b").start();
    await until(() => b.isOwner);
    for (let i = 3; i < 5; i++) api.push(topicMessage(`m${i}`, 11));
    await until(() => ids(inbox).length >= 5, 3_000, "5 routed");
    await sleep(200);
    assert.deepEqual(ids(inbox), [1000, 1001, 1002, 1003, 1004]);
    assert.ok(getUpdates().filter((req) => req.params.offset === 1001).length > 0, "b resumed from offset.json");
  });

  it("409 from a foreign poller: backs off, logs once, one TUI notice, keeps the lock and retries", async () => {
    const notes: string[] = [];
    api.conflict(3);
    const a = poller("a", { notify: (text: string) => notes.push(text) }).start();
    await until(() => getUpdates().length >= 5, 5_000, "polls after the conflicts");
    const times = api.requests.filter((req) => req.method === "getUpdates");
    assert.equal(a.isOwner, true);
    assert.equal(readLock(dir)!.sessionId, "a");
    assert.equal(notes.length, 1);
    assert.match(notes[0], /409|another/i);
    const log = readFileSync(join(dir, "telegram.log"), "utf8");
    assert.equal(log.split("\n").filter((line) => /409/.test(line)).length, 1);
    assert.ok(!log.includes(FAKE_TOKEN));
    assert.equal(times.length >= 5, true);
  });

  it("409 backoff waits conflictMs between tries", async () => {
    const stamps: number[] = [];
    api.on("getUpdates", () => {
      stamps.push(Date.now());
      return stamps.length <= 2 ? { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" } : { ok: true, result: [] };
    });
    poller("a").start();
    await until(() => stamps.length >= 3);
    assert.ok(stamps[1] - stamps[0] >= FAST.conflictMs - 10, `${stamps[1] - stamps[0]} ms`);
    assert.ok(stamps[2] - stamps[1] >= FAST.conflictMs - 10);
  });

  it("network errors back off exponentially up to the cap, and are logged redacted", async () => {
    const stamps: number[] = [];
    api.on("getUpdates", () => {
      stamps.push(Date.now());
      return stamps.length <= 5 ? { status: 502, text: `bad gateway /bot${FAKE_TOKEN}/getUpdates` } : { ok: true, result: [] };
    });
    poller("a", { timing: { ...FAST, maxBackoffMs: 80 } }).start();
    await until(() => stamps.length >= 6, 5_000);
    const log = readFileSync(join(dir, "telegram.log"), "utf8");
    // Doubling from backoffMs (10), capped at maxBackoffMs (80); the waits are read from the log, not from the clock.
    assert.deepEqual([...log.matchAll(/retrying in (\d+) ms/g)].map((match) => Number(match[1])), [10, 20, 40, 80, 80]);
    const gaps = stamps.slice(1).map((stamp, i) => stamp - stamps[i]);
    assert.ok(gaps.slice(0, 5).every((gap, i) => gap >= [10, 20, 40, 80, 80][i] - 5), `waited: ${gaps}`);
    assert.match(log, /HTTP 502/);
    assert.ok(!log.includes(FAKE_TOKEN));
    assert.equal(mode(join(dir, "telegram.log")), 0o600);
  });

  it("runs only while paired or a pair is pending; stops itself when neither is left", async () => {
    const empty = join(mkdtempSync(join(tmpdir(), "flock-tg2-")), "telegram");
    try {
      assert.equal(pollWanted(empty), false);
      assert.equal(startPoller({ client: client(), sessionId: "a", dir: empty, timing: FAST }), undefined);
      await sleep(100);
      assert.equal(existsSync(join(empty, "poller.lock")), false);
      assert.equal(getUpdates().length, 0);
      writePendingPair(empty, { ...newPairCode(), expiresAt: Date.now() + 300 });
      assert.equal(pollWanted(empty), true);
      const started = startPoller({ client: client(), sessionId: "a", dir: empty, timing: FAST })!;
      assert.ok(started);
      assert.equal(startPoller({ client: client(), sessionId: "a", dir: empty, timing: FAST }), started, "one per process");
      await until(() => getUpdates().length > 0);
      // The pending pair expires, nothing is paired: the poller stops and releases the lock.
      await until(() => !started.running, 3_000, "stop");
      assert.equal(readLock(empty)!.released, true);
    } finally {
      await stopPoller();
      rmSync(join(empty, ".."), { recursive: true, force: true });
    }
  });

  it("never in a child pane", async () => {
    process.env.PI_SUBAGENT_SESSION = "/tmp/child.jsonl";
    try {
      assert.equal(startPoller({ client: client(), sessionId: "a", dir, timing: FAST }), undefined);
      await sleep(100);
      assert.equal(getUpdates().length, 0);
    } finally {
      delete process.env.PI_SUBAGENT_SESSION;
    }
  });

  it("rv-26: a suspended owner's open poll: the successor waits for its recorded pollDeadline, never two getUpdates at once", async () => {
    api.hold(60_000);
    const timing = { ...FAST, pollSeconds: 2, pollMarginMs: 1_000, staleMs: 600 };
    const child = spawn(process.execPath, [join(here, "telegram-owner-child.ts"), api.baseUrl, dir, "frozen", JSON.stringify(timing)], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (data) => (out += data));
    try {
      await until(() => out.includes("owner") && api.polls() === 1, 15_000, "the child polling");
      child.kill("SIGSTOP");
      const before = getUpdates().length;
      const successor = poller("b", { timing }).start();
      await until(() => successor.isOwner, 5_000, "takeover");
      await until(() => getUpdates().length > before, 6_000, "the successor's first poll");
      await sleep(300);
      assert.equal(api.maxPolls(), 1);
      // Resumed, the old owner finds the lock gone to the next generation: it stops, and polls no more.
      child.kill("SIGCONT");
      await sleep(500);
      assert.equal(api.maxPolls(), 1);
      assert.equal(readLock(dir)!.sessionId, "b");
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("rv-26: an owner displaced while its poll was open drops the batch: no inbox, no offset", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    api.on("getUpdates", async () => {
      if (++calls === 1) {
        await gate;
        return { ok: true, result: [{ update_id: 500, ...topicMessage("late", 11) }] };
      }
      await sleep(100);
      return { ok: true, result: [] };
    });
    const a = poller("a").start();
    await until(() => calls === 1);
    // What B's takeover writes: another instance, the next generation.
    const lock = readLock(dir)!;
    writeFileSync(join(dir, "poller.lock"), JSON.stringify({ ...lock, sessionId: "b", instance: "b-instance", generation: (lock.generation ?? 0) + 1, heartbeatAt: Date.now() }));
    release();
    await until(() => !a.isOwner, 2_000, "a lost the lock");
    await sleep(200);
    assert.equal(existsSync(join(dir, "inbox", "s1.jsonl")), false);
    assert.equal(existsSync(join(dir, "offset.json")), false);
  });

  it("rv-26: a 409 after a takeover means the lock is lost: no notice, no conflict log, stop polling", async () => {
    const notes: string[] = [];
    let calls = 0;
    api.on("getUpdates", async () => {
      if (++calls > 1) return { ok: true, result: [] };
      const lock = readLock(dir)!;
      writeFileSync(join(dir, "poller.lock"), JSON.stringify({ ...lock, sessionId: "b", instance: "b-instance", generation: (lock.generation ?? 0) + 1, heartbeatAt: Date.now() }));
      return { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" };
    });
    const a = poller("a", { notify: (text: string) => notes.push(text) }).start();
    await until(() => calls >= 1);
    await until(() => !a.isOwner, 2_000);
    await sleep(200);
    assert.deepEqual(notes, []);
    assert.equal(calls, 1);
    assert.ok(!existsSync(join(dir, "telegram.log")) || !/409/.test(readFileSync(join(dir, "telegram.log"), "utf8")));
  });

  it("rv-26: an instant empty reply is throttled to one poll per second; stop cuts the wait", async () => {
    api.on("getUpdates", () => ({ ok: true, result: [] }));
    const a = poller("a", { timing: { ...FAST, minPollMs: 1_000 } }).start();
    await until(() => getUpdates().length > 0);
    const first = getUpdates().length;
    await sleep(2_000);
    const extra = getUpdates().length - first;
    assert.ok(extra <= 3, `${extra} requests in 2 s`);
    const stopping = Date.now();
    await a.stop();
    assert.ok(Date.now() - stopping < 500);
  });
});
