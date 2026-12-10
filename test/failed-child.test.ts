// TS-1: a child whose last turn ended in model errors (stopReason "error", no text) reports `model error: <first line>`,
// with the attempt count after several, instead of `(no assistant text)`: on its report and card, and in the lead's
// message, panel row and dashboard timeline.
import { createMockExtensionApi, createTestDir, loadChildExtension, piRun, setEnv } from "./helpers.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { dashboardView, renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { registerName } from "../pi-extension/subagents/session.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { childTimeline, timelineLines } from "../pi-extension/subagents/timeline.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

/** An assistant entry as Pi writes it after a provider error (the child's session jsonl, `message`). */
const errored = (errorMessage: string) => ({
  role: "assistant", content: [], api: "openai-completions", provider: "github-copilot", model: "claude-opus-5.5",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "error", errorMessage, timestamp: 1_765_000_000_000,
});
const order = { role: "user", content: [{ type: "text", text: "[orchestrator order wo-1]\nGoal: ship the odds endpoint" }] };
const OFFLINE = "Connection error.: getaddrinfo ENOTFOUND api.business.githubcopilot.com";
/** The outage: six connection errors Pi retried, then a timeout with a stack under its first line. */
const OUTAGE = [[order, errored(OFFLINE)], ...Array.from({ length: 5 }, () => [errored(OFFLINE)]), [errored("Request timed out.\n    at retry (agent-session.js:812)")]];
const MODEL_ERROR = "model error: Request timed out. (7 attempts)";

// Env each booted child set, put back after the test.
const restores: Array<() => void> = [];
afterEach(() => { while (restores.length) restores.pop()!(); });

/** A persistent `repo` child named api with session `sessionFile`, on order wo-1; no tmux pane. `reason`: session_start's. */
async function bootChild(sessionFile: string, reason?: string) {
  restores.push(setEnv({ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_NAME: "api", PI_SUBAGENT_AGENT: "repo", PI_SUBAGENT_AUTO_EXIT: undefined, PI_SUBAGENT_GOAL: undefined, PI_SUBAGENT_ORDER: "wo-1", TMUX_PANE: undefined }));
  const { handlers, closeAfterTest } = await loadChildExtension();
  const widgets = new Map<string, any>();
  const ctx = { hasUI: true, isIdle: () => true, sessionManager: { getBranch: () => [] }, ui: { setWidget: (key: string, w: any) => widgets.set(key, w), setStatus() {} }, shutdown() {} };
  const fire = (event: string, payload: any = {}) => { for (const fn of handlers.get(event) ?? []) fn(payload, ctx); };
  closeAfterTest(() => fire("session_shutdown"));
  fire("session_start", reason ? { reason } : {});
  if (!reason) fire("input", { text: "[orchestrator order wo-1]\nGoal: ship the odds endpoint", source: "extension" });
  const theme = { bold: (t: string) => t, fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, inverse: (t: string) => t };
  const card = () => strip(widgets.get("workflow-progress")(null, theme).render(160).join("\n"));
  return { fire, card };
}

describe("a child's model error reaches every surface (TS-1)", () => {
  it("the report, card, lead message, panel row and timeline say `model error: <first line> (N attempts)`", async () => {
    const dir = createTestDir("pi-model-error-");
    const sessionFile = join(dir, "api.jsonl");
    try {
      const child = await bootChild(sessionFile);
      piRun(child.fire, OUTAGE);
      assert.match(child.card(), /✗ FAILED/);
      assert.match(child.card(), /Failed · model error: Request timed out\. \(7 attempts\) · retry here, or \/flock → Back to lead/);

      const lead = createMockExtensionApi();
      (subagentsModule as any).default(lead.api);
      lead.startSession();
      const registryDir = join(dir, "artifacts");
      registerName(registryDir, "api", { sessionFile, sessionId: null, lastOrder: 1 });
      const api: any = { id: "api", name: "api", agent: "repo", task: "", surface: "%5", startTime: Date.now() - 60_000, interactive: true, persistent: true, sessionFile, registryDir, statusState: createStatusState({ startTimeMs: Date.now() }) };
      runningSubagents.set("api", api);
      setOrderState(api, "wo-1", "accepted", "Goal: ship the odds endpoint");
      deliverPendingReport(api);
      const report = lead.sentMessages.find(({ message }) => message.customType === "subagent_report")!.message;
      assert.equal(report.content, `Sub-agent "api" reports on wo-1 [failed]:\n\n${MODEL_ERROR}`);

      const row = renderFlockPanelLines([api], 160, new Map([["%5", "failed"]])).map(strip).join("\n");
      assert.match(row, /↳ ✗ reported failed on order 1: "model error: Request timed out\. \(7 attempts\)" · \/fl → p peek/);

      const [detail] = dashboardView([api], { flockOn: true, autoSpawn: false }, new Map([["%5", "failed"]])).children;
      assert.equal(detail.report?.text, MODEL_ERROR, "the dashboard's details");
      const timeline = strip(timelineLines(childTimeline("api")!, 120).lines.join("\n"));
      assert.ok(timeline.includes(MODEL_ERROR), timeline);
      assert.doesNotMatch(timeline, /no assistant text/);
    } finally {
      runningSubagents.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("one error has no count; a turn with no text and no error still says `(no assistant text)`", async () => {
    const dir = createTestDir("pi-model-error-");
    try {
      const reports = async (attempts: any[][]) => {
        const sessionFile = join(dir, `${Math.random()}.jsonl`);
        const child = await bootChild(sessionFile);
        piRun(child.fire, attempts);
        const { deliverReports } = await import("../pi-extension/subagents/reports.ts");
        const out: any[] = [];
        deliverReports(sessionFile, (payload) => out.push(payload));
        return out.filter((payload) => payload.state === "report").map((payload) => [payload.report, payload.fields.status]);
      };
      assert.deepEqual(await reports([[order, errored(`${OFFLINE}\nsecond line`)]]), [[`model error: ${OFFLINE}`, "failed"]]);
      // An error Pi retried, then an answer: the answer is the report.
      assert.deepEqual(await reports([[order, errored(OFFLINE)], [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Status: done" }] }]]), [["Status: done", "done"]]);
      assert.deepEqual(await reports([[order, { role: "assistant", stopReason: "stop", content: [] }]]), [["(no assistant text)", "unknown"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rv-15: /reload keeps the failed card's model error", async () => {
    const dir = createTestDir("pi-model-error-");
    try {
      const sessionFile = join(dir, "api.jsonl");
      const child = await bootChild(sessionFile);
      piRun(child.fire, OUTAGE);
      child.fire("session_shutdown", { reason: "reload" });
      const reloaded = await bootChild(sessionFile, "reload");
      assert.match(reloaded.card(), /✗ FAILED/);
      assert.match(reloaded.card(), /Failed · model error: Request timed out\. \(7 attempts\) · retry here/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rv-15: the panel row shows a failed report's error only while the failure is that report's order", async () => {
    const { queueReport } = await import("../pi-extension/subagents/reports.ts");
    const dir = createTestDir("pi-model-error-");
    try {
      const lead = createMockExtensionApi();
      (subagentsModule as any).default(lead.api);
      lead.startSession();
      const sessionFile = join(dir, "api.jsonl");
      const registryDir = join(dir, "artifacts");
      registerName(registryDir, "api", { sessionFile, sessionId: null, lastOrder: 2 });
      const api: any = { id: "api", name: "api", agent: "repo", task: "", surface: "%5", startTime: Date.now() - 60_000, interactive: true, persistent: true, sessionFile, registryDir, statusState: createStatusState({ startTimeMs: Date.now() }) };
      runningSubagents.set("api", api);
      const failed = (re: string, text: string) => queueReport(sessionFile, { v: 2, re, state: "report", report: text, aborted: false, fields: { status: "failed" } });
      const row = () => renderFlockPanelLines([api], 160, new Map([["%5", "failed"]])).map(strip).join("\n");
      setOrderState(api, "wo-1", "accepted", "Goal: one");
      failed("wo-1", "model error: Request timed out. (7 attempts)");
      deliverPendingReport(api);
      assert.match(row(), /↳ ✗ reported failed on order 1: "model error: Request timed out\. \(7 attempts\)"/);
      // Order 2 runs and fails; its report hasn't reached the lead: not order 1's error.
      setOrderState(api, "wo-2", "accepted", "Goal: two");
      assert.doesNotMatch(row(), /model error|order 1/);
      assert.match(row(), /↳ ✗ failed · \/fl → p peek/);
      failed("wo-2", "model error: Connection error.");
      deliverPendingReport(api);
      assert.match(row(), /↳ ✗ reported failed on order 2: "model error: Connection error\."/);
    } finally {
      runningSubagents.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
