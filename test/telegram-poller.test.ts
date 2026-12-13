// TG-2: the shared poller (pi-extension/telegram/poller.ts): one getUpdates consumer per bot across lead sessions, lock with
// heartbeat and takeover, offset continuity, 409 and network backoff, when it runs at all. Against a local fake Bot API.
import "./helpers.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, afterEach, beforeEach, describe, it } from "node:test";
import { createBotClient, type BotClient } from "../pi-extension/telegram/client.ts";
import { registerTopic } from "../pi-extension/telegram/inbox.ts";
import { savePairing, writePendingPair, newPairCode } from "../pi-extension/telegram/pairing.ts";
import { ALLOWED_UPDATES, Poller, POLLER_PROTO, pollWanted, readLock, resetNewerNotice, startPoller, stopPoller } from "../pi-extension/telegram/poller.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, privateMessage, topicMessage, until, type FakeBotApi } from "./telegram-fake.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

const mode = (path: string) => statSync(path).mode & 0o777;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ids = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).update_id) : []);

/** wo-9: one getUpdates as its poller saw it: from the call to its settling (an aborted one ends when the abort lands). */
type Span = { poller: string; start: number; end?: number };
/** Spans of different pollers that were open at the same time: what "never two getUpdates at once" rules out. */
const overlaps = (spans: Span[]) => spans.flatMap((a, i) => spans.slice(i + 1).filter((b) => a.poller !== b.poller && a.start < (b.end ?? Infinity) && b.start < (a.end ?? Infinity)).map((b) => `${a.poller}[${a.start}-${a.end}] ${b.poller}[${b.start}-${b.end}]`));

describe("Telegram shared poller (TG-2)", () => {
  let api: FakeBotApi;
  let dir: string;
  let pollers: Poller[];
  let spans: Span[];
  const client = () => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN });
  /** A client that records each getUpdates as a span of `name` (recorded events, not sleeps, carry the assertions). */
  const traced = (name: string): BotClient => {
    const inner = client();
    return {
      call: async (method, params, options) => {
        if (method !== "getUpdates") return inner.call(method, params, options);
        const span: Span = { poller: name, start: performance.now() };
        spans.push(span);
        try {
          return await inner.call(method, params, options);
        } finally {
          span.end = performance.now();
        }
      },
    };
  };
  const poller = (sessionId: string, extra: object = {}) => {
    const created = new Poller({ client: traced(sessionId), sessionId, dir, timing: FAST, ...extra });
    pollers.push(created);
    return created;
  };
  const getUpdates = () => api.requests.filter((req) => req.method === "getUpdates");
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg2-")), "telegram");
    pollers = [];
    spans = [];
    savePairing(dir, { userId: 42, chatId: 42, username: "hat", pairedAt: new Date().toISOString() });
    registerTopic(dir, 11, { sessionId: "s1", cwd: "/r/a", title: "A", state: "open", chatId: 42 });
  });
  afterEach(async () => {
    await Promise.all(pollers.map((item) => item.stop()));
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("the first poller takes the lock (0600 in a 0700 dir) and long-polls with timeout 25 and the four update types", async () => {
    const startedAt = Date.now();
    const first = poller("a").start();
    await until(() => getUpdates().length > 0);
    assert.equal(first.isOwner, true);
    const lock = readLock(dir)!;
    assert.equal(lock.sessionId, "a");
    assert.equal(lock.pid, process.pid);
    assert.ok(lock.heartbeatAt >= startedAt);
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
    // Handover on stop (a released lock), never by staleness: a starved heartbeat under load would add a takeover.
    const all = ["a", "b", "c"].map((id) => poller(id, { timing: { ...FAST, staleMs: 120_000 } }).start());
    await until(() => spans.length > 3);
    // The poller that polls is the one that owns the lock; the others only watch it.
    const polled = (name: string) => spans.some((span) => span.poller === name);
    assert.equal(new Set(spans.map((span) => span.poller)).size, 1);
    const owner = all.find((item) => polled(item.sessionId))!;
    await owner.stop();
    await until(() => all.some((item) => item !== owner && polled(item.sessionId)), 30_000, "a takeover that polls");
    const second = all.find((item) => item !== owner && polled(item.sessionId))!;
    await second.stop();
    await until(() => all.every((item) => polled(item.sessionId)), 30_000, "a second takeover that polls");
    assert.deepEqual(overlaps(spans), []);
    assert.equal(readLock(dir)!.generation, 3, "each owner its own generation");
  });

  it("forced-stale takeover race: the lock aged in place while its owner runs; still never two getUpdates at once", async () => {
    const all = ["a", "b", "c"].map((id) => poller(id).start());
    await until(() => spans.length > 0);
    for (let round = 0; round < 5; round++) {
      const lock = readLock(dir)!;
      writeFileSync(join(dir, "poller.lock"), JSON.stringify({ ...lock, heartbeatAt: 0 }));
      await sleep(250);
    }
    // Whoever the lock went to, the others let go of it: one owner left, and no two polls were ever open at once.
    await until(() => all.filter((item) => item.isOwner).length === 1, 30_000, "one owner");
    assert.deepEqual(overlaps(spans), []);
  });

  it("takes over a lock whose owner stopped heartbeating, only once it is 20 s (here staleMs) old", async () => {
    const frozenAt = Date.now();
    // Same code version: TG-2c takes over a lower one's at once.
    writeFileSync(join(dir, "poller.lock"), JSON.stringify({ pid: process.pid, sessionId: "frozen", heartbeatAt: frozenAt, proto: POLLER_PROTO }), { mode: 0o600 });
    const taker = poller("b", { timing: { ...FAST, staleMs: 1_000 } }).start();
    await until(() => taker.isOwner, 30_000, "takeover");
    // A lower bound: a slow machine only takes over later.
    assert.ok(Date.now() - frozenAt >= 1_000, `took over after ${Date.now() - frozenAt} ms`);
    await until(() => getUpdates().length > 0);
    assert.equal(readLock(dir)!.sessionId, "b");
  });

  it("takes over at once from a dead pid", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(dir, "poller.lock"), JSON.stringify({ pid: dead, sessionId: "gone", heartbeatAt: Date.now() }), { mode: 0o600 });
    // Its heartbeat stays fresh far longer than this test may run: only the dead pid can free it.
    const taker = poller("b", { timing: { ...FAST, staleMs: 600_000 } }).start();
    await until(() => taker.isOwner, 30_000, "takeover");
  });

  it("releases the lock on stop: marked released (the generation stays), the next poller takes it at once with the next generation", async () => {
    const first = poller("a").start();
    await until(() => first.isOwner);
    const generation = readLock(dir)!.generation!;
    assert.ok(generation >= 1);
    await first.stop();
    const released = readLock(dir)!;
    assert.equal(released.released, true);
    assert.equal(released.generation, generation);
    assert.equal(released.pollDeadline, undefined, "its poll ended before the release: nothing for the next one to wait for");
    // Fresh heartbeat, long stale: only `released` can hand it over, and with no deadline the next poller polls at once.
    const next = poller("b", { timing: { ...FAST, staleMs: 600_000 } }).start();
    await until(() => next.isOwner && spans.some((span) => span.poller === "b"));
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
      const pending = newPairCode();
      writePendingPair(empty, { ...pending, expiresAt: Date.now() + 600_000 });
      assert.equal(pollWanted(empty), true);
      const started = startPoller({ client: client(), sessionId: "a", dir: empty, timing: FAST })!;
      assert.ok(started);
      assert.equal(startPoller({ client: client(), sessionId: "a", dir: empty, timing: FAST }), started, "one per process");
      await until(() => getUpdates().length > 0);
      // The pending pair expires, nothing is paired: the poller stops and releases the lock.
      writePendingPair(empty, { ...pending, expiresAt: Date.now() - 1 });
      await until(() => !started.running, 30_000, "stop");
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

  it("rv-26: a suspended owner's open poll: the successor waits for its recorded pollDeadline, and the owner, resumed, polls no more", async () => {
    // Real time across processes (SIGSTOP): every margin comes from these timings, and the assertions read recorded
    // events (the lock, the fake's arrival times, the child's own log), never a sleep. The deadline outlasts the stale
    // wait, so the successor has to wait for it; the margin is the time a request may take to reach Telegram.
    api.hold(60_000);
    const timing = { ...FAST, pollSeconds: 4, pollMarginMs: 3_000, staleMs: 2_000 };
    const child = spawn(process.execPath, [join(here, "telegram-owner-child.ts"), api.baseUrl, dir, "frozen", JSON.stringify(timing)], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (data) => (out += data));
    const childPolls = () => out.split("\n").filter((line) => line === "poll").length;
    try {
      await until(() => out.includes("owner") && api.polls() === 1, 30_000, "the child polling");
      child.kill("SIGSTOP");
      // The child's open poll, as Telegram (the fake) got it, and the deadline the child recorded before sending it.
      const childPoll = getUpdates().at(-1)!;
      await until(() => readLock(dir)?.pollDeadline !== undefined && readLock(dir)!.lastPollAt! <= childPoll.at!, 30_000, "the child's deadline on the lock");
      const recorded = readLock(dir)!;
      assert.equal(recorded.sessionId, "frozen");
      assert.ok(childPoll.at! + timing.pollSeconds * 1000 <= recorded.pollDeadline!, "the deadline covers Telegram's whole hold");
      const successor = poller("b", { timing }).start();
      await until(() => getUpdates().some((req) => req.at! > childPoll.at!), 60_000, "the successor's first poll");
      const first = getUpdates().find((req) => req.at! > childPoll.at!)!;
      assert.ok(first.at! >= recorded.pollDeadline!, `polled ${recorded.pollDeadline! - first.at!} ms before the deadline`);
      assert.ok(successor.isOwner);
      assert.equal(readLock(dir)!.generation, recorded.generation! + 1);
      // Resumed, the old owner finds the lock at the next generation: it lets go, and polls no more.
      const before = childPolls();
      child.kill("SIGCONT");
      await until(() => out.includes("lost"), 30_000, "the child letting go");
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
      assert.equal(childPolls(), before);
      assert.equal(readLock(dir)!.sessionId, "b");
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("wo-9: a deadline a taker inherited binds the next taker too, also when the first one never polled", async () => {
    // TG-6b: the clock is held (Date only; timers stay real), so no load can push a takeover or a release past the
    // deadline: it moves only when the test says so, after the second taker has inherited it.
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      // An owner that died mid-poll: its poll may stay open at Telegram until its deadline.
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      const deadline = Date.now() + 3_000;
      writeFileSync(join(dir, "poller.lock"), JSON.stringify({ pid: dead, sessionId: "gone", instance: "x", generation: 4, heartbeatAt: Date.now(), pollDeadline: deadline }), { mode: 0o600 });
      const b = poller("b").start();
      await until(() => b.isOwner);
      assert.equal(readLock(dir)!.pollDeadline, deadline, "kept on the lock");
      await b.stop();
      assert.equal(readLock(dir)!.pollDeadline, deadline, "kept by a release before it polled");
      const c = poller("c").start();
      await until(() => c.isOwner);
      assert.equal(readLock(dir)!.pollDeadline, deadline, "inherited again");
      await sleep(200);
      assert.equal(spans.length, 0, "nobody polls before the dead owner's deadline");
      mock.timers.tick(3_000);
      await until(() => spans.some((span) => span.poller === "c"), 60_000, "c polls");
      assert.ok(getUpdates().every((req) => req.at! >= deadline), "nobody polled before the dead owner's deadline");
      assert.equal(spans.filter((span) => span.poller === "b").length, 0);
      assert.ok(c.isOwner);
    } finally {
      mock.timers.reset();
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

  describe("TG-2c: the poller's code version (proto)", () => {
    const NEWER_NOTICE = "Telegram: a newer pi-flock took over polling; /reload this session to update";
    beforeEach(() => resetNewerNotice());
    it("a newer lead takes over from an older lock holder at once, never two getUpdates at once; the old one stops with one notice", async () => {
      const notes: string[] = [];
      const old = poller("old", { proto: 4, notify: (text: string) => notes.push(text) }).start();
      await until(() => spans.some((span) => span.poller === "old"));
      assert.equal(readLock(dir)!.proto, 4);
      const newer = poller("new", { proto: 5 }).start();
      await until(() => spans.some((span) => span.poller === "new"), 60_000, "the newer one polls");
      assert.ok(newer.isOwner);
      assert.deepEqual(overlaps(spans), []);
      const lock = readLock(dir)!;
      assert.deepEqual([lock.sessionId, lock.proto, typeof lock.version], ["new", 5, "string"]);
      await until(() => !old.running, 30_000, "the old one stops");
      assert.deepEqual(notes, [NEWER_NOTICE]);
      const before = spans.filter((span) => span.poller === "old").length;
      await sleep(300);
      assert.equal(spans.filter((span) => span.poller === "old").length, before, "and polls no more");
    });

    it("a lower proto never takes over a higher one's live lock: it stops with the notice", async () => {
      const notes: string[] = [];
      const newer = poller("new", { proto: 6 }).start();
      await until(() => spans.some((span) => span.poller === "new"));
      const older = poller("old", { proto: 5, notify: (text: string) => notes.push(text) }).start();
      await until(() => !older.running, 30_000, "the older one gives up");
      assert.deepEqual(notes, [NEWER_NOTICE]);
      assert.equal(spans.filter((span) => span.poller === "old").length, 0);
      assert.equal(readLock(dir)!.sessionId, "new");
      assert.ok(newer.isOwner);
    });

    it("a legacy lock (no proto: 0) held by a live poller is taken at once, after its recorded poll deadline", async () => {
      const deadline = Date.now() + 1_500;
      const legacy = () => JSON.stringify({ pid: process.pid, sessionId: "kiwi", instance: "legacy", generation: 7, heartbeatAt: Date.now(), lastPollAt: Date.now() - 100, pollDeadline: deadline });
      writeFileSync(join(dir, "poller.lock"), legacy(), { mode: 0o600 });
      // The legacy holder keeps beating (it is alive) until the lock isn't its own.
      const beating = setInterval(() => readLock(dir)?.instance === "legacy" && writeFileSync(join(dir, "poller.lock"), legacy(), { mode: 0o600 }), 50);
      try {
        const started = Date.now();
        const newer = poller("new").start();
        await until(() => newer.isOwner, 30_000, "taken while the legacy holder is live");
        assert.ok(Date.now() - started < 10_000, `taken after ${Date.now() - started} ms`);
      } finally {
        clearInterval(beating);
      }
      assert.equal(readLock(dir)!.generation, 8);
      await until(() => getUpdates().length > 0, 30_000, "polls");
      assert.ok(getUpdates()[0].at! >= deadline, "not before the legacy poll's deadline");
    });

    it("rv-42: taking over from a legacy holder warns once in the TUI, naming its session and cwd: it can't, and may poll again later", async () => {
      registerTopic(dir, 21, { sessionId: "kiwi", cwd: "/Users/hat/workspace/kiwi", title: "K", state: "open", chatId: 42 });
      const legacy = () => JSON.stringify({ pid: process.pid, sessionId: "kiwi", instance: "legacy", generation: 7, heartbeatAt: Date.now() });
      writeFileSync(join(dir, "poller.lock"), legacy(), { mode: 0o600 });
      const beating = setInterval(() => readLock(dir)?.instance === "legacy" && writeFileSync(join(dir, "poller.lock"), legacy(), { mode: 0o600 }), 50);
      const notes: string[] = [];
      try {
        const newer = poller("new", { notify: (text: string) => notes.push(text) }).start();
        await until(() => newer.isOwner, 30_000, "taken");
      } finally {
        clearInterval(beating);
      }
      assert.deepEqual(notes, ["Telegram: took over polling from an older pi-flock (session kiwi, /Users/hat/workspace/kiwi); /reload that session, or it may poll with old routing again after this one exits"]);
    });
  });

  describe("TG-2c: a message outside a topic", () => {
    const general = (text: string) => privateMessage(text);
    const replies = () => api.requests.filter((req) => req.method === "sendMessage" && req.params.message_thread_id === undefined).map((req) => req.params.text);
    it("one session publishing: routed to it as live input (stamped with its topic), and General hears where it went", async () => {
      registerTopic(dir, 11, { sessionId: "s1", cwd: "/r/a", title: "A", state: "open", chatId: 42, publishing: true, pid: process.pid, generalInput: true });
      poller("a").start();
      api.push(general("hello from General"));
      await until(() => replies().length === 1);
      assert.deepEqual(replies(), ["→ sent to A"]);
      const inbox = readFileSync(join(dir, "inbox", "s1.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(inbox.length, 1);
      assert.equal(inbox[0].message.text, "hello from General");
      assert.equal(inbox[0].flock_thread, 11);
    });

    it("several publishing: a list of their topics' links, routed nowhere; a session off, closed or dead isn't counted", async () => {
      registerTopic(dir, 12, { sessionId: "s2", cwd: "/r/b", title: "B", state: "open", chatId: 42, publishing: true, pid: process.pid });
      registerTopic(dir, 13, { sessionId: "s3", cwd: "/r/c", title: "C", state: "open", chatId: 42, publishing: false, pid: process.pid });
      registerTopic(dir, 14, { sessionId: "s4", cwd: "/r/d", title: "D", state: "closed", chatId: 42 });
      registerTopic(dir, 15, { sessionId: "s5", cwd: "/r/e", title: "E", state: "open", chatId: 42, publishing: true, pid: spawnSync(process.execPath, ["-e", ""]).pid });
      poller("a").start();
      api.push(general("which one?"));
      await until(() => replies().length === 1);
      assert.equal(replies()[0], "Several sessions publish; write in one of their topics:\nA: t.me/flock27_bot/11\nB: t.me/flock27_bot/12");
      assert.equal(existsSync(join(dir, "inbox", "s1.jsonl")), false);
      assert.equal(existsSync(join(dir, "inbox", "s2.jsonl")), false);
      assert.deepEqual(ids(join(dir, "inbox", "_unrouted.jsonl")).length, 1);
    });

    it("rv-42: the one publishing session is an older pi-flock (no General-input support): no `sent`, its topic's link instead", async () => {
      // The beforeEach route: written by an older version (no publishing, pid or generalInput); its consumer would drop the stamp.
      poller("a").start();
      api.push(general("hello?"));
      await until(() => replies().length === 1);
      assert.deepEqual(replies(), ["A runs an older pi-flock that can't take messages from here; write in its topic: t.me/flock27_bot/11"]);
      assert.equal(existsSync(join(dir, "inbox", "s1.jsonl")), false);
      assert.equal(ids(join(dir, "inbox", "_unrouted.jsonl")).length, 1);
    });

    it("none publishing: `no session is publishing`, routed nowhere", async () => {
      registerTopic(dir, 11, { sessionId: "s1", cwd: "/r/a", title: "A", state: "open", chatId: 42, publishing: false });
      poller("a").start();
      api.push(general("anyone?"));
      await until(() => replies().length === 1);
      assert.deepEqual(replies(), ["no session is publishing"]);
      assert.equal(existsSync(join(dir, "inbox", "s1.jsonl")), false);
    });
  });

  it("rv-26: an instant empty reply is throttled to one poll per second; stop cuts the wait", async () => {
    api.on("getUpdates", () => ({ ok: true, result: [] }));
    const a = poller("a", { timing: { ...FAST, minPollMs: 1_000 } }).start();
    await until(() => getUpdates().length > 0);
    const first = getUpdates().length;
    await sleep(2_000);
    // An upper bound on requests: a slow machine only makes fewer.
    const extra = getUpdates().length - first;
    assert.ok(extra <= 3, `${extra} requests in 2 s`);
    await a.stop();
    // With a wait far longer than the test may run, stop must cut it short to return at all.
    const slow = poller("b", { timing: { ...FAST, minPollMs: 600_000 } }).start();
    await until(() => spans.some((span) => span.poller === "b" && span.end !== undefined));
    const stopping = Date.now();
    await slow.stop();
    assert.ok(Date.now() - stopping < 600_000);
  });
});
