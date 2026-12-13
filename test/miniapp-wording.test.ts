// TG-7 rv-43: an answer given from the Mini App reads "answered in the Mini App" everywhere: TUI notices, dialog
// settlement texts (the Telegram message edits), the lead question's result, and a question in a child's own pane.
import "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { approvePane, askReview, setDialogTap } from "../pi-extension/subagents/approval.ts";
import { messageEvent, type FlockEvent } from "../pi-extension/subagents/events.ts";
import { askUserQuestionTool } from "../pi-extension/subagents/lead-question.ts";
import { answerRemote } from "../pi-extension/subagents/remote.ts";
import { parseInboxLine } from "../pi-extension/subagents/reports.ts";
import { leadAnswerText, notePaneAnswer, settledText } from "../pi-extension/subagents/telegram-bridge.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pendingUi = () => {
  const notes: string[] = [];
  return { notes, ui: { notify: (text: string) => void notes.push(text), custom: (factory: Function) => new Promise((resolve) => factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, resolve)) } };
};

describe("answered in the Mini App (rv-43)", () => {
  it("a launch approval and a review decision: the TUI notice and the settlement text name the Mini App", async () => {
    const keep = setInterval(() => {}, 50);
    const refs: string[] = [];
    const done: string[] = [];
    setDialogTap({ open: (_kind, ref) => void refs.push(ref), done: (_ref, text) => void done.push(text) });
    try {
      const launch = pendingUi();
      const launched = approvePane({ hasUI: true, ui: launch.ui } as any, undefined, "api (repo)", [], "Goal: x");
      await sleep(250);
      assert.equal(answerRemote(refs[0], { kind: "approval", yes: true, via: "Mini App" }), "done");
      assert.equal(await launched, "Goal: x");
      assert.ok(launch.notes.some((note) => /answered in the Mini App \(yes\)/.test(note)), launch.notes.join("\n"));
      const review = pendingUi();
      const decided = askReview({ hasUI: true, ui: review.ui } as any, { title: "api · order 3", lines: [] });
      assert.equal(answerRemote(refs[1], { kind: "gate", action: "skip", via: "Mini App" }), "done");
      assert.deepEqual(await decided, { action: "skip" });
      assert.ok(review.notes.some((note) => /answered in the Mini App \(skip\)/.test(note)), review.notes.join("\n"));
      assert.deepEqual(done, ["✓ answered in the Mini App: yes", "✓ answered in the Mini App: skip"]);
      // Telegram's own answers still say Telegram.
      const other = pendingUi();
      const third = approvePane({ hasUI: true, ui: other.ui } as any, undefined, "web (repo)", [], "Goal: y");
      await sleep(250);
      answerRemote(refs[2], { kind: "approval", yes: false });
      await third;
      assert.equal(done[2], "✓ answered in Telegram: no");
    } finally {
      setDialogTap(undefined);
      clearInterval(keep);
    }
  });

  it("the lead's own question: the notice, the result's `via` and its settlement text", async () => {
    const tui = pendingUi();
    const run = askUserQuestionTool.execute("call-m1", { question: "Which DB?", options: [{ label: "Postgres" }, { label: "SQLite" }] } as any, undefined, undefined, { hasUI: true, mode: "tui", ui: tui.ui });
    await sleep(50);
    assert.equal(answerRemote("lead/call-m1", { kind: "lead", text: "SQLite", index: 1, via: "Mini App" }), "done");
    const out = await run;
    assert.equal(out.details.via, "miniapp");
    assert.ok(tui.notes.some((note) => /Question answered in the Mini App: SQLite/.test(note)), tui.notes.join("\n"));
    assert.equal(leadAnswerText(out as any), "✓ answered in the Mini App: SQLite");
  });

  it("a question in a child's own pane: the pane answer carries where it came from, and the child's note says so", () => {
    assert.deepEqual(parseInboxLine(JSON.stringify({ v: 2, kind: "answer", re: "q-1", text: "v2", pane: true, from: "miniapp" })), { v: 2, kind: "answer", re: "q-1", text: "v2", pane: true, from: "miniapp" });
    assert.deepEqual(parseInboxLine(JSON.stringify({ v: 2, kind: "answer", re: "q-1", text: "v2", pane: true })), { v: 2, kind: "answer", re: "q-1", text: "v2", pane: true });
    const note = (via: string, from?: string) => messageEvent({ role: "custom", customType: "subagent_user_question", content: "", details: { name: "api", id: "q-1", state: "user-answered", status: "answered", question: "Ship?", via, ...(from ? { from } : {}) } } as any)!;
    assert.equal(note("lead", "miniapp").text, "api ↳ you answered question 1 from the Mini App in its pane");
    assert.equal(note("lead").text, "api ↳ you answered question 1 from Telegram in its pane");
    notePaneAnswer("api/q-1", "v2");
    const event = (text: string): FlockEvent => ({ v: 1, ts: 1, kind: "answer", level: "info", child: "api", re: "q-1", text });
    assert.equal(settledText("api/q-1", [event(note("lead", "miniapp").text)]), "✓ answered in the Mini App: v2");
  });
});
