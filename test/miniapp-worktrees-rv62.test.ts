// rv-62 (MA-16 review): no LLM in the deletion path. A prune is Pi's own: the operator's confirmed keys (bound to the
// session, real path and branch), each checked again against a fresh, complete scan and removed with flock's checked
// prune (the TUI's), else skipped with why; a failed scan prunes nothing; the app follows the receipt, never the list's
// absence; the scan never blocks Pi's event loop.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { describe, it } from "node:test";
import type { Snapshot } from "../miniapp/shared/snapshot.ts";
import { flockWorktrees, flockWorktreesAsync, type FlockWorktree } from "../pi-extension/subagents/worktree.ts";
import { NOT_LISTED, pruneConfirmed, worktreeKey, worktreeRows } from "../pi-extension/subagents/miniapp-worktrees.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { PruneTracks } from "../miniapp/web/model.ts";
import { snapshot as fixtureSnapshot } from "./miniapp-fixtures.ts";
import { branchExists, git, worktreeRepo } from "./worktree-fixtures.ts";

describe("rv-62: no lead, no raw git: Pi prunes the confirmed worktrees with flock's checked prune", () => {
  const { at, worktree } = worktreeRepo();

  it("nothing goes to the lead; nothing offers raw git", () => {
    const source = readFileSync(new URL("../pi-extension/subagents/miniapp-worktrees.ts", import.meta.url), "utf8");
    assert.ok(!/git worktree remove/.test(source) && !/git branch -d/.test(source), "no raw git in any message");
    assert.ok(!/sendUserMessage|pruneMessage/.test(readFileSync(new URL("../pi-extension/subagents/index.ts", import.meta.url), "utf8").match(/prune: async \(keys, actionId\) => \{[\s\S]*?\n {4}\},/)?.[0] ?? "x"));
  });

  async function lead(scan: () => Promise<FlockWorktree[]>) {
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (tools: string[]) => { active = tools; };
    pi.api.appendEntry = () => {};
    const toLead: string[] = [];
    pi.api.sendUserMessage = (text: string) => void toLead.push(text);
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    const ctx: any = { ...pi.lead.ctx, sessionManager: { ...pi.lead.ctx.sessionManager, getSessionId: () => "s-1" }, hasUI: true, ui: { ...pi.lead.ctx.ui, notify() {}, confirm: async () => true, setWidget() {}, setStatus() {} } };
    index.__test__.setWorktrees(scan);
    const remote = index.__test__.telegramRemote()!(ctx);
    const snap = () => index.__test__.miniAppSnapshot()!(ctx);
    return { pi, index, ctx, remote, toLead, snap, done: () => (index.__test__.setWorktrees(undefined), pi.fire("session_shutdown", { reason: "reload" })) };
  }
  const keyOf = (wt: { path: string; branch: string }) => worktreeKey(wt.path, wt.branch, "s-1");

  it("exactly the confirmed keys, re-checked at execution: a child resumed in one, another got dirty: skipped with why; the rest removed (worktree and branch)", async () => {
    const a = worktree("ra", true);
    const b = worktree("rb", true);
    const c = worktree("rc", true);
    const d = worktree("rd", true);
    const s = await lead(() => flockWorktreesAsync([at.repo], [...[...runningSubagents.values()].map((child: any) => child.cwd)]));
    // Confirmed while all four were prunable; then a child resumes in b and c gets a stray file; d isn't asked.
    (runningSubagents as Map<string, any>).set("resumed", { id: "resumed", name: "resumed", cwd: b.path, startTime: Date.now(), statusState: createStatusState({ startTimeMs: Date.now() }) });
    writeFileSync(join(c.path, "stray.txt"), "x");
    try {
      const result = await s.remote.prune!([keyOf(a), keyOf(b), keyOf(c)], "act-1");
      assert.ok(!result.error, result.error);
      assert.deepEqual(result.receipt!.removed.map((item) => item.name), [`…/${a.path.split("/").at(-1)}`]);
      assert.deepEqual(result.receipt!.skipped.map((item) => item.reason), ["a child is running in it", "not clean: uncommitted changes"]);
      assert.equal(existsSync(a.path), false);
      assert.equal(branchExists(at.repo, a.branch), false, "its branch went with it");
      assert.ok(existsSync(b.path) && existsSync(c.path) && existsSync(d.path), "the skipped and the unasked stay");
      assert.deepEqual(s.toLead, [], "no message to the lead");
      const receipt = s.snap().prunes!.at(-1)!;
      assert.equal(receipt.id, "act-1");
      assert.equal(receipt.removed.length, 1);
    } finally {
      runningSubagents.delete("resumed");
      s.done();
    }
  });

  it("a key is bound to the branch: the same path on a replaced branch doesn't match an old key", async () => {
    const e = worktree("re", true);
    const oldKey = keyOf(e);
    // The worktree's branch is replaced (same path, another flock branch).
    git(e.path, "checkout", "-q", "-b", "pi-intent/replacement");
    git(at.repo, "merge", "-q", "--ff-only", "pi-intent/replacement");
    const list = flockWorktrees([at.repo]);
    const now = list.find((wt) => wt.path === e.path)!;
    assert.notEqual(keyOf(now), oldKey);
    let pruned = 0;
    const result = await pruneConfirmed([oldKey], async () => list, "s-1", () => (pruned++, undefined));
    assert.deepEqual(result, { receipt: { removed: [], skipped: [{ key: oldKey, name: "", reason: NOT_LISTED }] } });
    assert.equal(pruned, 0);
  });

  it("a fresh check that fails (a repo git can't read, a pane check): rejected, nothing removed; the cache never authorizes", async () => {
    const f = worktree("rf", true);
    let pruned = 0;
    const failed = await pruneConfirmed([keyOf(f)], async () => { throw new Error("tmux: no server"); }, "s-1", () => (pruned++, undefined));
    assert.deepEqual(failed, { error: "couldn't check the worktrees now (tmux: no server): nothing pruned" });
    assert.equal(pruned, 0);
    // Strict: an existing dir git can't read fails the scan (a gone one is skipped).
    writeFileSync(join(at.dir, "not-a-repo.txt"), "x");
    await assert.rejects(flockWorktreesAsync([at.repo, at.dir], [], { strict: true }));
    assert.ok((await flockWorktreesAsync([at.repo, join(at.dir, "gone")], [], { strict: true })).length > 0);
    // Through Pi: a cached prunable list, then a failing scan: rejected, the worktree stays.
    let fail = false;
    const s = await lead(async () => {
      if (fail) throw new Error("git: cannot read");
      return flockWorktrees([at.repo]);
    });
    try {
      s.snap();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(s.snap().worktrees!.some((row) => row.key === keyOf(f) && row.prunable), "cached as prunable");
      fail = true;
      const result = await s.remote.prune!([keyOf(f)], "act-2");
      assert.match(result.error!, /couldn't check the worktrees now \(git: cannot read\): nothing pruned/);
      assert.equal(existsSync(f.path), true);
    } finally {
      s.done();
    }
  });

  it("the async scan doesn't block the event loop (the sync one does)", async () => {
    for (let i = 0; i < 8; i++) worktree(`perf${i}`, i % 2 === 0);
    const started = performance.now();
    flockWorktrees([at.repo]);
    const blocking = performance.now() - started;
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    const list = await flockWorktreesAsync([at.repo]);
    delay.disable();
    const worst = delay.max / 1e6;
    assert.ok(list.length >= 8);
    assert.ok(worst < Math.max(60, blocking / 3), `async worst event-loop delay ${worst.toFixed(1)} ms vs the sync scan's ${blocking.toFixed(1)} ms`);
    if (process.env.SHOW_TIMES) console.log(`sync scan ${blocking.toFixed(1)} ms; async worst delay ${worst.toFixed(1)} ms`);
  });
});

describe("rv-62: the follow-up is the receipt", () => {
  const snap = (over: Partial<Snapshot>) => ({ ...fixtureSnapshot("s1"), ...over }) as Snapshot;

  it("absent from the list (the cap, an empty list, an unreadable repo) is never 'pruned ✓'", () => {
    const tracks = new PruneTracks();
    tracks.add("s1", { key: "k", keys: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"], at: 1 });
    tracks.result("k", "act-1");
    assert.equal(tracks.rows("s1", snap({ worktrees: [] }), 2)[0].follow, undefined, "empty list: nothing claimed");
    assert.equal(tracks.rows("s1", snap({ worktrees: [], prunes: [{ id: "other", at: 1, removed: [{ key: "aaaaaaaaaaaa", name: "…/a" }], skipped: [] }] }), 2)[0].follow, undefined, "another action's receipt");
  });

  it("all removed: pruned ✓; some: which stayed and why; none: nothing pruned", () => {
    const tracks = new PruneTracks();
    tracks.add("s1", { key: "k", keys: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"], at: 1 });
    tracks.result("k", "act-1");
    const receipt = (removed: number) => snap({ prunes: [{ id: "act-1", at: 2, removed: [{ key: "aaaaaaaaaaaa", name: "…/a" }, { key: "bbbbbbbbbbbb", name: "…/b" }].slice(0, removed), skipped: [{ key: "aaaaaaaaaaaa", name: "…/a", reason: "not clean: uncommitted changes" }, { key: "bbbbbbbbbbbb", name: "…/b", reason: "a child is running in it" }].slice(removed) }] });
    assert.deepEqual(tracks.rows("s1", receipt(2), 3)[0], { key: "k", keys: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"], follow: "pruned ✓ …/a, …/b", tone: "ok" });
    assert.equal(tracks.rows("s1", receipt(1), 3)[0].follow, "pruned 1 of 2 · skipped …/b: a child is running in it");
    assert.equal(tracks.rows("s1", receipt(0), 3)[0].follow, "nothing pruned · …/a: not clean: uncommitted changes; …/b: a child is running in it");
  });

  it("the app sends the confirmed keys, single or batch", () => {
    const app = readFileSync(new URL("../miniapp/web/app.ts", import.meta.url), "utf8");
    assert.match(app, /\{ kind: "prune-request", keys: rows\.map\(\(row\) => row\.key\) \}/);
    assert.ok(!/Ask the lead to prune/.test(app));
  });

  it("rows carry no absolute path and keys bind the branch", () => {
    const rows = worktreeRows([{ path: "/home/me/r/.worktrees/a", branch: "pi-intent/a", root: "/home/me/r", target: "main", merged: true, dirty: undefined, live: false }], "s-1", []);
    assert.ok(!JSON.stringify(rows).includes("/home/me"));
    assert.notEqual(worktreeKey("/home/me/r/.worktrees/a", "pi-intent/a", "s-1"), worktreeKey("/home/me/r/.worktrees/a", "pi-intent/b", "s-1"));
  });
});
