// MA-6: the audit trail. Every state-changing remote action (Telegram, the Mini App) is one `remote` flock event with
// its surface, user and result; reads go to telegram.log only; the snapshot carries the last 50, redacted; nothing
// reaches the model.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { REMOTE_MAX, type QueuedAction, type RemoteEntry } from "../miniapp/shared/snapshot.ts";
import type { RemoteActions, RemoteAnswer } from "../pi-extension/telegram/consumer.ts";
import { openTopicSession, type TelegramDeps } from "../pi-extension/telegram/command.ts";
import { appendToInbox } from "../pi-extension/telegram/inbox.ts";
import { runAction, type ActionHost } from "../pi-extension/telegram/miniapp-actions.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { auditEntry, remoteLine, type AuditInput } from "../pi-extension/telegram/remote-audit.ts";
import type { TopicHost, TopicSession, TopicState } from "../pi-extension/telegram/topic.ts";
import { flockEvents } from "../pi-extension/subagents/events.ts";
import { eventMessage } from "../pi-extension/subagents/telegram-bridge.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, SEND_ALL, until, type FakeBotApi } from "./telegram-fake.ts";
import { FAKE } from "./fake-secrets.ts";

const USER = 42;
const action = (body: Record<string, unknown>, userId = USER): QueuedAction => ({ id: "00000000-0000-4000-8000-000000000001", userId, queuedAt: 0, ...body } as QueuedAction);

describe("MA-6: the audit entry", () => {
  it("keeps a 60-character excerpt of a steer, order or answer, redacted before it is cut; Pi's reason only when not done", () => {
    // A credential across the 60th character: redacted whole, never half left behind.
    const text = `please deploy with ${"x".repeat(30)} token=${FAKE.github}`;
    const entry = auditEntry({ surface: "miniapp", action: "steer", userId: USER, result: "done", text, message: "✓ sent to the lead", at: 1 });
    assert.ok(entry.excerpt!.length <= 60, entry.excerpt);
    assert.ok(!entry.excerpt!.includes(FAKE.github.slice(0, 8)), entry.excerpt);
    assert.equal(entry.message, undefined, "done: no reason");
    const refused = auditEntry({ surface: "miniapp", action: "close", target: "db", userId: USER, result: "rejected", message: "busy: ask the lead or stop it first", text: "ignored for close" });
    assert.deepEqual([refused.message, refused.excerpt], ["busy: ask the lead or stop it first", undefined]);
    assert.equal(remoteLine(refused), "📲 Mini App · close db · rejected: busy: ask the lead or stop it first");
    assert.equal(remoteLine(auditEntry({ surface: "telegram", action: "answer", ref: "api/q-2", target: "api", userId: USER, result: "already", message: "already answered" })), "💬 Telegram · answer api/q-2 · already: already answered");
    assert.equal(remoteLine(auditEntry({ surface: "telegram", action: "steer", userId: USER, result: "done", text: "run the e2e\nsuite" })), "💬 Telegram · steer · done: “run the e2e suite”");
  });
});

describe("MA-6: Mini App actions are audited, reads are not", () => {
  let audits: AuditInput[];
  let reads: string[];
  let host: ActionHost;
  beforeEach(() => {
    audits = [];
    reads = [];
    const remote: RemoteActions = {
      steer: () => {},
      order: (child) => (child === "gone" ? "gone isn't running: nothing sent." : undefined),
      answer: (ref) => (ref === "web/q-9" ? "already" : ref === "web/q-0" ? "unknown" : "done"),
      stop: () => ({ status: "done" as const, message: "🛑 Stopped the lead's turn." }),
      close: (child) => (child === "busy" ? "busy: ask the lead or stop it first" : undefined),
      status: () => "", children: () => "", goal: () => "", detail: () => undefined, diff: async () => ({ error: "none" }),
      audit: (entry) => void audits.push(entry),
    };
    host = {
      remote, pairedUserId: () => USER, live: () => true,
      choices: (ref) => (ref === "web/q-2" ? ["v1", "v2"] : undefined), settled: (ref) => (ref === "web/q-9" ? "✓ answered in TUI: v1" : undefined),
      artifact: async () => ({ error: "nothing" }),
      read: (kind, target, result) => void reads.push(`${kind} ${target ?? ""} ${result}`),
    };
  });
  const last = () => { const { at: _at, ...rest } = audits.at(-1) as AuditInput & { at?: number }; return rest; };

  it("each kind: one entry with its surface, user, action, target or ref, and result", async () => {
    runAction(action({ kind: "steer", text: "Run the e2e suite now" }), host);
    assert.deepEqual(last(), { surface: "miniapp", action: "steer", userId: USER, result: "done", message: "✓ sent to the lead", text: "Run the e2e suite now" });
    runAction(action({ kind: "order", child: "gone", text: "come back" }), host);
    assert.deepEqual(last(), { surface: "miniapp", action: "order", target: "gone", userId: USER, result: "rejected", message: "gone isn't running: nothing sent.", text: "come back" });
    runAction(action({ kind: "answer", ref: "web/q-2", choice: 1 }), host);
    assert.deepEqual(last(), { surface: "miniapp", action: "answer", ref: "web/q-2", target: "web", userId: USER, result: "done", message: "✓ v2", text: "v2" });
    runAction(action({ kind: "answer", ref: "web/q-9", text: "late" }), host);
    assert.equal(last().result, "already");
    runAction(action({ kind: "answer", ref: "web/q-0", text: "gone" }), host);
    assert.deepEqual([last().result, last().message], ["expired", "no longer waiting"]);
    runAction(action({ kind: "approve", ref: "launch-3", yes: true }), host);
    assert.deepEqual([last().action, last().ref, last().result], ["approve", "launch-3", "done"]);
    runAction(action({ kind: "approve", ref: "launch-4", yes: false }), host);
    assert.equal(last().action, "decline");
    runAction(action({ kind: "gate", ref: "review-2", decision: "skip" }), host);
    assert.deepEqual([last().action, last().ref], ["skip", "review-2"]);
    runAction(action({ kind: "gate", ref: "review-3", decision: "lead" }), host);
    assert.equal(last().action, "lead-decides");
    runAction(action({ kind: "stop" }), host);
    assert.deepEqual([last().action, last().result], ["stop", "done"]);
    runAction(action({ kind: "close", child: "busy" }), host);
    assert.deepEqual([last().action, last().target, last().result, last().message], ["close", "busy", "rejected", "busy: ask the lead or stop it first"]);
    host.remote.close = () => { throw new Error("pane gone"); };
    runAction(action({ kind: "close", child: "db" }), host);
    assert.deepEqual([last().result, last().message], ["error", "pane gone"]);
    assert.equal(audits.length, 12);
    // Another user, or this session no longer publishing: refused, and on the record with the user who tried.
    runAction(action({ kind: "stop" }, 7), host);
    assert.deepEqual([last().userId, last().result, last().message], [7, "rejected", "not the paired Telegram user"]);
    // A fetch is a read: no event, one log line.
    await runAction(action({ kind: "fetch", what: "report", child: "api", eventAt: 5 }), host);
    assert.equal(audits.length, 13);
    assert.deepEqual(reads, ["fetch report api rejected"]);
  });
});

describe("MA-6: Telegram input is audited, reads go to telegram.log", () => {
  let api: FakeBotApi;
  let dir: string;
  let audits: AuditInput[];
  let session: TopicSession;
  let thread: number;
  let nextId = 9000;
  let result: "done" | "already" | "unknown" = "done";
  const actions: RemoteActions = {
    steer: () => {},
    order: (child) => (child === "gone" ? "gone isn't running: nothing sent." : undefined),
    answer: (_ref: string, _value: RemoteAnswer) => result,
    stop: () => ({ status: "done" as const, message: "⏹ Stopped the lead's turn." }),
    status: () => "🦆 flock on", children: () => "◆5 api", goal: () => "no goal", detail: () => "the whole text", diff: async () => ({ error: "none" }),
    audit: (entry) => void audits.push(entry),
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
    return { update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), text, from: { id: USER, is_bot: false, first_name: "Hat" }, chat: { id: USER, type: "private" }, message_thread_id: thread, ...extra } };
  };
  const press = (data: string) => {
    const id = nextId++;
    const messageId = outbox()[data.split(":")[1]]?.messageId ?? 1;
    return { update_id: id, callback_query: { id: `cb-${id}`, from: { id: USER }, data, message: { message_id: messageId, chat: { id: USER, type: "private" }, message_thread_id: thread } } };
  };
  const deliver = (...updates: object[]) => appendToInbox(dir, "lead-1", updates as any);
  const log = () => {
    try {
      return readFileSync(join(dir, "telegram.log"), "utf8");
    } catch {
      return "";
    }
  };
  const brief = (entry: AuditInput) => [entry.surface, entry.action, entry.ref ?? entry.target ?? "", entry.result, entry.userId].join(" ");

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-ma6-")), "telegram");
    audits = [];
    result = "done";
    savePairing(dir, { userId: USER, chatId: USER, pairedAt: new Date().toISOString() });
    const topic = host();
    session = (await openTopicSession(deps(topic), { notify: () => {} })) as TopicSession;
    await session.on();
    thread = topic.saved()!.threadId;
  });
  afterEach(async () => {
    session?.stop();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("text, replies, buttons and /stop: one entry each; a stale press too; /status, /children, /goal and ⓘ are reads", async () => {
    const out = session.out!;
    out.event("api ✓ reported done", "api", { ts: 5, details: true });
    out.questions([{ ref: "api/q-2", child: "api", question: "Ship?", options: ["v1", "v2"], freeText: true }], () => "");
    out.ask("approval", "launch-1", "🛂 Launch web?");
    out.ask("gate", "review-1", "🙋 Review api?");
    out.ask("approval", "launch-2", "🛂 Launch db?");
    await until(() => Object.keys(outbox()).length === 5);
    const event = Object.values(outbox()).find((entry: any) => entry.kind === "event") as any;
    deliver(message("please run the e2e suite"), message("rebase first", { reply_to_message: { message_id: event.messageId } }), message("/stop"));
    await until(() => audits.length === 3);
    deliver(press(`q:${keyOf("api/q-2")}:1`), press(`a:${keyOf("launch-1")}:n`), press(`g:${keyOf("review-1")}:skip`));
    await until(() => audits.length === 6);
    // Settled already (in the outbox), then one the dialog no longer has.
    out.done("launch-1", "✓ declined in Telegram");
    await until(() => outbox()[keyOf("launch-1")].open === false);
    result = "unknown";
    deliver(press(`a:${keyOf("launch-1")}:y`), press(`a:${keyOf("launch-2")}:y`), press("a:zzzzzz:y"));
    await until(() => audits.length === 9);
    assert.deepEqual(audits.map(brief), [
      "telegram steer  done 42",
      "telegram order api done 42",
      "telegram stop  done 42",
      "telegram answer api/q-2 done 42",
      "telegram decline launch-1 done 42",
      "telegram skip review-1 done 42",
      "telegram approve launch-1 already 42",
      "telegram approve launch-2 expired 42",
      "telegram approve  expired 42",
    ]);
    assert.deepEqual([audits[0].text, audits[1].text, audits[3].text], ["please run the e2e suite", "rebase first", "v2"]);
    // Reads: no event, a line in telegram.log without their content.
    deliver(message("/status"), message("/children"), message("/goal"), press(`d:${keyOf("api")}`));
    await until(() => (log().match(/^.*read telegram /gm) ?? []).length === 4);
    assert.equal(audits.length, 9);
    assert.match(log(), /read telegram status done/);
    assert.match(log(), /read telegram details api done/);
    assert.ok(!log().includes("🦆 flock on") && !log().includes("the whole text"));
  });
});

describe("MA-6: the lead records them, the Feed shows them, the snapshot carries them, the model never sees them", () => {
  it("an audit is a `remote` event (no child: no unread), never a Telegram line, in the snapshot's `remote` (capped, redacted), not its feed", async () => {
    const pi = createMockExtensionApi();
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    const appended: Array<[string, any]> = [];
    const appendEntry = pi.api.appendEntry.bind(pi.api);
    pi.api.appendEntry = (type: string, data: any) => (appended.push([type, data]), appendEntry(type, data));
    const sent = pi.sentMessages.length;
    const remote = index.__test__.telegramRemote()!(pi.lead.ctx as any);
    remote.audit!({ surface: "miniapp", action: "close", target: "db", userId: USER, result: "done", message: "✓ closing db" });
    const event = flockEvents().at(-1)!;
    assert.deepEqual([event.kind, event.child, event.text, event.level], ["remote", undefined, "📲 Mini App · close db · done", "info"]);
    assert.equal(eventMessage(event), undefined, "not echoed to the topic");
    for (let i = 0; i < REMOTE_MAX + 5; i++) remote.audit!({ surface: "telegram", action: "steer", userId: USER, result: i % 2 ? "rejected" : "done", message: `no ${FAKE_TOKEN}`, text: `token=${FAKE.github} and more` });
    assert.equal(flockEvents().at(-1)!.level, "info");
    const snapshot = index.__test__.miniAppSnapshot()!(pi.lead.ctx as any, [FAKE_TOKEN]);
    const entries = snapshot.remote as RemoteEntry[];
    assert.equal(entries.length, REMOTE_MAX);
    assert.ok(entries.every((entry) => entry.surface === "telegram"), "the oldest went first");
    const body = JSON.stringify(entries);
    assert.ok(!body.includes(FAKE_TOKEN) && !body.includes(FAKE.github), body.slice(0, 300));
    assert.ok(entries.every((entry) => (entry.excerpt?.length ?? 0) <= 60));
    assert.ok(!snapshot.feed.some((item) => item.kind === "remote"), "the app's Feed keeps flock events");
    // TUI-only entries: nothing went to the model.
    assert.equal(pi.sentMessages.length, sent);
    assert.ok(appended.some(([type, data]) => type === "flock_event" && data.kind === "remote" && data.remote?.action === "close"), "a TUI-only entry");
    pi.fire("session_shutdown", { reason: "reload" });
  });
});
