// TG-9: the chat-wide pacer. Every lead's sends to the paired chat reserve a slot in one shared `pace.json`, so a burst
// across leads stays under Telegram's per-chat limit; a card or topic name yields to queued messages; a corrupt file,
// clock skew, a quit and the TG-8 flood gate never block a send for good or let slots pile up.
import "./helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createBotClient, type CallOptions } from "../pi-extension/telegram/client.ts";
import { FLOOD_FILE, isFlood } from "../pi-extension/telegram/flood.ts";
import { isPaced, isPacedMethod, MAX_PACE_WAIT_MS, PACE_FILE, PACE_GAP_MS, PACE_LOCK_MS, pacing, reserveSlot } from "../pi-extension/telegram/pace.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { registerTopic } from "../pi-extension/telegram/inbox.ts";
import { Poller } from "../pi-extension/telegram/poller.ts";
import { TopicSession, type TopicHost, type TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, SEND_ALL, privateMessage, until, type FakeBotApi } from "./telegram-fake.ts";

const here = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** rv-72: the longest the event loop went without running a 5 ms timer, while `run` runs. */
async function maxStall(run: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let worst = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - 5);
    last = now;
  }, 5);
  try {
    await run();
  } finally {
    clearInterval(timer);
  }
  return Math.max(worst, performance.now() - last - 5);
}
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
  /** Until no file operation is pending for a few turns of the (real) event loop: the pacer's I/O is async (rv-72). */
  const settle = async () => {
    for (let quiet = 0; quiet < 5; ) {
      await new Promise((resolve) => setImmediate(resolve));
      quiet = process.getActiveResourcesInfo().some((name) => /FSReq|CloseReq|FileHandle/.test(name)) ? 0 : quiet + 1;
    }
  };
  /** Moves fake time on in steps, each step's I/O and promises settled first. */
  const advance = async (ms: number, step = 250) => {
    for (let done = 0; done < ms; done += step) {
      await settle();
      mock.timers.tick(Math.min(step, ms - done));
      await settle();
    }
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

  it("concurrent reservers in one process take each slot once (the lock and the atomic write)", async () => {
    const slots = (await Promise.all(Array.from({ length: 20 }, () => reserveSlot(dir)))) as Array<{ at: number }>;
    const times = slots.map((slot) => slot.at).sort((x, y) => x - y);
    assert.equal(new Set(times).size, 20, "all within the 60 s bound, each once");
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= GAP);
  });
});

describe("TG-9: topics and the publisher under the pacer", () => {
  let api: FakeBotApi;
  let sessions: TopicSession[];
  const notes: string[] = [];
  /** What each client dispatched, in order (the fake's arrival order can differ under load: connections race). */
  let dispatched: Array<{ method: string; text?: string }>;
  const client = () => createBotClient({
    baseUrl: api.baseUrl, token: FAKE_TOKEN, dir,
    fetch: (url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      dispatched.push({ method: String(url).split("/").at(-1)!, text: body.text ?? body.name });
      return globalThis.fetch(url, init);
    },
  });
  function host() {
    let card = ["card v1"];
    const saves: TopicState[] = [];
    const value: TopicHost = {
      sessionId: "lead-1", cwd: "/r/api", ticket: () => "ABC-1", card: () => card, summary: () => "ended",
      saved: () => saves.at(-1), save: (state) => void saves.push(state), notify: () => SEND_ALL, /* TG-10: tests of the sending itself */
    };
    return { host: value, setCard: (text: string) => void (card = [text]) };
  }
  const topic = (h: TopicHost, chatId = 42, publishGapMs = 10) => {
    savePairing(dir, { userId: 42, chatId, pairedAt: "2026-12-17T00:00:00.000Z" });
    const made = new TopicSession({ client: client(), dir, chatId, host: h, notify: (text) => void notes.push(text), everyMs: 50, nameEveryMs: 50, publish: { gapMs: publishGapMs } });
    sessions.push(made);
    return made;
  };
  beforeEach(async () => {
    api = await fakeBotApi();
    sessions = [];
    dispatched = [];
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
    const order = dispatched.map((item) => item.text);
    const lastMessage = order.lastIndexOf("m4");
    assert.ok(lastMessage >= 0 && order.indexOf("<pre>card v3</pre>") > lastMessage && order.indexOf("🙋 ABC-1 · api") > lastMessage, `dispatched after the queued messages: ${JSON.stringify(dispatched)}`);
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
    await until(() => /reply dropped: Telegram sendMessage: aborted while waiting for its chat send slot/.test(log()), 5_000, "the aborted reply logged");
    assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 0);
  });

  const question = { ref: "q1", child: "api", question: "Which way?", options: ["left", "right"], freeText: true };
  const dropped = () => (existsSync(join(dir, "outbox", "lead-1.dropped.json")) ? JSON.parse(readFileSync(join(dir, "outbox", "lead-1.dropped.json"), "utf8")).count : 0);
  const sendsOf = (match: RegExp) => api.requests.filter((req) => req.method === "sendMessage" && match.test(req.params.text ?? ""));

  it("rv-72: a reload (stop) with a question waiting for its slot and two reports behind it counts the reports; the open question comes again", async () => {
    pacing.gapMs = 0;
    const { host: h } = host();
    const session = topic(h);
    await session.on();
    pacing.gapMs = 200;
    writeNext(Date.now() + 5_000);
    const out = session.out!;
    out.questions([question], () => "✓ answered");
    out.event("report 1");
    out.event("report 2");
    await sleep(150);
    session.stop();
    await sleep(200);
    assert.equal(sendsOf(/Which way|report/).length, 0, "nothing sent");
    assert.equal(dropped(), 2, "both reports counted; the open question is offered again by the next reconcile");
    assert.match(log(), /topic stopped: 2 queued message\(s\) not sent, counted/);
  });

  it("rv-72: off counts the queued messages it drops", async () => {
    pacing.gapMs = 0;
    const { host: h } = host();
    const session = topic(h);
    await session.on();
    pacing.gapMs = 100;
    writeNext(Date.now() + 600);
    session.out!.event("report 1");
    session.out!.event("report 2");
    session.out!.event("report 3");
    await sleep(50);
    await session.off();
    assert.equal(dropped(), 2, "the one waiting for its slot still goes; the two queued behind it are counted");
  });

  it("rv-72: a question answered while it waits for its chat slot never rings, and isn't counted", async () => {
    pacing.gapMs = 0;
    const { host: h } = host();
    const session = topic(h);
    await session.on();
    pacing.gapMs = 200;
    writeNext(Date.now() + 1_000);
    const out = session.out!;
    out.questions([question], () => "✓ answered");
    await sleep(150);
    out.done("q1", "✓ answered in the TUI: left");
    await sleep(1_500);
    assert.equal(sendsOf(/Which way/).length, 0, "the question never went");
    assert.equal(api.requests.filter((req) => req.method === "editMessageText" && /Which way/.test(req.params.text)).length, 0, "no settlement edit either");
    assert.equal(dropped(), 0);
  });

  it("rv-72 (P2-7): at the real 3 s gap, a quit with a non-plain title closes the topic within 8 s", async () => {
    assert.equal(pacing.gapMs, PACE_GAP_MS);
    const { host: h } = host();
    // wo-3: a supergroup forum, where the topic is closed in Telegram.
    const session = topic(h, -1001234567890);
    await session.on();
    session.setState("🦆");
    const thread = session.topic!.threadId;
    await until(() => api.topics.get(thread)?.name.startsWith("🦆") === true, 30_000, "the non-plain title");
    const started = Date.now();
    await session.close();
    const took = Date.now() - started;
    assert.ok(took < 8_000, `the quit took ${took} ms`);
    assert.equal(api.topics.get(thread)?.closed, true, `the topic is closed (${took} ms; ${log().split("\n").filter((line) => /topic|pacing/.test(line)).map((line) => line.slice(24)).join(" | ")})`);
    const order = api.requests.map((req) => req.method);
    assert.ok(order.lastIndexOf("sendMessage") < order.indexOf("closeForumTopic"), "no message after the close (TG-10: no summary message)");
  });

  it("rv-73 P1-3: at the real 3 s gap, a quit just after one send with another queued: the close, then the final card, both within 8 s", async () => {
    pacing.gapMs = 0;
    const { host: h } = host();
    // wo-3: a supergroup forum, where the topic is closed in Telegram; the publisher's own gap is the real one too.
    const session = topic(h, -1001234567890, 3_000);
    await session.on();
    const thread = session.topic!.threadId;
    const cardId = h.saved()!.cardId!;
    pacing.gapMs = GAP;
    session.out!.event("sent");
    await until(() => api.requests.some((req) => req.method === "sendMessage" && req.params.text === "sent"), 30_000, "the first send");
    session.out!.event("queued");
    const started = Date.now();
    await session.close();
    const took = Date.now() - started;
    assert.ok(took < 8_000, `the quit took ${took} ms`);
    const order = api.requests.map((req) => (req.method === "editMessageText" && Number(req.params.message_id) === cardId ? `card ${/session ended/.test(req.params.text) ? "final" : "update"}` : req.method));
    const close = order.indexOf("closeForumTopic");
    assert.ok(close >= 0, `the topic is closed: ${order.join(", ")}`);
    assert.ok(order.indexOf("card final") > close, `the final card after the close: ${order.join(", ")}`);
    assert.equal(api.topics.get(thread)?.closed, true);
  });

  it("rv-72: a poller stopped while its reply waits for getMe sends nothing after stop", async () => {
    // An older pi-flock's route (no generalInput): the reply links its topic, so it asks getMe for the bot's name.
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-17T00:00:00.000Z" });
    registerTopic(dir, 11, { sessionId: "s1", cwd: "/r/a", title: "A", state: "open", chatId: 42 });
    let release!: (reply: object) => void;
    api.on("getMe", () => new Promise((resolve) => (release = resolve)));
    const poller = new Poller({ client: client(), sessionId: "p", dir, timing: FAST }).start();
    api.push(privateMessage("hello?"));
    await until(() => api.requests.some((req) => req.method === "getMe"), 5_000, "getMe asked");
    const started = Date.now();
    await poller.stop();
    assert.ok(Date.now() - started < 2_000, "stop doesn't wait for getMe");
    release({ ok: true, result: { id: 777, is_bot: true, first_name: "flock", username: "flock27_bot" } });
    await sleep(300);
    assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 0, "no reply after stop");
  });

  it("rv-72: a reply whose pairing changed while it waited for its slot is not sent", async () => {
    pacing.gapMs = 200;
    registerTopic(dir, 11, { sessionId: "s1", cwd: "/r/a", title: "A", state: "open", chatId: 42, publishing: false });
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-17T00:00:00.000Z" });
    writeNext(Date.now() + 800);
    const poller = new Poller({ client: client(), sessionId: "p", dir, timing: FAST }).start();
    try {
      api.push(privateMessage("anyone?"));
      await until(() => existsSync(join(dir, "inbox", "_unrouted.jsonl")), 5_000, "the update read");
      savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-18T00:00:00.000Z" });
      await until(() => /reply failed: the pairing changed/.test(log()), 5_000, "the reply refused");
      assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 0);
    } finally {
      await poller.stop();
    }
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
    assert.equal(dropped.count, 1, "the event (TG-10: the summary is the card's, not a message)");
    assert.match(log(), /not sent: Telegram sendMessage: aborted while waiting for its chat send slot/);
    assert.ok(!log().includes(FAKE_TOKEN));
  });
});

describe("rv-72: the pace lock and dispatch, on real time", () => {
  let sent: number[];
  const client = () => createBotClient({
    baseUrl: "http://127.0.0.1:9", token: FAKE_TOKEN, dir,
    fetch: async () => {
      sent.push(Date.now());
      return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 });
    },
  });
  const lock = () => join(dir, `${PACE_FILE}.lock`);
  beforeEach(() => {
    sent = [];
  });

  it("a live, fresh lock held by another holder: the send waits without stalling the event loop, then goes", async () => {
    writeFileSync(lock(), JSON.stringify({ pid: process.pid, at: Date.now() }));
    let released = 0;
    setTimeout(() => {
      rmSync(lock());
      released = Date.now();
    }, 300);
    const stall = await maxStall(() => client().call("sendMessage", { chat_id: 42, text: "x" }));
    assert.ok(stall < 50, `the event loop stalled ${Math.round(stall)} ms`);
    assert.equal(sent.length, 1);
    assert.ok(released && sent[0] >= released, "after the lock was let go");
  });

  it("a lock busy past its bound: the send goes unpaced (fail-open), logged once, no stall", async () => {
    // The other holder keeps it fresh (async, so the measured stalls are the pacer's own).
    writeFileSync(lock(), JSON.stringify({ pid: process.pid, at: Date.now() }));
    const holder = setInterval(() => void writeFile(lock(), JSON.stringify({ pid: process.pid, at: Date.now() })), 100);
    try {
      const started = Date.now();
      const stall = await maxStall(async () => {
        await client().call("sendMessage", { chat_id: 42, text: "x" });
        await client().call("sendMessage", { chat_id: 42, text: "y" });
      });
      assert.ok(stall < 50, `the event loop stalled ${Math.round(stall)} ms`);
      assert.equal(sent.length, 2);
      assert.ok(Date.now() - started >= PACE_LOCK_MS, "it waited the bound first");
      assert.equal(log().split("\n").filter((line) => /busy past/.test(line)).length, 1, "logged once");
    } finally {
      clearInterval(holder);
    }
  });

  it("overdue slots that wake together (a stalled process) still go a gap apart", async () => {
    pacing.gapMs = 400;
    writeNext(Date.now() + 100);
    const c = client();
    const both = Promise.all([c.call("sendMessage", { chat_id: 42, text: "a" }), c.call("sendMessage", { chat_id: 42, text: "b" })]);
    await sleep(50);
    // Both slots (+100, +500) pass while the process is stuck.
    for (const until = Date.now() + 900; Date.now() < until;);
    await both;
    assert.equal(sent.length, 2);
    // Measured at fetch, a few ms after each claim (the claims themselves are a gap apart); without the claim: ~0 ms.
    assert.ok(sent[1] - sent[0] >= 300, `sent ${sent[1] - sent[0]} ms apart`);
  });

  it("overdue sends of one process still go in slot order (FIFO), a gap apart", async () => {
    pacing.gapMs = 100;
    const texts: string[] = [];
    const c = createBotClient({
      baseUrl: "http://127.0.0.1:9", token: FAKE_TOKEN, dir,
      fetch: async (_url, init) => {
        texts.push(JSON.parse(String(init?.body)).text);
        sent.push(Date.now());
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      },
    });
    writeNext(Date.now() + 100);
    const all = Promise.all([0, 1, 2, 3, 4].map((i) => c.call("sendMessage", { chat_id: 42, text: `m${i}` })));
    await sleep(50);
    for (const until = Date.now() + 700; Date.now() < until;);
    await all;
    assert.deepEqual(texts, ["m0", "m1", "m2", "m3", "m4"]);
    for (let i = 1; i < sent.length; i++) assert.ok(sent[i] - sent[i - 1] >= 70, `${sent[i] - sent[i - 1]} ms apart`);
  });

  it("a cancelled send reserves nothing, even with a free slot", async () => {
    const stop = new AbortController();
    stop.abort();
    const paced = await client().call("sendMessage", { chat_id: 42, text: "x" }, { pace: { signal: stop.signal } }).catch((error) => error);
    assert.ok(isPaced(paced));
    const aborted = await client().call("sendMessage", { chat_id: 42, text: "x" }, { signal: stop.signal }).catch((error) => error);
    assert.match(aborted.message, /aborted/);
    assert.equal(sent.length, 0);
    assert.ok(!existsSync(join(dir, PACE_FILE)), "no slot reserved");
  });

  it("a missing pace.json is logged once", async () => {
    pacing.gapMs = 0;
    await client().call("sendMessage", { chat_id: 42, text: "x" });
    rmSync(join(dir, PACE_FILE));
    await client().call("sendMessage", { chat_id: 42, text: "y" });
    assert.equal(sent.length, 2);
    assert.equal(log().split("\n").filter((line) => /no pace\.json/.test(line)).length, 1);
  });
});
