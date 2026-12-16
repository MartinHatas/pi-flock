// RB-1 review cap tests' shared setup: a lead with the gate in a mode and a round cap, and a child whose done reports
// it delivers on new commits. Split from review-cap.test.ts so each cap test file stays well under the file timeout.
import { until } from "./helpers.ts";
import { child, commit, fixture, lead, registryDir, repo } from "./review-fixtures.ts";
import { join } from "node:path";
import { deliverPendingReport, setOrderState } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { reviewGate } from "../pi-extension/subagents/review.ts";

export const CAP = (n: number, max: number | string) => `Review cap reached (${n}/${max} rounds): merge on green tests; /flock review api to review anyway.`;

/** A done report with a Verification line and (RQ-1) an Invariants line. */
export const verified = (sha: string, re: string) => {
  const text = `Status: done\nChanges: x\nVerification: npm test green (621 pass)\nInvariants: 3 cleanup: test/x.test.ts › releases on error; n/a: 1, 2, 4, 5, 6, 7\nBranch/commit: pi-intent/x@${sha}\nContract changes: none`;
  return { v: 2 as const, re, state: "report" as const, report: text, aborted: false, fields: parseReportFields(text) };
};

export function setup(mode: "ask" | "auto" | "always", maxRounds = 1) {
  const pi = lead({ ui: true });
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  runningSubagents.set("api", api);
  reviewGate.mode = mode;
  reviewGate.maxRounds = maxRounds;
  const tool = pi.registeredTools.find((item) => item.name === "subagent_review");
  let order = 0;
  /** A done report on a new commit (the first one on the repo's own `sha`), as a new order. */
  const deliver = (at = order ? commit(cwd, `fix-${order}.ts`) : sha) => {
    const re = `wo-${++order}`;
    setOrderState(api, re, "accepted", "Goal: fix");
    queueReport(api.sessionFile, verified(at, re));
    deliverPendingReport(api);
    api.lastReport = { re, status: "done", chip: "done", text: verified(at, re).report };
    return at;
  };
  /** Report and start its review the mode's way: the dialog's Enter, the lead's subagent_review, or always. */
  const reviewed = async () => {
    const launched = pi.launches.length;
    const sent = pi.contents().length;
    const asked = pi.dialogs.length;
    deliver();
    if (mode === "ask") {
      await until(() => pi.dialogs.length === asked + 1, "the dialog");
      pi.keys.push("\r");
    }
    await until(() => pi.contents().length === sent + 1, "the report");
    if (mode === "auto") await tool.execute("call", { name: "api" });
    await until(() => pi.launches.length === launched + 1, "the reviewer");
  };
  /** The latest reviewer returns `summary`. */
  const verdict = (summary: string) => {
    const index = pi.launches.length - 1;
    const reviewer: any = { id: `r${index}`, name: "review-api", task: "", surface: "", startTime: 0, sessionFile: join(fixture.root, `r${index}.jsonl`), registryDir: registryDir(), review: pi.launches[index].review, interactive: false, statusState: createStatusState({ startTimeMs: 0 }) };
    completionMessage(reviewer, { name: "review-api", task: "", summary, exitCode: 0, elapsed: 1 });
  };
  return { ...pi, cwd, api, deliver, reviewed, verdict };
}

export const BLOCK = "- Finding: P1, cache never invalidated, api.ts:12\n- Merge verdict: BLOCK";
