// Flock worktrees on named branches (JB-1). Split from worktrees.test.ts.
import { dashboardHost, dashboardUi } from "./helpers.ts";
import { branchExists, git, worktreeRepo } from "./worktree-fixtures.ts";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { leftBehindOf } from "../pi-extension/subagents/watch.ts";
import { registerName } from "../pi-extension/subagents/session.ts";
import { canonicalDir } from "../pi-extension/subagents/agents.ts";

const DOWN = "\x1b[B";

describe("flock worktrees (UX-9, item 19)", async () => {
  const { branchError, createIntentWorktree, flockWorktrees, flockWorktreeAt, flockWorktreeRoot, pruneFlockWorktree } = await import("../pi-extension/subagents/worktree.ts");
  const { runFlock } = await import("../pi-extension/subagents/flock-command.ts");
  const { at, worktree } = worktreeRepo();
  let dir = "";
  let repo = "";
  before(() => ({ dir, repo } = at));

  describe("named branches (JB-1)", () => {
    it("creates the worktree on the given branch, with the usual directory, and refuses bad names before creating anything", async () => {
      const made = createIntentWorktree(repo, "API work", { branch: "feat/ABC-1234" });
      assert.equal(made.branch, "feat/ABC-1234");
      assert.equal(git(made.path, "branch", "--show-current"), "feat/ABC-1234");
      assert.match(made.path, /\/\.worktrees\/api-work-[0-9a-f]{8}$/, "the directory comes from the name, not the branch");
      assert.equal(made.base, git(repo, "rev-parse", "HEAD"));

      // An unborn branch in another worktree: checked out there, but not a local branch yet.
      const orphanDir = join(dir, "orphan");
      git(repo, "worktree", "add", "-q", "--detach", orphanDir);
      git(orphanDir, "checkout", "-q", "--orphan", "fix/ABC-9");
      const pattern = /^(feat|fix|refactor|test|docs|ci|chore)\/[A-Z][A-Z0-9]+-[0-9]+$/;
      git(repo, "branch", "chore/ABC-7");
      const before = git(repo, "worktree", "list", "--porcelain");
      const branches = git(repo, "branch", "--list");
      const excluded = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
      const refusals: Array<[string, RegExp | undefined, RegExp]> = [
        ["feat/bad..name", undefined, /^"feat\/bad\.\.name" is not a valid Git branch name\.$/],
        ["@{-1}", undefined, /is not a valid Git branch name/],
        ["feat/ABC-1234", undefined, /^Branch feat\/ABC-1234 is already checked out in \S+api-work-/],
        ["main", undefined, /^Branch main is already checked out in /],
        ["fix/ABC-9", undefined, new RegExp(`^Branch fix/ABC-9 is already checked out in ${canonicalDir(orphanDir)}\\.$`)],
        ["feat/abc-1", pattern, /^"feat\/abc-1" does not match the configured worktrees\.branchPattern \^\(feat\|fix/],
        ["chore/ABC-7", undefined, /^Branch chore\/ABC-7 already exists\.$/],
      ];
      for (const [branch, re, error] of refusals) {
        assert.match(branchError(branch, repo, re)!, error, branch);
        assert.throws(() => createIntentWorktree(repo, "refused", { branch, pattern: re }), (thrown: Error) => error.test(thrown.message.replace(/ No worktree created\.$/, "")) && thrown.message.endsWith("No worktree created."), branch);
      }
      assert.equal(git(repo, "worktree", "list", "--porcelain"), before, "no worktree created");
      assert.equal(git(repo, "branch", "--list"), branches, "no branch created");
      assert.equal(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), excluded);
      assert.equal(branchError("fix/ABC-10", repo, pattern), undefined);
      assert.equal(branchError("feat/abc", undefined, pattern)?.startsWith('"feat/abc" does not match'), true, "no checkout: name and pattern only");
      assert.equal(branchError("chore/ABC-7", undefined), undefined, "no checkout: no branch lookup");
      git(repo, "worktree", "remove", "--force", orphanDir);
      git(repo, "branch", "-D", "chore/ABC-7");
    });

    it("lists and prunes pi-intent and named-branch worktrees alike, never a user's own worktree", async () => {
      const named = createIntentWorktree(repo, "named", { branch: "fix/ABC-55" });
      writeFileSync(join(named.path, "named.txt"), "named");
      git(named.path, "add", ".");
      git(named.path, "commit", "-qm", "named");
      git(repo, "merge", "-q", "--ff-only", named.branch);
      const generated = worktree("generated", true);
      // The user's own worktrees: one under .worktrees/ without flock's mark, one elsewhere on a pi-intent-like name.
      const ownInside = join(repo, ".worktrees", "mine");
      git(repo, "worktree", "add", "-q", "-b", "feat/MINE-1", ownInside);
      const ownOutside = join(dir, "elsewhere");
      git(repo, "worktree", "add", "-q", "-b", "pi-intent/not-flock", ownOutside);

      const listed = flockWorktrees([repo]).map((wt) => wt.branch);
      assert.ok(listed.includes(named.branch) && listed.includes(generated.branch), listed.join(", "));
      assert.ok(!listed.includes("feat/MINE-1") && !listed.includes("pi-intent/not-flock"), listed.join(", "));
      assert.equal(flockWorktreeAt(named.cwd)?.branch, named.branch);
      assert.equal(flockWorktreeAt(ownInside), undefined);
      assert.equal(flockWorktreeAt(ownOutside), undefined);
      assert.equal(flockWorktreeRoot(named.cwd), canonicalDir(repo));
      assert.equal(flockWorktreeRoot(ownInside), undefined);

      const confirms: string[] = [];
      const ctx = { ui: { confirm: async (_: string, message: string) => { confirms.push(message); return true; }, notify() {}, custom: dashboardUi([["p"]]) } } as any;
      const host = { ...dashboardHost(), state: () => ({ children: [], flockOn: true, autoSpawn: false }), worktrees: () => flockWorktrees([repo]), pruneWorktree: (_: unknown, wt: any) => pruneFlockWorktree(wt) } as any;
      await runFlock("worktrees", ctx, host);
      assert.match(confirms[0], /✓ prune  \S+ · fix\/ABC-55 · merged into main · clean · no child running/);
      assert.doesNotMatch(confirms[0], /MINE-1|not-flock/);
      for (const gone of [named, generated]) {
        assert.equal(existsSync(gone.path), false, gone.branch);
        assert.equal(branchExists(repo, gone.branch), false, gone.branch);
      }
      for (const [path, branch] of [[ownInside, "feat/MINE-1"], [ownOutside, "pi-intent/not-flock"]]) {
        assert.ok(existsSync(path) && branchExists(repo, branch), branch);
        git(repo, "worktree", "remove", path);
        git(repo, "branch", "-D", branch);
      }
    });

    it("rv-16 P1-1: a flock worktree switched to another branch is not flock's: listed as such, never pruned, also when it switches after the list", async () => {
      const { worktreeLine } = await import("../pi-extension/subagents/flock-command.ts");
      const switched = createIntentWorktree(repo, "switched", { branch: "feat/ABC-301" });
      git(switched.path, "switch", "-q", "-c", "feat/PERSONAL-1");
      const generated = createIntentWorktree(repo, "generated-switch");
      git(generated.path, "switch", "-q", "-c", "feat/PERSONAL-2");
      const late = createIntentWorktree(repo, "late", { branch: "feat/ABC-302" });

      const byPath = Object.fromEntries(flockWorktrees([repo]).map((wt) => [wt.path, wt]));
      for (const [made, branch] of [[switched, "feat/PERSONAL-1"], [generated, "feat/PERSONAL-2"]] as const) {
        const listed = byPath[made.path];
        assert.equal(listed?.branch, branch, made.path);
        assert.match(worktreeLine(listed), new RegExp(`^• keep {3}\\S+ · ${branch} · not flock's \\(branch changed\\) · no child running$`));
        assert.equal(flockWorktreeAt(made.cwd), undefined, "not flock's for left-behind lines and merge checks");
        assert.equal(flockWorktreeRoot(made.cwd), undefined);
      }
      const stale = byPath[late.path];
      assert.equal(stale.branch, "feat/ABC-302");
      git(late.path, "switch", "-q", "-c", "feat/PERSONAL-3");
      assert.match(pruneFlockWorktree(stale)!, /^not flock's \(branch changed to feat\/PERSONAL-3\)$/);

      // DX-7: Enter on a not-flock's row says why it stays and asks nothing; p never prunes one.
      const screens: string[][] = [];
      const order = flockWorktrees([repo]).map((wt) => wt.path);
      const keys = [switched, generated, late].map((made) => [...Array(order.indexOf(made.path)).fill(DOWN), "\r"]);
      const ctx = { ui: { confirm: async () => true, notify() {}, custom: dashboardUi([...keys, ["p"]], screens, 220) } } as any;
      const host = { ...dashboardHost(), state: () => ({ children: [], flockOn: true, autoSpawn: false }), worktrees: () => flockWorktrees([repo]), pruneWorktree: (_: unknown, wt: any) => pruneFlockWorktree(wt) } as any;
      for (let i = 0; i <= keys.length; i++) await runFlock("worktrees", ctx, host);
      for (const [i, branch] of ["feat/PERSONAL-1", "feat/PERSONAL-2", "feat/PERSONAL-3"].entries()) {
        assert.match(screens[i].join("\n"), new RegExp(`${branch} stays: not flock's \\(branch changed\\)`), screens[i].join("\n"));
      }
      for (const [made, branch] of [[switched, "feat/PERSONAL-1"], [generated, "feat/PERSONAL-2"], [late, "feat/PERSONAL-3"]] as const) {
        assert.ok(existsSync(made.path) && branchExists(repo, branch), branch);
        git(repo, "worktree", "remove", made.path);
        git(repo, "branch", "-D", branch, made.branch);
      }
    });

    it("RG-1c: only the creator of a named-branch worktree lists it as left behind", () => {
      const made = createIntentWorktree(repo, "owned", { branch: "refactor/ABC-77" });
      const registryDir = join(dir, "named-artifacts");
      registerName(registryDir, "api", { sessionFile: join(dir, "api.jsonl"), sessionId: null, base: made.base });
      registerName(registryDir, "helper", { sessionFile: join(dir, "helper.jsonl"), sessionId: null });
      assert.equal(leftBehindOf({ name: "api", cwd: made.cwd, registryDir })[0], `Left behind: worktree ${made.path} on branch refactor/ABC-77 (merged into main · clean).`);
      assert.deepEqual(leftBehindOf({ name: "helper", cwd: made.cwd, registryDir }), []);
    });
  });
});
