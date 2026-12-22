// TG-4 rv-33: a topic is bound to the pairing it was made under (revoke or re-pair in any lead stops every other lead's
// publishing, retries included); a replaced topic gets its open questions again; settlement edits survive off and reload.
import "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openTopicSession, runTelegram, startTelegram, stopTelegram, telegramIndicator, telegramOut, type TelegramDeps } from "../pi-extension/telegram/command.ts";
import { telegramOk } from "../pi-extension/telegram/health.ts";
import { clearPairing, savePairing } from "../pi-extension/telegram/pairing.ts";
import { stopPoller } from "../pi-extension/telegram/poller.ts";
import type { TopicHost, TopicSession, TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, SEND_ALL, until, type FakeBotApi } from "./telegram-fake.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("TG-4 rv-33", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: string[];
  let sessions: TopicSession[];
  const ui = { notify: (text: string) => void notes.push(text) };
  const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
  const host = (sessionId: string): TopicHost & { saves: TopicState[]; card: string[] } => {
    const saves: TopicState[] = [];
    const self: any = { sessionId, cwd: `/r/${sessionId}`, ticket: () => undefined, summary: () => "bye", saved: () => saves.at(-1), save: (state: TopicState) => void saves.push(state), saves, lines: ["card"], notify: () => SEND_ALL /* TG-10: tests of the sending itself */ };
    self.card = () => self.lines;
    return self;
  };
  let leadA: ReturnType<typeof host>;
  const deps = (topic: TopicHost, extra: Partial<TelegramDeps> = {}): TelegramDeps => ({ baseUrl: api.baseUrl, dir, token: keychain, sessionId: topic.sessionId, timing: FAST, topic, cardEveryMs: 60_000, publish: { gapMs: 20 }, ...extra });
  const pair = (chatId = 42) => savePairing(dir, { userId: 42, chatId, pairedAt: new Date().toISOString() });
  const inThread = (thread: number) => api.requests.filter((req) => Number(req.params.message_thread_id) === thread || (req.method === "editMessageText" && api.messages.get(req.params.message_id)?.message_thread_id === thread));
  const outbox = (sessionId: string): Record<string, any> => {
    try {
      return JSON.parse(readFileSync(join(dir, "outbox", `${sessionId}.json`), "utf8"));
    } catch {
      return {};
    }
  };
  const question = { ref: "api/q-2", child: "api", question: "Ship v1 or v2?", options: ["v1", "v2"], freeText: true };
  const keyboards = () => api.requests.filter((req) => req.method === "sendMessage" && req.params.reply_markup);
  const edits = () => api.requests.filter((req) => req.method === "editMessageText" && !/^<pre>/.test(req.params.text ?? ""));

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg433-")), "telegram");
    notes = [];
    sessions = [];
    leadA = host("lead-a");
    telegramOk("topic");
  });
  afterEach(async () => {
    for (const session of sessions) session.stop();
    await stopTelegram("reload");
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  /** A second lead in this process: its own session, client and binding, as another pi process would have. */
  const otherLead = async (sessionId = "lead-b") => {
    const topic = host(sessionId);
    const session = await openTopicSession(deps(topic), ui);
    assert.ok(typeof session !== "string", String(session));
    sessions.push(session as TopicSession);
    await (session as TopicSession).on();
    return { topic, session: session as TopicSession };
  };

  describe("P0: a topic is bound to its pairing", () => {
    it("revoked in one lead: the other lead sends nothing more (card, events, questions), its switch drops, one notice", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA));
      const b = await otherLead();
      const thread = b.topic.saves.at(-1)!.threadId;
      assert.ok(b.session.publishing);
      const before = inThread(thread).length;
      await runTelegram("revoke", ui, deps(leadA));
      b.topic.lines = ["changed after revoke"];
      await b.session.refresh();
      b.session.out?.event("after revoke");
      b.session.edits?.questions([question], () => "");
      await sleep(300);
      assert.equal(inThread(thread).length, before, "nothing more to the revoked chat");
      assert.equal(b.session.publishing, false);
      assert.equal(notes.filter((note) => note === "Telegram pairing changed: publishing stopped").length, 1);
      assert.equal(telegramIndicator(dir), undefined, "lead A: no pairing, no switch");
    });

    it("a retry already waiting (429) is not sent once the pairing is gone", async () => {
      pair();
      const b = await otherLead();
      const thread = b.topic.saves.at(-1)!.threadId;
      let attempts = 0;
      api.on("sendMessage", (params) => {
        if (params.text !== "retried") return { ok: true, result: { message_id: 9100 + api.requests.length, chat: { id: params.chat_id } } };
        attempts++;
        return { ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } };
      });
      b.session.out!.event("retried");
      await until(() => attempts === 1);
      clearPairing(dir);
      await sleep(1_500);
      assert.equal(attempts, 1, "the retry never went");
      assert.equal(b.session.publishing, false);
      assert.ok(inThread(thread).every((req) => req.params.text !== "retried" || attempts === 1));
    });

    it("re-paired to another chat: nothing resumes in the old one", async () => {
      pair(42);
      const b = await otherLead();
      const thread = b.topic.saves.at(-1)!.threadId;
      const before = inThread(thread).length;
      pair(99);
      b.session.out?.event("to the old chat?");
      b.topic.lines = ["new card"];
      await b.session.refresh();
      await sleep(300);
      assert.equal(inThread(thread).length, before);
      assert.equal(b.session.publishing, false);
      assert.ok(api.requests.every((req) => req.params.chat_id === undefined || Number(req.params.chat_id) === 42 || req.method === "getMe"));
    });
  });

  describe("P3: a replaced topic", () => {
    it("gets its open questions again; the old thread's entry is closed without an edit", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA));
      telegramOut.questions([question], () => "");
      await until(() => keyboards().length === 1);
      const oldThread = leadA.saves.at(-1)!.threadId;
      await until(() => Object.values(outbox("lead-a")).some((entry) => entry.thread === oldThread));
      // The topic is deleted in Telegram; `on` after `off` makes a new one.
      await runTelegram("off", ui, deps(leadA));
      // Deleted with its messages (the card too): TG-10 sends no `↩ resumed`, so the card's edit finds it gone.
      api.topics.delete(oldThread);
      for (const [id, message] of api.messages) if (message.message_thread_id === oldThread) api.deleteMessage(id);
      await runTelegram("on", ui, deps(leadA));
      const newThread = leadA.saves.at(-1)!.threadId;
      assert.notEqual(newThread, oldThread);
      telegramOut.questions([question], () => "");
      await until(() => keyboards().length === 2, 30_000, "sent again in the new topic");
      assert.equal(Number(keyboards()[1].params.message_thread_id), newThread);
      const old = Object.values(outbox("lead-a")).find((entry) => entry.thread === oldThread)!;
      assert.deepEqual([old.open, old.resolution], [false, "✗ topic replaced"]);
      assert.equal(edits().length, 0, "no edit into a deleted topic");
    });
  });

  describe("P4: settlement edits survive off and reload", () => {
    it("an edit queued when publishing goes off is still delivered", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA, { publish: { gapMs: 400 } }));
      telegramOut.ask("approval", "launch-1", "🛂 Launch api?");
      await until(() => Object.keys(outbox("lead-a")).length === 1);
      telegramOut.event("in between");
      telegramOut.done("launch-1", "✓ approved in TUI");
      await runTelegram("off", ui, deps(leadA));
      await until(() => edits().length === 1, 30_000, "the edit");
      // The fake has the request before the publisher has the reply: `edited` is written once Telegram answered.
      await until(() => Object.values(outbox("lead-a"))[0]?.edited === true, 30_000, "marked edited");
      const entry = Object.values(outbox("lead-a"))[0];
      assert.deepEqual([entry.open, entry.edited], [false, true]);
    });

    it("a saved topic that is off still edits a settled question after a reload", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA));
      telegramOut.questions([question], () => "");
      await until(() => Object.keys(outbox("lead-a")).length === 1);
      await runTelegram("off", ui, deps(leadA));
      await stopTelegram("reload");
      await startTelegram(deps(leadA), ui, "reload");
      telegramOut.questions([], () => "✓ answered in TUI: v2");
      await until(() => edits().length === 1, 30_000, "edited while off, after the reload");
      assert.match(edits()[0].params.text, /✓ answered in TUI: v2$/);
    });

    it("an edit a reload dropped is sent by the next run", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA, { publish: { gapMs: 2_000 } }));
      telegramOut.ask("approval", "launch-1", "🛂 Launch api?");
      await until(() => Object.keys(outbox("lead-a")).length === 1);
      telegramOut.done("launch-1", "✓ approved in TUI");
      assert.equal(Object.values(outbox("lead-a"))[0].edited, false);
      await stopTelegram("reload");
      await startTelegram(deps(leadA, { publish: { gapMs: 20 } }), ui, "reload");
      await until(() => edits().length === 1, 30_000, "the next run's edit");
      assert.match(edits()[0].params.text, /✓ approved in TUI$/);
    });
  });
});

describe("TG-4b (rv-35)", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: string[];
  let sessions: TopicSession[];
  const ui = { notify: (text: string) => void notes.push(text) };
  const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
  const host = (sessionId: string, saved?: TopicState): TopicHost & { saves: TopicState[] } => {
    const saves: TopicState[] = saved ? [saved] : [];
    return { sessionId, cwd: `/r/${sessionId}`, ticket: () => undefined, card: () => ["card"], summary: () => "bye", saved: () => saves.at(-1), save: (state: TopicState) => void saves.push(state), saves, notify: () => SEND_ALL /* TG-10: tests of the sending itself */ } as any;
  };
  const deps = (topic: TopicHost, extra: Partial<TelegramDeps> = {}): TelegramDeps => ({ baseUrl: api.baseUrl, dir, token: keychain, sessionId: topic.sessionId, timing: FAST, topic, cardEveryMs: 100, publish: { gapMs: 20 }, ...extra });
  const pair = (chatId: number) => savePairing(dir, { userId: 42, chatId, pairedAt: new Date().toISOString() });
  const open = async (topic: TopicHost) => {
    const session = await openTopicSession(deps(topic), ui);
    assert.ok(typeof session !== "string", String(session));
    sessions.push(session as TopicSession);
    return session as TopicSession;
  };
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg4b-")), "telegram");
    notes = [];
    sessions = [];
    telegramOk("topic");
  });
  afterEach(async () => {
    for (const session of sessions) session.stop();
    await stopTelegram("reload");
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("P1: after a re-pair to another chat, its saved topic, card and owed edits are never used there (Telegram ids are per chat)", async () => {
    pair(42);
    const lead = host("lead-a");
    const first = await open(lead);
    await first.on();
    const old = lead.saves.at(-1)!;
    assert.equal(old.chatId, 42, "the saved topic names its chat");
    first.out!.ask("approval", "launch-1", "🛂 Launch api?");
    await until(() => { try { return readFileSync(join(dir, "outbox", "lead-a.json"), "utf8").includes("launch-1"); } catch { return false; } });
    first.stop();
    // An edit owed in chat 42, not yet sent when the session ended.
    const outboxFile = join(dir, "outbox", "lead-a.json");
    const entries = JSON.parse(readFileSync(outboxFile, "utf8"));
    for (const entry of Object.values(entries) as any[]) Object.assign(entry, { open: false, resolution: "✓ approved in TUI", edited: false });
    writeFileSync(outboxFile, JSON.stringify(entries));
    assert.equal((Object.values(entries)[0] as any).chat, 42, "outbox entries name their chat");
    // Re-paired to chat 99, where the same thread and message ids may well exist and mean something else.
    pair(99);
    const before = api.requests.length;
    const second = await open(lead);
    await second.on();
    await sleep(300);
    const into99 = api.requests.slice(before).filter((req) => Number(req.params.chat_id) === 99);
    for (const req of into99) {
      assert.notEqual(Number(req.params.message_thread_id), old.threadId, `${req.method} into chat 99's thread ${old.threadId}`);
      assert.notEqual(Number(req.params.message_id), old.cardId, `${req.method} on chat 99's message ${old.cardId}`);
    }
    assert.ok(into99.some((req) => req.method === "createForumTopic"), "a topic of its own in the new chat");
    assert.ok(!into99.some((req) => req.method === "editMessageText" && /approved in TUI/.test(req.params.text)), "chat 42's owed edit is not replayed in chat 99");
    assert.equal(lead.saves.at(-1)!.chatId, 99);
  });

  it("P2: two leads registering at once keep both routes (two processes, many rounds)", async () => {
    const { spawn } = await import("node:child_process");
    const inbox = new URL("../pi-extension/telegram/inbox.ts", import.meta.url).pathname;
    const script = (from: number) => `import { registerTopic } from ${JSON.stringify(inbox)}; for (let i = 0; i < 150; i++) registerTopic(${JSON.stringify(dir)}, ${from} + i, { sessionId: "s${from}", cwd: "/r", title: "t" });`;
    const run = (from: number) => new Promise<number>((resolve) => spawn(process.execPath, ["--input-type=module", "-e", script(from)], { stdio: "inherit" }).on("exit", (code) => resolve(code ?? 1)));
    assert.deepEqual(await Promise.all([run(1000), run(5000)]), [0, 0]);
    const { readTopics } = await import("../pi-extension/telegram/inbox.ts");
    const topics = readTopics(dir);
    const missing = [...Array.from({ length: 150 }, (_, i) => 1000 + i), ...Array.from({ length: 150 }, (_, i) => 5000 + i)].filter((thread) => !topics[thread]);
    assert.deepEqual(missing, []);
  });

  it("P3: a card whose pin failed is pinned on a later refresh, without being sent again", async () => {
    pair(42);
    let fails = 1;
    api.on("pinChatMessage", (params) => {
      if (fails-- > 0) return { ok: false, error_code: 500, description: "Internal Server Error" };
      const message = api.messages.get(params.message_id);
      if (message) message.pinned = true;
      return { ok: true, result: true };
    });
    const lead = host("lead-a");
    const session = await open(lead);
    await session.on();
    const cardId = lead.saves.at(-1)!.cardId!;
    assert.equal(api.messages.get(cardId)!.pinned, undefined, "the first pin failed");
    assert.equal(lead.saves.at(-1)!.pinned, false);
    await until(() => api.messages.get(cardId)!.pinned === true, 30_000, "pinned on a later refresh");
    assert.equal(api.requests.filter((req) => req.method === "sendMessage" && /^<pre>/.test(req.params.text)).length, 1, "the card went once");
    await until(() => lead.saves.at(-1)!.pinned === true);
  });
});

describe("TG-5b", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: string[];
  const ui = { notify: (text: string) => void notes.push(text) };
  const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
  const host = (sessionId: string): TopicHost & { saves: TopicState[] } => {
    const saves: TopicState[] = [];
    return { sessionId, cwd: `/r/${sessionId}`, ticket: () => undefined, card: () => ["card"], summary: () => "bye", saved: () => saves.at(-1), save: (state: TopicState) => void saves.push(state), saves, notify: () => SEND_ALL /* TG-10: tests of the sending itself */ } as any;
  };
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg5b-")), "telegram");
    notes = [];
    telegramOk("topic");
  });
  afterEach(async () => {
    await stopTelegram("reload");
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("1: a lead that was open before the pairing joins the shared poller on `on`: when the pairing lead leaves, it still gets its input", async () => {
    const { Poller, currentPoller } = await import("../pi-extension/telegram/poller.ts");
    const { createBotClient } = await import("../pi-extension/telegram/client.ts");
    const { topicMessage } = await import("./telegram-fake.ts");
    // Lead B started before anyone paired: no poller at its session start.
    const b = host("lead-b");
    const steered: string[] = [];
    const remote = { steer: (text: string) => void steered.push(text), order: () => undefined, answer: () => "unknown" as const, stop: () => ({ status: "done" as const, message: "" }), status: () => "", children: () => "", goal: () => "" };
    const deps: TelegramDeps = { baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-b", timing: FAST, topic: b, cardEveryMs: 60_000, publish: { gapMs: 20 }, remote, inboxEveryMs: 30 };
    await startTelegram(deps, ui);
    assert.equal(currentPoller(), undefined, "nothing to poll for yet");
    // Lead A pairs and polls (another process: its own Poller).
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: new Date().toISOString() });
    const a = new Poller({ client: createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }), sessionId: "lead-a", dir, timing: FAST }).start();
    await until(() => a.isOwner);
    // B turns publishing on: it must become a poller candidate too.
    await runTelegram("on", ui, deps);
    assert.ok(currentPoller()?.running, "B joined the shared poller");
    const thread = b.saves.at(-1)!.threadId;
    // A leaves; B takes over and its topic's input still arrives.
    await a.stop();
    api.push(topicMessage("still there?", thread));
    await until(() => steered.length === 1, 30_000, "B got its input");
    assert.deepEqual(steered, ["still there?"]);
  });

  it("2: a stale lead quitting after a re-pair leaves the other chat's route (same thread id) open", async () => {
    const { readTopics, registerTopic, closeTopic } = await import("../pi-extension/telegram/inbox.ts");
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: new Date().toISOString() });
    const old = host("lead-old");
    const session = await openTopicSession({ baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-old", timing: FAST, topic: old, cardEveryMs: 60_000 }, ui);
    assert.ok(typeof session !== "string");
    await (session as TopicSession).on();
    const thread = old.saves.at(-1)!.threadId;
    // Re-paired to chat 99, where a new lead's topic happens to have the same thread id.
    savePairing(dir, { userId: 42, chatId: 99, pairedAt: new Date().toISOString() });
    registerTopic(dir, thread, { sessionId: "lead-new", cwd: "/r/new", title: "new", chatId: 99 });
    await (session as TopicSession).close();
    assert.deepEqual([readTopics(dir)[thread].sessionId, readTopics(dir)[thread].state], ["lead-new", "open"]);
    // The owner check itself: only the route's own chat and session close it.
    assert.equal(closeTopic(dir, thread, { chatId: 42, sessionId: "lead-new" }), false);
    assert.equal(closeTopic(dir, thread, { chatId: 99, sessionId: "lead-old" }), false);
    assert.equal(readTopics(dir)[thread].state, "open");
    assert.equal(closeTopic(dir, thread, { chatId: 99, sessionId: "lead-new" }), true);
    assert.equal(readTopics(dir)[thread].state, "closed");
  });
});

describe("TG-2b (rv-37)", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: string[];
  const ui = { notify: (text: string) => void notes.push(text) };
  const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
  const host = (sessionId: string): TopicHost & { saves: TopicState[] } => {
    const saves: TopicState[] = [];
    return { sessionId, cwd: `/r/${sessionId}`, ticket: () => undefined, card: () => ["card"], summary: () => "bye", saved: () => saves.at(-1), save: (state: TopicState) => void saves.push(state), saves, notify: () => SEND_ALL /* TG-10: tests of the sending itself */ } as any;
  };
  const WEEK = 7 * 24 * 3_600_000;
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg2b-")), "telegram");
    notes = [];
    telegramOk("topic");
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: new Date().toISOString() });
  });
  afterEach(async () => {
    await stopTelegram("reload");
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  const message = (thread: number, text: string, updateId: number) => ({ update_id: updateId, message: { message_id: updateId, date: Math.floor(Date.now() / 1000), text, from: { id: 42, is_bot: false, first_name: "Hat" }, chat: { id: 42, type: "private" }, message_thread_id: thread } });

  it("1: after a week without updates Telegram may start lower: that update is delivered once and acted on once", async () => {
    const { Poller } = await import("../pi-extension/telegram/poller.ts");
    const { createBotClient } = await import("../pi-extension/telegram/client.ts");
    const steered: string[] = [];
    const remote = { steer: (text: string) => void steered.push(text), order: () => undefined, answer: () => "unknown" as const, stop: () => ({ status: "done" as const, message: "" }), status: () => "", children: () => "", goal: () => "" };
    const lead = host("lead-1");
    const deps: TelegramDeps = { baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-1", timing: FAST, topic: lead, cardEveryMs: 60_000, publish: { gapMs: 20 }, remote, inboxEveryMs: 30 };
    // A week ago the poller had read up to 4999; the session saw it then.
    const session = await openTopicSession(deps, ui);
    await (session as TopicSession).on();
    const thread = lead.saves.at(-1)!.threadId;
    const { appendToInbox } = await import("../pi-extension/telegram/inbox.ts");
    appendToInbox(dir, "lead-1", [message(thread, "a week ago", 4999)] as any);
    await sleep(200);
    writeFileSync(join(dir, "offset.json"), JSON.stringify({ offset: 5000, lastUpdateAt: Date.now() - WEEK }));
    steered.length = 0;
    // The new sequence starts lower; the old offset would never see it (the fake drops what is below it, as Telegram may).
    api.push(message(thread, "after the week", 10));
    const poller = new Poller({ client: createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }), sessionId: "p", dir, timing: FAST }).start();
    try {
      await until(() => steered.length === 1, 30_000, "acted on");
      await sleep(400);
      assert.deepEqual(steered, ["after the week"], "once");
      const lines = readFileSync(join(dir, "inbox", "lead-1.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).update_id);
      assert.deepEqual(lines.filter((id) => id === 10), [10], "in the inbox once");
    } finally {
      await poller.stop();
      (session as TopicSession).stop();
    }
  });

  it("1: no duplicate when a takeover reads the batch again across the reset", async () => {
    const { Poller } = await import("../pi-extension/telegram/poller.ts");
    const { createBotClient } = await import("../pi-extension/telegram/client.ts");
    const { registerTopic, appendToInbox } = await import("../pi-extension/telegram/inbox.ts");
    registerTopic(dir, 11, { sessionId: "s1", cwd: "/r", title: "t", chatId: 42 });
    appendToInbox(dir, "s1", [message(11, "old", 4999)] as any);
    writeFileSync(join(dir, "offset.json"), JSON.stringify({ offset: 5000, lastUpdateAt: Date.now() - WEEK }));
    api.push(message(11, "new 1", 10));
    api.push(message(11, "new 2", 11));
    const client = () => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN });
    const a = new Poller({ client: client(), sessionId: "a", dir, timing: FAST }).start();
    const inbox = () => readFileSync(join(dir, "inbox", "s1.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).update_id);
    await until(() => inbox().includes(11), 30_000, "routed after the reset");
    await a.stop();
    // A crash after the inbox write and before offset.json: the next owner polls the new sequence from its start again.
    const saved = JSON.parse(readFileSync(join(dir, "offset.json"), "utf8"));
    writeFileSync(join(dir, "offset.json"), JSON.stringify({ ...saved, offset: undefined }));
    const b = new Poller({ client: client(), sessionId: "b", dir, timing: FAST }).start();
    try {
      await until(() => api.requests.filter((req) => req.method === "getUpdates").some((req) => req.params.offset === undefined && b.isOwner), 30_000);
      await sleep(400);
      assert.deepEqual(inbox(), [4999, 10, 11]);
    } finally {
      await b.stop();
    }
  });

  it("2: a stale lead's `on` that resumes after a re-pair doesn't overwrite the new chat's route", async () => {
    const { readTopics, registerTopic } = await import("../pi-extension/telegram/inbox.ts");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    api.on("createForumTopic", async (params) => {
      await gate;
      api.topics.set(777, { name: params.name, closed: false });
      return { ok: true, result: { message_thread_id: 777, name: params.name } };
    });
    const old = host("lead-old");
    const session = await openTopicSession({ baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-old", timing: FAST, topic: old, cardEveryMs: 60_000 }, ui);
    const starting = (session as TopicSession).on().catch(() => "failed");
    await until(() => api.requests.some((req) => req.method === "createForumTopic"));
    // Re-paired meanwhile; the new chat's lead has thread 777 too.
    savePairing(dir, { userId: 42, chatId: 99, pairedAt: new Date().toISOString() });
    registerTopic(dir, 777, { sessionId: "lead-new", cwd: "/r/new", title: "new", chatId: 99 });
    release();
    await starting;
    assert.deepEqual([readTopics(dir)[777].sessionId, readTopics(dir)[777].chatId, readTopics(dir)[777].state], ["lead-new", 99, "open"]);
    (session as TopicSession).stop();
  });
});
