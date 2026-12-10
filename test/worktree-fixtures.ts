// Flock worktree tests' shared setup: a repo with a seed commit on main, one per test file. Split from worktrees.test.ts
// (prune and keep), worktrees-branches.test.ts (JB-1) and worktrees-left-behind.test.ts so each file stays well under
// the file timeout.
import { createTestDir } from "./helpers.ts";
import { after, before } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createIntentWorktree } from "../pi-extension/subagents/worktree.ts";

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const branchExists = (repo: string, branch: string) => git(repo, "branch", "--list", branch) !== "";

/** In a describe: a fresh `dir` with `repo` (main, one commit) for its tests, removed after them; `worktree` makes a worktree with one commit, `merge` fast-forwards main onto it. */
export function worktreeRepo() {
  const at = { dir: "", repo: "" };
  before(() => {
    at.dir = createTestDir("pi-flock-worktrees-");
    at.repo = join(at.dir, "repo");
    mkdirSync(at.repo);
    git(at.repo, "init", "-q", "-b", "main");
    writeFileSync(join(at.repo, "README.md"), "seed\n");
    git(at.repo, "add", "README.md");
    git(at.repo, "commit", "-qm", "seed");
  });
  after(() => rmSync(at.dir, { recursive: true, force: true }));
  const worktree = (name: string, merge: boolean) => {
    const made = createIntentWorktree(at.repo, name);
    writeFileSync(join(made.path, `${name}.txt`), name);
    git(made.path, "add", ".");
    git(made.path, "commit", "-qm", name);
    if (merge) git(at.repo, "merge", "-q", "--ff-only", made.branch);
    return made;
  };
  return { at, worktree };
}
