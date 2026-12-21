// TG-9: the chat-wide pacer. Every lead's sends to the paired chat reserve a slot in one shared `pace.json`, so a burst
// across leads stays under Telegram's per-chat limit; a card or topic name yields to queued messages; a corrupt file,
// clock skew, a quit and the TG-8 flood gate never block a send for good or let slots pile up.
import "./helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createBotClient, type CallOptions } from "../pi-extension/telegram/client.ts";
import { FLOOD_FILE, isFlood } from "../pi-extension/telegram/flood.ts";
import { isPaced, isPacedMethod, MAX_PACE_WAIT_MS, PACE_FILE, PACE_GAP_MS, pacing, reserveSlot } from "../pi-extension/telegram/pace.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { registerTopic } from "../pi-extension/telegram/inbox.ts";
import { Poller } from "../pi-extension/telegram/poller.ts";
import { TopicSession, type TopicHost, type TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, privateMessage, until, type FakeBotApi } from "./telegram-fake.ts";

const here = dirname(fileURLToPath(import.meta.url));
const GAP = PACE_GAP_MS;
const T0 = 1_800_000_000_000;

let dir: string;
const paceNext = () => (JSON.parse(readFileSync(join(dir, PACE_FILE), "utf8")) as { next: number }).next;
const writeNext = (next: number) => writeFileSync(join(dir, PACE_FILE), JSON.stringify({ next }));
const log = () => (existsSync(join(dir, "telegram.log")) ? readFileSync(join(dir, "telegram.log"), "utf8") : "");

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "flock-tg9-")), "telegram");
  mkdirSync(dir, { recursive: true });
  pacing.gapMs = GAP;
});
afterEach(() => {
  mock.timers.reset();
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

describe("TG-9: the chat-wide pacer, on fake time", () => {
  /** What reached the network: the method and the (fake) time it went. */
  let sent: Array<{ method: string; at: number; lead: string }>;
  /** A lead's client: its own reserver, only the dir shared; the network is a fetch that answers at once. */
  const lead = (name: string) => createBotClient({
    baseUrl: "http://127.0.0.1:9", token: FAKE_TOKEN, dir,
    fetch: async (url) => {
      sent.push({ method: String(url).split("/").at(-1)!, at: Date.now(), lead: name });
      return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 });
    },
  });
  /** Moves fake time on in steps, letting each step's promises settle (setImmediate is real). */
  const advance = async (ms: number, step = 250) => {
    for (let done = 0; done < ms; done += step) {
      mock.timers.tick(Math.min(step, ms - done));
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const outcome = (promise: Promise<unknown>) => promise.then(() => "sent", (error) => error);

  beforeEach(() => {
    sent = [];
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  });

  it("two leads, 10 sends each in one burst: unique slots, never closer than the gap, spread over ~20 gaps", async () => {
    const [a, b] = [lead("a"), lead("b")];
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 10; i++) calls.push(a.call("sendMessage", { chat_id: 42, text: `a${i}` }), b.call("sendMessage", { chat_id: 42, text: `b${i}` }));
    await settle();
    assert.equal(sent.length, 1, "only the first slot is now");
    await advance(20 * GAP);
    await Promise.all(calls);
    assert.equal(sent.length, 20);
    const times = sent.map((item) => item.at).sort((x, y) => x - y);
    assert.equal(new Set(times).size, 20, "every slot unique");
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= GAP, `slot ${i} is ${times[i] - times[i - 1]} ms after the one before`);
    assert.equal(times.at(-1)! - times[0], 19 * GAP, "the burst is spread over 20 slots");
    assert.equal(paceNext(), T0 + 20 * GAP);
    assert.deepEqual(new Set(sent.map((item) => item.lead)), new Set(["a", "b"]));
  });

  it("a card update behind queued messages yields (no call) and doesn't delay them; within one gap it goes", async () => {
    const [other, mine] = [lead("other"), lead("mine")];
    const queued = [0, 1, 2].map((i) => other.call("sendMessage", { chat_id: 42, text: `m${i}` }));
    await settle();
    const before = paceNext();
    assert.equal(before, T0 + 3 * GAP);
    const card = await outcome(mine.call("editMessageText", { chat_id: 42, message_id: 1, text: "card" }, { pace: { coalesce: true } }));
    assert.ok(isPaced(card), "the card yields");
    assert.equal(paceNext(), before, "it took no slot");
    const message = mine.call("sendMessage", { chat_id: 42, text: "next message" });
    await advance(3 * GAP);
    await Promise.all([...queued, message]);
    assert.deepEqual(sent.map((item) => [item.method, item.at - T0]), [["sendMessage", 0], ["sendMessage", GAP], ["sendMessage", 2 * GAP], ["sendMessage", 3 * GAP]], "the messages keep their slots");
    // Behind at most one gap, the card takes its slot.
    const later = mine.call("editMessageText", { chat_id: 42, message_id: 1, text: "card" }, { pace: { coalesce: true } });
    await advance(GAP);
    await later;
    assert.deepEqual([sent.at(-1)!.method, sent.at(-1)!.at - T0], ["editMessageText", 4 * GAP]);
  });

  it("a corrupt or unreadable pace.json doesn't block a send: unpaced, logged once, and a corrupt one is written again", async () => {
    const client = lead("a");
    writeFileSync(join(dir, PACE_FILE), "{not json");
    await client.call("sendMessage", { chat_id: 42, text: "x" });
    assert.equal(sent.at(-1)!.at, T0, "no wait");
    assert.equal(paceNext(), T0 + GAP, "written again");
    writeFileSync(join(dir, PACE_FILE), "[1,2");
    await client.call("sendMessage", { chat_id: 42, text: "y" });
    assert.equal(log().split("\n").filter((line) => /corrupt/.test(line)).length, 1, "logged once");
    rmSync(join(dir, PACE_FILE));
    mkdirSync(join(dir, PACE_FILE));
    await client.call("sendMessage", { chat_id: 42, text: "z" });
    await client.call("sendMessage", { chat_id: 42, text: "z2" });
    assert.equal(sent.length, 4, "all sent");
    assert.equal(sent.at(-1)!.at, T0);
    assert.equal(log().split("\n").filter((line) => /unusable \(EISDIR\)/.test(line)).length, 1, "logged once");
    assert.ok(!log().includes(dir), "no path in the log");
  });

  it("a slot more than 5 minutes ahead (clock skew) is clamped to now + gap", async () => {
    writeNext(T0 + 10 * 60_000);
    const call = lead("a").call("sendMessage", { chat_id: 42, text: "x" });
    await settle();
    assert.equal(paceNext(), T0 + 2 * GAP, "the clamped slot is now + gap; next one gap past it");
    await advance(GAP);
    await call;
    assert.equal(sent[0].at, T0 + GAP);
    assert.match(log(), /clamped to one gap/);
  });

  it("a message past the 60 s bound fails as paced at once, takes no slot", async () => {
    writeNext(T0 + MAX_PACE_WAIT_MS + 1);
    const error = await outcome(lead("a").call("sendMessage", { chat_id: 42, text: "x" }));
    assert.ok(isPaced(error));
    assert.equal(sent.length, 0);
    assert.equal(paceNext(), T0 + MAX_PACE_WAIT_MS + 1);
  });

  it("an active flood gate: nothing is sent, no slot reserved; a slot met by a new gate is let go; none pile up past `until`", async () => {
    const client = lead("a");
    writeFileSync(join(dir, FLOOD_FILE), JSON.stringify({ until: T0 + 60_000, method: "sendMessage", at: T0 }));
    for (let i = 0; i < 5; i++) assert.ok(isFlood(await outcome(client.call("sendMessage", { chat_id: 42, text: `${i}` }))));
    assert.equal(sent.length, 0);
    assert.ok(!existsSync(join(dir, PACE_FILE)), "no slot reserved during the gate");
    await advance(60_000);
    // A send waiting for its slot when a gate starts: the slot is let go, no call.
    writeNext(Date.now() + GAP);
    const waiting = outcome(client.call("sendMessage", { chat_id: 42, text: "w" }));
    await settle();
    writeFileSync(join(dir, FLOOD_FILE), JSON.stringify({ until: Date.now() + 30_000, method: "sendMessage", at: Date.now() }));
    await advance(GAP);
    assert.ok(isFlood(await waiting));
    assert.equal(sent.length, 0);
    await advance(30_000);
    // After the gate: slots from before it are in the past; the next send goes at once.
    const after = Date.now();
    await client.call("sendMessage", { chat_id: 42, text: "after" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].at, after);
  });

  it("getUpdates, getMe, getChat and answerCallbackQuery are not paced; the posting methods are", async () => {
    writeNext(T0 + 50_000);
    const client = lead("a");
    for (const method of ["getUpdates", "getMe", "getChat", "answerCallbackQuery"]) await client.call(method, {}, {} as CallOptions);
    assert.deepEqual(sent.map((item) => [item.method, item.at]), [["getUpdates", T0], ["getMe", T0], ["getChat", T0], ["answerCallbackQuery", T0]]);
    assert.equal(paceNext(), T0 + 50_000, "no slot taken");
    for (const method of ["sendMessage", "editMessageText", "editForumTopic", "pinChatMessage", "sendDocument", "sendPhoto", "createForumTopic", "closeForumTopic", "reopenForumTopic", "deleteMessage", "setMessageReaction", "setChatMenuButton"]) assert.ok(isPacedMethod(method), method);
    for (const method of ["getUpdates", "getMe", "getChat", "answerCallbackQuery", "setMySettings"]) assert.ok(!isPacedMethod(method), method);
  });
});

describe("TG-9: the chat-wide pacer, across processes", () => {
  it("two lead processes reserving 10 slots each at once: unique, ordered, a gap apart", async () => {
    const startAt = Date.now() + 1_500;
    const run = () => new Promise<Array<{ at: number }>>((resolve, reject) => {
      const child = spawn(process.execPath, [join(here, "telegram-pace-child.ts"), dir, "10", String(startAt)], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child exited ${code}`))));
    });
    const [a, b] = await Promise.all([run(), run()]);
    for (const own of [a, b]) {
      assert.equal(own.length, 10);
      for (let i = 1; i < own.length; i++) assert.ok(own[i].at > own[i - 1].at, "each process's slots in order");
    }
    const times = [...a, ...b].map((slot) => slot.at).sort((x, y) => x - y);
    assert.equal(new Set(times).size, 20, "unique");
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= GAP, `${times[i] - times[i - 1]} ms apart`);
    assert.ok(times.at(-1)! - times[0] >= 19 * GAP && times.at(-1)! - times[0] < 19 * GAP + 1_000, "spread over ~20 gaps");
    assert.equal(paceNext(), times.at(-1)! + GAP);
  });

  it("concurrent reservers in one process take each slot once (the lock and the atomic write)", () => {
    const slots = Array.from({ length: 20 }, () => reserveSlot(dir) as { at: number });
    const times = slots.map((slot) => slot.at);
    assert.equal(new Set(times).size, 20, "all within the 60 s bound, each once");
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= GAP);
  });
});

describe("TG-9: topics and the publisher under the pacer", () => {
  let api: FakeBotApi;
  let sessions: TopicSession[];
  const notes: string[] = [];
  const client = () => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN, dir });
  function host() {
    let card = ["card v1"];
    const saves: TopicState[] = [];
    const value: TopicHost = {
      sessionId: "lead-1", cwd: "/r/api", ticket: () => "ABC-1", card: () => card, summary: () => "ended",
      saved: () => saves.at(-1), save: (state) => void saves.push(state),
    };
    return { host: value, setCard: (text: string) => void (card = [text]) };
  }
  const topic = (h: TopicHost) => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-17T00:00:00.000Z" });
    const made = new TopicSession({ client: client(), dir, chatId: 42, host: h, notify: (text) => void notes.push(text), everyMs: 50, nameEveryMs: 50, publish: { gapMs: 10 } });
    sessions.push(made);
    return made;
  };
  beforeEach(async () => {
    api = await fakeBotApi();
    sessions = [];
  });
  afterEach(async () => {
    for (const item of sessions) item.stop();
    await api.close();
  });

  it("a card refresh and a rename behind another lead's queued messages wait for them, and the latest of each goes after", async () => {
    pacing.gapMs = 100;
    const { host: h, setCard } = host();
    const session = topic(h);
    await session.on();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const edits = () => api.requests.filter((req) => req.method === "editMessageText");
    // Another lead has 5 messages queued in the chat.
    const other = client();
    const queued = [0, 1, 2, 3, 4].map((i) => other.call("sendMessage", { chat_id: 42, text: `m${i}` }));
    const renames = () => api.requests.filter((req) => req.method === "editForumTopic");
    setCard("card v2");
    session.setState("🦆");
    await session.refresh();
    setCard("card v3");
    session.setState("🙋");
    await session.refresh();
    assert.equal(edits().length, 0, "the card yields");
    assert.equal(renames().length, 0, "the name yields");
    await Promise.all(queued);
    await until(() => edits().length > 0 && renames().length > 0, 5_000, "the card and the name after the messages");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(edits().map((req) => req.params.text), ["<pre>card v3</pre>"], "one edit, the latest");
    assert.deepEqual(renames().map((req) => req.params.name), ["🙋 ABC-1 · api"], "one rename, the latest");
    const lastMessage = api.requests.filter((req) => req.method === "sendMessage" && /^m\d$/.test(req.params.text)).at(-1)!;
    assert.ok(edits()[0].at! >= lastMessage.at! && renames()[0].at! >= lastMessage.at!, "after the queued messages");
    assert.doesNotMatch(log(), /failed/, "a yield is no failure");
  });

  it("the poller keeps polling while its reply waits for a chat slot; a stop ends that wait", async () => {
    registerTopic(dir, 11, { sessionId: "s1", cwd: "/r/a", title: "A", state: "open", chatId: 42, publishing: false });
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-17T00:00:00.000Z" });
    writeNext(Date.now() + 20_000);
    const poller = new Poller({ client: client(), sessionId: "p", dir, timing: FAST }).start();
    try {
      api.push(privateMessage("anyone?"));
      const polls = () => api.requests.filter((req) => req.method === "getUpdates").length;
      await until(() => existsSync(join(dir, "inbox", "_unrouted.jsonl")), 5_000, "the update read");
      const after = polls();
      await until(() => polls() >= after + 2, 5_000, "more polls");
      assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 0, "the reply still waits for its slot");
    } finally {
      await poller.stop();
    }
    await until(() => /reply failed: Telegram sendMessage: aborted while waiting for its chat send slot/.test(log()), 5_000, "the aborted reply logged");
    assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 0);
  });

  it("a quit aborts the waits within its window and counts what didn't go as dropped", async () => {
    pacing.gapMs = 0;
    const { host: h } = host();
    const session = topic(h);
    await session.on();
    pacing.gapMs = GAP;
    // Other leads filled the chat's next 50 s.
    writeNext(Date.now() + 50_000);
    const sendsBefore = api.requests.filter((req) => req.method === "sendMessage").length;
    session.out!.event("an event");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = Date.now();
    await session.close();
    const took = Date.now() - started;
    assert.ok(took < 8_000, `the quit took ${took} ms`);
    assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, sendsBefore, "nothing sent");
    const dropped = JSON.parse(readFileSync(join(dir, "outbox", "lead-1.dropped.json"), "utf8"));
    assert.equal(dropped.count, 2, "the event and the end-of-session summary");
    assert.match(log(), /not sent: Telegram sendMessage: aborted while waiting for its chat send slot/);
    assert.ok(!log().includes(FAKE_TOKEN));
  });
});
