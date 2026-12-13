// RG-2 review round rv-3: subagent_review sees reports already in the session; a queued report's review line follows its
// decision to the send; a reload keeps an `l` delegation decidable and ends auto's pending decisions outside auto.
import { until } from "./helpers.ts";
import { child, commit, lead, report, repo } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deliverPendingReport, dropHandoffs } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { forgetReviewStores, reviewGate, reviewHoldsClose, reviewStatus } from "../pi-extension/subagents/review.ts";

function setup(opts: { ui?: boolean; tools?: string[] } = {}) {
  const pi = lead(opts);
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  runningSubagents.set("api", api);
  return { ...wire(pi), cwd, base, sha, api, deliver: (at = sha) => { queueReport(api.sessionFile, report(at)); deliverPendingReport(api); } };
}

/** The lead's tool and /flock, on whichever lead `pi` is. */
function wire(pi: ReturnType<typeof lead>) {
  const tool = () => pi.registeredTools.find((item) => item.name === "subagent_review");
  const review = async (params: Record<string, unknown> = {}) => (await tool().execute("call", { name: "api", ...params })).content[0].text as string;
  const flock = (args: string) => pi.registeredCommands.find((command) => command.name === "flock").handler(args, pi.lead.ctx);
  return { ...pi, mock: pi.api, review, flock };
}

describe("rv-3 finding 1: a report already in the session is the lead's to decide", () => {
  for (const how of ["{name}", "explicit sha"]) {
    it(`in the session but unconfirmed: ${how} reviews it, never the newer unreported HEAD`, async () => {
      const t = setup();
      reviewGate.mode = "auto";
      // Pi appends a turn-starting message when its run starts, after sendMessage returned.
      const sent: any[] = [];
      t.mock.sendMessage = (message: any, options: any) => { t.sentMessages.push({ message, options }); sent.push(message); t.lead.start(); };
      t.deliver();
      await until(() => sent.length === 1, "the report sent");
      t.lead.entries.push({ type: "custom_message", customType: sent[0].customType, content: sent[0].content, display: true, details: sent[0].details });
      commit(t.cwd, "newer.ts"); // HEAD moves on, unreported
      const text = await t.review(how === "explicit sha" ? { sha: t.sha.slice(0, 7) } : {});
      assert.match(text, new RegExp(`^Review rv-1 of "api" wo-1 @${t.sha.slice(0, 7)} started`), text);
      assert.equal(t.launches[0].review.sha, t.sha);
    });
  }

  it("a report still queued for the lead: {name} reviews nothing rather than HEAD", async () => {
    const t = setup();
    reviewGate.mode = "auto";
    t.lead.start(); // busy: the report waits
    t.deliver();
    commit(t.cwd, "newer.ts");
    assert.match(await t.review(), /^The report of "api" @\w{7} that waits for your review decision hasn't reached you yet/);
    assert.equal(t.launches.length, 0);
  });
});

describe("rv-3 finding 2: a queued report's review line follows its decision", () => {
  it("auto → off with the report queued: it goes out saying the gate left auto, chip lead: no review, no subagent_review call", async () => {
    const t = setup({ tools: ["subagent"] });
    await t.flock("review auto");
    t.lead.start(); // busy: the report is decided in auto, then waits
    t.deliver();
    await t.flock("review off");
    assert.ok(!t.active().includes("subagent_review"));
    t.lead.settle();
    await until(() => t.contents().length === 1, "the report");
    const sent = t.sentMessages[0].message;
    assert.doesNotMatch(sent.content, /subagent_review/);
    assert.match(sent.content, /\n\nReview not started: the review gate switched from auto to off before the lead decided \(lead: no review\)\.$/);
    assert.deepEqual(sent.details.reviewChip, { phase: "skipped", text: "lead: no review" });
    assert.equal(reviewStatus(t.api), "lead: no review");
  });
});

describe("rv-3 finding 3: a reload and saved decisions", () => {
  it("a report handed over with `l` and still queued at the reload: the tool is offered again and the lead decides it", async () => {
    const t = setup({ ui: true, tools: ["subagent"] });
    t.lead.start(); // busy: the released report waits in the child's .reports/
    t.keys.push("l");
    t.deliver();
    // RB-2: the tool is offered in ask anyway; the saved delegation is what the lead decides.
    await until(() => reviewStatus(t.api) === "lead deciding", "handed to the lead");
    // Reload: memory gone, reviews.json and the report file stay.
    forgetReviewStores();
    dropHandoffs();
    const after = wire(lead({ tools: ["subagent"] }));
    assert.equal(reviewGate.mode, "ask");
    assert.ok(after.active().includes("subagent_review"), "RB-2: offered in ask anyway, for record");
    deliverPendingReport(t.api);
    await until(() => after.contents().length === 1, "the report after the reload");
    assert.match(after.contents()[0], /Review gate auto: .*subagent_review/);
    assert.ok(after.active().includes("subagent_review"), "offered for the saved delegation");
    assert.match(await after.review(), /^Review rv-1 of "api" wo-1 @\w{7} started/);
  });

  it("an auto decision still pending at the reload, read under ask: lead: no review, autoclose released", async () => {
    const t = setup();
    reviewGate.mode = "auto";
    t.lead.start();
    t.deliver();
    forgetReviewStores();
    dropHandoffs();
    const after = wire(lead());
    reviewGate.mode = "ask";
    deliverPendingReport(t.api);
    await until(() => after.contents().length === 1, "the report after the reload");
    assert.match(after.contents()[0], /Review not started: the review gate switched from auto to ask before the lead decided/);
    assert.equal(reviewStatus(t.api), "lead: no review");
    assert.equal(reviewHoldsClose(t.api), false);
    assert.equal(after.launches.length, 0);
  });
});
