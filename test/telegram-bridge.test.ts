// TG-4: flock's side of the topic (pi-extension/subagents/telegram-bridge.ts, the approval/review tap, the event
// listener, question choices from a child's pane) and the lead's wiring in index.ts.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { approvePane, askReview, setDialogTap } from "../pi-extension/subagents/approval.ts";
import { onEventRecorded, recordEvent, type FlockEvent } from "../pi-extension/subagents/events.ts";
import { restoreUserQuestions } from "../pi-extension/subagents/orders.ts";
import { eventMessage, leadAnswerText, notePaneAnswer, openUserQuestions, questionRef, settledText } from "../pi-extension/subagents/telegram-bridge.ts";
import { NOT_OPEN } from "../pi-extension/telegram/publisher.ts";
import { setEmoji } from "../pi-extension/subagents/flair.ts";
import { telegramOut } from "../pi-extension/telegram/command.ts";

const event = (over: Partial<FlockEvent>): FlockEvent => ({ v: 1, ts: Date.now(), kind: "note", level: "info", text: "x", ...over });

describe("TG-4: flock → topic", () => {
  it("open questions to you, with their choices; questions to the lead are not yours", () => {
    const agents = [
      { name: "api", questions: new Map<string, any>([["q-2", { audience: "user", question: "Ship v1 or v2?", inPane: true, options: ["v1", "v2"] }], ["q-3", { audience: "orchestrator", question: "Which port?" }]]) },
      { name: "web", questions: new Map<string, any>([["q-1", { audience: "user", question: "Free text?" }]]) },
      { name: "db" },
    ];
    assert.deepEqual(openUserQuestions(agents as any), [
      { ref: "api/q-2", child: "api", question: "Ship v1 or v2?", options: ["v1", "v2"], freeText: true },
      { ref: "web/q-1", child: "web", question: "Free text?", options: [], freeText: true },
    ]);
    assert.equal(questionRef("api", "q-2"), "api/q-2");
  });

  it("how a question ended, from the event log", () => {
    const answered = (text: string, detail?: string) => [event({ kind: "answer", child: "api", re: "q-2", text, detail })];
    assert.equal(settledText("api/q-2", answered("api ↳ you answered question 2 in its pane")), "✓ answered in TUI");
    assert.equal(settledText("api/q-2", answered("api ↳ you cancelled question 2 in its pane")), "✗ cancelled in TUI");
    assert.equal(settledText("api/q-2", answered("api ← you: answer to question 2 · v2", "v2\nbecause")), "✓ answered in TUI: v2 because");
    assert.equal(settledText("api/q-2", answered("api ← lead: answer to question 2 · v1", "v1")), "✓ answered by the lead: v1");
    assert.equal(settledText("api/q-2", []), "✓ no longer open");
    assert.equal(settledText("a/b/q-2", [event({ kind: "answer", child: "a/b", re: "q-2", text: "a/b ↳ you answered question 2 in its pane" })]), "✓ answered in TUI");
  });

  it("rv-36: an answer sent to a child's pane stays provisional until its note says who won", () => {
    notePaneAnswer("api/q-7", "v2 from the phone");
    const sent = event({ kind: "answer", child: "api", re: "q-7", text: "api ← you: answer to question 7 · v2 from the phone", detail: "v2 from the phone" });
    assert.equal(settledText("api/q-7", [sent]), "⏳ sent to its pane: v2 from the phone");
    const lost = event({ kind: "answer", child: "api", re: "q-7", text: "api ↳ you answered question 7 in its pane" });
    assert.equal(settledText("api/q-7", [sent, lost]), "✓ answered in TUI");
    const won = event({ kind: "answer", child: "api", re: "q-7", text: "api ↳ you answered question 7 from Telegram in its pane" });
    assert.equal(settledText("api/q-7", [sent, won]), "✓ answered in Telegram: v2 from the phone");
  });

  it("events become silent lines (Feed text and quip, plain), except a question to you and its answer", () => {
    setEmoji(false);
    const ask = event({ kind: "question", level: "warn", child: "api", re: "q-2", text: "api ? asks YOU in its pane question 2: Ship?" });
    const answer = event({ kind: "answer", child: "api", re: "q-2", text: "api ↳ you answered question 2 in its pane" });
    const report = event({ kind: "report", child: "api", re: "wo-3", text: "api ✓ reported done on order 3 · feat/x@abc1234" });
    assert.equal(eventMessage(ask, [ask]), undefined);
    assert.equal(eventMessage(answer, [ask, answer]), undefined);
    assert.equal(eventMessage(report, [report]), "api ✓ reported done on order 3 · feat/x@abc1234");
    const leadAnswer = event({ kind: "answer", child: "api", re: "q-9", text: "api ← lead: answer to question 9 · yes" });
    assert.equal(eventMessage(leadAnswer, [leadAnswer]), "api ← lead: answer to question 9 · yes", "an answer to the lead's question is just news");
    setEmoji(true);
    assert.match(eventMessage(event({ kind: "review", level: "warn", child: "api", text: "api ◆ review rv-2 BLOCK" }), [])!, /^api ◆ review rv-2 BLOCK/);
    setEmoji(false);
  });

  it("recorded events reach the listener", () => {
    const heard: string[] = [];
    onEventRecorded((e) => void heard.push(e.text));
    try {
      recordEvent({ kind: "note", level: "info", text: "hello" });
    } finally {
      onEventRecorded(undefined);
    }
    assert.deepEqual(heard, ["hello"]);
  });

  it("a launch approval and a review decision tell the tap when they open and how they end", async () => {
    const calls: string[] = [];
    setDialogTap({ open: (kind, ref, text) => void calls.push(`open ${kind} ${ref.replace(/\d+$/, "N")}: ${text}`), done: (ref, text) => void calls.push(`done ${ref.replace(/\d+$/, "N")}: ${text}`) });
    const answers: unknown[] = [];
    const ctx: any = { hasUI: true, ui: { custom: async () => answers.shift() } };
    // The review batch's timer is unref'd: keep the loop alive while the dialogs run.
    const alive = setInterval(() => {}, 50);
    try {
      answers.push("approve");
      assert.equal(await approvePane(ctx, undefined, "api (repo)", ["cwd: /r/api"], "Goal: x\nmore"), "Goal: x\nmore");
      answers.push("cancel");
      assert.equal(await approvePane(ctx, undefined, "web (repo)", [], "Goal: y"), undefined);
      answers.push("skip");
      assert.equal((await askReview(ctx, { title: "api · order 3", lines: ["2 commits"] })).action, "skip");
      answers.push("review");
      assert.equal((await askReview(ctx, { title: "api · order 4", lines: [] })).action, "review");
      assert.equal(await approvePane(ctx, undefined, "auto", [], "Goal: z", true), "Goal: z", "autospawn: nobody waits, nothing told");
    } finally {
      clearInterval(alive);
      setDialogTap(undefined);
    }
    assert.deepEqual(calls, [
      "open approval launch-N: 🛂 Launch api (repo)?\ncwd: /r/api\n\nWork order: Goal: x",
      "done launch-N: ✓ approved in TUI",
      "open approval launch-N: 🛂 Launch web (repo)?\n\nWork order: Goal: y",
      "done launch-N: ✗ declined in TUI",
      "open gate review-N: 🙋 Review api · order 3?\n2 commits",
      "done review-N: ✓ skipped in TUI",
      "open gate review-N: 🙋 Review api · order 4?",
      "done review-N: ✓ review chosen in TUI",
    ]);
  });

  it("a question asked in a child's pane keeps its choices: from the note, and again after a reload", () => {
    const running: any = { name: "api" };
    restoreUserQuestions(running, [{ type: "custom_message", customType: "subagent_user_question", details: { name: "api", id: "q-2", state: "asked-user", question: "Ship?", options: ["v1", "v2", 3, ""] } }]);
    assert.deepEqual(running.questions.get("q-2").options, ["v1", "v2"]);
  });

  it("rv-33 P1: a question routed through the lead and still unanswered comes back after a reload, with its choices", () => {
    const asked = (id: string, extra: object = {}) => ({ type: "custom_message", customType: "subagent_question", details: { name: "api", id, re: "wo-3", audience: "user", question: `Ship ${id}?`, options: ["v1", "v2"], ...extra } });
    const leadAnswer = (re: string) => ({ type: "message", message: { role: "toolResult", toolName: "subagent_message", details: { name: "api", status: "steered", kind: "answer", re, messageId: "m-9" } } });
    const userAnswer = (re: string) => ({ type: "custom_message", customType: "flock_user_message", details: { name: "api", kind: "answer", re, id: "m-10", text: "v2" } });
    const running: any = { name: "api" };
    restoreUserQuestions(running, [
      asked("q-1"), asked("q-2"), asked("q-3"), asked("q-4", { audience: "orchestrator" }), asked("q-5", { settled: true }),
      leadAnswer("q-1"), userAnswer("q-2"),
      { type: "custom_message", customType: "subagent_question", details: { name: "web", id: "q-7", audience: "user", question: "other child" } },
    ]);
    assert.deepEqual([...running.questions.entries()], [["q-3", { re: "wo-3", audience: "user", question: "Ship q-3?", options: ["v1", "v2"] }]]);
    // An order (or any send but an info) settles them all, as it does live.
    const ordered: any = { name: "api" };
    restoreUserQuestions(ordered, [asked("q-3"), { type: "custom_message", customType: "flock_user_message", details: { name: "api", kind: "info", id: "m-1" } }]);
    assert.equal(ordered.questions.size, 1, "an info settles nothing");
    restoreUserQuestions(ordered, [asked("q-3"), { type: "custom_message", customType: "flock_user_message", details: { name: "api", kind: "order", id: "m-2" } }]);
    assert.equal(ordered.questions.size, 0);
  });

  it("index.ts: the lead's final text goes out once its run has settled, not at each agent_end", async () => {
    const pi = createMockExtensionApi();
    const { default: extension } = await import("../pi-extension/subagents/index.ts");
    const replies: string[] = [];
    const original = telegramOut.reply;
    telegramOut.reply = (markdown: string) => void replies.push(markdown);
    try {
      extension(pi.api);
      const said = (text: string) => ({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text }, { type: "toolCall", id: "t" }] }] });
      pi.fire("agent_end", said("first attempt"));
      pi.fire("agent_end", said("**final** answer"));
      assert.deepEqual(replies, []);
      pi.fire("agent_settled", {});
      pi.fire("agent_settled", {});
      assert.deepEqual(replies, ["**final** answer"]);
    } finally {
      telegramOut.reply = original;
      pi.fire("session_shutdown", { reason: "reload" });
    }
  });

  it("rv-29: index.ts settles a question from its answer event, and rings the lead's own questions", async () => {
    const pi = createMockExtensionApi();
    const { default: extension } = await import("../pi-extension/subagents/index.ts");
    const calls: string[] = [];
    const saved = { done: telegramOut.done, lead: telegramOut.lead };
    telegramOut.done = (ref: string, text: string) => void calls.push(`done ${ref}: ${text}`);
    telegramOut.lead = (ref: string, question: any) => void calls.push(`lead ${ref}: ${JSON.stringify(question)}`);
    try {
      extension(pi.api);
      recordEvent({ kind: "answer", level: "info", child: "api", re: "q-2", text: "api ← you: answer to question 2 · v2", detail: "v2" });
      pi.fire("tool_execution_start", { toolName: "ask_user_question", toolCallId: "c1", args: { question: "Which DB?", details: "for the cache", options: [{ label: "Postgres" }, { label: " " }, { label: "SQLite" }] } });
      pi.fire("tool_execution_end", { toolName: "ask_user_question", toolCallId: "c1", result: { details: { status: "answered", picked: [{ index: 2, label: "SQLite", value: "SQLite" }], typed: "but small" } } });
      pi.fire("tool_execution_start", { toolName: "ask_user_question", toolCallId: "c2", args: { question: "Ok?" } });
      pi.fire("tool_execution_end", { toolName: "ask_user_question", toolCallId: "c2", result: { details: { status: "cancelled" } } });
    } finally {
      Object.assign(telegramOut, saved);
      pi.fire("session_shutdown", { reason: "reload" });
    }
    assert.deepEqual(calls, [
      "done api/q-2: ✓ answered in TUI: v2",
      `lead lead/c1: {"question":"Which DB?","details":"for the cache","options":["Postgres","SQLite"]}`,
      "done lead/c1: ✓ answered in TUI: SQLite · but small",
      `lead lead/c2: {"question":"Ok?","options":[]}`,
      "done lead/c2: ✗ cancelled in TUI",
    ]);
    assert.equal(leadAnswerText(undefined, true), "✗ no longer waiting");
    assert.equal(settledText("x/q-1", []), NOT_OPEN);
  });
});
