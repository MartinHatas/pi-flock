// DX-4 golden: what each of the 12 lead-side flock messages sends the LLM (content, details, display, options) is
// byte-identical to before the compact transcript, in both transcript modes. Only renderers change, never the payload.

import { child, fixture, lead, registryDir, repo, report } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askLeadFor, closeNote, deliverPendingQuestion, deliverPendingReport, noteUserMessage, sendDueReminders, setOrderState, userClosedNote } from "../pi-extension/subagents/orders.ts";
import { queueQuestion, queueReport } from "../pi-extension/subagents/reports.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { reviewGate, reviewNow } from "../pi-extension/subagents/review.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { queueInboxMessage } from "../pi-extension/subagents/child-inbox.ts";
import { flockEvents } from "../pi-extension/subagents/events.ts";
import { settleHandoffs } from "../pi-extension/subagents/orders.ts";
import { setEmoji } from "../pi-extension/subagents/flair.ts";

const GOLDEN = join(import.meta.dirname, "fixtures", "transcript-golden.json");
const MIN = 60_000;

/** Every producer of the 12 types, run once; payloads with temp paths, shas and envelope names made stable. */
async function payloads(mode: "compact" | "full") {
  const transcript = await import("../pi-extension/subagents/transcript.ts").catch(() => undefined);
  transcript?.setTranscriptMode(mode);
  const t = lead();
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  runningSubagents.set("api", api);
  const out: any[] = [];
  const take = () => out.push(...t.sentMessages.splice(0));

  // subagent_report (gate off), subagent_question, subagent_user_question, subagent_takeover, subagent_inbox_note
  reviewGate.mode = "off";
  queueReport(api.sessionFile, report(sha, "partial"));
  deliverPendingReport(api);
  queueQuestion(api.sessionFile, { v: 2, id: "q-3", re: "wo-1", audience: "user", name: "api", agent: "repo", question: "Ship v1 or v2?" });
  queueQuestion(api.sessionFile, { v: 2, id: "q-4", audience: "orchestrator", name: "api", agent: "repo", question: "Which port?" });
  api.startTime = Date.now();
  deliverPendingQuestion(api);
  queueReport(api.sessionFile, { v: 2, re: "wo-1", state: "asked-user", id: "q-5", question: "Merge now?", report: "asks YOU in its pane q-5 (re wo-1): Merge now?" });
  queueReport(api.sessionFile, { v: 2, re: "wo-1", state: "takeover", report: "User took over during wo-1" });
  queueReport(api.sessionFile, { v: 2, state: "maybe-delivered", ids: ["wo-1"], report: "1 message(s) were taken before a restart …" });
  deliverPendingReport(api);
  take();

  // subagent_status: an idle open order
  const idle = child("idle", cwd);
  runningSubagents.clear();
  runningSubagents.set("idle", idle);
  const phases = new Map([[idle.surface, "reported"]]);
  sendDueReminders(t.api, 0, phases, { questionMs: 10 * MIN, orderMs: 15 * MIN });
  sendDueReminders(t.api, 16 * MIN, phases, { questionMs: 10 * MIN, orderMs: 15 * MIN });
  runningSubagents.clear();
  runningSubagents.set("api", api);
  take();

  // flock_user_message, flock_ask_lead
  noteUserMessage({ name: "api", kind: "answer", id: "m-2", re: "q-4", text: "Port 8080\nand log it" });
  noteUserMessage({ name: "api", kind: "order", id: "wo-2", text: "Fix rv-1 findings", reopened: true });
  api.lastReport = { re: "wo-1", status: "partial", chip: "partial", text: report(sha, "partial").report };
  askLeadFor(api, "reported");
  take();

  // flock_review: the user reviews by hand
  reviewGate.launch = async (spec) => ({ name: spec.name, model: "github-copilot/gpt-6.2-sol" });
  await reviewNow(api);
  take();

  // subagent_review: the reviewer's verdict
  const reviewer: any = { id: "r1", name: "review-api", agent: "reviewer", task: "", surface: "%9", startTime: 0, interactive: false, persistent: false, sessionFile: join(fixture.root, "r.jsonl"), registryDir: registryDir(), cwd, review: { id: "rv-1", child: "api", re: "wo-1", sha }, statusState: api.statusState };
  out.push(completionMessage(reviewer, { name: "review-api", task: "", summary: "- Finding: P1, missing test\n- Merge verdict: BLOCK", exitCode: 0, elapsed: 60 }));

  // subagent_result: auto-exit success and failure, a user close; subagent_undelivered
  const worker: any = { ...api, id: "w", name: "worker", persistent: false, sessionFile: join(fixture.root, "w.jsonl"), orders: undefined };
  out.push(completionMessage(worker, { name: "worker", task: "", summary: "All done.\nTwo files.", exitCode: 0, elapsed: 75, sessionFile: worker.sessionFile }));
  out.push(completionMessage(worker, { name: "worker", task: "", summary: "", exitCode: 1, elapsed: 3, errorMessage: "overloaded", sessionFile: worker.sessionFile }));
  const closer: any = { ...api, id: "c", name: "closer", sessionFile: join(fixture.root, "c.jsonl"), orders: undefined };
  out.push(userClosedNote(closer, { name: "closer", task: "", summary: "", exitCode: 0, elapsed: 5 }));
  setOrderState(closer, "wo-2", "accepted");
  queueInboxMessage(closer.sessionFile, { v: 2, id: "wo-3", kind: "order", text: "Goal: later" });
  out.push(closeNote(closer, userClosedNote(closer, { name: "closer", task: "", summary: "", exitCode: 0, elapsed: 5 })!, 7));

  const stable = (text: string) => text
    .replaceAll(fixture.root, "<ROOT>")
    .replaceAll(sha, "<SHA>").replaceAll(sha.slice(0, 7), "<SHA7>")
    .replaceAll(base, "<BASE>").replaceAll(base.slice(0, 7), "<BASE7>")
    .replace(/\d{10,}-[0-9a-f-]+\.json/g, "<ENVELOPE>")
    .replace(/\(\d+s\)/g, "(<ELAPSED>)");
  return JSON.parse(stable(JSON.stringify(out.map(({ message, options }) => ({ message, options })))));
}

describe("DX-4 golden: the LLM payload of every flock message", () => {
  it("covers all 12 lead-side types", async () => {
    const types = new Set((await payloads("full")).map((entry: any) => entry.message.customType));
    assert.deepEqual([...types].sort(), ["flock_ask_lead", "flock_review", "flock_user_message", "subagent_inbox_note", "subagent_question", "subagent_report", "subagent_result", "subagent_review", "subagent_status", "subagent_takeover", "subagent_undelivered", "subagent_user_question"]);
  });

  for (const mode of ["full", "compact"] as const) {
    it(`transcript ${mode}: content, details, display and options are byte-identical to before`, async () => {
      const now = await payloads(mode);
      if (process.env.WRITE_GOLDEN) writeFileSync(GOLDEN, `${JSON.stringify(now, null, 2)}\n`);
      assert.deepEqual(now, JSON.parse(readFileSync(GOLDEN, "utf8")));
    });
  }
  for (const mode of ["full", "compact"] as const) {
    it(`QO-1: emoji on, transcript ${mode}: the same bytes (the flair is display only)`, async () => {
      setEmoji(true);
      try {
        assert.deepEqual(await payloads(mode), JSON.parse(readFileSync(GOLDEN, "utf8")));
      } finally {
        setEmoji(false);
      }
    });
  }
});


describe("DX-4/DX-5 with the event log: one event per message", () => {
  for (const mode of ["compact", "full"] as const) {
    it(`transcript ${mode}: one handoff → exactly one event per message; a question to a busy lead gets its event when it lands, not before`, async () => {
      (await import("../pi-extension/subagents/transcript.ts")).setTranscriptMode(mode);
      const t = lead();
      const { cwd, base, sha } = repo();
      const api = child("api", cwd, base);
      runningSubagents.set("api", api);
      reviewGate.mode = "off";
      const events = () => flockEvents().filter((event) => event.child === "api").map((event) => event.kind);
      queueReport(api.sessionFile, report(sha, "partial"));
      queueReport(api.sessionFile, { v: 2, re: "wo-1", state: "takeover", report: "User took over during wo-1" });
      deliverPendingReport(api);
      assert.deepEqual(t.sentMessages.map(({ message }) => message.customType), ["subagent_report", "subagent_takeover"]);
      assert.deepEqual(events(), ["report", "takeover"]);
      // A busy lead with a UI: the question waits; the bell rings, no toast and no event yet.
      const notes: string[] = [];
      Object.assign(t.lead.ctx, { hasUI: true, ui: { ...t.lead.ctx.ui, notify: (text: string) => notes.push(text) } });
      t.lead.start();
      queueQuestion(api.sessionFile, { v: 2, id: "q-2", re: "wo-1", audience: "orchestrator", name: "api", agent: "repo", question: "Which port?" });
      deliverPendingQuestion(api);
      deliverPendingQuestion(api);
      assert.deepEqual(notes, []);
      assert.deepEqual(events(), ["report", "takeover"]);
      t.lead.settle();
      deliverPendingQuestion(api);
      settleHandoffs();
      assert.equal(t.sentMessages.filter(({ message }) => message.customType === "subagent_question").length, 1);
      assert.deepEqual(events(), ["report", "takeover", "question"], "exactly one event for the question");
      runningSubagents.clear();
    });
  }
});
