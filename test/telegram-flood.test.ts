// TG-8: Telegram flood control. A 429 with retry_after sets a gate in `flood.json` that every flock process honours:
// no Bot API call before it ends (getUpdates aside), the latest card and topic name go once after it, other messages
// are dropped with a count, and the TUI warning and telegram.log line come once per gate, not once per call.
import "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createBotClient, TelegramError } from "../pi-extension/telegram/client.ts";
import { FLOOD_FILE, MAX_FLOOD_MS, noteFlood, readFlood } from "../pi-extension/telegram/flood.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { runTelegram, stopTelegram } from "../pi-extension/telegram/command.ts";
import { checkSetup } from "../pi-extension/telegram/setup.ts";
import { TopicSession, type TopicHost, type TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, fakeBotApi, SEND_ALL, until, type FakeBotApi } from "./telegram-fake.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tooMany = (seconds: number) => ({ ok: false, error_code: 429, description: `Too Many Requests: retry after ${seconds}`, parameters: { retry_after: seconds } });
const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });

describe("TG-8: the shared flood gate", () => {
  let api: FakeBotApi;
  let dir: string;
  let sessions: TopicSession[];
  let notes: Array<{ text: string; type?: string }>;
  const ui = { notify: (text: string, type?: "info" | "warning" | "error") => void notes.push({ text, type }) };
  /** A client of its own, as another process would have: only the dir is shared. */
  const client = () => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN, dir });
  const calls = (method?: string) => api.requests.filter((req) => !method || req.method === method).length;
  const log = () => (existsSync(join(dir, "telegram.log")) ? readFileSync(join(dir, "telegram.log"), "utf8") : "");
  const writeGate = (gate: object) => writeFileSync(join(dir, FLOOD_FILE), JSON.stringify(gate));
  const endGate = () => rmSync(join(dir, FLOOD_FILE), { force: true });
  const error = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (caught) {
      return caught as TelegramError;
    }
    assert.fail("expected a throw");
  };
  function host() {
    let card = ["card v1"];
    const saves: TopicState[] = [];
    const value: TopicHost = {
      sessionId: "lead-1", cwd: "/r/api", ticket: () => "ABC-1", card: () => card, summary: () => "ended",
      saved: () => saves.at(-1), save: (state) => void saves.push(state),
      // TG-10: these test the sending itself: every event line and reply goes (and the reply rings, so the drop is said).
      notify: () => SEND_ALL,
    };
    return { host: value, setCard: (text: string) => void (card = [text]) };
  }
  const topic = (h: TopicHost, extra: { everyMs?: number; nameEveryMs?: number } = {}) => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-17T00:00:00.000Z" });
    const made = new TopicSession({ client: client(), dir, chatId: 42, host: h, notify: ui.notify, everyMs: extra.everyMs ?? 100, nameEveryMs: extra.nameEveryMs ?? 100, publish: { gapMs: 10 } });
    sessions.push(made);
    return made;
  };

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg8-")), "telegram");
    mkdirSync(dir, { recursive: true });
    sessions = [];
    notes = [];
  });
  afterEach(async () => {
    for (const item of sessions) item.stop();
    await stopTelegram("reload");
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("a 429 sets the gate without a retry loop; another client on the same dir makes no network call before `until`", async () => {
    api.on("editMessageText", () => tooMany(120));
    const started = Date.now();
    const first = await error(() => client().call("editMessageText", { chat_id: 42, message_id: 1, text: "x" }));
    assert.equal(first.code, 429);
    assert.equal(calls("editMessageText"), 1, "one try: a long retry_after is not waited out in the call");
    assert.ok(Date.now() - started < 2_000);
    const gate = readFlood(dir)!;
    assert.ok(gate.until >= started + 120_000 && gate.until <= Date.now() + 120_000, "until = now + retry_after");
    assert.equal(gate.method, "editMessageText");
    assert.equal(first.floodUntil, gate.until);

    // A second process: a separate client, reading the same dir.
    const before = calls();
    for (const method of ["sendMessage", "editForumTopic", "getMe", "editMessageText"]) {
      const refused = await error(() => client().call(method, { chat_id: 42 }));
      assert.match(refused.message, /flood-wait until \d\d:\d\d/);
      assert.equal(refused.floodUntil, gate.until);
    }
    assert.equal(calls(), before, "no network call while gated");
    // getUpdates still goes: Telegram answered it through both bans in telegram.log.
    await client().call("getUpdates", { timeout: 0 });
    assert.equal(calls("getUpdates"), 1);
  });

  it("a short 429 (≤ 5 s) is waited out once in the call, then the call goes", async () => {
    let tries = 0;
    api.on("sendMessage", () => (++tries === 1 ? tooMany(1) : { ok: true, result: { message_id: 9 } }));
    const started = Date.now();
    assert.deepEqual(await client().call("sendMessage", { chat_id: 42, text: "x" }), { message_id: 9 });
    assert.equal(tries, 2);
    assert.ok(Date.now() - started >= 950, "not before until");
    assert.equal(readFlood(dir), undefined, "the gate it set is over");
  });

  it("max-merge: a shorter 429 never shortens the gate; the 48 h cap holds on write and on read", () => {
    const now = Date.now();
    const long = noteFlood(dir, "editMessageText", 600, now);
    assert.equal(long.opened, true);
    const short = noteFlood(dir, "sendMessage", 10, now + 1_000);
    assert.equal(short.opened, false, "same gate period");
    assert.equal(short.gate.until, now + 600_000, "the later until is kept");
    assert.equal(short.gate.since, now);
    assert.equal(noteFlood(dir, "sendMessage", 10 ** 9, now).gate.until, now + MAX_FLOOD_MS, "a huge retry_after is capped at 48 h");
    writeGate({ until: now + 100 * 3_600_000, method: "x", at: now });
    assert.equal(readFlood(dir, now)!.until, now + MAX_FLOOD_MS, "a file past 48 h is read capped");
    assert.equal(readFlood(dir, now + MAX_FLOOD_MS + 1), undefined, "and ends there");
  });

  it("a corrupt, foreign or missing flood.json is no gate: calls go", async () => {
    for (const content of ["{not json", "[]", "null", JSON.stringify({ until: "soon", at: Date.now() }), JSON.stringify({ until: Date.now() + 1e9, at: Date.now() + 10 * 86_400_000 })]) {
      writeFileSync(join(dir, FLOOD_FILE), content);
      assert.equal(readFlood(dir), undefined, content);
      await client().call("getMe");
    }
    endGate();
    await client().call("getMe");
    assert.equal(calls("getMe"), 6);
  });

  it("a 429 after `until` extends the gate (a new period), with one try and no loop", async () => {
    const now = Date.now();
    writeGate({ until: now - 1_000, method: "editMessageText", at: now - 60_000, since: now - 60_000 });
    let tries = 0;
    api.on("editMessageText", () => (tries++, tooMany(50)));
    const failed = await error(() => client().call("editMessageText", { chat_id: 42, message_id: 1, text: "x" }));
    assert.equal(failed.code, 429);
    await sleep(300);
    assert.equal(tries, 1, "the first call after until goes, once");
    const gate = readFlood(dir)!;
    assert.ok(gate.until >= now + 50_000);
    assert.ok(gate.since >= now, "a new gate period");
    await error(() => client().call("editMessageText", { chat_id: 42, message_id: 1, text: "x" }));
    assert.equal(tries, 1, "extended: refused locally");
  });

  it("coalescing: during the gate the card and the name wait; after it only the latest of each goes, once", async () => {
    const { host: h, setCard } = host();
    const session = topic(h);
    await session.on();
    session.setState("🦆");
    await until(() => api.topics.get([...api.topics.keys()][0])?.name.startsWith("🦆") === true, 5_000, "first name");
    const edits = () => api.requests.filter((req) => req.method === "editMessageText");
    const renames = () => api.requests.filter((req) => req.method === "editForumTopic");
    const [editsBefore, renamesBefore] = [edits().length, renames().length];
    noteFlood(dir, "editMessageText", 1.5);
    for (const [text, state] of [["card v2", "🙋"], ["card v3", "🏁"], ["card v4", "🙋"]]) {
      setCard(text);
      session.setState(state);
      await session.refresh();
      await sleep(150);
    }
    assert.equal(edits().length, editsBefore, "no card edit during the gate");
    assert.equal(renames().length, renamesBefore, "no rename during the gate");
    await until(() => edits().length > editsBefore && renames().length > renamesBefore, 5_000, "the edits after the gate");
    await sleep(500);
    assert.deepEqual(edits().slice(editsBefore).map((req) => req.params.text), ["<pre>card v4</pre>"], "one card edit, the latest");
    assert.deepEqual(renames().slice(renamesBefore).map((req) => req.params.name), ["🙋 ABC-1 · api"], "one rename, the latest");
    assert.equal(notes.filter((note) => /flood/.test(note.text)).length, 1, "rv-68: held back for the gate: said once");
  });

  it("events and replies during a long gate are dropped with a count, not queued; one line says so after it", async () => {
    const { host: h } = host();
    const session = topic(h);
    await session.on();
    const sends = () => api.requests.filter((req) => req.method === "sendMessage");
    const before = sends().length;
    writeGate({ until: Date.now() + 600_000, method: "sendMessage", at: Date.now() });
    for (let i = 0; i < 5; i++) session.out!.event(`event ${i}`);
    session.out!.reply("a reply");
    await sleep(300);
    assert.equal(sends().length, before, "nothing sent during the gate");
    endGate();
    session.out!.event("after");
    await until(() => sends().length >= before + 2, 5_000, "the summary and the next event");
    await sleep(200);
    const texts = sends().slice(before).map((req) => req.params.text);
    assert.equal(texts.length, 2, "the dropped ones never go: no burst after the gate");
    assert.match(texts[0], /^⏸ 6 message\(s\) not sent here \(Telegram's rate limits, or flock stopped before they went\)/);
    assert.equal(texts[1], "after");
    assert.match(log(), /topic flood control: said 6 message\(s\) dropped while paused/);
  });

  it("one TUI warning and one telegram.log line per gate period, not one per refused call", async () => {
    const { host: h, setCard } = host();
    const session = topic(h);
    await session.on();
    api.on("editMessageText", () => tooMany(3_600));
    setCard("card v2");
    await session.refresh();
    // Refused calls from every path: the card, a send, a rename.
    setCard("card v3");
    await session.refresh();
    session.out!.event("an event");
    session.setState("🦆");
    await sleep(400);
    await client().call("sendMessage", { chat_id: 42, text: "x" }).catch(() => {});
    const warnings = notes.filter((note) => /flood control/.test(note.text));
    assert.equal(warnings.length, 1, "one warning");
    assert.match(warnings[0].text, /^Telegram paused by flood control until \d\d:\d\d/);
    assert.equal(warnings[0].type, "warning");
    assert.equal(log().split("\n").filter((line) => /flood/.test(line)).length, 1, "one log line");
    assert.doesNotMatch(log(), /topic \w+ failed/, "no per-call failure lines");
    assert.equal(api.requests.filter((req) => req.method === "editMessageText").length, 1, "one 429, then nothing");
    for (const text of [log(), warnings[0].text]) assert.ok(!text.includes(FAKE_TOKEN) && !text.includes(dir), "no token, no path");

    // The gate ends; the next 429 opens a new period: one more of each.
    writeGate({ until: Date.now() - 1, method: "editMessageText", at: Date.now() - 10_000 });
    setCard("card v4");
    await session.refresh();
    await sleep(200);
    assert.equal(notes.filter((note) => /flood control/.test(note.text)).length, 2);
    assert.equal(log().split("\n").filter((line) => /flood control: /.test(line)).length, 2);
  });

  it("/fl telegram status and setup step 2 report the gate; setup makes no getMe during it", async () => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-17T00:00:00.000Z" });
    writeGate({ until: Date.now() + 3_600_000, method: "editMessageText", at: Date.now() });
    await runTelegram("status", ui, { baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-1" });
    assert.match(notes.at(-1)!.text, /flood {5}Telegram paused by flood control until \d\d:\d\d · a 429 on editMessageText/);
    assert.equal(notes.at(-1)!.type, "warning");
    const steps = await checkSetup({ baseUrl: api.baseUrl, dir, sessionId: "lead-1", token: keychain, relaySecret: async () => undefined, lead: false });
    const step2 = steps.find((item) => item.id === "baseUrl")!;
    assert.equal(step2.state, "warn");
    assert.match(step2.detail, /Telegram paused by flood control until \d\d:\d\d \(a 429 on editMessageText\)/);
    assert.equal(calls("getMe"), 0, "no Bot API call during the gate");
  });
});
