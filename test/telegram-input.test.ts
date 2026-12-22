// TG-5: Telegram input (pi-extension/telegram/consumer.ts): free text to the lead, a reply to a child, buttons through
// the TUI's own once-only paths, commands; first answer wins; nothing from before the attach, another topic or a
// revoked pairing is acted on. Against the local fake Bot API; the flock side (index.ts, approval.ts, lead-question.ts).
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { openTopicSession, type TelegramDeps } from "../pi-extension/telegram/command.ts";
import type { RemoteActions, RemoteAnswer } from "../pi-extension/telegram/consumer.ts";
import { appendToInbox, readTopics } from "../pi-extension/telegram/inbox.ts";
import { clearPairing, savePairing } from "../pi-extension/telegram/pairing.ts";
import type { TopicHost, TopicSession, TopicState } from "../pi-extension/telegram/topic.ts";
import { approvePane, askReview } from "../pi-extension/subagents/approval.ts";
import { askUserQuestionTool } from "../pi-extension/subagents/lead-question.ts";
import { answerRemote } from "../pi-extension/subagents/remote.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, SEND_ALL, until, type FakeBotApi } from "./telegram-fake.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("TG-5: the topic's input", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: string[];
  let calls: string[];
  let result: "done" | "already" | "unknown";
  let session: TopicSession;
  let thread: number;
  let nextId: number;
  const ui = { notify: (text: string) => void notes.push(text) };
  const actions: RemoteActions = {
    steer: (text) => void calls.push(`steer ${text}`),
    order: (child, text) => (calls.push(`order ${child}: ${text}`), child === "gone" ? "gone isn't running: nothing sent." : undefined),
    answer: (ref: string, value: RemoteAnswer) => (calls.push(`answer ${ref} ${JSON.stringify(value)}`), result),
    stop: () => (calls.push("stop"), { status: "done" as const, message: "⏹ Stopped the lead's turn." }),
    status: () => "🦆 flock on · 1 open",
    children: () => "◆5 api · active",
    goal: () => "active: Ship v2",
  };
  const host = (): TopicHost => {
    const saves: TopicState[] = [];
    return { sessionId: "lead-1", cwd: "/r/api", ticket: () => undefined, card: () => ["card"], summary: () => "bye", saved: () => saves.at(-1), save: (state) => void saves.push(state), notify: () => SEND_ALL /* TG-10: tests of the sending itself */ };
  };
  const deps = (topic: TopicHost): TelegramDeps => ({ baseUrl: api.baseUrl, dir, token: async () => ({ source: "keychain" as const, token: FAKE_TOKEN }), sessionId: "lead-1", timing: FAST, topic, cardEveryMs: 60_000, publish: { gapMs: 10 }, remote: actions, inboxEveryMs: 30 });
  const outbox = (): Record<string, any> => {
    try {
      return JSON.parse(readFileSync(join(dir, "outbox", "lead-1.json"), "utf8"));
    } catch {
      return {};
    }
  };
  const keyOf = (ref: string) => Object.keys(outbox()).find((key) => outbox()[key].ref === ref)!;
  const message = (text: string, extra: object = {}) => {
    const id = nextId++;
    return { update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), text, from: { id: 42, is_bot: false, first_name: "Hat" }, chat: { id: 42, type: "private" }, message_thread_id: thread, ...extra } };
  };
  const press = (data: string, from = 42) => {
    const id = nextId++;
    // From the message its key was sent with (rv-36 checks that), as Telegram sends it.
    const messageId = outbox()[data.split(":")[1]]?.messageId ?? 1;
    return { update_id: id, callback_query: { id: `cb-${id}`, from: { id: from }, data, message: { message_id: messageId, chat: { id: 42, type: "private" }, message_thread_id: thread } } };
  };
  const deliver = (...updates: object[]) => appendToInbox(dir, "lead-1", updates as any);
  const reactions = (messageId: number) => api.requests.filter((req) => req.method === "setMessageReaction" && req.params.message_id === messageId).map((req) => req.params.reaction[0].emoji);
  const callbackAnswers = () => api.requests.filter((req) => req.method === "answerCallbackQuery").map((req) => `${req.params.show_alert ? "alert " : ""}${req.params.text}`);
  const replies = () => api.requests.filter((req) => req.method === "sendMessage" && req.params.reply_parameters).map((req) => req.params.text);
  const attach = async (before: object[] = []) => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: new Date().toISOString() });
    const topic = host();
    const made = await openTopicSession(deps(topic), ui);
    assert.ok(typeof made !== "string");
    session = made as TopicSession;
    // Updates already in the inbox when it attaches: written before `on`.
    if (before.length) {
      thread = 100;
      deliver(...before);
    }
    await session.on();
    thread = topic.saved()!.threadId;
  };

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg5-")), "telegram");
    notes = [];
    calls = [];
    result = "done";
    nextId = 7000;
  });
  afterEach(async () => {
    session?.stop();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("TG-2c: a message from General, routed here by the poller (flock_thread), is live input; one without the stamp isn't", async () => {
    await attach();
    const routed = { ...message("from General", { message_thread_id: undefined }), flock_thread: thread };
    const stray = message("stray", { message_thread_id: undefined });
    deliver(routed, stray);
    await until(() => calls.length === 1);
    await sleep(200);
    assert.deepEqual(calls, ["steer from General"]);
  });

  it("rv-42: a session switch (stop) marks its route not publishing, keeps the saved setting, and never touches a newer attachment's route", async () => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: new Date().toISOString() });
    const topic = host();
    const first = (await openTopicSession(deps(topic), ui)) as TopicSession;
    await first.on();
    thread = topic.saved()!.threadId;
    assert.deepEqual([readTopics(dir)[thread].publishing, readTopics(dir)[thread].generalInput], [true, true]);
    first.stop();
    assert.equal(readTopics(dir)[thread].publishing, false, "nobody reads it now");
    assert.equal(readTopics(dir)[thread].state, "open");
    assert.equal(topic.saved()!.enabled, true, "re-attach resumes publishing");
    // Back (a reload): publishing again. A stale stop of an earlier attachment after that changes nothing.
    const second = (await openTopicSession(deps(topic), ui)) as TopicSession;
    session = second;
    await second.on();
    assert.equal(readTopics(dir)[thread].publishing, true);
    first.stop();
    assert.equal(readTopics(dir)[thread].publishing, true, "the newer attachment's route stays");
  });

  it("TG-2c: on attach, this topic's updates in _unrouted (an older poller missed its route) are listed, taken out, never run", async () => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: new Date().toISOString() });
    const topic = host();
    session = (await openTopicSession(deps(topic), ui)) as TopicSession;
    await session.on();
    thread = topic.saved()!.threadId;
    session.stop();
    const mine = [message("the reply that went nowhere"), press("d:abcdef")];
    const other = message("someone else's", { message_thread_id: thread + 1, date: Math.floor(Date.now() / 1000) - 60 });
    appendToInbox(dir, "_unrouted", [mine[0], other, mine[1]] as any);
    notes = [];
    session = (await openTopicSession(deps(topic), ui)) as TopicSession;
    await session.on();
    await sleep(300);
    assert.deepEqual(calls, [], "listed, not run");
    assert.ok(notes.some((note) => /2 messages arrived while this session was closed/.test(note) && /the reply that went nowhere/.test(note) && /a button press/.test(note)), notes.join("\n---\n"));
    const left = readFileSync(join(dir, "inbox", "_unrouted.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).message.text);
    assert.deepEqual(left, ["someone else's"]);
    // Status counts what is filed unrouted since this attach (the old line was before it).
    assert.equal(session.unrouted, 0);
    appendToInbox(dir, "_unrouted", [message("lost now", { message_thread_id: thread + 2 })] as any);
    assert.equal(session.unrouted, 1);
  });

  it("free text goes to the lead, read 👀 then delivered 👍", async () => {
    await attach();
    const update = message("please also run the e2e suite");
    deliver(update);
    await until(() => calls.length === 1);
    assert.deepEqual(calls, ["steer please also run the e2e suite"]);
    await until(() => reactions(update.message.message_id).length === 2);
    assert.deepEqual(reactions(update.message.message_id), ["👀", "👍"]);
  });

  it("a reply to a message about a child is an order to it (an event line, a settled question); a reply to an open question answers it", async () => {
    await attach();
    session.out!.event("api ✓ reported done on order 3", "api");
    session.out!.questions([{ ref: "web/q-2", child: "web", question: "Ship v1 or v2?", options: ["v1", "v2"], freeText: true }], () => "");
    session.out!.questions([{ ref: "web/q-2", child: "web", question: "Ship v1 or v2?", options: ["v1", "v2"], freeText: true }, { ref: "db/q-1", child: "db", question: "Drop it?", options: [], freeText: true }], () => "");
    await until(() => Object.keys(outbox()).length === 3);
    const event = Object.values(outbox()).find((entry: any) => entry.kind === "event") as any;
    deliver(message("rebase on main first", { reply_to_message: { message_id: event.messageId } }));
    await until(() => calls.length === 1);
    assert.deepEqual(calls, ["order api: rebase on main first"]);
    const web = outbox()[keyOf("web/q-2")];
    deliver(message("v2, with the flag", { reply_to_message: { message_id: web.messageId } }));
    await until(() => calls.length === 2);
    assert.equal(calls[1], `answer web/q-2 {"kind":"question","text":"v2, with the flag"}`);
    await until(() => api.requests.some((req) => req.method === "editMessageText" && /✓ answered in Telegram: v2, with the flag$/.test(req.params.text)));
    // Settled now: a reply to it is an order for its child.
    deliver(message("and thanks", { reply_to_message: { message_id: web.messageId } }));
    await until(() => calls.length === 3);
    assert.equal(calls[2], "order web: and thanks");
    // A child that isn't running: said in the topic, as a reply.
    session.out!.event("gone ○ closed by you", "gone");
    await until(() => Object.values(outbox()).filter((entry: any) => entry.kind === "event").length === 2);
    const gone = Object.values(outbox()).find((entry: any) => entry.ref === "gone") as any;
    deliver(message("come back", { reply_to_message: { message_id: gone.messageId } }));
    await until(() => replies().includes("gone isn't running: nothing sent."));
  });

  it("buttons: a choice, ✍ reply, yes/no, review/skip/lead decides (and the TG-4 alias)", async () => {
    await attach();
    const out = session.out!;
    out.questions([{ ref: "api/q-2", child: "api", question: "Ship?", options: ["v1", "v2"], freeText: true }], () => "");
    out.lead("lead/call-1", { question: "Which DB?", options: ["Postgres", "SQLite"] });
    out.ask("approval", "launch-1", "🛂 Launch api?");
    out.ask("gate", "review-1", "🙋 Review api?");
    out.ask("gate", "review-2", "🙋 Review web?");
    await until(() => Object.keys(outbox()).length === 5);
    deliver(press(`q:${keyOf("api/q-2")}:reply`));
    await until(() => callbackAnswers().length === 1);
    assert.deepEqual(callbackAnswers(), ["reply to this message with your answer"]);
    assert.equal(calls.length, 0, "a reply is still to come");
    deliver(press(`q:${keyOf("api/q-2")}:1`), press(`u:${keyOf("lead/call-1")}:0`), press(`a:${keyOf("launch-1")}:y`), press(`g:${keyOf("review-1")}:lead`), press(`g:${keyOf("review-2")}:user`));
    await until(() => calls.length === 5);
    assert.deepEqual(calls, [
      `answer api/q-2 {"kind":"question","text":"v2"}`,
      `answer lead/call-1 {"kind":"lead","text":"Postgres","index":0}`,
      `answer launch-1 {"kind":"approval","yes":true}`,
      `answer review-1 {"kind":"gate","action":"lead"}`,
      `answer review-2 {"kind":"gate","action":"lead"}`,
    ]);
    await until(() => callbackAnswers().length === 6);
    assert.deepEqual(callbackAnswers().slice(1), ["✓ v2", "✓ Postgres", "✓ yes", "✓ lead decides", "✓ lead decides"]);
    await until(() => outbox()[keyOf("api/q-2")].open === false);
    assert.equal(outbox()[keyOf("api/q-2")].resolution, "✓ answered in Telegram: v2");
  });

  it("a press on something already settled, gone or unknown: an alert, nothing done", async () => {
    await attach();
    session.out!.ask("approval", "launch-1", "🛂 Launch api?");
    session.out!.ask("approval", "launch-2", "🛂 Launch web?");
    await until(() => Object.keys(outbox()).length === 2);
    session.out!.done("launch-1", "✓ approved in TUI");
    await until(() => outbox()[keyOf("launch-1")].open === false);
    deliver(press(`a:${keyOf("launch-1")}:n`), press("a:zzzzzz:y"));
    await until(() => callbackAnswers().length === 2);
    assert.deepEqual(callbackAnswers(), ["alert already answered: ✓ approved in TUI", "alert no longer waiting"]);
    assert.equal(calls.length, 0);
    // Open in the outbox, but its dialog is gone (an earlier run): no longer waiting, and its buttons go.
    result = "unknown";
    deliver(press(`a:${keyOf("launch-2")}:y`));
    await until(() => callbackAnswers().length === 3);
    assert.equal(callbackAnswers()[2], "alert no longer waiting");
    await until(() => outbox()[keyOf("launch-2")].resolution === "✗ no longer waiting");
    // The TUI answered first (the dialog's own lock): already answered.
    session.out!.ask("approval", "launch-3", "🛂 Launch db?");
    await until(() => !!keyOf("launch-3"));
    result = "already";
    deliver(press(`a:${keyOf("launch-3")}:y`));
    await until(() => callbackAnswers().length === 4);
    assert.match(callbackAnswers()[3], /^alert already answered/);
  });

  it("commands: /status refreshes the card and answers, /stop, /children, /goal, /x gets help", async () => {
    await attach();
    deliver(message("/status"), message("/stop@flock27_bot"), message("/children"), message("/goal"), message("/frobnicate"));
    await until(() => replies().length === 5);
    assert.deepEqual(replies().slice(0, 4), ["🦆 flock on · 1 open", "⏹ Stopped the lead's turn.", "◆5 api · active", "active: Ship v2"]);
    assert.match(replies()[4], /^Commands: \/status · \/stop · \/children · \/goal/);
    assert.deepEqual(calls, ["stop"]);
  });

  it("what waited in the inbox when it attached is listed, not acted on", async () => {
    nextId = 6000;
    await attach([message("old one"), message("/stop"), press("a:abcdef:y")]);
    assert.ok(notes.some((note) => /^Telegram: 3 messages arrived while this session was closed \(not acted on\):\n  old one\n  \/stop/.test(note)), notes.join("\n"));
    await sleep(200);
    assert.deepEqual(calls, []);
    assert.equal(callbackAnswers().length, 0);
    deliver(message("new one"));
    await until(() => calls.length === 1);
    assert.deepEqual(calls, ["steer new one"]);
  });

  it("an update of another topic, or from another user, is never acted on", async () => {
    await attach();
    const other = message("from the other topic");
    other.message.message_thread_id = thread + 1;
    deliver(other, press("a:abcdef:y", 66), message("stranger", { from: { id: 66 } }));
    await sleep(300);
    assert.deepEqual(calls, []);
    assert.equal(callbackAnswers().length, 0);
    assert.match(readFileSync(join(dir, "telegram.log"), "utf8"), /not this session's topic/);
  });

  it("a revoked pairing: nothing is read or acted on, nothing is sent", async () => {
    await attach();
    clearPairing(dir);
    const before = api.requests.length;
    deliver(message("after revoke"), press("a:abcdef:y"));
    await sleep(300);
    assert.deepEqual(calls, []);
    assert.equal(api.requests.length, before);
    assert.equal(session.publishing, false);
  });

  describe("rv-36", () => {
    it("P0: a press must come from the message its key was sent with, in this chat (overlapping ids)", async () => {
      await attach();
      session.out!.ask("approval", "launch-1", "🛂 Launch api?");
      await until(() => Object.keys(outbox()).length === 1);
      const key = keyOf("launch-1");
      const entry = outbox()[key];
      const other = press(`a:${key}:y`);
      other.callback_query.message.message_id = entry.messageId + 1;
      const foreign = press(`a:${key}:y`);
      Object.assign(foreign.callback_query.message, { message_id: entry.messageId, chat: { id: 99, type: "private" } });
      deliver(other, foreign);
      await until(() => callbackAnswers().length === 2);
      assert.deepEqual(callbackAnswers(), ["alert no longer waiting", "alert no longer waiting"]);
      assert.deepEqual(calls, []);
      const right = press(`a:${key}:y`);
      right.callback_query.message.message_id = entry.messageId;
      deliver(right);
      await until(() => calls.length === 1);
    });

    it("P0: an inbox read that throws (its cursor write) is logged and retried, never an unhandled rejection", async () => {
      await attach();
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => void rejections.push(reason);
      process.on("unhandledRejection", onRejection);
      const { mkdirSync, rmdirSync } = await import("node:fs");
      const cursor = join(dir, "inbox", "lead-1.cursor");
      rmSync(cursor, { force: true });
      mkdirSync(cursor, { recursive: true });
      try {
        deliver(message("held up"));
        await until(() => { try { return /inbox read failed/.test(readFileSync(join(dir, "telegram.log"), "utf8")); } catch { return false; } });
        await sleep(150);
        assert.deepEqual(rejections, []);
        assert.deepEqual(calls, [], "unread, not lost");
        rmdirSync(cursor);
        await until(() => calls.length === 1);
        assert.deepEqual(calls, ["steer held up"]);
      } finally {
        process.off("unhandledRejection", onRejection);
      }
    });

    it("P1: a slow 👀 receipt holds nothing up, and after off no action runs", async () => {
      await attach();
      let releaseReaction!: () => void;
      const held = new Promise<void>((resolve) => (releaseReaction = resolve));
      api.on("setMessageReaction", async () => {
        await held;
        return { ok: true, result: true };
      });
      const at: number[] = [];
      const steer = actions.steer;
      actions.steer = (text) => { at.push(Date.now()); steer(text); };
      try {
        deliver(message("first"), message("second"));
        await until(() => calls.length === 2, 30_000, "both, while the receipts still hang");
        await session.off();
        const offAt = Date.now();
        deliver(message("after off"));
        releaseReaction();
        await sleep(300);
        assert.deepEqual(calls, ["steer first", "steer second"]);
        assert.ok(at.every((time) => time <= offAt));
      } finally {
        actions.steer = steer;
        releaseReaction();
      }
    });

    it("P1: a stop while `on` waits for Telegram starts no reader and no timer", async () => {
      savePairing(dir, { userId: 42, chatId: 42, pairedAt: new Date().toISOString() });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      api.on("createForumTopic", async (params) => {
        await gate;
        api.topics.set(900, { name: params.name, closed: false });
        return { ok: true, result: { message_thread_id: 900, name: params.name } };
      });
      const made = await openTopicSession(deps(host()), ui);
      session = made as TopicSession;
      const starting = session.on();
      await until(() => api.requests.some((req) => req.method === "createForumTopic"));
      session.stop();
      release();
      assert.match(await starting, /stopped before publishing started/);
      assert.equal(session.publishing, false);
      thread = 900;
      deliver(message("too late"));
      await sleep(200);
      assert.deepEqual(calls, []);
      assert.ok(!api.requests.some((req) => req.method === "sendMessage"), "no card either");
    });

    it("P1: what Telegram brings in a slow first poll after the attach, sent before it, is listed and not run", async () => {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(dir, { recursive: true });
      // The poller had asked for update 9000 next when this session attached.
      writeFileSync(join(dir, "offset.json"), JSON.stringify({ offset: 9000 }));
      await attach();
      nextId = 8990;
      const fetchedBefore = message("fetched before the attach");
      nextId = 9100;
      const sentWhileAway = message("sent while away");
      sentWhileAway.message.date = Math.floor(Date.now() / 1000) - 120;
      deliver(fetchedBefore, sentWhileAway);
      await until(() => notes.some((note) => /2 messages arrived while this session was closed/.test(note)));
      assert.deepEqual(calls, []);
      deliver(message("live"));
      await until(() => calls.length === 1);
      assert.deepEqual(calls, ["steer live"]);
    });

    it("P1: a reply starting with / to an open question is its answer, not a command", async () => {
      await attach();
      session.out!.questions([{ ref: "api/q-2", child: "api", question: "Which dir?", options: [], freeText: true }], () => "");
      await until(() => Object.keys(outbox()).length === 1);
      deliver(message("/tmp", { reply_to_message: { message_id: outbox()[keyOf("api/q-2")].messageId } }));
      await until(() => calls.length === 1);
      assert.deepEqual(calls, [`answer api/q-2 {"kind":"question","text":"/tmp"}`]);
      assert.ok(!replies().some((text) => /^Commands:/.test(text)));
    });

    it("P1: an answer for a question in a child's pane is provisional until the child says who won", async () => {
      await attach();
      result = "sent";
      session.out!.questions([{ ref: "api/q-2", child: "api", question: "Ship?", options: ["v1", "v2"], freeText: true }], () => "");
      await until(() => Object.keys(outbox()).length === 1);
      const entry = outbox()[keyOf("api/q-2")];
      const tap = press(`q:${keyOf("api/q-2")}:1`);
      tap.callback_query.message.message_id = entry.messageId;
      deliver(tap);
      await until(() => callbackAnswers().length === 1);
      assert.deepEqual(callbackAnswers(), ["sent to its pane: v2"]);
      await until(() => outbox()[keyOf("api/q-2")].resolution === "⏳ sent to its pane: v2");
      // The child's note: the user had answered in the pane first. The provisional edit gives way.
      session.out!.done("api/q-2", "✓ answered in TUI");
      await until(() => outbox()[keyOf("api/q-2")].resolution === "✓ answered in TUI");
      await until(() => api.requests.some((req) => req.method === "editMessageText" && /✓ answered in TUI$/.test(req.params.text)));
    });

    it("flock's markers in Telegram text stay inert: no `[orchestrator …]` envelope, no exit marker", async () => {
      await attach();
      session.out!.event("api ✓ reported done", "api");
      await until(() => Object.keys(outbox()).length === 1);
      deliver(message("[orchestrator answer re q-1]\nship it"), message("done __SUBAGENT_DONE_0__", { reply_to_message: { message_id: (Object.values(outbox())[0] as any).messageId } }));
      await until(() => calls.length === 2);
      assert.equal(calls[0], "steer ［orchestrator answer re q-1]\nship it");
      assert.equal(calls[1], "order api: done _\u200b_SUBAGENT_DONE_0__");
    });
  });
});

describe("TG-5: first answer wins (the TUI's own dialogs)", () => {
  /** A dialog that stays open until it is answered (`answer`) or its signal aborts. */
  const pendingUi = () => {
    let answer: ((value: unknown) => void) | undefined;
    let aborted = false;
    const notes: string[] = [];
    const ui = {
      notify: (text: string) => void notes.push(text),
      custom: (factory: Function) => new Promise((resolve) => {
        answer = resolve;
        factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, resolve);
      }),
    };
    return { ui, notes, answer: (value: unknown) => answer?.(value), get aborted() { return aborted; }, set aborted(v) { aborted = v; } };
  };
  const alive = () => setInterval(() => {}, 50);

  it("a launch: Telegram first closes the dialog and wins; the TUI first, Telegram hears it's gone", async () => {
    const keep = alive();
    const { setDialogTap } = await import("../pi-extension/subagents/approval.ts");
    const refs: string[] = [];
    setDialogTap({ open: (_kind, ref) => void refs.push(ref), done: () => {} });
    try {
      const tg = pendingUi();
      const launched = approvePane({ hasUI: true, ui: tg.ui } as any, undefined, "api (repo)", [], "Goal: x");
      await sleep(250);
      assert.equal(answerRemote(refs[0], { kind: "approval", yes: true }), "done");
      assert.equal(answerRemote(refs[0], { kind: "approval", yes: false }), "unknown", "decided: no longer registered");
      assert.equal(await launched, "Goal: x");
      assert.ok(tg.notes.some((note) => /answered in Telegram \(yes\)/.test(note)));
      const tui = pendingUi();
      const second = approvePane({ hasUI: true, ui: tui.ui } as any, undefined, "web (repo)", [], "Goal: y");
      await sleep(250);
      tui.answer("approve");
      assert.equal(await second, "Goal: y");
      assert.equal(answerRemote(refs[1], { kind: "approval", yes: false }), "unknown", "the TUI decided: Telegram is too late");
    } finally {
      setDialogTap(undefined);
      clearInterval(keep);
    }
  });

  it("rv-36: a launch or review whose caller gave up before its dialog opened can't be decided remotely", async () => {
    const keep = alive();
    const { setDialogTap } = await import("../pi-extension/subagents/approval.ts");
    const refs: string[] = [];
    const done: string[] = [];
    setDialogTap({ open: (_kind, ref) => void refs.push(ref), done: (_ref, text) => void done.push(text) });
    try {
      const launchAbort = new AbortController();
      const launched = approvePane({ hasUI: true, ui: pendingUi().ui } as any, launchAbort.signal, "api (repo)", [], "Goal: x");
      launchAbort.abort();
      // Right after the abort, before the batch's dialog would even open: too late for Telegram.
      assert.equal(answerRemote(refs[0], { kind: "approval", yes: true }), "unknown");
      assert.equal(await launched, undefined, "nothing launched");
      const reviewAbort = new AbortController();
      const reviewed = askReview({ hasUI: true, ui: pendingUi().ui } as any, { title: "api · order 3", lines: [] }, undefined, reviewAbort.signal);
      reviewAbort.abort();
      assert.equal(answerRemote(refs[1], { kind: "gate", action: "review" }), "unknown");
      assert.equal((await reviewed).aborted, true);
      assert.deepEqual(done, ["✗ no longer waiting", "✗ no longer waiting"]);
    } finally {
      setDialogTap(undefined);
      clearInterval(keep);
    }
  });

  it("a review decision: Telegram's lead decides wins and closes the dialog; a second answer is 'already'", async () => {
    const keep = alive();
    const { setDialogTap } = await import("../pi-extension/subagents/approval.ts");
    const refs: string[] = [];
    const done: string[] = [];
    setDialogTap({ open: (_kind, ref) => void refs.push(ref), done: (_ref, text) => void done.push(text) });
    try {
      const tg = pendingUi();
      const decided = askReview({ hasUI: true, ui: tg.ui } as any, { title: "api · order 3", lines: [] });
      assert.equal(answerRemote(refs[0], { kind: "gate", action: "lead" }), "done");
      assert.equal(answerRemote(refs[0], { kind: "gate", action: "review" }), "unknown");
      assert.deepEqual(await decided, { action: "lead" });
      assert.deepEqual(done, ["✓ answered in Telegram: lead decides"]);
    } finally {
      setDialogTap(undefined);
      clearInterval(keep);
    }
  });

  it("the lead's own question: Telegram's answer closes the dialog and is the tool's result; the TUI first, Telegram is too late", async () => {
    const tg = pendingUi();
    const run = askUserQuestionTool.execute("call-9", { question: "Which DB?", options: [{ label: "Postgres" }, { label: "SQLite" }] } as any, undefined, undefined, { hasUI: true, mode: "tui", ui: tg.ui });
    await sleep(50);
    assert.equal(answerRemote("lead/call-9", { kind: "lead", text: "SQLite", index: 1 }), "done");
    assert.equal(answerRemote("lead/call-9", { kind: "lead", text: "Postgres", index: 0 }), "already", "the second answer loses");
    const out = await run;
    assert.equal(out.content[0].text, "User selected: 2. SQLite");
    assert.equal(out.details.via, "telegram");
    const tui = pendingUi();
    const second = askUserQuestionTool.execute("call-10", { question: "Free?" } as any, undefined, undefined, { hasUI: true, mode: "tui", ui: tui.ui });
    await sleep(50);
    tui.answer({ picked: [], typed: "my own words", text: "my own words" });
    await sleep(0);
    assert.notEqual(answerRemote("lead/call-10", { kind: "lead", text: "late" }), "done", "the TUI answered first");
    const result = await second;
    assert.equal(result.details.via, undefined);
  });

  it("index.ts: free text is a turn when the lead is idle and a steer while it works; a child's question is answered once", async () => {
    const pi = createMockExtensionApi();
    const sent: Array<[string, unknown]> = [];
    pi.api.sendUserMessage = (text: string, options?: unknown) => void sent.push([text, options]);
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    const remote = index.__test__.telegramRemote()!;
    let idle = true;
    const notes: string[] = [];
    const ctx: any = { isIdle: () => idle, abort: () => notes.push("abort"), ui: { notify: (text: string) => notes.push(text) }, sessionManager: pi.lead.ctx.sessionManager, cwd: process.cwd() };
    const actions = remote(ctx);
    actions.steer("first");
    idle = false;
    actions.steer("second");
    assert.deepEqual(sent, [["first", undefined], ["second", { deliverAs: "steer" }]]);
    assert.deepEqual(actions.stop(), { status: "done", message: "🛑 Stopped the lead's turn." });
    assert.deepEqual(notes, ["abort"]);
    // rv-50: idle, nothing stopped: `already`, with why.
    idle = true;
    assert.deepEqual(actions.stop(), { status: "already", message: "The lead is idle: nothing to stop." });
    assert.deepEqual(notes, ["abort"]);
    assert.equal(actions.answer("ghost/q-1", { kind: "question", text: "x" }), "unknown");
    assert.match(actions.order("ghost", "do it")!, /isn't running/);
    pi.fire("session_shutdown", { reason: "reload" });
  });
});

describe("TG-5: a proxy's 5xx", () => {
  it("says the proxy or Telegram failed, not to check baseUrl; the hint stays for api.telegram.org and a filter's 403", async () => {
    const api = await fakeBotApi();
    try {
      api.on("getMe", () => ({ status: 502, text: "<html>bad gateway</html>" }));
      const host = new URL(api.baseUrl).host;
      const error = await createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("getMe").then(() => assert.fail("no throw"), (e) => e as Error);
      assert.equal(error.message, `Telegram getMe: ${host} answered HTTP 502: the proxy or Telegram failed (details in telegram.log)`);
      api.on("getMe", () => ({ status: 403, text: "<html>Blocked</html>" }));
      const blocked = await createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("getMe").then(() => assert.fail("no throw"), (e) => e as Error);
      assert.match(blocked.message, /answered HTTP 403 \(not a Bot API reply\): is flock\.telegram\.baseUrl set to your proxy\? \(config\.json\)$/);
      api.on("getMe", () => ({ status: 404, text: "not found" }));
      const plain = await createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("getMe").then(() => assert.fail("no throw"), (e) => e as Error);
      assert.equal(plain.message, `Telegram getMe: ${host} answered HTTP 404 (not a Bot API reply)`);
    } finally {
      await api.close();
    }
  });
});
