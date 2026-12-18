// WT-1: the MR/PR signal of the auto-prune (fake glab/gh first on PATH, pinned to their real JSON fields: glab's `sha`,
// gh's `headRefOid`): merged at the local tip prunes, anything else keeps. The rest: worktrees-autoprune.test.ts.
import { branchExists, commitIn, fakeCli, git, repoWithOrigin } from "./worktree-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { autoPruneWorktrees, createIntentWorktree, flockWorktrees, pruneFlockWorktree, worktreeState } from "../pi-extension/subagents/worktree.ts";

const sweep = (repo: string, extra: Partial<Parameters<typeof autoPruneWorktrees>[1]> = {}) =>
  autoPruneWorktrees([repo], { live: () => [], prune: (worktree) => pruneFlockWorktree(worktree), timeoutMs: 5_000, ...extra });

describe("WT-1 merged detection", () => {
  describe("MR/PR merged (fake glab/gh)", () => {
    it("glab: a merged MR whose head is the local tip prunes it as mr-merged; its exact args", async (t) => {
      const { repo } = repoWithOrigin();
      git(repo, "remote", "set-url", "origin", "https://gitlab.example.invalid/group/repo.git");
      const wt = createIntentWorktree(repo, "mr");
      const tip = commitIn(wt.path, "a");
      // glab's JSON field for an MR's head commit is `sha`.
      const glab = fakeCli("glab", `printf '[{"iid":7,"state":"merged","sha":"${tip}"}]'`);
      t.after(glab.restore);
      const receipt = await sweep(repo);
      assert.deepEqual(receipt.removed, [{ path: wt.path, branch: wt.branch, signal: "mr-merged", tip }]);
      assert.deepEqual(glab.calls(), [`mr list --source-branch ${wt.branch} --merged -F json`]);
      assert.equal(branchExists(repo, wt.branch), false);
    });

    it("glab: a merged MR at another sha (commits after the merge), several MRs without a match, or odd JSON: kept", async (t) => {
      const { repo } = repoWithOrigin();
      git(repo, "remote", "set-url", "origin", "git@gitlab.example.invalid:group/repo.git");
      const wt = createIntentWorktree(repo, "mr-odd");
      const merged = commitIn(wt.path, "a");
      commitIn(wt.path, "after-the-merge");
      const glab = fakeCli("glab", "");
      t.after(glab.restore);
      const outputs = [`[{"sha":"${merged}"}]`, `[{"sha":"1111111111111111111111111111111111111111"},{"sha":"2222222222222222222222222222222222222222"}]`, `[{"iid":1}]`, "not json", "{}", ""];
      for (const out of outputs) {
        glab.write(`printf '%s' '${out}'`);
        assert.deepEqual((await sweep(repo)).kept.map((item) => item.reason), ["not merged into main"], out);
      }
      assert.equal(glab.calls().length, outputs.length);
      assert.ok(existsSync(wt.path) && branchExists(repo, wt.branch));
    });

    it("a hanging glab: kept within the timeout, and its process group killed", async (t) => {
      const { repo } = repoWithOrigin();
      git(repo, "remote", "set-url", "origin", "https://gitlab.example.invalid/group/repo.git");
      const wt = createIntentWorktree(repo, "hang");
      commitIn(wt.path, "a");
      const glab = fakeCli("glab", "sleep 30");
      t.after(glab.restore);
      const started = Date.now();
      const receipt = await sweep(repo, { timeoutMs: 300 });
      assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
      assert.deepEqual(receipt.kept.map((item) => item.reason), ["not merged into main"]);
      assert.ok(existsSync(wt.path));
    });

    it("gh: a merged PR whose headRefOid is the local tip prunes it; gh's exact args", async (t) => {
      const { repo } = repoWithOrigin();
      git(repo, "remote", "set-url", "origin", "https://github.com/owner/repo.git");
      const wt = createIntentWorktree(repo, "pr");
      const tip = commitIn(wt.path, "a");
      const gh = fakeCli("gh", `printf '[{"headRefOid":"${tip}"}]'`);
      t.after(gh.restore);
      assert.deepEqual((await sweep(repo)).removed.map((item) => item.signal), ["mr-merged"]);
      assert.deepEqual(gh.calls(), [`pr list --head ${wt.branch} --state merged --json headRefOid`]);
    });

    it("a host neither CLI serves: no CLI call, kept", async (t) => {
      const { repo } = repoWithOrigin();
      git(repo, "remote", "set-url", "origin", "https://git.example.invalid/group/repo.git");
      const wt = createIntentWorktree(repo, "nohost");
      commitIn(wt.path, "a");
      const glab = fakeCli("glab", "printf '[]'");
      t.after(glab.restore);
      assert.equal((await sweep(repo)).kept.length, 1);
      assert.deepEqual(glab.calls(), []);
    });

    it("the manual path (the Worktrees tab's scan) reads the same signal after a probe", async (t) => {
      const { repo } = repoWithOrigin();
      git(repo, "remote", "set-url", "origin", "https://gitlab.example.invalid/group/repo.git");
      const wt = createIntentWorktree(repo, "manual");
      const tip = commitIn(wt.path, "a");
      writeFileSync(join(wt.path, "scratch.txt"), "dirty");
      const glab = fakeCli("glab", `printf '[{"sha":"${tip}"}]'`);
      t.after(glab.restore);
      // Dirty: the sweep doesn't probe it.
      assert.deepEqual((await sweep(repo)).kept.map((item) => item.reason), ["not clean: uncommitted changes"]);
      rmSync(join(wt.path, "scratch.txt"));
      await sweep(repo, { prune: () => "held" });
      const [listed] = flockWorktrees([repo]);
      assert.equal(worktreeState(listed), "merged into main (mr-merged) · clean");
      assert.equal(pruneFlockWorktree(listed), undefined);
      assert.equal(existsSync(wt.path), false);
    });
  });

});
