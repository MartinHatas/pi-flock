// WT-1: opt-in auto-prune of flock worktrees: the squash (upstream gone) signal, the keep rules, the node_modules link,
// a manual prune racing the sweep, an abort. Real temp git repos with a bare origin; fake glab/gh first on PATH.
// MR/PR merges: worktrees-autoprune-mr.test.ts; the config and the lead's hooks: worktrees-autoprune-hooks.test.ts.
import { until } from "./helpers.ts";
import { branchExists, commitIn, deleteRemote, fakeCli, git, repoWithOrigin, squashInto } from "./worktree-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { NOT_LISTED, pruneConfirmed, worktreeKey } from "../pi-extension/subagents/miniapp-worktrees.ts";
import {
  ALREADY_PRUNED, autoPruneEvent, autoPruneWorktrees, createIntentWorktree, flockWorktrees, flockWorktreesAsync, pruneFlockWorktree, worktreeState,
} from "../pi-extension/subagents/worktree.ts";

const sweep = (repo: string, extra: Partial<Parameters<typeof autoPruneWorktrees>[1]> = {}) =>
  autoPruneWorktrees([repo], { live: () => [], prune: (worktree) => pruneFlockWorktree(worktree), timeoutMs: 5_000, ...extra });

describe("WT-1 merged detection and the sweep", () => {
  it("a squash-merged branch whose upstream is gone is pruned as upstream-gone+squash; its tip is in the receipt and still restorable", async () => {
    const { dir, repo, origin } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "squash");
    const tip = commitIn(wt.path, "a");
    git(wt.path, "push", "-q", "-u", "origin", wt.branch);
    squashInto(repo, wt.branch);
    deleteRemote(dir, origin, wt.branch);
    assert.equal(flockWorktrees([repo])[0].merged, false, "ancestry alone: not merged");

    const receipt = await sweep(repo);
    assert.deepEqual(receipt, { removed: [{ path: wt.path, branch: wt.branch, signal: "upstream-gone+squash", tip }], kept: [] });
    assert.equal(existsSync(wt.path), false);
    assert.equal(branchExists(repo, wt.branch), false);
    assert.throws(() => git(repo, "config", "--get", `branch.${wt.branch}.remote`), "its upstream config went with it");
    git(repo, "cat-file", "-e", `${tip}^{commit}`);
    const event = autoPruneEvent(receipt);
    assert.match(event.text, new RegExp(`auto-pruned 1 worktree: …/${basename(wt.path)} \\(upstream-gone\\+squash\\)`));
    assert.match(event.detail, new RegExp(`tip ${tip} \\(restore: git branch ${wt.branch} ${tip}\\)`));
    assert.doesNotMatch(`${event.text}\n${event.detail}`, new RegExp(repo), "basenames only");
  });

  it("remote branch deleted without merging (tip pushed): kept", async () => {
    const { dir, repo, origin } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "closed-mr");
    commitIn(wt.path, "a");
    git(wt.path, "push", "-q", "-u", "origin", wt.branch);
    deleteRemote(dir, origin, wt.branch);
    const receipt = await sweep(repo);
    assert.deepEqual(receipt.kept.map((item) => item.reason), ["not merged into main"]);
    assert.ok(existsSync(wt.path) && branchExists(repo, wt.branch));
    assert.match(git(repo, "for-each-ref", "--format=%(upstream:track)", `refs/heads/${wt.branch}`), /\[gone\]/, "the fetch ran and found it gone");
  });

  it("unpushed local commits after the push: kept, though the target holds them all", async () => {
    const { dir, repo, origin } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "unpushed");
    commitIn(wt.path, "a");
    git(wt.path, "push", "-q", "-u", "origin", wt.branch);
    commitIn(wt.path, "b");
    squashInto(repo, wt.branch);
    deleteRemote(dir, origin, wt.branch);
    const receipt = await sweep(repo);
    assert.deepEqual(receipt.kept.map((item) => item.reason), ["not merged into main"]);
    assert.ok(existsSync(wt.path) && branchExists(repo, wt.branch));
  });

  it("upstream already gone before our fetch: unknown, kept", async () => {
    const { dir, repo, origin } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "pre-gone");
    commitIn(wt.path, "a");
    git(wt.path, "push", "-q", "-u", "origin", wt.branch);
    squashInto(repo, wt.branch);
    deleteRemote(dir, origin, wt.branch);
    git(repo, "fetch", "-q", "--prune");
    assert.deepEqual((await sweep(repo)).kept.map((item) => item.reason), ["not merged into main"]);
  });

  it("dirty (uncommitted, untracked, ignored) and live: kept, though merged", async () => {
    const { repo } = repoWithOrigin();
    const made = ["edited", "untracked", "ignored", "live"].map((name) => {
      const wt = createIntentWorktree(repo, name);
      commitIn(wt.path, name);
      git(repo, "merge", "-q", "--no-ff", "--no-edit", wt.branch);
      return wt;
    });
    writeFileSync(join(made[0].path, "edited.txt"), "changed\n");
    writeFileSync(join(made[1].path, "new.txt"), "new\n");
    writeFileSync(join(made[2].path, ".gitignore"), "build/\n");
    git(made[2].path, "add", ".gitignore");
    git(made[2].path, "commit", "-qm", "ignore");
    git(repo, "merge", "-q", "--no-ff", "--no-edit", made[2].branch);
    mkdirSync(join(made[2].path, "build"));
    writeFileSync(join(made[2].path, "build", "out.js"), "x");
    const receipt = await sweep(repo, { live: () => [join(made[3].path, "sub")] });
    assert.deepEqual(receipt.removed, []);
    assert.deepEqual(Object.fromEntries(receipt.kept.map((item) => [item.branch, item.reason])), {
      [made[0].branch]: "not clean: uncommitted changes",
      [made[1].branch]: "not clean: uncommitted changes",
      [made[2].branch]: "not clean: ignored files",
      [made[3].branch]: "a child is running in it",
    });
    for (const wt of made) assert.ok(existsSync(wt.path) && branchExists(repo, wt.branch));
  });

  it("a prune of a listed worktree whose branch moved since (still merged, still clean) keeps it: the tip it was listed at is the key", () => {
    const { repo } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "moved");
    const first = commitIn(wt.path, "a");
    commitIn(wt.path, "b");
    git(repo, "merge", "-q", "--ff-only", wt.branch);
    const [listed] = flockWorktrees([repo]);
    git(wt.path, "reset", "-q", "--hard", first);
    assert.equal(pruneFlockWorktree(listed), "branch moved since the list");
    assert.ok(existsSync(wt.path) && branchExists(repo, wt.branch));
  });

  it("main's node_modules survives the prune of a worktree whose node_modules links to it", async () => {
    const { repo } = repoWithOrigin();
    writeFileSync(join(repo, ".git", "info", "exclude"), "/.worktrees/\n/node_modules/\n");
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    const wt = createIntentWorktree(repo, "linked");
    commitIn(wt.path, "a");
    git(repo, "merge", "-q", "--ff-only", wt.branch);
    symlinkSync(join(repo, "node_modules"), join(wt.path, "node_modules"));
    const receipt = await sweep(repo);
    assert.deepEqual(receipt.removed.map((item) => item.signal), ["ancestor"]);
    assert.equal(existsSync(wt.path), false);
    assert.equal(readFileSync(join(repo, "node_modules", "pkg", "index.js"), "utf8"), "module.exports = 1;\n");
  });

  it("a manual prune and the sweep at once on one worktree: one prune, no error", async () => {
    for (let round = 0; round < 2; round++) {
      const { repo } = repoWithOrigin();
      const wt = createIntentWorktree(repo, `race-${round}`);
      commitIn(wt.path, "a");
      git(repo, "merge", "-q", "--ff-only", wt.branch);
      const key = worktreeKey(wt.path, wt.branch, "s-1");
      let prunes = 0;
      const prune = (worktree: Parameters<typeof pruneFlockWorktree>[0]) => {
        const kept = pruneFlockWorktree(worktree);
        if (!kept) prunes++;
        return kept;
      };
      const [manual, auto] = await Promise.all([
        pruneConfirmed([key], () => flockWorktreesAsync([repo], [], { strict: true }), "s-1", prune),
        sweep(repo, { prune }),
      ]);
      assert.ok("receipt" in manual, "no error");
      assert.equal(prunes, 1, `round ${round}`);
      assert.equal(manual.receipt.removed.length + auto.removed.length, 1);
      for (const reason of [...manual.receipt.skipped.map((item) => item.reason), ...auto.kept.map((item) => item.reason)]) {
        assert.ok([ALREADY_PRUNED, NOT_LISTED].includes(reason), reason);
      }
      if (manual.receipt.removed.length) assert.deepEqual(manual.receipt.removed[0], { key, name: `…/${basename(wt.path)}`, signal: "ancestor", tip: git(repo, "rev-parse", "HEAD") });
      assert.equal(existsSync(wt.path), false);
    }
  });

  it("an abort (session shutdown) stops a sweep stuck on a hanging glab at once, pruning nothing", async (t) => {
    const { repo } = repoWithOrigin();
    git(repo, "remote", "set-url", "origin", "https://gitlab.example.invalid/group/repo.git");
    const merged = createIntentWorktree(repo, "merged");
    commitIn(merged.path, "a");
    git(repo, "merge", "-q", "--ff-only", merged.branch);
    commitIn(createIntentWorktree(repo, "hang").path, "b");
    const glab = fakeCli("glab", "sleep 30");
    t.after(glab.restore);
    const abort = new AbortController();
    const started = Date.now();
    const running = sweep(repo, { signal: abort.signal, timeoutMs: 30_000 });
    await until(() => glab.calls().length === 1, "glab called");
    abort.abort();
    const receipt = await running;
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
    assert.deepEqual(receipt, { removed: [], kept: [] });
    assert.ok(existsSync(merged.path));
  });
});

