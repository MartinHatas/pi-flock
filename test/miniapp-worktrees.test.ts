// MA-16: worktrees and branches. The snapshot's `worktrees` (the TUI tab's source and prunable rule, basenames only,
// session-scoped keys), computed off the push path and cached (a warm tick runs no git); `prune-request` asks the lead
// to prune them (a quoted list, operator provenance; risky: the MA-6 guard), audited; the app's screen and its
// follow-up ("pruned ✓" once they're gone).
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { actionOf, actionProblem, type QueuedAction, type Snapshot } from "../miniapp/shared/snapshot.ts";
import { flockWorktrees, keepReason, type FlockWorktree } from "../pi-extension/subagents/worktree.ts";
import { worktreeKey, WorktreeCache, worktreeRows, WORKTREES_MAX } from "../pi-extension/subagents/miniapp-worktrees.ts";
import { runAction, type ActionHost } from "../pi-extension/telegram/miniapp-actions.ts";
import type { RemoteActions } from "../pi-extension/telegram/consumer.ts";
import type { AuditInput } from "../pi-extension/telegram/remote-audit.ts";
import { guardKind, HOLD_KINDS, RISKY } from "../miniapp/web/guard.ts";
import { PruneTracks, pruneConfirmText, worktreesView } from "../miniapp/web/model.ts";
import { snapshot as fixtureSnapshot } from "./miniapp-fixtures.ts";
import { worktreeRepo, git } from "./worktree-fixtures.ts";

const ID = "abcdefgh-1";
const USER = 42;
const action = (body: Record<string, unknown>): QueuedAction => ({ id: "00000000-0000-4000-8000-000000000001", userId: USER, queuedAt: 0, ...body } as QueuedAction);

describe("MA-16: the snapshot's worktrees, the TUI tab's rule", () => {
  const { at, worktree } = worktreeRepo();

  it("merged and clean: prunable; unmerged, dirty, ignored node_modules: kept, with the TUI's reason; basenames only", () => {
    const merged = worktree("merged", true);
    const unmerged = worktree("unmerged", false);
    const dirty = worktree("dirty", true);
    writeFileSync(join(dirty.path, "scratch.txt"), "not committed");
    const ignored = worktree("ignored", true);
    writeFileSync(join(ignored.path, ".gitignore"), "node_modules\n");
    git(ignored.path, "add", ".gitignore");
    git(ignored.path, "commit", "-qm", "ignore");
    git(at.repo, "merge", "-q", "--ff-only", ignored.branch);
    mkdirSync(join(ignored.path, "node_modules"));
    writeFileSync(join(ignored.path, "node_modules", "x.js"), "x");
    const list = flockWorktrees([at.repo]);
    const rows = worktreeRows(list, "s-1", [{ name: "api", cwd: join(merged.path, "sub") }]);
    const abs = Object.fromEntries(list.map((wt) => [wt.branch, wt.path]));
    const by = Object.fromEntries(rows.map((row) => [row.branch, row]));
    assert.deepEqual([by[merged.branch].merged, by[merged.branch].clean, by[merged.branch].prunable, by[merged.branch].reason], [true, true, true, undefined]);
    assert.equal(by[merged.branch].child, "api", "the owning child");
    assert.deepEqual([by[unmerged.branch].prunable, by[unmerged.branch].merged, by[unmerged.branch].reason], [false, false, "not merged into main"]);
    assert.deepEqual([by[dirty.branch].prunable, by[dirty.branch].clean, by[dirty.branch].reason], [false, false, "not clean: uncommitted changes"]);
    assert.deepEqual([by[ignored.branch].prunable, by[ignored.branch].reason], [false, "not clean: node_modules is not a symlink"]);
    // Exactly the TUI's rule.
    for (const wt of list) assert.equal(by[wt.branch].reason, keepReason(wt));
    for (const row of rows) {
      assert.equal(row.repo, "repo");
      assert.match(row.path, /^…\/[^/]+$/, "a basename, never the path");
      assert.ok(!JSON.stringify(row).includes(at.dir), "no absolute path in what the app gets");
      assert.equal(row.key, worktreeKey(abs[row.branch], row.branch, "s-1"));
      assert.match(row.key, /^[0-9a-f]{12}$/);
    }
    assert.notEqual(worktreeKey(merged.path, merged.branch, "s-1"), worktreeKey(merged.path, merged.branch, "s-2"), "keys are the session's");
  });

  it("at most 50", () => {
    const many: FlockWorktree[] = Array.from({ length: 70 }, (_, i) => ({ path: `/r/.worktrees/w${i}`, branch: `pi-intent/w${i}`, root: "/r", target: "main", merged: true, dirty: undefined, live: false }));
    assert.equal(worktreeRows(many, "s", []).length, WORKTREES_MAX);
  });
});

describe("MA-16: cached off the push path", () => {
  it("a warm look runs no git; stale: one refresh in the background, then changed; invalidated: again", async () => {
    let runs = 0;
    let now = 0;
    let changed = 0;
    const cache = new WorktreeCache({ compute: async () => (runs++, [{ path: "/r/.worktrees/a", branch: "pi-intent/a", root: "/r", target: "main", merged: true, dirty: undefined, live: false }]), ttlMs: 30_000, now: () => now, changed: () => void changed++ });
    assert.deepEqual(cache.list(), [], "nothing yet: no git on this path");
    assert.equal(runs, 0);
    await cache.idle();
    assert.equal(runs, 1);
    assert.equal(changed, 1);
    assert.equal(cache.list().length, 1);
    for (let i = 0; i < 100; i++) cache.list();
    await cache.idle();
    assert.equal(runs, 1, "warm: no git");
    now += 31_000;
    assert.equal(cache.list().length, 1, "stale: the last list meanwhile");
    await cache.idle();
    assert.equal(runs, 2);
    cache.invalidate();
    cache.list();
    await cache.idle();
    assert.equal(runs, 3);
    assert.equal((await cache.fresh()).length, 1);
    assert.equal(runs, 4, "fresh(): a prune checks against a scan now");
  });
});

describe("MA-16: prune-request (rv-62: Pi's own, exact keys)", () => {
  it("relay: 1–50 distinct 12-hex keys, always (the confirmed ones); only they go on", () => {
    const key = "aaaaaaaaaaaa";
    assert.equal(actionProblem({ id: ID, kind: "prune-request", keys: [key] }), undefined);
    assert.deepEqual(actionOf({ id: ID, kind: "prune-request", keys: [key], x: 1 }), { id: ID, kind: "prune-request", keys: [key] });
    for (const keys of [undefined, [], ["zz"], [key, key], Array(51).fill(0).map((_, i) => i.toString(16).padStart(12, "0")), "abc", [1]]) {
      assert.match(actionProblem({ id: ID, kind: "prune-request", ...(keys === undefined ? {} : { keys }) }) ?? "", /keys must be/, JSON.stringify(keys));
    }
  });

  it("runAction: the receipt's counts; audited as prune with what was removed and skipped", async () => {
    const audits: AuditInput[] = [];
    const remote = {
      steer: () => {}, order: () => undefined, answer: () => "unknown", stop: () => ({ status: "done", message: "" }), status: () => "", children: () => "", goal: () => "", detail: () => undefined, diff: async () => ({ error: "" }),
      audit: (entry: AuditInput) => void audits.push(entry),
      prune: async (keys: string[]) => (keys[0] === "0123456789ab" ? { error: "couldn't check the worktrees now (boom): nothing pruned" }
        : { receipt: { removed: [{ key: keys[0], name: "…/a" }], skipped: keys.slice(1).map((key) => ({ key, name: "…/b", reason: "not clean: uncommitted changes" })) } }),
    } as unknown as RemoteActions;
    const host: ActionHost = { remote, pairedUserId: () => USER, live: () => true, choices: () => undefined, settled: () => undefined };
    assert.deepEqual(await runAction(action({ kind: "prune-request", keys: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"] }), host), { status: "done", message: "✓ pruned 1 worktree · skipped 1: …/b (not clean: uncommitted changes)" });
    assert.deepEqual(await runAction(action({ kind: "prune-request", keys: ["0123456789ab"] }), host), { status: "rejected", message: "couldn't check the worktrees now (boom): nothing pruned" });
    assert.deepEqual(audits.map((entry) => [entry.action, entry.target, entry.result]), [["prune", "removed 1, skipped 1", "done"], ["prune", "1 asked", "rejected"]]);
  });
});

describe("MA-16: the app", () => {
  const worktrees = [
    { key: "aaaaaaaaaaaa", repo: "api", path: "…/a", branch: "pi-intent/a", child: "api", merged: true, clean: true, prunable: true },
    { key: "bbbbbbbbbbbb", repo: "api", path: "…/b", branch: "pi-intent/b", merged: false, clean: true, prunable: false, reason: "not merged into main" },
    { key: "cccccccccccc", repo: "web", path: "…/c", branch: "pi-intent/c", merged: true, clean: false, prunable: false, reason: "not clean: uncommitted changes" },
  ];
  const snap = (rows = worktrees) => ({ ...fixtureSnapshot("s1"), worktrees: rows }) as Snapshot;

  it("the guard: prune is risky, with a hold", () => {
    assert.equal(guardKind({ kind: "prune-request" }), "prune");
    assert.ok(RISKY.has("prune") && HOLD_KINDS.has("prune"));
  });

  it("grouped by repo, chips and the reason; the owning child; how many may go", () => {
    const view = worktreesView(snap())!;
    assert.deepEqual(view.groups.map((group) => [group.repo, group.rows.map((row) => row.path)]), [["api", ["…/a", "…/b"]], ["web", ["…/c"]]]);
    assert.deepEqual(view.groups[0].rows[0].chips, ["merged", "clean", "prunable"]);
    assert.deepEqual(view.groups[0].rows[1].chips, ["not merged", "clean"]);
    assert.equal(view.groups[0].rows[1].reason, "not merged into main");
    assert.equal(view.groups[0].rows[0].child, "api");
    assert.equal(view.prunable, 1);
    assert.equal(worktreesView({ ...fixtureSnapshot("s1") } as Snapshot), undefined, "an older Pi: no screen");
  });

  it("the confirm names what goes (within Telegram's 256)", () => {
    const text = pruneConfirmText(worktrees.filter((row) => row.prunable), "ABC-1 · api");
    assert.match(text, /^Prune 1 worktree in ABC-1 · api\? …\/a \(pi-intent\/a\)/);
    assert.match(text, /Each worktree and its branch are deleted \(never forced\)/);
    assert.ok(pruneConfirmText(Array.from({ length: 40 }, (_, i) => ({ ...worktrees[0], path: `…/w${i}` })), "x").length <= 256);
  });

  it("follow-up from Pi's receipt only", () => {
    const tracks = new PruneTracks();
    tracks.add("s1", { key: "s1:prune", keys: ["aaaaaaaaaaaa"], at: 1_000 });
    tracks.result("s1:prune", "act-1");
    assert.equal(tracks.rows("s1", { ...snap(), prunes: [] } as Snapshot, 2_000)[0].follow, undefined);
    assert.equal(tracks.rows("s1", { ...snap(), prunes: [{ id: "act-1", at: 2_000, removed: [{ key: "aaaaaaaaaaaa", name: "…/a" }], skipped: [] }] } as Snapshot, 2_000)[0].follow, "pruned ✓ …/a");
  });
});
