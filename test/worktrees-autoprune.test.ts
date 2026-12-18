// WT-1: opt-in auto-prune of flock worktrees: the squash (upstream gone) signal, the keep rules, the node_modules link,
// a manual prune racing the sweep, an abort. Real temp git repos with a bare origin; fake glab/gh first on PATH.
// MR/PR merges: worktrees-autoprune-mr.test.ts; the config and the lead's hooks: worktrees-autoprune-hooks.test.ts.
import { until } from "./helpers.ts";
import { branchExists, commitIn, deleteRemote, fakeCli, git, repoWithOrigin, squashInto } from "./worktree-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { NOT_LISTED, pruneConfirmed, worktreeKey } from "../pi-extension/subagents/miniapp-worktrees.ts";
import {
  ALREADY_PRUNED, autoPruneEvent, autoPruneWorktrees, createIntentWorktree, flockWorktrees, flockWorktreesAsync, pruneFlockWorktree, pruneLockPath,
} from "../pi-extension/subagents/worktree.ts";

const sweep = (repo: string, extra: Partial<Parameters<typeof autoPruneWorktrees>[1]> = {}) =>
  autoPruneWorktrees([repo], { live: () => [], prune: (worktree, opts) => pruneFlockWorktree(worktree, [], opts), timeoutMs: 5_000, ...extra });

describe("WT-1 merged detection and the sweep", () => {
  it("a squash-merged branch whose upstream is gone is pruned as upstream-gone+tree; its tip is in the receipt and still restorable", async () => {
    const { dir, repo, origin } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "squash");
    const tip = commitIn(wt.path, "a");
    git(wt.path, "push", "-q", "-u", "origin", wt.branch);
    squashInto(repo, wt.branch);
    deleteRemote(dir, origin, wt.branch);
    assert.equal(flockWorktrees([repo])[0].merged, false, "ancestry alone: not merged");

    const receipt = await sweep(repo);
    assert.deepEqual(receipt, { removed: [{ path: wt.path, branch: wt.branch, signal: "upstream-gone+tree", tip, steps: ["checkout removed", `ref deleted at ${tip}`, "config cleaned"] }], kept: [] });
    assert.equal(existsSync(wt.path), false);
    assert.equal(branchExists(repo, wt.branch), false);
    assert.throws(() => git(repo, "config", "--get", `branch.${wt.branch}.remote`), "its upstream config went with it");
    git(repo, "cat-file", "-e", `${tip}^{commit}`);
    const event = autoPruneEvent(receipt);
    assert.match(event.text, new RegExp(`auto-pruned 1 worktree: …/${basename(wt.path)} \\(upstream-gone\\+tree\\)`));
    assert.match(event.detail, new RegExp(`tip ${tip} \\(restore: git branch ${wt.branch} ${tip}\\) · checkout removed, ref deleted at ${tip}, config cleaned`));
    assert.doesNotMatch(`${event.text}\n${event.detail}`, new RegExp(repo), "basenames only");
  });

  it("rv-71 P0: a whitespace-only difference (\"wire id\" merged as \"wireid\") is no merge: kept", async () => {
    const { dir, repo, origin } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "spaces");
    writeFileSync(join(wt.path, "wire.txt"), "wire id\n");
    git(wt.path, "add", ".");
    git(wt.path, "commit", "-qm", "wire id");
    git(wt.path, "push", "-q", "-u", "origin", wt.branch);
    // What landed on main differs only in whitespace: git cherry's patch-id calls that the same change.
    writeFileSync(join(repo, "wire.txt"), "wireid\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "wireid");
    deleteRemote(dir, origin, wt.branch);
    const receipt = await sweep(repo);
    assert.deepEqual(receipt.kept.map((item) => item.reason), ["not merged into main"]);
    assert.ok(existsSync(wt.path) && branchExists(repo, wt.branch));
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

  it("rv-71 P1: the auto-prune needs flock's mark naming this very branch; the manual prune keeps its rule", async () => {
    const { repo } = repoWithOrigin();
    const made = ["unmarked", "mismatched"].map((name) => {
      const wt = createIntentWorktree(repo, name);
      commitIn(wt.path, name);
      git(repo, "merge", "-q", "--no-ff", "--no-edit", wt.branch);
      return wt;
    });
    const mark = (path: string) => join(git(path, "rev-parse", "--absolute-git-dir"), "pi-flock-worktree");
    rmSync(mark(made[0].path));
    writeFileSync(mark(made[1].path), "pi-intent/someone-else\n");
    const receipt = await sweep(repo);
    assert.deepEqual(receipt.removed, []);
    assert.deepEqual(receipt.kept.map((item) => item.reason), ["no flock mark naming this branch", "no flock mark naming this branch"]);
    for (const wt of made) assert.ok(existsSync(wt.path) && branchExists(repo, wt.branch));
    // The Worktrees tab's prune (a pi-intent/* branch is flock's there) still removes it.
    const listed = flockWorktrees([repo]).find((wt) => wt.branch === made[0].branch)!;
    assert.equal(pruneFlockWorktree(listed), undefined);
    assert.equal(existsSync(made[0].path), false);
  });

  it("rv-71 P1: a lead running in the worktree keeps it", () => {
    const { repo } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "lead-here");
    commitIn(wt.path, "a");
    git(repo, "merge", "-q", "--ff-only", wt.branch);
    const [listed] = flockWorktrees([repo]);
    assert.equal(pruneFlockWorktree(listed, [], { leads: [join(wt.path, "sub")] }), "the lead runs in it");
    assert.ok(existsSync(wt.path));
  });

  it("rv-71 P1: each step has its receipt line; an ancestor branch -d refuses (upstream behind) goes by update-ref at the tip; a ref or config that can't go is said, the removal never dropped", async () => {
    const { repo } = repoWithOrigin();
    // Pushed at a, then b on top merged into main: ancestry holds, but -d refuses (not merged into its upstream).
    const behind = createIntentWorktree(repo, "behind");
    commitIn(behind.path, "a");
    git(behind.path, "push", "-q", "-u", "origin", behind.branch);
    const tip = commitIn(behind.path, "b");
    git(repo, "merge", "-q", "--ff-only", behind.branch);
    let receipt = await sweep(repo);
    assert.deepEqual(receipt.removed, [{ path: behind.path, branch: behind.branch, signal: "ancestor", tip, steps: ["checkout removed", `ref deleted at ${tip}`, "config cleaned"] }]);
    assert.equal(branchExists(repo, behind.branch), false);

    // The ref can't be deleted (its lock is taken): the checkout is gone, so it's a removal, with the ref kept.
    const locked = createIntentWorktree(repo, "ref-locked");
    const lockedTip = commitIn(locked.path, "c");
    git(repo, "merge", "-q", "--ff-only", locked.branch);
    const refLock = join(repo, ".git", "refs", "heads", `${locked.branch}.lock`);
    writeFileSync(refLock, "");
    try {
      receipt = await sweep(repo);
    } finally {
      rmSync(refLock);
    }
    assert.deepEqual(receipt.removed.map((item) => item.steps), [["checkout removed", `ref kept: git refused to delete it at ${lockedTip}`, "config kept with the ref"]]);
    assert.equal(existsSync(locked.path), false);
    assert.ok(branchExists(repo, locked.branch));
    assert.match(autoPruneEvent(receipt).detail, /ref kept: git refused to delete it/);
    git(repo, "branch", "-D", locked.branch);

    // Its config can't be cleaned (config.lock taken): said, not ignored.
    const config = createIntentWorktree(repo, "config-locked");
    const configTip = commitIn(config.path, "d");
    git(config.path, "push", "-q", "-u", "origin", config.branch);
    git(repo, "merge", "-q", "--ff-only", config.branch);
    const configLock = join(repo, ".git", "config.lock");
    writeFileSync(configLock, "");
    try {
      receipt = await sweep(repo);
    } finally {
      rmSync(configLock);
    }
    assert.deepEqual(receipt.removed.map((item) => item.steps), [["checkout removed", "ref deleted (git branch -d)", "config cleanup failed"]]);
    assert.equal(git(repo, "config", "--get", `branch.${config.branch}.remote`), "origin", "really left there");
    assert.equal(configTip.length, 40);
  });

  it("rv-71 P2: a prune lock held by a live process (another lead) keeps it as busy; a dead holder's lock is broken", () => {
    const { repo } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "locked");
    commitIn(wt.path, "a");
    git(repo, "merge", "-q", "--ff-only", wt.branch);
    const [listed] = flockWorktrees([repo]);
    const lock = pruneLockPath(listed.root, listed.path);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    assert.equal(pruneFlockWorktree(listed), "busy: another prune holds it");
    assert.ok(existsSync(wt.path) && existsSync(lock));
    // A holder that died: its lock is stale.
    const dead = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    writeFileSync(lock, JSON.stringify({ pid: Number(dead), at: Date.now() }));
    assert.equal(pruneFlockWorktree(listed), undefined);
    assert.equal(existsSync(wt.path), false);
    assert.equal(existsSync(lock), false, "released");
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
      const prune = (worktree: Parameters<typeof pruneFlockWorktree>[0], opts: Parameters<typeof pruneFlockWorktree>[2]) => {
        const kept = pruneFlockWorktree(worktree, [], opts);
        if (!kept) prunes++;
        return kept;
      };
      const [manual, auto] = await Promise.all([
        pruneConfirmed([key], () => flockWorktreesAsync([repo], [], { strict: true }), "s-1", (worktree, steps) => prune(worktree, { steps })),
        sweep(repo, { prune }),
      ]);
      assert.ok("receipt" in manual, "no error");
      assert.equal(prunes, 1, `round ${round}`);
      assert.equal(manual.receipt.removed.length + auto.removed.length, 1);
      for (const reason of [...manual.receipt.skipped.map((item) => item.reason), ...auto.kept.map((item) => item.reason)]) {
        assert.ok([ALREADY_PRUNED, NOT_LISTED, "busy: another prune holds it"].includes(reason), reason);
      }
      if (manual.receipt.removed.length) assert.deepEqual(manual.receipt.removed[0], { key, name: `…/${basename(wt.path)}`, signal: "ancestor", tip: git(repo, "rev-parse", "HEAD"), steps: ["checkout removed", "ref deleted (git branch -d)", "no branch config"] });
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

