// rv-68 on TG-8: the flood gate's review findings, one failing-first test each, plus invariants 3, 4 and 5.
import "./helpers.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createBotClient, TelegramError } from "../pi-extension/telegram/client.ts";
import { FLOOD_FILE, MAX_FLOOD_MS, noteFlood, readFlood } from "../pi-extension/telegram/flood.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { runTelegram, stopTelegram, telegramIndicator } from "../pi-extension/telegram/command.ts";
import { telegramFailing, telegramOk } from "../pi-extension/telegram/health.ts";
import { TopicSession, type TopicHost, type TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, fakeBotApi, SEND_ALL, until, type FakeBotApi } from "./telegram-fake.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tooMany = (seconds: number) => ({ ok: false, error_code: 429, description: `Too Many Requests: retry after ${seconds}`, parameters: { retry_after: seconds } });
const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("rv-68: TG-8 review fixes", () => {
  let api: FakeBotApi;
  let dir: string;
  let sessions: TopicSession[];
  let notes: Array<{ lead: string; text: string; type?: string }>;
  const client = () => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN, dir });
  const requests = (method: string) => api.requests.filter((req) => req.method === method);
  const log = () => (existsSync(join(dir, "telegram.log")) ? readFileSync(join(dir, "telegram.log"), "utf8") : "");
  const writeGate = (gate: object) => writeFileSync(join(dir, FLOOD_FILE), JSON.stringify(gate));
  const endGate = () => rmSync(join(dir, FLOOD_FILE), { force: true });
  const thrown = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      return error as TelegramError;
    }
    assert.fail("expected a throw");
  };
  function host(sessionId = "lead-1") {
    let card = ["card v1"];
    const saves: TopicState[] = [];
    const value: TopicHost = {
      sessionId, cwd: `/r/${sessionId}`, ticket: () => "ABC-1", card: () => card, summary: () => "ended",
      saved: () => saves.at(-1), save: (state) => void saves.push(state), notify: () => SEND_ALL, /* TG-10: tests of the sending itself */
    };
    return { host: value, setCard: (text: string) => void (card = [text]) };
  }
  const topic = (h: TopicHost, publish: { gapMs?: number } = { gapMs: 10 }) => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-17T00:00:00.000Z" });
    const made = new TopicSession({ client: client(), dir, chatId: 42, host: h, notify: (text, type) => void notes.push({ lead: h.sessionId, text, type }), everyMs: 100, nameEveryMs: 100, publish });
    sessions.push(made);
    return made;
  };
  const warnings = (lead?: string) => notes.filter((note) => /flood control/.test(note.text) && (!lead || note.lead === lead));

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-rv68-")), "telegram");
    mkdirSync(dir, { recursive: true });
    sessions = [];
    notes = [];
    telegramOk("topic");
  });
  afterEach(async () => {
    for (const item of sessions) item.stop();
    await stopTelegram("reload");
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  describe("1: short 429s", () => {
    it("are retried once, not in a loop", async () => {
      api.on("sendMessage", () => tooMany(1));
      const error = await thrown(() => client().call("sendMessage", { chat_id: 42, text: "x" }));
      assert.equal(error.code, 429);
      assert.equal(requests("sendMessage").length, 2, "the try and one retry");
    });

    it("a card edit goes back to its coalescer: after the wait the latest card goes, not the payload from before it", async () => {
      const { host: h, setCard } = host();
      const session = topic(h);
      await session.on();
      const before = requests("editMessageText").length;
      let refused = 0;
      api.on("editMessageText", (params) => (refused++ === 0 ? tooMany(1) : { ok: true, result: { message_id: params.message_id } }));
      setCard("card v2");
      const refreshing = session.refresh();
      await sleep(200);
      setCard("card v3");
      await refreshing;
      await until(() => requests("editMessageText").length >= before + 2, 5_000, "the edit after the wait");
      await sleep(1_500);
      assert.deepEqual(requests("editMessageText").slice(before).map((req) => req.params.text), ["<pre>card v2</pre>", "<pre>card v3</pre>"]);
    });

    it("a rename goes back to its coalescer: after the wait the name wanted then goes", async () => {
      const { host: h } = host();
      const session = topic(h);
      await session.on();
      let refused = 0;
      api.on("editForumTopic", () => (refused++ === 0 ? tooMany(1) : { ok: true, result: true }));
      session.setState("🦆");
      await sleep(200);
      session.setState("🙋");
      await until(() => requests("editForumTopic").length >= 2, 5_000, "the rename after the wait");
      await sleep(1_500);
      assert.deepEqual(requests("editForumTopic").map((req) => req.params.name), ["🦆 ABC-1 · lead-1", "🙋 ABC-1 · lead-1"]);
    });
  });

  it("2: a short gate opened during the pacing sleep is waited out, not dropped", async () => {
    const { host: h } = host();
    const session = topic(h, { gapMs: 400 });
    await session.on();
    const sends = () => requests("sendMessage").map((req) => req.params.text).filter((text) => /^e\d/.test(text));
    session.out!.event("e1");
    session.out!.event("e2");
    await until(() => sends().length === 1, 5_000, "e1");
    await sleep(100);
    noteFlood(dir, "sendMessage", 0.6);
    await until(() => sends().length === 2, 5_000, "e2 after the short gate");
    assert.deepEqual(sends(), ["e1", "e2"]);
    assert.equal(requests("sendMessage").filter((req) => /^⏸/.test(req.params.text)).length, 0, "nothing was dropped");
  });

  describe("3 and invariant 5: a lead that observes another's gate says so, once per gate per lead", () => {
    it("a dropped event, a waiting card and a waiting name each surface the gate; each lead warns once", async () => {
      const a = host("lead-a");
      const b = host("lead-b");
      const leadA = topic(a.host);
      const leadB = topic(b.host);
      await leadA.on();
      await leadB.on();
      telegramOk("topic");
      // Another process's 429.
      noteFlood(dir, "editMessageText", 600);
      const calls = api.requests.length;
      leadA.out!.event("an event");
      a.setCard("card v2");
      await leadA.refresh();
      leadB.setState("🦆");
      b.setCard("card v2");
      await leadB.refresh();
      leadA.out!.event("another");
      await sleep(300);
      assert.equal(api.requests.length, calls, "no call during the gate");
      assert.equal(warnings("lead-a").length, 1, "lead A: one warning");
      assert.equal(warnings("lead-b").length, 1, "lead B: one warning");
      assert.match(warnings("lead-a")[0].text, /^Telegram paused by flood control until \d\d:\d\d/);
      assert.ok(telegramFailing(), "the health path knows");
      // A new gate period: one more each.
      writeGate({ until: Date.now() - 1, method: "x", at: Date.now() - 10_000 });
      noteFlood(dir, "sendMessage", 600);
      leadA.out!.event("x");
      a.setCard("card v3");
      await leadB.refresh();
      b.setCard("card v3");
      await leadB.refresh();
      await sleep(200);
      assert.equal(warnings("lead-a").length, 2);
      assert.equal(warnings("lead-b").length, 2);
    });

    it("the telegram switch shows the shared gate while this lead publishes", async () => {
      const { host: h } = host();
      savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-17T00:00:00.000Z" });
      await runTelegram("on", { notify: () => {} }, { baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-1", topic: h, cardEveryMs: 60_000, publish: { gapMs: 10 } });
      telegramOk("topic");
      assert.equal(telegramIndicator(dir), "on");
      noteFlood(dir, "editMessageText", 600);
      assert.equal(telegramIndicator(dir), "error", "another lead's gate, seen without a call");
      endGate();
      assert.equal(telegramIndicator(dir), "on");
    });
  });

  describe("4 and invariant 3: the drop count", () => {
    // TG-10: `⏸` is said only for drops that would have rung: these event lines ring.
    const ringing = () => ({ ...host().host, notify: () => ({ ...SEND_ALL, kinds: { ...SEND_ALL.kinds, events: "ring" as const } }) });
    it("counts the failed send that opened the gate, not only the queued ones", async () => {
      const h = ringing();
      const session = topic(h, { gapMs: 50 });
      await session.on();
      api.on("sendMessage", (params) => (/^e1/.test(params.text) ? tooMany(600) : { ok: true, result: { message_id: 7000 + requests("sendMessage").length } }));
      session.out!.event("e1");
      session.out!.event("e2");
      await sleep(400);
      endGate();
      session.out!.event("e3");
      await until(() => requests("sendMessage").some((req) => req.params.text === "e3"), 5_000, "e3");
      const texts = requests("sendMessage").map((req) => req.params.text).filter((text) => /^(⏸|e[23])/.test(text));
      assert.match(texts[0], /^⏸ 2 message\(s\) not sent/);
      assert.equal(texts[1], "e3");
    });

    it("is cleared only once Telegram took the summary, and survives a reload", async () => {
      const h = ringing();
      const session = topic(h, { gapMs: 50 });
      await session.on();
      let summaries = 0;
      api.on("sendMessage", (params) => {
        if (/^⏸/.test(params.text) && summaries++ === 0) return { ok: false, error_code: 400, description: "Bad Request: refused once" };
        return { ok: true, result: { message_id: 7000 + requests("sendMessage").length } };
      });
      writeGate({ until: Date.now() + 600_000, method: "sendMessage", at: Date.now() });
      session.out!.event("d1");
      session.out!.event("d2");
      await sleep(300);
      endGate();
      session.out!.event("e1");
      await until(() => requests("sendMessage").some((req) => req.params.text === "e1"), 5_000, "e1");
      // The summary failed: its count stays, and a reload keeps it.
      session.stop();
      const again = topic(h, { gapMs: 50 });
      await again.on();
      again.out!.event("e2");
      await until(() => requests("sendMessage").some((req) => req.params.text === "e2"), 5_000, "e2");
      const texts = requests("sendMessage").map((req) => req.params.text);
      const summaryTexts = texts.filter((text) => /^⏸/.test(text));
      assert.equal(summaryTexts.length, 2, "tried, refused, tried again after the reload");
      assert.match(summaryTexts[1], /^⏸ 2 message\(s\) not sent/);
      assert.ok(texts.indexOf(summaryTexts[1]) < texts.indexOf("e2"), "before the next message");
      // Confirmed: nothing more to say.
      again.out!.event("e3");
      await until(() => requests("sendMessage").some((req) => req.params.text === "e3"), 5_000, "e3");
      assert.equal(requests("sendMessage").filter((req) => /^⏸/.test(req.params.text)).length, 2);
    });
  });

  it("5: owed edits and a budget warning go at the gate's expiry by themselves (an idle solo lead, no further call)", async () => {
    const { host: h } = host();
    const session = topic(h, { gapMs: 20 });
    await session.on();
    session.out!.ask("approval", "launch-1", "Launch api?");
    await until(() => requests("sendMessage").some((req) => /Launch api/.test(req.params.text)), 5_000, "the ask");
    const edits = () => requests("editMessageText").filter((req) => /approved/.test(req.params.text));
    // A long gate (over the 5 s that is waited out): it ends on its own clock.
    noteFlood(dir, "editMessageText", 6);
    session.edits!.done("launch-1", "✓ approved in TUI");
    const budget = session.out!.budget("💸 Budget: 80 %");
    await sleep(300);
    assert.equal(edits().length, 0);
    assert.equal(await budget, true, "the warning went after the gate, its promise says so");
    assert.equal(edits().length, 1, "the owed edit went too");
    assert.ok(requests("sendMessage").some((req) => /Budget: 80/.test(req.params.text)));
  });

  describe("6: the lock behind flood.json", () => {
    const lockScript = (lock: string) => `import { withFileLockSync } from ${JSON.stringify(join(ROOT, "pi-extension/telegram/files.ts"))}; console.log(withFileLockSync(${JSON.stringify(lock)}, () => "got it", 500));`;
    it("a malformed or future-dated stale lock is broken, never waited on forever", () => {
      for (const content of ["{not json", JSON.stringify({ pid: process.pid, at: Date.now() + 86_400_000 })]) {
        const lock = join(dir, "x.lock");
        writeFileSync(lock, content);
        utimesSync(lock, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
        const run = spawnSync(process.execPath, ["--input-type=module", "-e", lockScript(lock)], { timeout: 10_000, encoding: "utf8" });
        assert.equal(run.stdout.trim(), "got it", `${content}: ${run.stderr}`);
        assert.equal(existsSync(lock), false);
      }
    });

    it("breaking a stale lock never unlinks a successor's lock", async () => {
      const { breakStaleLock } = await import("../pi-extension/telegram/files.ts");
      const lock = join(dir, "y.lock");
      writeFileSync(lock, "{not json");
      const stale = statSync(lock).ino;
      // Someone else broke it and a successor holds it now.
      rmSync(lock);
      writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
      const successor = statSync(lock).ino;
      assert.notEqual(successor, stale);
      breakStaleLock(lock, stale);
      assert.equal(statSync(lock).ino, successor, "the successor's lock stays");
    });
  });

  describe("7 and invariant 4: max-merge in any order", () => {
    it("reverse writer order never shortens a capped gate", () => {
      const later = Date.now();
      noteFlood(dir, "editMessageText", 10 ** 9, later);
      const merged = noteFlood(dir, "sendMessage", 10 ** 9, later - 100);
      assert.equal(merged.gate.until, later + MAX_FLOOD_MS);
      assert.equal(readFlood(dir, later)!.until, later + MAX_FLOOD_MS, "read back uncut");
    });

    it("racing processes: the gate ends at the latest retry_after of them all", async () => {
      const waits = [30, 300, 120, 600, 60, 450, 10, 240];
      const script = (seconds: number) => `import { noteFlood } from ${JSON.stringify(join(ROOT, "pi-extension/telegram/flood.ts"))}; for (let i = 0; i < 20; i++) noteFlood(${JSON.stringify(dir)}, "m${seconds}", ${seconds} - i);`;
      const started = Date.now();
      await Promise.all(waits.map((seconds) => new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script(seconds)], { stdio: "inherit" });
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
      })));
      const gate = readFlood(dir)!;
      assert.ok(gate.until >= started + 600_000 && gate.until <= Date.now() + 600_000, "the longest wait wins");
      assert.equal(log().split("\n").filter((line) => /flood control: /.test(line)).length, 1, "one period, one line");
    });
  });

  it("8: a send-side 429 merged after a getUpdates 429 keeps the polling hold", async () => {
    noteFlood(dir, "getUpdates", 600);
    noteFlood(dir, "sendMessage", 60);
    const refused = await thrown(() => client().call("getUpdates", { timeout: 0 }));
    assert.match(refused.message, /flood-wait/);
    assert.equal(requests("getUpdates").length, 0, "a fresh client doesn't poll inside the hold");
    // Without a getUpdates 429, a send-side gate leaves polling alone.
    endGate();
    noteFlood(dir, "sendMessage", 600);
    await client().call("getUpdates", { timeout: 0 });
    assert.equal(requests("getUpdates").length, 1);
  });
});
