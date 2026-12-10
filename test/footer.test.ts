// footer.ts: flock replaces Pi's footer and shows branch, model, cost and context % on its own frame edges.
import { createMockExtensionApi, loadChildExtension, restoreEnvVar } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { footerBits, registerFooter, sessionCost } from "../pi-extension/subagents/footer.ts";
import { renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { registerProgress } from "../pi-extension/subagents/progress.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { PALETTE } from "../pi-extension/subagents/palette.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const usage = (total: number) => ({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total } });

/** A session ctx as Pi hands it to extensions; `leaf` moves on every append, as in Pi. */
function fakeCtx(opts: { cost?: number; percent?: number | null; reasoning?: boolean; leaf?: string } = {}) {
  const footers: any[] = [];
  const ctx: any = {
    hasUI: true,
    model: { provider: "anthropic", id: "claude-opus-5.5", reasoning: opts.reasoning ?? true },
    thinkingLevel: "medium",
    sessionManager: {
      getSessionId: () => "s1",
      getLeafId: () => opts.leaf ?? "e3",
      getBranch: () => [],
      getEntries: () => [
        { type: "message", message: { role: "assistant", usage: usage(opts.cost ?? 39) } },
        { type: "usage", kind: "subagent", usage: usage(0.5) },
        { type: "message", message: { role: "toolResult", usage: usage(0.126) } },
      ],
    },
    getContextUsage: () => ({ tokens: opts.percent == null ? null : opts.percent * 10_000, contextWindow: 1_000_000, percent: opts.percent ?? null }),
    ui: { setWidget() {}, setStatus() {}, notify() {}, setFooter: (factory: any) => footers.push(factory) },
  };
  return { ctx, footers };
}

/** Installs the empty footer the way Pi calls its factory, with a footerData that reports `branch`. */
function installFooter(ctx: any, footers: any[], branch: string | null) {
  const { api, fire } = createMockExtensionApi();
  registerFooter(api);
  fire("session_start", {}, ctx);
  let renders = 0;
  let onBranch = () => {};
  const component = footers.at(-1)({ requestRender: () => renders++ }, {}, { getGitBranch: () => branch, onBranchChange: (fn: () => void) => { onBranch = fn; return () => {}; } });
  return { component, fire, renders: () => renders, changeBranch: () => onBranch() };
}

describe("flock footer", () => {
  it("installs an empty footer when the frame shows, keeps Pi's without a UI, and repaints on branch, model and thinking changes", () => {
    const { ctx, footers } = fakeCtx({ percent: 40.7 });
    const { component, fire, renders, changeBranch } = installFooter(ctx, footers, "main");
    assert.deepEqual(component.render(120), [], "Pi's two footer lines are gone");
    changeBranch();
    fire("model_select", {}, ctx);
    fire("thinking_level_select", {}, ctx);
    assert.equal(renders(), 3);
    component.dispose();

    const headless = fakeCtx();
    headless.ctx.hasUI = false;
    const { api, fire: fireHeadless } = createMockExtensionApi();
    registerFooter(api);
    fireHeadless("session_start", {}, headless.ctx);
    assert.equal(headless.footers.length, 0, "no frame, no replacement");
  });

  it("bits: branch, model • thinking, cost with sub-agent usage, context % as Pi computes them; a retired ctx shows none", () => {
    const { ctx, footers } = fakeCtx({ percent: 40.7, leaf: "bits" });
    const { component } = installFooter(ctx, footers, "feature/x");
    assert.deepEqual(footerBits(ctx, { branch: true }).map(strip), ["⎇ feature/x", "claude-opus-5.5 • medium", "$39.63", "40.7%/1.0M"]);
    assert.deepEqual(footerBits(ctx).map(strip), ["claude-opus-5.5 • medium", "$39.63", "40.7%/1.0M"], "children leave the branch out");
    component.dispose();
    assert.deepEqual(footerBits(ctx, { branch: true }).map(strip)[0], "claude-opus-5.5 • medium", "no footer data, no branch");

    assert.equal(sessionCost([{ type: "compaction", usage: usage(1) }, { type: "branch_summary", usage: usage(2) }, { type: "message", message: { role: "user" } }]), 3);
    assert.deepEqual(footerBits(fakeCtx({ reasoning: false, percent: null, cost: 0, leaf: "plain" }).ctx).map(strip), ["claude-opus-5.5", "$0.63", "?%"]);
    assert.ok(footerBits(fakeCtx({ percent: 95, leaf: "hot" }).ctx).at(-1)!.startsWith(PALETTE.failed.ansi), "over 90% is red");
    const retired = { get sessionManager(): any { throw new Error("stale ctx"); } };
    assert.deepEqual(footerBits(retired as any), []);
  });

  it("lead panel: bits sit on the bottom edge's right and drop branch, model, cost, then context % as the edge narrows", () => {
    const bits = footerBits(fakeCtx({ percent: 40.7, leaf: "panel" }).ctx, { branch: false });
    const stats = ["\x1b[2m⎇ main\x1b[0m", ...bits];
    const agent: any = { id: "a", name: "api", surface: "%9", startTime: Date.now(), sessionFile: "api.jsonl", statusState: createStatusState({ startTimeMs: Date.now() }), agent: "repo" };
    const bottom = (width: number) => {
      const lines = renderFlockPanelLines([agent], width, new Map(), { flockOn: true, autoSpawn: false }, undefined, stats);
      assert.ok(lines.every((line) => visibleWidth(line) === width), `width ${width}`);
      return strip(lines.at(-1)!);
    };
    assert.match(bottom(120), /^╰ \/flock to open the dashboard ─+ ⎇ main · claude-opus-5\.5 • medium · \$39\.63 · 40\.7%\/1\.0M ╯$/);
    assert.match(bottom(85), /─ claude-opus-5\.5 • medium · \$39\.63 · 40\.7%\/1\.0M ╯$/, "branch goes first");
    assert.match(bottom(60), /─ \$39\.63 · 40\.7%\/1\.0M ╯$/, "then the model");
    assert.match(bottom(50), /─ 40\.7%\/1\.0M ╯$/, "then the cost");
    assert.match(bottom(30), /^╰ \/flock to open… 40\.7%\/1\.0M ╯$/, "context % stays longest, cutting the hint");
    assert.doesNotMatch(bottom(12), /%/, "too narrow for any bit");
    assert.doesNotMatch(bottom(120), /%.*%/, "no duplicate");
  });

  it("one-line panels: no children and flock off show the bits right-aligned on their line", () => {
    const stats = footerBits(fakeCtx({ percent: 40.7, leaf: "line" }).ctx);
    const line = (flockOn: boolean, width: number) => {
      const [only, ...rest] = renderFlockPanelLines([], width, new Map(), { flockOn, autoSpawn: false }, undefined, stats);
      assert.equal(rest.length, 0);
      assert.equal(visibleWidth(only), width);
      return strip(only);
    };
    assert.match(line(true, 131), /^🦆 ● flock · no children · ○ autospawn \| ○ autoclose \| review off · \/fl +claude-opus-5\.5 • medium · \$39\.63 · 40\.7%\/1\.0M$/);
    assert.match(line(false, 80), /^🦆 ○ flock · \/fl +claude-opus-5\.5 • medium · \$39\.63 · 40\.7%\/1\.0M$/);
    assert.match(line(false, 30), /^🦆 ○ flock · \/fl +40\.7%\/1\.0M$/);
    assert.match(line(false, 24), /^🦆 ○ flock ·… 40\.7%\/1\.0M$/);
    assert.match(line(true, 40), /^🦆 ● flock · no children · ○… 40\.7%\/1\.0M$/);
    assert.deepEqual(renderFlockPanelLines([], 40, new Map(), { flockOn: false, autoSpawn: false }).map(strip), ["🦆 ○ flock · /fl"], "no bits, no padding");
  });

  it("child card: bits on the bottom edge of the full and the compact card; the options hint beside a next step drops first", () => {
    const { ctx } = fakeCtx({ percent: 40.7, leaf: "card" });
    const theme = { fg: (_c: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => text };
    const tui = { terminal: { rows: 40 }, requestRender() {} };
    let widget: any;
    let next: any;
    const { api, fire } = createMockExtensionApi();
    registerProgress(api, () => ({ title: "WORKING", phase: "working", identity: "◆5 api", objective: "Ship", ...(next ? { next } : {}) }), { hint: "/flock → Tools list", stats: (c) => footerBits(c) });
    fire("session_start", {}, { ...ctx, ui: { setWidget: (_k: string, f: Function) => { widget = f(tui, theme); } } });
    const bottom = (width: number) => strip(widget.render(width).at(-1));
    assert.match(bottom(100), /^╰ \/flock → Tools list ─+ claude-opus-5\.5 • medium · \$39\.63 · 40\.7%\/1\.0M ╯$/);
    next = { full: "Reported · type here", short: "type to continue · /flock → lead" };
    fire("session_tree", {}, {});
    assert.match(bottom(120), /^╰ type to continue · \/flock → lead ─+ \/flock → Tools list · claude-opus-5\.5 • medium · \$39\.63 · 40\.7%\/1\.0M ╯$/);
    assert.match(bottom(100), /^╰ type to continue · \/flock → lead ─+ claude-opus-5\.5 • medium · \$39\.63 · 40\.7%\/1\.0M ╯$/);
    tui.terminal.rows = 12;
    assert.match(bottom(60), /^╰ type to continue · \/flock → lead ─+ \$39\.63 · 40\.7%\/1\.0M ╯$/, "compact card: model drops first");
    assert.equal(widget.render(60).length, 2);
    fire("session_shutdown", {}, {});
  });

  it("lead and child both replace Pi's footer when they start", async () => {
    const lead = fakeCtx();
    const { api, fire } = createMockExtensionApi();
    api.getActiveTools = () => [];
    (subagentsModule as any).default(api);
    const saved = process.env.PI_SUBAGENT_SESSION;
    delete process.env.PI_SUBAGENT_SESSION;
    try {
      fire("session_start", {}, lead.ctx);
    } finally {
      restoreEnvVar("PI_SUBAGENT_SESSION", saved);
    }
    assert.equal(lead.footers.length, 1);
    assert.deepEqual(lead.footers[0]({}, {}, { getGitBranch: () => null, onBranchChange: () => () => {} }).render(80), []);

    const child = await loadChildExtension();
    const childCtx = fakeCtx();
    child.closeAfterTest(() => child.fire("session_shutdown", {}, {}));
    child.fire("session_start", {}, childCtx.ctx);
    assert.equal(childCtx.footers.length, 1);
    assert.deepEqual(childCtx.footers[0]({}, {}, { getGitBranch: () => "main", onBranchChange: () => () => {} }).render(80), []);
  });
});
