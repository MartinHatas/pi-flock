// DX-4 and DX-6: the compact transcript. Each lead-side flock message renders one line (`glyph child verb object · /fl`)
// that never wraps and keeps its `· /fl` tail; the expand key and transcript full show today's boxes. The tool rows of
// subagent, subagent_message and subagent_review go to one line too; errors and refusals stay whole.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { compactMessageLine } from "../pi-extension/subagents/renderers.ts";
import { messageEvent } from "../pi-extension/subagents/events.ts";
import { compactLine, setTranscriptMode, transcriptMode } from "../pi-extension/subagents/transcript.ts";

before(() => initTheme());
after(() => setTranscriptMode("compact"));
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const theme = { fg: (_c: string, text: string) => text, bg: (_c: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => text };
const SHA = "abc1234def5678";
const LONG = "Should the odds endpoint return decimal or fractional prices to the web client, and do we keep the legacy field for one more release?";

/** One message per lead-side type (and the variants that render differently), as their producers send them. */
const MESSAGES: Array<[string, { customType: string; content: string; details: any }]> = [
  ["report done", { customType: "subagent_report", content: `Sub-agent "api" reports on wo-3 [done · branch feat/X-1@abc1234]:\n\nStatus: done\nChanges: x`, details: { name: "api", agent: "repo", re: "wo-3", fields: { status: "done", branch: "feat/X-1", commit: SHA, contractChanges: "internal: none" } } }],
  ["report contract + gate", { customType: "subagent_report", content: `Sub-agent "api" reports on wo-4 [partial]:\n\nStatus: partial\n\nReview gate auto: …`, details: { name: "api", re: "wo-4", fields: { status: "partial", branch: "feature/odds-decimal-prices-for-the-web-client", commit: SHA, contractChanges: "GET /odds adds `v`" }, review: "Review gate auto: …", reviewChip: { phase: "lead", text: "lead deciding" } } }],
  ["result", { customType: "subagent_result", content: `Sub-agent "worker" completed (1m 15s).\n\nAll done.`, details: { name: "worker", task: "Goal: x", exitCode: 0, elapsed: 75, stats: { toolCount: 12 } } }],
  ["result failed", { customType: "subagent_result", content: `Sub-agent "worker" failed (exit code 2).`, details: { name: "worker", task: "Goal: x", exitCode: 2, elapsed: 3 } }],
  ["result closed", { customType: "subagent_result", content: `Sub-agent "api" closed by the user`, details: { name: "api", exitCode: 0, elapsed: 5, closed: true, leftBehind: ["Worktree ~/r/api/.worktrees/api-1a2b kept"] } }],
  ["review", { customType: "subagent_review", content: "Review rv-2 of api wo-3 @abc1234: BLOCK · 1 P1\n\n…", details: { name: "review-api", review: { id: "rv-2", child: "api", re: "wo-3", sha: SHA, phase: "block", text: "BLOCK 1·P1", findings: ["P1, missing test"] } } }],
  ["flock_review", { customType: "flock_review", content: `You started review rv-1 of "api" wo-3 @abc1234 (review-api); …`, details: { id: "rv-1", child: "api", re: "wo-3", sha: SHA, reviewer: "review-api" } }],
  ["question for YOU", { customType: "subagent_question", content: `Sub-agent "web" asks q-2 (0s):\n\nShip v1 or v2?`, details: { name: "web", id: "q-2", audience: "user", question: "Ship v1 or v2?" } }],
  ["question long", { customType: "subagent_question", content: `Sub-agent "web" asks q-3 (0s):\n\n${LONG}`, details: { name: "web", id: "q-3", question: LONG } }],
  ["question settled", { customType: "subagent_question", content: `Sub-agent "web" asked q-1, settled …`, details: { name: "web", id: "q-1", question: "Which port?", settled: true } }],
  ["user question in pane", { customType: "subagent_user_question", content: `Sub-agent "api": asks YOU in its pane q-5 (re wo-1): Merge now?`, details: { name: "api", id: "q-5", state: "asked-user", re: "wo-1", question: "Merge now?" } }],
  ["user question answered", { customType: "subagent_user_question", content: `Sub-agent "api": answered q-5 (re wo-1): Merge now?`, details: { name: "api", id: "q-5", state: "user-answered", re: "wo-1", question: "Merge now?", status: "answered" } }],
  ["status", { customType: "subagent_status", content: "…", details: { lines: ['Reminder: "api" is idle with order wo-7 open and no report. Check its pane or send a follow-up.', 'Reminder: "web" has waited 12m for an answer (re wo-2).'], overflow: 0 } }],
  ["undelivered", { customType: "subagent_undelivered", content: `Sub-agent "api" closed by the user with open work.`, details: { name: "api", messages: ["[orchestrator order wo-3] Goal: later"], openOrders: ["wo-2 (accepted)"] } }],
  ["takeover", { customType: "subagent_takeover", content: `Sub-agent "api": User took over during wo-7`, details: { name: "api", re: "wo-7" } }],
  ["inbox note", { customType: "subagent_inbox_note", content: `Sub-agent "api": 1 message(s) were taken before a restart …`, details: { name: "api", state: "maybe-delivered", ids: ["wo-2"] } }],
  ["user message", { customType: "flock_user_message", content: `You sent answer m-2 re q-4 to "api": Port 8080`, details: { name: "api", kind: "answer", id: "m-2", re: "q-4", text: "Port 8080" } }],
  ["ask lead", { customType: "flock_ask_lead", content: `"api" waits for your next step on wo-1 (partial: tests red). Reply with an order, answer, or close it.`, details: { name: "api", re: "wo-1" } }],
];

const EXPECTED: Record<number, string[]> = {
  80: [
    'api ✓ reported done on order 3 · feat/X-1@abc1234 · /fl',
    'api ◐ reported partial on order 4 · feature/odds-decimal-prices-for-the-w… · /fl',
    'worker ✓ finished: Sub-agent "worker" completed (1m 15s). · /fl',
    'worker ✗ exited with code 2 · /fl',
    'api ○ closed by you · /fl',
    'api ◆ review rv-2 on order 3 @abc1234: BLOCK · 1 P1 · /fl',
    'api ◆ you started review rv-1 on order 3 @abc1234 (review-api) · /fl',
    'web ? asks YOU question 2: Ship v1 or v2? · /fl → a',
    'web ? asks the lead question 3: Should the odds endpoint return decim… · /fl → a',
    'web ? question 1 settled before it reached the lead · /fl',
    'api ? asks YOU in its pane question 5: Merge now? · /fl → f',
    'api ↳ you answered question 5 in its pane · /fl',
    '⏰ Reminder: "api" is idle with order 7 open and no report. Check its pan… · /fl',
    'api ⚠ closed with open work: 1 undelivered message(s), 1 unreported order… · /fl',
    'api ✋ User took over during order 7 · /fl',
    'api ⚠ 1 message(s) were taken before a restart … · /fl',
    'api ← you: answer to question 4 · Port 8080 · /fl',
    'api ✋ you asked the lead for its next step on order 1 · /fl',
  ],
  120: [
    'api ✓ reported done on order 3 · feat/X-1@abc1234 · /fl',
    'api ◐ reported partial on order 4 · feature/odds-decimal-prices-for-the-web-client@abc1234 · ◇ lead deciding · ⇄ … · /fl',
    'worker ✓ finished: Sub-agent "worker" completed (1m 15s). · /fl',
    'worker ✗ exited with code 2 · /fl',
    'api ○ closed by you · /fl',
    'api ◆ review rv-2 on order 3 @abc1234: BLOCK · 1 P1 · /fl',
    'api ◆ you started review rv-1 on order 3 @abc1234 (review-api) · /fl',
    'web ? asks YOU question 2: Ship v1 or v2? · /fl → a',
    'web ? asks the lead question 3: Should the odds endpoint return decimal or fractional prices to the web clien… · /fl → a',
    'web ? question 1 settled before it reached the lead · /fl',
    'api ? asks YOU in its pane question 5: Merge now? · /fl → f',
    'api ↳ you answered question 5 in its pane · /fl',
    '⏰ Reminder: "api" is idle with order 7 open and no report. Check its pane or send a follow-up. (+1 more) · /fl',
    'api ⚠ closed with open work: 1 undelivered message(s), 1 unreported order(s) · /fl',
    'api ✋ User took over during order 7 · /fl',
    'api ⚠ 1 message(s) were taken before a restart … · /fl',
    'api ← you: answer to question 4 · Port 8080 · /fl',
    'api ✋ you asked the lead for its next step on order 1 · /fl',
  ],
};

/** The lead extension's renderers and tools on a fake pi. */
function leadPi() {
  const pi = createMockExtensionApi();
  (subagentsModule as any).default(pi.api);
  pi.startSession();
  const renderer = (type: string) => pi.registeredMessageRenderers.find((item) => item.name === type)!.renderer;
  const tool = (name: string) => pi.registeredTools.find((item) => item.name === name);
  return { ...pi, renderer, tool };
}

describe("DX-4 compact lines", () => {
  for (const width of [80, 120]) {
    it(`one line per message at ${width} columns, never wider, the \`· /fl\` tail kept`, () => {
      const lines = MESSAGES.map(([, message]) => compactMessageLine(message.customType, message, theme, width)!);
      assert.deepEqual(lines.map(strip), EXPECTED[width]);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, line);
        assert.match(strip(line), / · \/fl( → [af])?$/);
      }
    });
  }

  it("one wording with the feed: each line is its event's text (events.ts messageEvent), plus a report's gate and contract flags", () => {
    for (const [label, message] of MESSAGES) {
      const line = strip(compactMessageLine(message.customType, message, theme, 400)!);
      assert.ok(line.startsWith(`${messageEvent(message)!.text}`), `${label}: ${line}`);
    }
  });

  it("a question that needs an answer keeps its key hint even when cut; one for YOU says YOU", () => {
    for (const width of [40, 60, 80]) {
      const line = strip(compactMessageLine("subagent_question", MESSAGES[8][1], theme, width)!);
      assert.ok(line.endsWith("… · /fl → a") && visibleWidth(line) <= width, line);
    }
    assert.match(strip(compactMessageLine("subagent_question", MESSAGES[7][1], theme, 30)!), /YOU.* · \/fl → a$/);
  });

  it("compactLine cuts the head, never the tail; a width below the tail still fits", () => {
    assert.equal(strip(compactLine("x".repeat(100), 20)), `${"x".repeat(13)}… · /fl`);
    assert.equal(visibleWidth(compactLine("abc", 3)), 3);
  });
});

describe("DX-4 message renderers", () => {
  it("compact: every type renders one line; expanded and transcript full render today's boxes; the payload is never touched", () => {
    const t = leadPi();
    assert.equal(transcriptMode(), "compact", "the default");
    for (const [label, message] of MESSAGES) {
      const before = JSON.stringify(message);
      const render = (expanded: boolean) => t.renderer(message.customType)(message, { expanded }, theme).render(100).map(strip);
      setTranscriptMode("compact");
      const compact = render(false);
      const expandedCompact = render(true);
      setTranscriptMode("full");
      const full = render(false);
      const expandedFull = render(true);
      assert.equal(compact.length, 1, label);
      assert.deepEqual(compact, [strip(compactMessageLine(message.customType, message, theme, 100)!)], label);
      assert.deepEqual(expandedCompact, expandedFull, `${label}: the expand key shows the full rendering`);
      assert.notDeepEqual(full, compact, label);
      assert.equal(JSON.stringify(message), before, `${label}: rendering never changes the message`);
    }
    setTranscriptMode("compact");
  });

  it("the mode is read at render time: a switch shows on the messages already in the transcript", () => {
    const t = leadPi();
    const [, report] = MESSAGES[0];
    const component = t.renderer("subagent_report")(report, { expanded: false }, theme);
    setTranscriptMode("compact");
    assert.equal(component.render(100).length, 1);
    setTranscriptMode("full");
    assert.ok(component.render(100).length > 3, "the box");
    setTranscriptMode("compact");
  });

  it("a session starts from the saved transcript mode, else flock.defaults.transcript", () => {
    setTranscriptMode("full");
    leadPi();
    assert.equal(transcriptMode(), "compact", "no saved entry: the default");
  });
});

describe("DX-6 tool rows", () => {
  const render = (component: any, width = 100) => component.render(width).map((line: string) => strip(line).trimEnd());
  const call = (t: ReturnType<typeof leadPi>, name: string, args: any, result: any, expanded = false) => {
    const tool = t.tool(name);
    const context: any = { args, state: {}, expanded, isPartial: false };
    const callRow = tool.renderCall(args, theme, context);
    const resultRow = tool.renderResult(result, { expanded, isPartial: false }, theme, context);
    // Pi renders both after calling both, in one box.
    return [...render(callRow), ...render(resultRow)];
  };

  it("subagent: one line once launched (branch and worktree), the full rows in transcript full", () => {
    const t = leadPi();
    const args = { agent: "repo", name: "api", cwd: "/r/api", task: "Goal: ship the odds endpoint\n\nScope: api" };
    const started = { content: [{ type: "text", text: "Sub-agent \"api\" launched …" }], details: { name: "api", agent: "repo", status: "started", messageId: "wo-1", worktree: { path: "/r/api/.worktrees/api-1a2b", branch: "feat/X-1" } } };
    assert.deepEqual(call(t, "subagent", args, started), ["⊕ launched api (repo) on feat/X-1 · worktree …/api-1a2b"]);
    const plain = { ...started, details: { ...started.details, worktree: undefined } };
    assert.deepEqual(call(t, "subagent", args, plain), ["⊕ launched api (repo) in /r/api"]);
    // While it launches: the call row alone, one line.
    const pending = t.tool("subagent").renderCall(args, theme, { args, state: {}, expanded: false });
    assert.deepEqual(render(pending), ['⊕ launching api (repo) in /r/api · "Goal: ship the odds endpoint"']);
    setTranscriptMode("full");
    assert.deepEqual(call(t, "subagent", args, started), ["○ api (repo) in /r/api", "Goal: ship the odds endpoint (3 lines)", "⟳ api — started"]);
    setTranscriptMode("compact");
    assert.deepEqual(call(t, "subagent", args, started, true), ["○ api (repo) in /r/api", "Goal: ship the odds endpoint (3 lines)", "⟳ api — started"], "expanded: today's rows");
  });

  it("subagent: a refusal or error stays whole under its call line", () => {
    const t = leadPi();
    const args = { agent: "repo", name: "api", task: "Goal: x" };
    const refused = { content: [{ type: "text", text: "Child launch not approved. No pane or worktree created." }], details: { error: "approval required" } };
    assert.deepEqual(call(t, "subagent", args, refused), ['⊕ launching api (repo) · "Goal: x"', "Child launch not approved. No pane or worktree created."]);
    const multi = { content: [{ type: "text", text: "Cannot launch \"api\": registry.\nNo pane created." }], details: { error: "registry" } };
    assert.deepEqual(call(t, "subagent", args, multi).slice(1), ["Cannot launch \"api\": registry.", "No pane created."]);
  });

  it("subagent_message: `→ api order 4 queued · \"…\"`, a reopen, answers and cancels; errors stay whole", () => {
    const t = leadPi();
    const steered = (details: any) => ({ content: [{ type: "text", text: "queued" }], details: { name: "api", status: "steered", ...details } });
    assert.deepEqual(call(t, "subagent_message", { name: "api", message: "Fix rv-1 findings\n\nDetails…" }, steered({ messageId: "wo-4", kind: "order" })), ['→ api order 4 queued · "Fix rv-1 findings"']);
    assert.deepEqual(call(t, "subagent_message", { name: "api", kind: "answer", re: "q-2", message: "8080" }, steered({ messageId: "m-5", kind: "answer", re: "q-2" })), ['→ api answer to question 2 queued · "8080"']);
    assert.deepEqual(call(t, "subagent_message", { name: "api", kind: "cancel", re: "wo-4", message: "" }, steered({ messageId: "m-6", kind: "cancel", re: "wo-4" })), ["→ api cancel of order 4 queued"]);
    assert.deepEqual(call(t, "subagent_message", { name: "api", message: "Next" }, { content: [{ type: "text", text: "reopens" }], details: { name: "api", status: "started", messageId: "wo-2" } }), ['⊕ reopened api · order 2 queued · "Next"']);
    const error = { content: [{ type: "text", text: "\"api\" is not running, so the info was not delivered. Send an order to reopen it." }], details: { error: "x" } };
    assert.deepEqual(call(t, "subagent_message", { name: "api", kind: "info", message: "fyi" }, error), ['→ api info · "fyi"', "\"api\" is not running, so the info was not delivered. Send an order to reopen it."]);
    setTranscriptMode("full");
    assert.deepEqual(call(t, "subagent_message", { name: "api", message: "x" }, steered({ messageId: "wo-4", kind: "order" })), ["○ api — message", "✓ api — message delivered"]);
    setTranscriptMode("compact");
  });

  it("subagent_review: `◉ rv-3 started for api`, a skip; a refusal stays whole", () => {
    const t = leadPi();
    assert.deepEqual(call(t, "subagent_review", { name: "api" }, { content: [{ type: "text", text: "ok" }], details: { id: "rv-3", state: "running" } }), ["◉ rv-3 started for api"]);
    assert.deepEqual(call(t, "subagent_review", { name: "api", skip: true, reason: "docs only" }, { content: [{ type: "text", text: "ok" }], details: { skipped: true, reason: "docs only" } }), ["– review of api skipped: docs only"]);
    const refusal = { content: [{ type: "text", text: "No report of api waits for your decision." }], details: { error: "nothing to decide" } };
    assert.deepEqual(call(t, "subagent_review", { name: "api" }, refusal), ["◇ api — review", "No report of api waits for your decision."]);
    setTranscriptMode("full");
    assert.deepEqual(call(t, "subagent_review", { name: "api" }, { content: [{ type: "text", text: "ok" }], details: { id: "rv-3", state: "running" } }), ["◇ api — review", "◉ rv-3 started"]);
    setTranscriptMode("compact");
  });
});
