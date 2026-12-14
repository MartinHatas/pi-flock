// RB-1: only completed blocking reviews count toward the cap (rv-11), and the rounds setting (`/flock review rounds`,
// session entry, config default, completions). Split from review-cap.test.ts.
import { createMockExtensionApi, until } from "./helpers.ts";
import { fixture, registryDir, strip } from "./review-fixtures.ts";
import { BLOCK, CAP, setup } from "./review-cap-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { statusConfig } from "../pi-extension/subagents/state.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { reviewGate, reviewStatus } from "../pi-extension/subagents/review.ts";
import { flockCompletions } from "../pi-extension/subagents/flock-command.ts";
import { reviewSwitch } from "../pi-extension/subagents/flock-dashboard.ts";

describe("rv-11: only completed blocking reviews count", () => {
  /** Reviewer `index` (0-based launch) returns `summary`. */
  const finish = (t: ReturnType<typeof setup>, index: number, summary: string) => {
    const reviewer: any = { id: `r${index}`, name: "review-api", task: "", surface: "", startTime: 0, sessionFile: join(fixture.root, `r${index}.jsonl`), registryDir: registryDir(), review: t.launches[index].review, interactive: false, statusState: createStatusState({ startTimeMs: 0 }) };
    completionMessage(reviewer, { name: "review-api", task: "", summary, exitCode: 0, elapsed: 1 });
  };

  it("always, cap 1: a new sha while round 1 runs is round 1, not capped; after round 1 BLOCKs the fix report is capped", async () => {
    const t = setup("always");
    await t.reviewed();
    t.deliver();
    await until(() => t.contents().length === 2, "report 2");
    assert.doesNotMatch(t.contents()[1], /Review cap reached/);
    assert.equal(t.launches.length, 2, "reviewed: round 1 still runs, so this is fresh work");
    assert.ok(t.launches[1].task.includes("round 1 of max 1"), t.launches[1].task);
    finish(t, 0, BLOCK);
    t.deliver();
    await until(() => t.contents().length === 3, "the fix report");
    assert.ok(t.contents()[2].endsWith(CAP(1, 1)), t.contents()[2]);
    assert.equal(t.launches.length, 2);
  });

  /** Auto with a reviewer launch that waits for `release()`. */
  async function slowAuto() {
    const t = setup("auto");
    const releases: Array<() => void> = [];
    reviewGate.launch = (spec) => {
      t.launches.push(spec);
      return new Promise((resolve) => releases.push(() => resolve({ name: spec.name })));
    };
    const tool = t.registeredTools.find((item) => item.name === "subagent_review");
    const review = async (params: Record<string, unknown> = {}) => (await tool.execute("call", { name: "api", ...params })).content[0].text as string;
    t.deliver();
    await until(() => t.contents().length === 1, "report 1");
    const first = review();
    await until(() => t.launches.length === 1, "rv-1 launching");
    // The second report arrives while rv-1 is still starting: fresh work, round 1, the lead decides.
    t.deliver();
    await until(() => t.contents().length === 2, "report 2");
    assert.match(t.contents()[1], /Review gate auto: /);
    releases[0]();
    await first;
    return { t, review, releases };
  }

  it("auto: the second report queued before rv-1 started is reviewed as round 1 while rv-1 runs", async () => {
    const { t, review, releases } = await slowAuto();
    const second = review();
    await until(() => t.launches.length === 2, "rv-2");
    releases[1]();
    assert.match(await second, /^Review rv-2 of "api" wo-2 .* started/);
    assert.ok(t.launches[1].task.includes("round 1 of max 1"), t.launches[1].task);
  });

  it("auto: once rv-1 BLOCKs, subagent_review refuses the over-cap report with the cap text and launches nothing", async () => {
    const { t, review } = await slowAuto();
    finish(t, 0, BLOCK);
    assert.equal(await review(), CAP(1, 1));
    assert.equal(t.launches.length, 1, "no reviewer");
    assert.ok(!t.launches.some((spec) => spec.task.includes("round 2 of max 1")));
    assert.equal(reviewStatus(t.api), "review cap");
    assert.match(await review(), /^No report of "api" waits for your review decision\./, "decided: the cap passed it over");
  });
});

describe("the rounds setting", () => {
  function boot(branch: any[]) {
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    const entries: any[] = [];
    const notes: string[] = [];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (names: string[]) => { active = names; };
    pi.api.appendEntry = (customType: string, data: any) => entries.push({ customType, data });
    (subagentsModule as any).default(pi.api);
    const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text), setWidget() {}, setStatus() {} }, sessionManager: { getBranch: () => branch, getEntries: () => branch, getSessionId: () => "s-1" } };
    pi.fire("session_start", {}, ctx);
    const flock = (args: string) => pi.registeredCommands.find((c) => c.name === "flock").handler(args, ctx);
    return { entries, notes, flock };
  }

  it("/flock review rounds sets and persists it with the mode; bad values are refused", async () => {
    const lead = boot([]);
    assert.equal(reviewGate.maxRounds, 1, "default 1");
    await lead.flock("review rounds 2");
    assert.equal(reviewGate.maxRounds, 2);
    assert.deepEqual(lead.entries.at(-1), { customType: "flock-settings", data: { v: 1, session: "s-1", delegate: true, autospawn: false, autoclose: false, review: "ask", rounds: 2, recap: true, transcript: "compact", emoji: "off" } });
    await lead.flock("review rounds unlimited");
    assert.equal(reviewGate.maxRounds, Infinity);
    assert.deepEqual([lead.entries.at(-1).data.review, lead.entries.at(-1).data.rounds], ["ask", "unlimited"]);
    await lead.flock("review always");
    assert.deepEqual([lead.entries.at(-1).data.review, lead.entries.at(-1).data.rounds], ["always", "unlimited"], "a mode change keeps the rounds");
    for (const bad of ["0", "1.5", "lots"]) {
      await lead.flock(`review rounds ${bad}`);
      assert.match(lead.notes.at(-1)!, /^Review rounds: unlimited\. \/flock review rounds <n\|unlimited>/);
    }
    assert.equal(reviewGate.maxRounds, Infinity);
    assert.equal(lead.entries.length, 3);
  });

  it("restores it from the session; old entries and new sessions get the config default", () => {
    boot([{ type: "custom", customType: "flock-review", data: { mode: "auto", v: 2, rounds: 3 } }]);
    assert.deepEqual([reviewGate.mode, reviewGate.maxRounds], ["auto", 3]);
    boot([{ type: "custom", customType: "flock-review", data: { mode: "auto", v: 2, rounds: "unlimited" } }]);
    assert.equal(reviewGate.maxRounds, Infinity);
    boot([{ type: "custom", customType: "flock-review", data: { mode: "auto", v: 2 } }]);
    assert.equal(reviewGate.maxRounds, 1, "an old entry loads the default");
    const saved = statusConfig.reviewMaxRounds;
    try {
      statusConfig.reviewMaxRounds = 4;
      boot([]);
      assert.equal(reviewGate.maxRounds, 4, "config.json review.maxRounds");
      boot([{ type: "custom", customType: "flock-review", data: { mode: "ask", v: 2 } }]);
      assert.equal(reviewGate.maxRounds, 4);
    } finally {
      statusConfig.reviewMaxRounds = saved;
    }
  });

  it("Tab completes rounds; the switches show the cap after a gate that is on", () => {
    const state = { children: [], flockOn: true, autoSpawn: false, reviewMode: "ask" as const, reviewRounds: 1 };
    assert.ok(flockCompletions("review ", state, () => [])!.some((item) => item.label === "rounds"));
    assert.deepEqual(flockCompletions("review rounds ", state, () => [])!.map((item) => item.value), ["review rounds 1", "review rounds 2", "review rounds 3", "review rounds unlimited"]);
    assert.deepEqual(flockCompletions("review rounds u", state, () => [])!.map((item) => item.label), ["unlimited"]);
    assert.equal(strip(reviewSwitch("ask", 1)), "ask ×1");
    assert.equal(strip(reviewSwitch("always", Infinity)), "always ×∞");
    assert.equal(strip(reviewSwitch("off", 2)), "off");
  });
});
