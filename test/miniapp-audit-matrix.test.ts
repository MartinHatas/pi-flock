// rv-50: the audit trail is complete. Every remote action on both surfaces, however it ends (done, already, rejected,
// error, expired; a thrown delivery, Pi's own deadline), is exactly one entry; an idle stop is `already` with its
// reason; a choice keeps its excerpt; reads log what really came of them.
import "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { QueuedAction } from "../miniapp/shared/snapshot.ts";
import type { RemoteActions, RemoteAnswer } from "../pi-extension/telegram/consumer.ts";
import { openTopicSession, type TelegramDeps } from "../pi-extension/telegram/command.ts";
import { appendToInbox } from "../pi-extension/telegram/inbox.ts";
import { MiniAppPusher } from "../pi-extension/telegram/miniapp.ts";
import { runAction, type ActionHost } from "../pi-extension/telegram/miniapp-actions.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { audited, type AuditInput } from "../pi-extension/telegram/remote-audit.ts";
import type { TopicHost, TopicSession, TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, SEND_ALL, until, type FakeBotApi } from "./telegram-fake.ts";

const USER = 42;
const action = (body: Record<string, unknown>, userId = USER): QueuedAction => ({ id: "00000000-0000-4000-8000-000000000001", userId, queuedAt: 0, ...body } as QueuedAction);
type Mode = "done" | "already" | "rejected" | "error" | "expired";

describe("rv-50: audited()", () => {
  it("exactly one entry: a note, a throw (error, thrown on), an early return without a note (error), sync or async; no action: none", async () => {
    const got: AuditInput[] = [];
    const record = (entry: AuditInput) => void got.push(entry);
    const base = { surface: "telegram" as const, userId: USER, action: "order", target: "api" };
    audited(record, base, (note) => note("done"));
    assert.throws(() => audited(record, base, () => { throw new Error("tmux gone"); }), /tmux gone/);
    audited(record, base, () => undefined);
    await assert.rejects(audited(record, base, async () => { throw new Error("late"); }), /late/);
    await audited(record, base, async (note, set) => (set({ text: "v2" }), note("already", "already answered")));
    audited(record, { surface: "telegram", userId: USER }, (note) => note("done"));
    assert.deepEqual(got.map((entry) => [entry.result, entry.message ?? "", entry.text ?? ""]), [["done", "", ""], ["error", "tmux gone", ""], ["error", "no outcome", ""], ["error", "late", ""], ["already", "already answered", "v2"]]);
  });
});

describe("rv-50: the Mini App, every kind × every way it ends", () => {
  let audits: AuditInput[];
  let mode: Mode;
  let questions: Set<string>;
  const fail = () => { throw new Error("delivery failed"); };
  const remote = (): RemoteActions => ({
    steer: () => (mode === "error" ? fail() : undefined),
    order: () => (mode === "error" ? fail() : mode === "rejected" ? "api isn't running: nothing sent." : undefined),
    answer: (ref) => {
      if (mode === "error") fail();
      if (mode === "already") return "already";
      if (mode === "expired" || mode === "rejected") return "unknown";
      // Delivered: the question is gone (orders.ts deletes it), its choices with it.
      questions.delete(ref);
      return "done";
    },
    stop: () => (mode === "error" ? fail() : mode === "already" ? { status: "already", message: "The lead is idle: nothing to stop." } : { status: "done", message: "🛑 Stopped the lead's turn." }),
    close: () => (mode === "error" ? fail() : mode === "rejected" ? "busy: ask the lead or stop it first" : undefined),
    status: () => "", children: () => "", goal: () => "", detail: () => undefined, diff: async () => ({ error: "none" }),
    audit: (entry) => void audits.push(entry),
  });
  const host = (): ActionHost => ({
    remote: remote(), pairedUserId: () => USER, live: () => true,
    choices: (ref) => (questions.has(ref) ? ["v1", "v2 (the new contract)"] : undefined),
    settled: (ref) => (mode === "already" ? `✓ answered in TUI: v1 (${ref})` : undefined),
  });
  const KINDS: Array<[string, Record<string, unknown>]> = [
    ["steer", { kind: "steer", text: "Run the e2e suite" }],
    ["order", { kind: "order", child: "api", text: "Rebase first" }],
    ["answer", { kind: "answer", ref: "api/q-2", text: "v2" }],
    ["answer", { kind: "answer", ref: "api/q-2", choice: 1 }],
    ["approve", { kind: "approve", ref: "launch-1", yes: true }],
    ["decline", { kind: "approve", ref: "launch-1", yes: false }],
    ["review", { kind: "gate", ref: "review-1", decision: "review" }],
    ["skip", { kind: "gate", ref: "review-1", decision: "skip" }],
    ["lead-decides", { kind: "gate", ref: "review-1", decision: "lead" }],
    ["stop", { kind: "stop" }],
    ["close", { kind: "close", child: "api" }],
  ];
  beforeEach(() => {
    audits = [];
    questions = new Set(["api/q-2"]);
  });

  it("done, error (a thrown delivery), rejected (another user), expired (Pi's deadline): one entry each, the right result", async () => {
    for (const [name, body] of KINDS) {
      for (const want of ["done", "error", "rejected", "expired"] as Mode[]) {
        audits = [];
        questions = new Set(["api/q-2"]);
        mode = want === "rejected" || want === "expired" ? "done" : want;
        const user = want === "rejected" ? 7 : USER;
        const refused = want === "expired" ? { status: "rejected" as const, message: "expired: it waited over 2 min before Pi could run it" } : undefined;
        await runAction(action(body, user), host(), undefined, refused);
        assert.equal(audits.length, 1, `${name} ${want}: ${JSON.stringify(audits)}`);
        assert.deepEqual([audits[0].action, audits[0].result, audits[0].userId], [name, want, user], `${name} ${want}`);
      }
    }
  });

  it("already: an answer, an approval or a gate settled elsewhere; an idle stop, with its reason", async () => {
    mode = "already";
    for (const [name, body] of KINDS.filter(([kind]) => ["answer", "approve", "decline", "review", "skip", "lead-decides", "stop"].includes(kind))) {
      audits = [];
      await runAction(action(body), host());
      assert.deepEqual([audits.length, audits[0].action, audits[0].result], [1, name, "already"], name);
    }
    assert.equal(audits[0].message, "The lead is idle: nothing to stop.");
    const outcome = await runAction(action({ kind: "stop" }), host());
    assert.deepEqual(outcome, { status: "already", message: "The lead is idle: nothing to stop." });
  });

  it("a choice keeps its label as the excerpt, though delivery took the question (and its choices) away", async () => {
    mode = "done";
    await runAction(action({ kind: "answer", ref: "api/q-2", choice: 1 }), host());
    assert.deepEqual([audits[0].result, audits[0].text], ["done", "v2 (the new contract)"]);
  });

  it("the pusher: an action past Pi's deadline is refused through the audit (expired), never run", async () => {
    const runs: string[] = [];
    const refusals: Array<[string, string]> = [];
    const results: string[] = [];
    let served = false;
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url);
      if (path.includes("/actions?wait=")) {
        if (served) return new Promise((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ actions: [] }), { status: 200 })), 50));
        served = true;
        return new Response(JSON.stringify({ actions: [{ ...action({ kind: "stop" }), ageMs: 5 * 60_000 }] }), { status: 200 });
      }
      if (path.includes("/result")) results.push(String(init?.body));
      return new Response(null, { status: 204 });
    }) as typeof globalThis.fetch;
    const pusher = new MiniAppPusher({
      url: "http://127.0.0.1:9", sessionId: "lead-1", active: () => true, build: () => undefined, secret: async () => "relay-secret-for-tests-0123456789", fetch, everyMs: 0, keepaliveMs: 60_000,
      actions: { run: (queued) => (runs.push(queued.kind), { status: "done", message: "" }), refused: (queued, outcome) => (refusals.push([queued.kind, outcome.message]), outcome), waitSec: 1 },
    });
    pusher.start();
    await until(() => results.length === 1, 3_000, "the result");
    pusher.stop();
    assert.deepEqual(runs, []);
    assert.deepEqual(refusals, [["stop", "expired: it waited over 2 min before Pi could run it"]]);
    // Through runAction, that is `expired` on the record.
    const got: AuditInput[] = [];
    runAction(action({ kind: "stop" }), { ...host(), remote: { ...remote(), audit: (entry) => void got.push(entry) } }, undefined, { status: "rejected", message: refusals[0][1] });
    assert.deepEqual([got.length, got[0].result], [1, "expired"]);
  });
});

describe("rv-50: Telegram, thrown deliveries, an idle stop, reads", () => {
  let api: FakeBotApi;
  let dir: string;
  let audits: AuditInput[];
  let session: TopicSession;
  let thread: number;
  let nextId = 9500;
  let throwing = false;
  let idle = false;
  const boom = () => { throw new Error("the inbox is read-only"); };
  const actions: RemoteActions = {
    steer: () => (throwing ? boom() : undefined),
    order: () => (throwing ? boom() : undefined),
    answer: (_ref: string, _value: RemoteAnswer) => (throwing ? boom() : "done"),
    stop: () => (throwing ? boom() : idle ? { status: "already", message: "The lead is idle: nothing to stop." } : { status: "done", message: "🛑 Stopped the lead's turn." }),
    status: () => "", children: () => "", goal: () => "", detail: () => undefined,
    diff: async (_child, sha) => (sha.startsWith("dead") ? { error: "checkout gone: /Users/x/secret-path" } : { stat: "1 file", diff: "+x" }),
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
  const keyOf = (ref: string, kind?: string) => Object.keys(outbox()).find((key) => outbox()[key].ref === ref && (!kind || outbox()[key].kind === kind))!;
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
  const replies = () => api.requests.filter((req) => req.method === "sendMessage" && req.params.reply_parameters).map((req) => req.params.text);

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-rv50-")), "telegram");
    audits = [];
    throwing = idle = false;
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

  it("a delivery that throws (steer, order, answer by reply or button, /stop) is one `error` entry each", async () => {
    const out = session.out!;
    out.event("api ✓ reported done", "api");
    out.questions([{ ref: "api/q-2", child: "api", question: "Ship?", options: ["v1", "v2"], freeText: true }], () => "");
    out.ask("approval", "launch-1", "🛂 Launch web?");
    await until(() => Object.keys(outbox()).length === 3);
    throwing = true;
    const event = outbox()[keyOf("api", "event")];
    const question = outbox()[keyOf("api/q-2")];
    deliver(message("run the e2e suite"), message("rebase first", { reply_to_message: { message_id: event.messageId } }), message("v2 please", { reply_to_message: { message_id: question.messageId } }), message("/stop"), press(`a:${keyOf("launch-1")}:y`));
    await until(() => audits.length === 5);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(audits.map((entry) => `${entry.action} ${entry.result} ${entry.message}`), [
      "steer error the inbox is read-only",
      "order error the inbox is read-only",
      "answer error the inbox is read-only",
      "stop error the inbox is read-only",
      "approve error the inbox is read-only",
    ]);
    assert.equal(audits[2].text, "v2 please", "the excerpt still goes");
  });

  it("an idle /stop is `already`, with Pi's reason (and says so in the topic)", async () => {
    idle = true;
    deliver(message("/stop"));
    await until(() => audits.length === 1);
    assert.deepEqual([audits[0].action, audits[0].result, audits[0].message], ["stop", "already", "The lead is idle: nothing to stop."]);
    await until(() => replies().includes("The lead is idle: nothing to stop."));
  });

  it("reads log what came of them, after the lookup: details gone, a diff that failed (no content), one that went", async () => {
    session.out!.event("api ✓ reported done", "api", { ts: 5, details: true, sha: "abc1234" });
    session.out!.event("db ✓ reported done", "db", { ts: 6, details: true, sha: "deadbee" });
    await until(() => Object.keys(outbox()).length === 2);
    deliver(press(`d:${keyOf("api")}`), press(`f:${keyOf("api")}`), press(`f:${keyOf("db")}`));
    await until(() => (log().match(/read telegram /g) ?? []).length === 3);
    assert.match(log(), /read telegram details api expired/, "detail() found nothing");
    assert.match(log(), /read telegram diff api done/);
    assert.match(log(), /read telegram diff db rejected/);
    assert.ok(!log().includes("secret-path"));
    assert.equal(audits.length, 0);
  });
});
