// RN-1: a gate reviewer is never a top-level child: nested under its subject (live or closed), hidden once closed, and
// labelled `rv-N of <subject>` when the subject is unknown. Every review records the model it ran on and shows it.
import { fakeTmux, until } from "./helpers.ts";
import { child, fixture, lead, registryDir, report, repo, strip } from "./review-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deliverPendingReport } from "../pi-extension/subagents/orders.ts";
import { queueReport } from "../pi-extension/subagents/reports.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { dashboardView, orderedChildRows, renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { completionMessage } from "../pi-extension/subagents/watch.ts";
import { childReviews, reviewGate, reviewModel } from "../pi-extension/subagents/review.ts";
import { registerName, SESSION_MODEL_HEAD, SESSION_MODEL_TAIL, sessionModel, type ClosedChild } from "../pi-extension/subagents/session.ts";
import { launchModelName, resolveLaunchModel } from "../pi-extension/subagents/launch.ts";
import { messageEvent } from "../pi-extension/subagents/events.ts";
import { timelineLines } from "../pi-extension/subagents/timeline.ts";

const panel: any = { flockOn: true, autoSpawn: false, reviewMode: "always" };
const MODEL = "github-copilot/gpt-6.2-sol";

/** A live child of `agent` named `name`; `review`: the gate's ref. */
const running = (name: string, agent: string, review?: any, startTime = Date.now() - 41_000): any => ({
  id: name, name, agent, task: "", surface: `%${name}`, startTime, interactive: false, persistent: agent !== "reviewer",
  sessionFile: join(fixture.root, `${name}.jsonl`), registryDir: registryDir(), cwd: fixture.root, ...(review ? { review } : {}), statusState: createStatusState({ startTimeMs: startTime }),
});
/** A closed child as closedChildren builds it; without `review` its loadout predates RN-1. */
const closed = (name: string, agent = "repo"): ClosedChild => ({ name, sessionFile: join(fixture.root, `${name}.jsonl`), registryDir: registryDir(), agent, autoExit: agent === "reviewer" });
/** A reviewer session file that ran `model` (provider/id) at `thinking`. */
const session = (file: string, provider: string, id: string, thinking?: string) => writeFileSync(file, [
  { type: "session", id: "s", timestamp: "" },
  { type: "model_change", id: "a", provider, modelId: id },
  ...(thinking ? [{ type: "thinking_level_change", id: "b", thinkingLevel: thinking }] : []),
  { type: "message", id: "c", message: { role: "assistant", provider, model: id, content: [{ type: "text", text: "Merge verdict: OK" }] } },
].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

/** The gate started rv-1 for `api`'s done report; `rv` is its reviewer, not yet in runningSubagents. */
async function reviewing() {
  const pi = lead();
  const { cwd, base, sha } = repo();
  const api = child("api", cwd, base);
  reviewGate.mode = "always";
  queueReport(api.sessionFile, report(sha));
  deliverPendingReport(api);
  await until(() => pi.contents().length === 1, "the report");
  const rv = running("review-api", "reviewer", pi.launches[0].review);
  return { ...pi, api, rv, sha, phases: new Map([[api.surface, "done"], [rv.surface, "working"]]) };
}

const names = (view: ReturnType<typeof dashboardView>) => view.children.map((item) => item.name);
/** The background reads (setImmediate) are done. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("RN-1 nesting", () => {
  it("a live reviewer of a live subject: nested in the panel, listed under the subject in the dashboard, no number", async () => {
    const t = await reviewing();
    const { rows, nested } = orderedChildRows([t.api, t.rv], t.phases, Date.now());
    assert.deepEqual(rows.map((row) => [row.agent.name, row.key]), [["api", 1]]);
    assert.deepEqual(nested.get("api")!.map((row) => row.agent.name), ["review-api"]);
    const lines = renderFlockPanelLines([t.api, t.rv], 120, t.phases, panel).map(strip);
    const row = lines.findIndex((line) => line.includes(" api "));
    assert.match(lines[row + 1], /^│   ↳ \S rv-1 reviewing 41s · gpt-6\.2-sol +│$/);
    assert.deepEqual(names(dashboardView([t.api, t.rv], panel, t.phases)), ["api"]);
  });

  it("a live reviewer of a closed subject: one labelled panel row without a number; nested under the closed row in the dashboard", async () => {
    const t = await reviewing();
    const web = running("web", "repo");
    const phases = new Map([...t.phases, [web.surface, "working"]]);
    const { rows } = orderedChildRows([t.rv, web], phases, Date.now());
    assert.deepEqual(rows.map((row) => [row.agent.name, row.key]).sort(), [["review-api", undefined], ["web", 1]], "the reviewer takes no Alt+N number");
    const panelText = strip(renderFlockPanelLines([t.rv, web], 120, phases, panel).join("\n"));
    assert.match(panelText, /│ \S rv-1 of api reviewing 41s · gpt-6\.2-sol +│/);
    assert.ok(!panelText.includes("review-api"), panelText);
    const view = dashboardView([t.rv, web], panel, phases, [closed("api")]);
    assert.deepEqual(names(view), ["web", "api"], "no top-level reviewer row");
    const api = view.children[1];
    assert.equal(api.closed, true);
    assert.equal(api.status, "closed");
    assert.equal(strip(api.reviewChip!), "◉ reviewing rv-1", "its details header carries the chip");
    assert.equal(api.reviews![0].running, "review-api");
    assert.match(strip(api.reviews![0].line), /^rv-1 r1 @\w{7} ◉ reviewing · gpt-6\.2-sol · \d+s$/);
    assert.equal(view.children[0].key, 1);
  });

  it("a closed gate reviewer with a record is no row, with its subject live or closed; its verdict stays in the subject's timeline", async () => {
    const t = await reviewing();
    completionMessage(t.rv, { name: t.rv.name, task: "", summary: "## Review\nAll good.\n- Merge verdict: OK", exitCode: 0, elapsed: 1 });
    // A reviewer whose name doesn't follow the pattern: the record alone identifies it.
    const odd = { ...closed("checker", "reviewer") };
    const records = childReviews(registryDir(), "api");
    records[0].reviewer = "checker";
    assert.deepEqual(names(dashboardView([t.api], panel, t.phases, [odd])), ["api"]);
    const view = dashboardView([], panel, t.phases, [closed("api"), odd]);
    assert.deepEqual(names(view), ["api"]);
    const lines = timelineLines(view.timeline!("api")!, 120).lines.map(strip);
    assert.ok(lines.some((line) => / rv-1 round 1 ✓ OK · P0 0 · P1 0 · checker · github-copilot\/gpt-6\.2-sol · /.test(line)), lines.join("\n"));
    assert.ok(lines.includes("    All good."), "the full verdict");
  });

  it("a legacy closed `review-api` / `review-api-2` with the reviewer profile and no record is no row; an unknown subject's stays", () => {
    lead();
    const view = dashboardView([], panel, new Map(), [closed("api"), closed("review-api", "reviewer"), closed("review-api-2", "reviewer"), closed("review-zed", "reviewer")]);
    assert.deepEqual(names(view), ["api", "review-zed"]);
    // Live subject too.
    const api = running("api", "repo");
    assert.deepEqual(names(dashboardView([api], panel, new Map(), [closed("review-api", "reviewer")])), ["api"]);
    // A repo child that happens to be named review-api is not a reviewer.
    assert.deepEqual(names(dashboardView([api], panel, new Map(), [closed("review-api", "repo")])), ["api", "review-api"]);
  });

  it("rv-22 #1: a raw reviewer launched since RN-1 (loadout `review: null`) stays a row after it exits, whatever its name", () => {
    lead();
    const raw = { ...closed("review-api", "reviewer"), review: null };
    assert.deepEqual(names(dashboardView([running("api", "repo")], panel, new Map(), [raw])), ["api", "review-api"]);
    assert.deepEqual(names(dashboardView([], panel, new Map(), [closed("api"), { ...raw, name: "review-api-2" }])), ["api", "review-api-2"]);
    // The gate's own, stamped with its review, is no row even without a record.
    const gate = { ...closed("review-api", "reviewer"), review: { id: "rv-7", child: "api" } };
    assert.deepEqual(names(dashboardView([], panel, new Map(), [closed("api"), gate])), ["api"]);
  });

  it("rv-22 #2: a finished gate reviewer reopened with subagent_message is a child of its own: numbered, focusable, not nested", async () => {
    const t = await reviewing();
    completionMessage(t.rv, { name: t.rv.name, task: "", summary: "Merge verdict: OK", exitCode: 0, elapsed: 1 });
    // The reopened pane: same name, no review ref (resume doesn't carry it), its record done.
    const reopened = running("review-api", "reviewer");
    const phases = new Map([[t.api.surface, "working"], [reopened.surface, "working"]]);
    const { rows, nested } = orderedChildRows([t.api, reopened], phases, Date.now());
    assert.deepEqual(rows.map((row) => [row.agent.name, row.key]), [["api", 1], ["review-api", 2]]);
    assert.equal(nested.size, 0);
    const view = dashboardView([t.api, reopened], panel, phases);
    assert.deepEqual(names(view), ["api", "review-api"]);
    assert.equal(strip(view.children[1].identity).includes("rv-1"), false, "not labelled as a review");
    // While a review it runs is still active, the same record does nest it.
    childReviews(registryDir(), "api")[0].state = "running";
    assert.deepEqual(orderedChildRows([t.api, reopened], phases, Date.now()).rows.map((row) => row.agent.name), ["api"]);
  });

  it("a raw reviewer the lead spawned (no ref, no record, no name match) is a normal numbered child", () => {
    lead();
    const api = running("api", "repo");
    const raw = running("checker", "reviewer");
    const phases = new Map([[api.surface, "working"], [raw.surface, "working"]]);
    const { rows, nested } = orderedChildRows([api, raw], phases, Date.now());
    assert.deepEqual(rows.map((row) => row.key).sort(), [1, 2]);
    assert.equal(nested.size, 0);
    assert.deepEqual(names(dashboardView([api, raw], panel, phases)).sort(), ["api", "checker"]);
  });

  it("an unknown subject: top-level, labelled `rv-N of <subject>`, no number; live or closed", async () => {
    const t = await reviewing();
    const view = dashboardView([t.rv], panel, t.phases, []);
    assert.deepEqual(names(view), ["review-api"]);
    assert.equal(strip(view.children[0].identity), "rv-1 of api");
    assert.equal(view.children[0].key, undefined);
    // Closed, with its record: labelled the same.
    childReviews(registryDir(), "api")[0].reviewer = "review-api";
    const gone = dashboardView([], panel, t.phases, [closed("review-api", "reviewer")]);
    assert.deepEqual(gone.children.map((item) => strip(item.identity)), ["rv-1 of api"]);
  });

  it("Alt+N skips a reviewer row: the keys focus the numbered children, not the row in that position", async () => {
    const t = await reviewing();
    t.rv = running("review-old", "reviewer", { id: "rv-9", child: "old", sha: t.sha });
    const web = running("web", "repo");
    const api = running("api", "repo");
    for (const item of [t.rv, api, web]) runningSubagents.set(item.name, item);
    for (const item of [t.rv, api, web]) (await import("../pi-extension/subagents/state.ts")).live.childPhases.set(item.surface, "working");
    const { rows } = orderedChildRows([t.rv, api, web], new Map([[t.rv.surface, "working"], [api.surface, "working"], [web.surface, "working"]]), Date.now());
    assert.deepEqual(rows.map((row) => `${row.key} ${row.agent.name}`), ["undefined review-old", "1 api", "2 web"]);
    const ctx = { hasUI: true, ui: { notify() {} } };
    fixture.tmux.restore();
    fixture.tmux = fakeTmux({ pane: null });
    const before = fixture.tmux.calls().length;
    await t.registeredShortcuts.get("alt+1").handler(ctx);
    await t.registeredShortcuts.get("alt+2").handler(ctx);
    await t.registeredShortcuts.get("alt+3").handler(ctx);
    assert.deepEqual(fixture.tmux.calls().slice(before).filter((line) => line.startsWith("select-pane")), ["select-pane -t %api", "select-pane -t %web"]);
  });

  it("a live reviewer from before its ref was kept is found by its record", async () => {
    const t = await reviewing();
    const legacy = { ...t.rv };
    delete legacy.review;
    childReviews(registryDir(), "api")[0].reviewer = legacy.name;
    const { rows, nested } = orderedChildRows([t.api, legacy], t.phases, Date.now());
    assert.deepEqual(rows.map((row) => row.agent.name), ["api"]);
    assert.equal(nested.get("api")!.length, 1);
  });
});

describe("RN-1 model", () => {
  it("launchModelName: the resolved model with thinking, the fallback default when the pin is unavailable, the default without a pin", () => {
    const ctx: any = { model: { provider: "anthropic", id: "claude-5", reasoning: true }, modelRegistry: { find: () => undefined, hasConfiguredAuth: () => false, getError: () => undefined } };
    const fallback = resolveLaunchModel(ctx, { model: "openai-codex/gpt-6.2-sol", thinking: "high", explicit: false }) as any;
    assert.equal(launchModelName(fallback, ctx.model), "anthropic/claude-5:high");
    assert.equal(launchModelName({ model: "openai-codex/gpt-6.2-sol", thinking: null }, ctx.model), "openai-codex/gpt-6.2-sol");
    assert.equal(launchModelName({ model: null, thinking: null }, ctx.model), "anthropic/claude-5");
  });

  it("recorded at launch; confirmed from the reviewer's session at finish, corrected when it ran another model", async () => {
    const t = await reviewing();
    assert.equal(childReviews(registryDir(), "api")[0].model, MODEL, "the launch's model");
    // Same provider/model and no thinking entry: the launch's stays.
    session(t.rv.sessionFile, "github-copilot", "gpt-6.2-sol");
    const same = completionMessage(t.rv, { name: t.rv.name, task: "", summary: "Merge verdict: OK", exitCode: 0, elapsed: 1 });
    assert.match(same.message.content as string, new RegExp(`^Review rv-1 of api wo-1 @${t.sha.slice(0, 7)}: OK · 0 P0 · 0 P1 · by github-copilot/gpt-6\\.2-sol\n`));
    // Another model ran (Pi swapped it): the record and tag say so.
    session(t.rv.sessionFile, "anthropic", "claude-5", "medium");
    const swapped = completionMessage(t.rv, { name: t.rv.name, task: "", summary: "Merge verdict: OK", exitCode: 0, elapsed: 1 });
    assert.equal(childReviews(registryDir(), "api")[0].model, "anthropic/claude-5:medium");
    assert.match((swapped.message.content as string).split("\n")[0], / · by anthropic\/claude-5:medium$/);
    assert.equal((swapped.message.details as any).review.model, "anthropic/claude-5:medium");
  });

  it("rv-22 #3: sessionModel reads only the session's start and end: a long session's middle is never read", () => {
    const file = join(fixture.root, "long.jsonl");
    const filler = (n: number) => Array.from({ length: n }, (_, i) => JSON.stringify({ type: "custom", id: `f${i}`, data: "x".repeat(10_000) }));
    const line = (entry: object) => JSON.stringify(entry);
    writeFileSync(file, [
      line({ type: "session", id: "s" }),
      line({ type: "model_change", id: "a", provider: "openai", modelId: "o5" }),
      line({ type: "thinking_level_change", id: "b", thinkingLevel: "high" }),
      ...filler(100),
      line({ type: "model_change", id: "m", provider: "middle", modelId: "only-in-the-middle" }),
      ...filler(100),
    ].join("\n") + "\n");
    assert.ok(statSync(file).size > SESSION_MODEL_HEAD + SESSION_MODEL_TAIL + 500_000);
    assert.deepEqual(sessionModel(file), { model: "openai/o5", thinking: "high" }, "the start's model: the middle is past the read");
    // The end wins over the start.
    appendFileSync(file, line({ type: "message", id: "z", message: { role: "assistant", provider: "anthropic", model: "claude-5", content: [] } }) + "\n");
    assert.deepEqual(sessionModel(file), { model: "anthropic/claude-5", thinking: "high" });
  });

  it("rv-22 #4: a session that ran with thinking off clears the launch's suffix at finish", async () => {
    const t = await reviewing();
    childReviews(registryDir(), "api")[0].model = `${MODEL}:high`;
    session(t.rv.sessionFile, "github-copilot", "gpt-6.2-sol", "off");
    assert.deepEqual(sessionModel(t.rv.sessionFile), { model: MODEL, thinking: "off" }, "off is a level, not a missing one");
    const final = completionMessage(t.rv, { name: t.rv.name, task: "", summary: "Merge verdict: OK", exitCode: 0, elapsed: 1 });
    assert.equal(childReviews(registryDir(), "api")[0].model, MODEL);
    assert.match((final.message.content as string).split("\n")[0], / · by github-copilot\/gpt-6\.2-sol$/);
  });

  it("legacy records: the model from the reviewer's session file via the registry, else `model not recorded`", async () => {
    const t = await reviewing();
    const record = childReviews(registryDir(), "api")[0];
    delete record.model;
    const file = join(fixture.root, "legacy-review.jsonl");
    registerName(registryDir(), "review-api", { sessionFile: file, sessionId: null });
    session(file, "openai", "o5", "high");
    // rv-22 #3: never read on the render path: the first frame says `model not recorded`, the read follows in the background.
    assert.match(strip(dashboardView([t.api], panel, t.phases).children[0].reviews![0].line), / · model not recorded · /);
    await tick();
    assert.equal(reviewModel(registryDir(), record), "openai/o5:high");
    const view = dashboardView([t.api], panel, t.phases);
    assert.match(strip(view.children[0].reviews![0].line), / · o5:high · /);
    assert.equal(view.children[0].reviews![0].model, "openai/o5:high", "the timeline's cache key changes with it");
    const other = { ...record, id: "rv-9", reviewer: "review-gone" };
    reviewModel(registryDir(), other);
    await tick();
    assert.equal(reviewModel(registryDir(), other), undefined);
    record.reviewer = "review-gone";
    record.id = "rv-8";
    dashboardView([t.api], panel, t.phases);
    await tick();
    assert.match(strip(dashboardView([t.api], panel, t.phases).children[0].reviews![0].line), / · model not recorded · /);
  });

  it("shows in the verdict tag, the renderer chip, its compact line and the Feed, the reviews list, the timeline and the nested line", async () => {
    const t = await reviewing();
    const final = completionMessage(t.rv, { name: t.rv.name, task: "", summary: "- Finding: P1, missing test\n- Merge verdict: BLOCK", exitCode: 0, elapsed: 60 });
    assert.match((final.message.content as string).split("\n")[0], /: BLOCK · 0 P0 · 1 P1 · by github-copilot\/gpt-6\.2-sol$/);
    const theme = { fg: (_c: string, text: string) => text, bg: (_c: string, text: string) => text, bold: (text: string) => text };
    const render = (expanded: boolean) => t.registeredMessageRenderers.find((item: any) => item.name === "subagent_review").renderer(final.message, { expanded }, theme).render(120).map(strip).join("\n");
    assert.ok(render(true).includes("✗ BLOCK 1·P1 · gpt-6.2-sol"), render(true));
    const event = messageEvent(final.message as any)!;
    assert.match(event.text, /^api ◆ review rv-1 on order 1 @\w{7}: BLOCK · 0 P0 · 1 P1 · by gpt-6\.2-sol$/);
    runningSubagents.set("api", t.api);
    const view = dashboardView([t.api], panel, t.phases);
    assert.match(strip(view.children[0].reviews![0].line), /^rv-1 r1 @\w{7} ✗ BLOCK 1·P1 · gpt-6\.2-sol · \d+s$/);
    const lines = timelineLines(view.timeline!("api")!, 140).lines.map(strip);
    assert.ok(lines.some((line) => / rv-1 round 1 ✗ BLOCK 1·P1 · P0 0 · P1 1 · review-api · github-copilot\/gpt-6\.2-sol · /.test(line)), lines.join("\n"));
    runningSubagents.clear();
  });
});
