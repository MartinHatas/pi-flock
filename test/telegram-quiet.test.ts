// TG-10: Telegram quiet by default. Only what needs Mr. Hat rings (questions, approvals, gates, budget); the lead's
// reply goes only to a turn his own Telegram text or Mini App message started or steered (`asked`); event lines are
// off; `↩ resumed` and the quit summary are never messages; `⏸` only for a dropped message that would have rung.
// `flock-notify` is v2: a v1 entry is ignored (the new defaults), a v2 one honoured; `asked` is the lead reply's only.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { actionProblem } from "../miniapp/shared/snapshot.ts";
import { DEFAULT_NOTIFY, effectiveMode, notifyChangeProblem, parseNotify, type NotifyKind, type NotifyMode, type NotifySettings } from "../miniapp/shared/notify.ts";
import { notifyView } from "../miniapp/web/model.ts";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { openTopicSession, telegramOut, type TelegramDeps } from "../pi-extension/telegram/command.ts";
import type { RemoteActions } from "../pi-extension/telegram/consumer.ts";
import { appendToInbox } from "../pi-extension/telegram/inbox.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { Publisher } from "../pi-extension/telegram/publisher.ts";
import { askUserQuestionTool } from "../pi-extension/subagents/lead-question.ts";
import { answerRemote } from "../pi-extension/subagents/remote.ts";
import { TopicSession, type TopicHost, type TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, until, type FakeBotApi } from "./telegram-fake.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const lead = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
const report = (text: string) => ({ role: "custom", customType: "subagent-report", content: text });

/** A publisher on a recording client; `mode` as the topic builds it (none: the publisher's own defaults). */
function publisher(dir: string, mode?: (kind: NotifyKind, asked?: boolean) => NotifyMode, gapMs = 0) {
  const calls: Array<{ method: string; params: any }> = [];
  let id = 100;
  const pub = new Publisher({
    client: { call: async (method: string, params: any) => (calls.push({ method, params }), { message_id: ++id }) } as any,
    dir, chatId: 42, thread: () => 7, sessionId: "lead-1", gapMs, onError: () => {}, onOk: () => {}, ...(mode ? { mode } : {}),
  });
  const sends = () => calls.filter((call) => call.method === "sendMessage" || call.method === "sendDocument");
  return { pub, calls, sends };
}

describe("TG-10: the defaults", () => {
  it("only what needs you rings; the lead's reply is `asked`; events are off", () => {
    assert.deepEqual(DEFAULT_NOTIFY.kinds, { "child-question": "ring", "lead-question": "ring", approval: "ring", gate: "ring", budget: "ring", "lead-reply": "asked", events: "off" });
    assert.equal(DEFAULT_NOTIFY.quiet, null);
    const now = Date.now();
    assert.equal(effectiveMode(DEFAULT_NOTIFY, "lead-reply", now), "off", "not asked: nothing goes");
    assert.equal(effectiveMode(DEFAULT_NOTIFY, "lead-reply", now, true), "ring", "asked: it rings");
    assert.equal(effectiveMode({ ...DEFAULT_NOTIFY, quiet: { start: "00:00", end: "23:59", tz: "UTC" } }, "lead-reply", Date.UTC(2026, 0, 1, 12), true), "silent", "quiet hours: an asked reply is silent");
    assert.equal(effectiveMode(DEFAULT_NOTIFY, "events", now), "off");
  });

  it("`asked` is accepted only for lead-reply: Pi's check, the relay's shape check, a stored entry", () => {
    assert.equal(notifyChangeProblem({ type: "lead-reply", mode: "asked" }), undefined);
    for (const type of ["events", "child-question", "lead-question", "approval", "gate", "budget"] as const) {
      assert.equal(notifyChangeProblem({ type, mode: "asked" }), "asked is for lead-reply only", type);
      assert.equal(actionProblem({ id: "a1b2c3d4", kind: "notify", type, mode: "asked" }), "asked is for lead-reply only", type);
    }
    assert.equal(actionProblem({ id: "a1b2c3d4", kind: "notify", type: "lead-reply", mode: "asked" }), undefined);
    assert.equal(actionProblem({ id: "a1b2c3d4", kind: "notify", type: "lead-reply", mode: "loud" }), "mode must be ring, silent, asked or off");
    assert.deepEqual(parseNotify({ v: 2, kinds: { events: "asked", "lead-reply": "asked", gate: "asked" }, quiet: null })!.kinds, DEFAULT_NOTIFY.kinds);
  });

  it("schema v2: a v1 `flock-notify` entry is ignored (the new defaults), a v2 one honoured; a broken one is the new defaults", () => {
    const v1 = { v: 1, kinds: { "lead-reply": "ring", events: "silent" }, quiet: null };
    assert.equal(parseNotify(v1), undefined);
    assert.deepEqual(parseNotify({ v: 2, kinds: { "lead-reply": "ring", events: "silent" }, quiet: null })!.kinds, { ...DEFAULT_NOTIFY.kinds, "lead-reply": "ring", events: "silent" });
    assert.deepEqual(parseNotify({ v: 2, kinds: "nonsense", quiet: 7 }), DEFAULT_NOTIFY);
  });

  it("the Mini App offers ring / silent / asked / off for the lead's reply, ring / silent / off for events", () => {
    const view = notifyView({ notify: DEFAULT_NOTIFY, accepting: true, switches: { telegram: "on" } } as any)!;
    const options = (type: NotifyKind) => view.rows.find((row) => row.type === type)!.options.map((option) => option.mode);
    assert.deepEqual(options("lead-reply"), ["ring", "silent", "asked", "off"]);
    assert.deepEqual(options("events"), ["ring", "silent", "off"]);
    assert.deepEqual(options("approval"), ["ring", "silent", "off"]);
    assert.equal(view.rows.find((row) => row.type === "lead-reply")!.mode, "asked");
  });
});

describe("TG-10: the publisher with the defaults", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "flock-tg10-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  // Both ways the defaults reach it: no settings at all, and the session's (none saved) through effectiveMode.
  const sources: Array<[string, ((kind: NotifyKind, asked?: boolean) => NotifyMode) | undefined]> = [
    ["no settings", undefined],
    ["the session's defaults", (kind, asked) => effectiveMode(DEFAULT_NOTIFY, kind, Date.now(), asked)],
    ["settings that throw", () => { throw new Error("unreadable"); }],
  ];

  for (const [name, mode] of sources) {
    it(`${name}: an unasked reply and event lines send nothing; an asked reply rings`, async () => {
      const { pub, sends } = publisher(dir, mode);
      pub.reply("TUI turn done.");
      pub.reply("Report handled.", false);
      pub.event("📨 api reported wo-1", "api", { ts: 1, details: true, sha: "abc1234", report: true });
      pub.event("🔀 merged api");
      await sleep(50);
      assert.equal(sends().length, 0);
      pub.reply("Deployed.", true);
      await until(() => sends().length === 1);
      assert.equal(sends()[0].params.disable_notification, false);
    });

    it(`${name}: a child's question, the lead's question, an approval, a gate and a budget warning still ring`, async () => {
      const { pub, sends } = publisher(dir, mode);
      pub.questions([{ ref: "api/q-1", child: "api", question: "pg?", options: ["yes"], freeText: true }], () => "");
      pub.lead("lead/q-1", { question: "Ship it?", options: ["yes", "no"] });
      pub.ask("approval", "launch-1", "🛂 Launch web?");
      pub.ask("gate", "review-1", "🙋 Review api?");
      const budget = pub.budget("💸 80 % of today's budget");
      await until(() => sends().length === 5);
      assert.equal(await budget, true);
      assert.deepEqual(sends().map((call) => call.params.disable_notification), [false, false, false, false, false]);
    });
  }
});

describe("TG-10: `⏸ N not sent` only for a dropped message that would have rung", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "flock-tg10-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const log = () => (existsSync(join(dir, "telegram.log")) ? readFileSync(join(dir, "telegram.log"), "utf8") : "");
  const summaries = (sends: () => Array<{ params: any }>) => sends().filter((call) => /^⏸/.test(call.params.text ?? ""));
  const silentEvents = (kind: NotifyKind) => (kind === "events" ? "silent" : DEFAULT_NOTIFY.kinds[kind]);

  it("silent ones dropped by a stop: logged, never said", async () => {
    const first = publisher(dir, silentEvents, 60_000);
    first.pub.event("one");
    first.pub.event("two");
    first.pub.event("three");
    await sleep(30);
    first.pub.stop();
    const next = publisher(dir, silentEvents);
    next.pub.event("after");
    await until(() => next.sends().length === 1);
    await sleep(30);
    assert.deepEqual(next.sends().map((call) => call.params.text), ["after"]);
    assert.match(log(), /quiet message\(s\) were dropped .*logged, not said/);
    const again = publisher(dir, silentEvents);
    again.pub.event("later");
    await until(() => again.sends().length === 1);
    assert.equal(summaries(again.sends).length, 0, "cleared: never said later either");
  });

  it("a dropped approval or asked reply: said before the next message, with the whole count", async () => {
    const first = publisher(dir, silentEvents, 60_000);
    first.pub.event("zero");
    await until(() => first.sends().length === 1);
    first.pub.event("one");
    first.pub.ask("approval", "launch-1", "🛂 Launch web?");
    first.pub.reply("Deployed.", true);
    first.pub.stop();
    const next = publisher(dir, silentEvents);
    next.pub.event("after");
    await until(() => next.sends().length === 2);
    assert.match(next.sends()[0].params.text, /^⏸ 3 message\(s\) not sent here/);
    assert.equal(next.sends()[0].params.disable_notification, true);
    assert.equal(next.sends()[1].params.text, "after");
  });

  // rv-73 P1-2: what would have rung is read from the effective mode when the drop happens, not from the kind.
  const allDay = { start: "00:00", end: "23:59", tz: "UTC" };
  const settled = (settings: NotifySettings) => (kind: NotifyKind, asked?: boolean) => effectiveMode(settings, kind, Date.now(), asked);

  it("rv-73: an asked reply and an approval dropped in quiet hours (silent then): logged, not said", async () => {
    const quiet = settled({ kinds: { ...DEFAULT_NOTIFY.kinds, events: "silent" }, quiet: allDay });
    const first = publisher(dir, quiet, 60_000);
    first.pub.event("zero");
    await until(() => first.sends().length === 1);
    first.pub.reply("Deployed.", true);
    first.pub.ask("approval", "launch-1", "🛂 Launch web?");
    first.pub.stop();
    const next = publisher(dir, quiet);
    next.pub.event("after");
    await until(() => next.sends().length === 1);
    await sleep(30);
    assert.deepEqual(next.sends().map((call) => call.params.text), ["after"]);
    assert.match(log(), /2 quiet message\(s\) were dropped/);
  });

  it("rv-73: an approval set to silent, dropped: logged, not said", async () => {
    const silentApproval = settled({ kinds: { ...DEFAULT_NOTIFY.kinds, events: "silent", approval: "silent" }, quiet: null });
    const first = publisher(dir, silentApproval, 60_000);
    first.pub.event("zero");
    await until(() => first.sends().length === 1);
    first.pub.ask("approval", "launch-1", "🛂 Launch web?");
    first.pub.stop();
    const next = publisher(dir, silentApproval);
    next.pub.event("after");
    await until(() => next.sends().length === 1);
    await sleep(30);
    assert.equal(summaries(next.sends).length, 0);
  });

  it("rv-73: an event queued while events rang, dropped after they turned silent: not said; and the other way round: said", async () => {
    let events: NotifyMode = "ring";
    const changing = (kind: NotifyKind) => (kind === "events" ? events : DEFAULT_NOTIFY.kinds[kind]);
    const first = publisher(dir, changing, 60_000);
    first.pub.event("zero");
    await until(() => first.sends().length === 1);
    first.pub.event("queued ringing");
    events = "silent";
    first.pub.stop();
    const next = publisher(dir, changing);
    next.pub.event("after");
    await until(() => next.sends().length === 1);
    await sleep(30);
    assert.equal(summaries(next.sends).length, 0, "silent when it was dropped");
    const third = publisher(dir, changing, 60_000);
    third.pub.event("zero");
    await until(() => third.sends().length === 1);
    third.pub.event("queued silent");
    events = "ring";
    third.pub.stop();
    const last = publisher(dir, changing);
    last.pub.event("after");
    await until(() => last.sends().length === 2);
    assert.match(last.sends()[0].params.text, /^⏸ 1 message\(s\) not sent here/);
  });

  it("an unasked reply under the defaults isn't queued, so it is never counted as dropped", async () => {
    const first = publisher(dir, undefined, 60_000);
    first.pub.reply("TUI turn done.");
    first.pub.reply("another");
    first.pub.stop();
    assert.equal(existsSync(join(dir, "outbox", "lead-1.dropped.json")), false);
  });

  it("a count from before (no `rings`) is quiet: logged, not said", async () => {
    mkdirSync(join(dir, "outbox"), { recursive: true });
    writeFileSync(join(dir, "outbox", "lead-1.dropped.json"), `${JSON.stringify({ count: 4, chat: 42 })}\n`);
    const { pub, sends } = publisher(dir, silentEvents);
    pub.event("after");
    await until(() => sends().length === 1);
    assert.equal(summaries(sends).length, 0);
  });
});

describe("TG-10: the turn's origin (index.ts)", () => {
  let restore: () => void;
  afterEach(() => restore?.());

  async function leadSession(saved: Array<{ customType: string; data: unknown }> = []) {
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (tools: string[]) => { active = tools; };
    const entries: any[] = saved.map((entry) => ({ type: "custom", ...entry }));
    pi.api.appendEntry = (customType: string, data: any) => void entries.push({ type: "custom", customType, data });
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    const sessionManager = { ...pi.lead.ctx.sessionManager, getSessionId: () => "s-1", getEntries: () => [...entries], getBranch: () => [...entries] };
    const ctx: any = { ...pi.lead.ctx, sessionManager, hasUI: true, ui: { ...pi.lead.ctx.ui, notify() {}, confirm: async () => true, setWidget() {}, setStatus() {} } };
    pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    // Pi's queue as far as the turn's origin needs it: every input (an extension's sendUserMessage, a TUI prompt) fires
    // `input` and waits in the queue; a run delivers a user message (message_start) and takes it out; Esc clears it.
    const queue: string[] = [];
    ctx.hasPendingMessages = () => queue.length > 0;
    const input = (text: string, source: "extension" | "interactive") => {
      pi.fire("input", { type: "input", text, source }, ctx);
      queue.push(text);
    };
    const send = pi.api.sendUserMessage;
    pi.api.sendUserMessage = (text: string, options?: unknown) => (send.call(pi.api, text, options), input(text, "extension"));
    /** One run as Pi emits it: each attempt's messages delivered (message_start), its agent_end; agent_settled after the last. */
    const run = (...attempts: any[][]) => {
      for (const messages of attempts) {
        pi.fire("agent_start", {}, ctx);
        for (const message of messages) {
          const at = message.role === "user" ? queue.indexOf(message.content[0].text) : -1;
          if (at >= 0) queue.splice(at, 1);
          pi.fire("message_start", { type: "message_start", message }, ctx);
        }
        pi.fire("agent_end", { type: "agent_end", messages }, ctx);
      }
      pi.fire("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    };
    const remote = index.__test__.telegramRemote()!(ctx);
    const settings = () => index.__test__.miniAppSnapshot()!(ctx).notify as NotifySettings;
    // The real publisher behind telegramOut.reply, with this session's settings as the topic applies them.
    const dir = mkdtempSync(join(tmpdir(), "flock-tg10-"));
    const { pub, sends } = publisher(dir, (kind, asked) => effectiveMode(settings(), kind, Date.now(), asked));
    const replies: Array<[string, boolean]> = [];
    const original = telegramOut.reply;
    telegramOut.reply = (markdown: string, asked = false) => (replies.push([markdown, asked]), pub.reply(markdown, asked));
    restore = () => {
      telegramOut.reply = original;
      pi.fire("session_shutdown", { reason: "reload" });
      rmSync(dir, { recursive: true, force: true });
    };
    return { pi, remote, settings, sends, replies, ctx, run, tui: (text: string) => input(text, "interactive"), escape: () => void (queue.length = 0) };
  }

  it("default settings: a TUI turn's reply and a child report's turn send nothing", async () => {
    const s = await leadSession();
    s.run([user("what's up?"), lead("All green.")]);
    s.run([report("api reported wo-1"), lead("Noted api's report.")]);
    await sleep(50);
    assert.deepEqual(s.replies, [["All green.", false], ["Noted api's report.", false]]);
    assert.equal(s.sends().length, 0);
  });

  it("a Telegram text starts the turn: its reply rings", async () => {
    const s = await leadSession();
    s.remote.steer("deploy api?");
    assert.deepEqual(s.pi.sentUserMessages, ["deploy api?"]);
    s.run([user("deploy api?"), lead("Deployed.")]);
    await until(() => s.sends().length === 1);
    assert.equal(s.sends()[0].params.disable_notification, false);
  });

  it("a Mini App message starts the turn: its reply rings", async () => {
    const s = await leadSession();
    s.remote.steer("status of web?", "Mini App");
    s.run([user("status of web?"), lead("web is reviewing.")]);
    await until(() => s.sends().length === 1);
    assert.equal(s.sends()[0].params.disable_notification, false);
  });

  it("a Telegram steer into a TUI turn: the reply rings, once for two steers; a retry keeps it asked", async () => {
    const s = await leadSession();
    s.pi.lead.start();
    s.remote.steer("also check web");
    s.remote.steer("and docs");
    // The first attempt took both steers in and failed; the retry has the reply.
    s.run([user("refactor api"), user("also check web"), user("and docs"), { role: "assistant", stopReason: "error", content: [] }], [lead("Done: api, web, docs.")]);
    await until(() => s.sends().length === 1);
    await sleep(30);
    assert.equal(s.sends().length, 1, "one reply");
    assert.equal(s.sends()[0].params.disable_notification, false);
  });

  it("a child report's turn right after an asked turn is not asked; a remote message not yet taken in isn't either", async () => {
    const s = await leadSession();
    s.remote.steer("ship it");
    s.run([user("ship it"), lead("Shipping.")]);
    s.run([report("api reported wo-2"), lead("api is done.")]);
    // Sent while the previous run settles, taken in by the next run only: the one settling now isn't asked.
    s.remote.steer("and then?");
    s.run([report("web reported"), lead("web is done.")]);
    await until(() => s.sends().length === 1);
    await sleep(30);
    assert.deepEqual(s.replies.map(([, asked]) => asked), [true, false, false]);
    s.run([user("and then?"), lead("Then docs.")]);
    await until(() => s.sends().length === 2);
    assert.deepEqual(s.replies.at(-1), ["Then docs.", true]);
  });

  it("unknown origin (a reload mid-turn: the marks are gone): the reply isn't sent", async () => {
    const before = await leadSession();
    before.remote.steer("deploy web");
    restore();
    const after = await leadSession();
    after.run([user("deploy web"), lead("Deployed web.")]);
    await sleep(50);
    assert.deepEqual(after.replies, [["Deployed web.", false]]);
    assert.equal(after.sends().length, 0);
  });

  // rv-73 P1-1: a mark is bound to the delivery Pi took in for it; one not delivered never makes a turn asked.
  it("rv-73: a Telegram steer cleared from the queue (Esc), then the same text typed in the TUI: not asked", async () => {
    const s = await leadSession();
    s.pi.lead.start();
    s.remote.steer("deploy web");
    s.escape();
    s.tui("deploy web");
    s.run([user("refactor api"), user("deploy web"), lead("Deployed web.")]);
    await sleep(50);
    assert.deepEqual(s.replies, [["Deployed web.", false]]);
    assert.equal(s.sends().length, 0);
  });

  it("rv-73: a Telegram steer cleared with its run, then the same text in a later TUI turn: not asked", async () => {
    const s = await leadSession();
    s.pi.lead.start();
    s.remote.steer("deploy web");
    s.escape();
    s.run([user("refactor api"), lead("Stopped.")]);
    s.tui("deploy web");
    s.run([user("deploy web"), lead("Deployed web.")]);
    await sleep(50);
    assert.deepEqual(s.replies.map(([, asked]) => asked), [false, false]);
    assert.equal(s.sends().length, 0);
  });

  it("rv-73: the same text queued from Telegram and from the TUI: which delivery is which is unknown, so not asked", async () => {
    const s = await leadSession();
    s.pi.lead.start();
    s.remote.steer("deploy web");
    s.tui("deploy web");
    s.run([user("refactor api"), user("deploy web"), lead("Deployed web.")]);
    await sleep(50);
    assert.deepEqual(s.replies, [["Deployed web.", false]]);
  });

  // wo-2: an answer to the lead's own question from Telegram or the app makes the turn it continues asked.
  const leadAnswer = async (via?: "Mini App" | "Telegram") => {
    let answer: ((value: unknown) => void) | undefined;
    const ui = { notify() {}, custom: (factory: Function) => new Promise((resolve) => (answer = resolve, factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, resolve))) };
    const call = `call-${Math.random().toString(36).slice(2, 8)}`;
    const running = askUserQuestionTool.execute(call, { question: "Ship it?", options: [{ label: "yes" }, { label: "no" }] } as any, undefined, undefined, { hasUI: true, mode: "tui", ui });
    await sleep(30);
    if (via) assert.equal(answerRemote(`lead/${call}`, { kind: "lead", text: "yes", index: 0, ...(via === "Mini App" ? { via } : {}) }), "done");
    else answer?.({ picked: [0], text: "yes" });
    const out = await running;
    return { role: "toolResult", toolCallId: call, toolName: "ask_user_question", content: out.content, details: out.details, isError: false };
  };

  it("an answer to the lead's own question from Telegram or the Mini App makes its TUI turn asked; one from the TUI doesn't", async () => {
    const s = await leadSession();
    for (const via of ["Telegram", "Mini App", undefined] as const) {
      s.tui("ship?");
      s.run([user("ship?"), { role: "assistant", stopReason: "toolUse", content: [] }, await leadAnswer(via), lead(`Shipped (${via ?? "TUI"}).`)]);
    }
    await until(() => s.sends().length === 2);
    await sleep(30);
    assert.deepEqual(s.replies.map(([, asked]) => asked), [true, true, false]);
    // The next turn (a child's report) isn't asked by it.
    s.run([report("api reported"), lead("Noted.")]);
    assert.equal(s.replies.at(-1)![1], false);
  });

  it("a v1 `flock-notify` entry is ignored (lead-reply back to asked, events off); a v2 one honoured and written as v2", async () => {
    const v1 = await leadSession([{ customType: "flock-notify", data: { v: 1, session: "s-1", kinds: { ...DEFAULT_NOTIFY.kinds, "lead-reply": "ring", events: "silent" }, quiet: null } }]);
    assert.deepEqual(v1.settings(), DEFAULT_NOTIFY);
    v1.run([user("from the TUI"), lead("TUI reply.")]);
    await sleep(50);
    assert.equal(v1.sends().length, 0);
    restore();
    const v2 = await leadSession([{ customType: "flock-notify", data: { v: 2, session: "s-1", kinds: { ...DEFAULT_NOTIFY.kinds, "lead-reply": "ring" }, quiet: null } }]);
    assert.equal(v2.settings().kinds["lead-reply"], "ring");
    v2.run([user("from the TUI"), lead("TUI reply.")]);
    await until(() => v2.sends().length === 1);
    assert.deepEqual(v2.remote.notify!({ type: "events", mode: "silent" }), { status: "done", message: "✓ events silent" });
    assert.deepEqual(v2.remote.notify!({ type: "events", mode: "asked" }).status, "rejected");
    assert.deepEqual(v2.remote.notify!({ type: "lead-reply", mode: "asked" }), { status: "done", message: "✓ lead-reply asked" });
    const written = v2.ctx.sessionManager.getEntries().filter((entry: any) => entry.customType === "flock-notify").at(-1).data;
    assert.deepEqual(written, { v: 2, session: "s-1", kinds: { ...DEFAULT_NOTIFY.kinds, events: "silent" }, quiet: null });
  });
});

describe("TG-10: lifecycle messages (topic.ts) and commands", () => {
  let api: FakeBotApi;
  let dir: string;
  let sessions: TopicSession[];
  const FORUM = -1001234567890;
  const client = () => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN });
  function host(): TopicHost & { saves: TopicState[] } {
    const saves: TopicState[] = [];
    return { saves, sessionId: "lead-1", cwd: "/r/api", ticket: () => "ABC-1", card: () => ["card"], summary: () => "🏁 2 children closed · 1 open · 3 unread · goal active", saved: () => saves.at(-1), save: (state) => void saves.push(state) };
  }
  const session = (h: TopicHost, chatId = FORUM) => {
    savePairing(dir, { userId: 42, chatId, pairedAt: "2026-12-22T00:00:00.000Z" });
    const made = new TopicSession({ client: client(), dir, chatId, host: h, notify: () => {}, everyMs: 300 });
    sessions.push(made);
    return made;
  };
  const sent = () => api.requests.filter((req) => req.method === "sendMessage" && !/^<pre>/.test(req.params.text ?? ""));

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg10-")), "telegram");
    sessions = [];
  });
  afterEach(async () => {
    for (const item of sessions) item.stop();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("a resume sends no `↩ resumed`; a quit sends no summary message: the final card carries it", async () => {
    const h = host();
    const first = session(h);
    await first.on();
    await first.close();
    const resumed = session({ ...h, saved: () => h.saves.at(-1) });
    await resumed.on();
    assert.equal(api.requests.filter((req) => req.method === "reopenForumTopic").length, 1, "the topic was resumed");
    await resumed.close();
    assert.deepEqual(sent(), [], "no `↩ resumed`, no summary");
    const card = api.messages.get(h.saves.at(-1)!.cardId!)!.text;
    // Packed to the card's 40 columns at its ` · ` parts.
    assert.match(card, /■ session ended\n🏁 2 children closed · 1 open · 3 unread\ngoal active<\/pre>$/);
  });

  it("/status still answers in the chat", async () => {
    const actions: RemoteActions = {
      steer: () => {}, order: () => undefined, answer: () => "done", stop: () => ({ status: "done", message: "" }),
      status: () => "🦆 flock on · 1 open", children: () => "", goal: () => "",
    };
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: new Date().toISOString() });
    const h = host();
    const deps: TelegramDeps = { baseUrl: api.baseUrl, dir, token: async () => ({ source: "keychain" as const, token: FAKE_TOKEN }), sessionId: "lead-1", timing: FAST, topic: h, cardEveryMs: 60_000, publish: { gapMs: 10 }, remote: actions, inboxEveryMs: 30 };
    const made = await openTopicSession(deps, { notify: () => {} });
    assert.ok(typeof made !== "string");
    sessions.push(made);
    await made.on();
    const thread = h.saves.at(-1)!.threadId;
    appendToInbox(dir, "lead-1", [{ update_id: 9001, message: { message_id: 9001, date: Math.floor(Date.now() / 1000), text: "/status", from: { id: 42, is_bot: false, first_name: "Hat" }, chat: { id: 42, type: "private" }, message_thread_id: thread } }] as any);
    await until(() => sent().some((req) => req.params.reply_parameters));
    assert.equal(sent().find((req) => req.params.reply_parameters)!.params.text, "🦆 flock on · 1 open");
  });
});
