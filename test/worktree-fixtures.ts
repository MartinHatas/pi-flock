// Flock worktree tests' shared setup: a repo with a seed commit on main, one per test file. Split from worktrees.test.ts
// (prune and keep), worktrees-branches.test.ts (JB-1) and worktrees-left-behind.test.ts so each file stays well under
// the file timeout.
import { createTestDir, setEnv } from "./helpers.ts";
import { after, before } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** WT-1 (worktrees-autoprune*.test.ts): dirs made by repoWithOrigin and fakeCli, removed after the file. */
export const autoPruneDirs: string[] = [];
const dirs = autoPruneDirs;
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** A repo on main (pushed to a bare `origin`), in its own dir. */
export function repoWithOrigin() {
  const dir = createTestDir("pi-flock-autoprune-");
  dirs.push(dir);
  const origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "seed\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-qm", "seed");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "-u", "origin", "main");
  return { dir, repo, origin };
}
export const commitIn = (path: string, name: string) => {
  writeFileSync(join(path, `${name}.txt`), `${name}\n`);
  git(path, "add", ".");
  git(path, "commit", "-qm", name);
  return git(path, "rev-parse", "HEAD");
};
export const squashInto = (repo: string, branch: string) => {
  git(repo, "merge", "--squash", "-q", branch);
  git(repo, "commit", "-qm", `squash ${branch}`);
};
/** The remote branch deleted from another clone, as GitLab does after a merge: our remote-tracking ref stays until a fetch. */
export const deleteRemote = (dir: string, origin: string, branch: string) => {
  const other = join(dir, "other");
  if (!existsSync(other)) git(dir, "clone", "-q", origin, other);
  git(other, "push", "-q", "origin", "--delete", branch);
};

/** A fake `glab`/`gh` first on PATH: logs its args, then runs `body`. Run once up front (macOS checks a new binary on first exec). */
export function fakeCli(name: "glab" | "gh", body: string) {
  const dir = createTestDir(`fake-${name}-`);
  dirs.push(dir);
  const log = join(dir, "calls.log");
  // Rewritten in place: the first-exec check isn't paid again.
  const write = (script: string) => writeFileSync(join(dir, name), `#!/bin/sh\n[ -n "$WARMUP" ] && exit 0\necho "$*" >> '${log}'\n${script}\n`, { mode: 0o755 });
  write(body);
  execFileSync(join(dir, name), [], { env: { ...process.env, WARMUP: "1" }, stdio: "ignore" });
  const restore = setEnv({ PATH: `${dir}:${process.env.PATH}` });
  return { calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []), write, restore };
}

