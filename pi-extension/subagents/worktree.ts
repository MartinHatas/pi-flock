import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { canonicalDir } from "./agents.ts";

function ensureWorktreesIgnored(root: string, exclude: string): void {
  const isIgnored = () => {
    const result = spawnSync("git", ["-C", root, "check-ignore", "-q", "--", ".worktrees/"], { encoding: "utf8" });
    if (result.status === 0) return true;
    if (result.status === 1) return false;
    throw result.error ?? new Error(result.stderr.trim() || "Could not check the .worktrees ignore rule.");
  };
  if (isIgnored()) return;
  if (!readExclude(exclude).split(/\r?\n/).includes("/.worktrees/")) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, "\n/.worktrees/\n");
  }
  if (!isIgnored()) throw new Error("Git does not ignore .worktrees/. Check the repository's ignore rules before creating a worktree.");
}

function readExclude(path: string): string {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export function createIntentWorktree(cwd: string, name: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  if (git("rev-parse", "--is-inside-work-tree") !== "true") throw new Error("Intent isolation requires a Git checkout.");
  const subdirectory = relative(realpathSync(git("rev-parse", "--show-toplevel")), realpathSync(cwd));
  const commit = git("rev-parse", "--verify", "HEAD^{commit}");
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "child";
  const id = `${slug}-${randomUUID().slice(0, 8)}`;
  // Git lists the main checkout first, including when invoked from a linked worktree.
  const [mainEntry, mainState] = git("worktree", "list", "--porcelain", "-z").split("\0");
  if (!mainEntry.startsWith("worktree ") || mainState === "bare") {
    throw new Error("A non-bare main checkout is required to store .worktrees/.");
  }
  const root = realpathSync(mainEntry.slice("worktree ".length));
  const destination = join(root, ".worktrees");
  const path = join(destination, id);
  const branch = `pi-intent/${id}`;
  mkdirSync(destination, { recursive: true });
  if (realpathSync(destination) !== destination) throw new Error(".worktrees/ must not be a symlink.");
  const commonDir = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  ensureWorktreesIgnored(root, join(commonDir, "info", "exclude"));
  git("worktree", "add", "-b", branch, "--", path, commit);
  return { path, cwd: join(path, subdirectory), branch };
}

/**
 * A flock-made worktree (`<main checkout>/.worktrees/<id>` on a `pi-intent/*` branch) and what removing it would lose.
 * `target`: the main checkout's current branch (`HEAD` when detached); `merged`: the branch is in that HEAD;
 * `dirty`: uncommitted or untracked files besides the `node_modules` link; `live`: a running child works in it.
 */
export type FlockWorktree = { path: string; branch: string; root: string; target: string; merged: boolean; dirty: boolean; live: boolean };

const gitOut = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitOk = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { stdio: "ignore" }).status === 0;
const inside = (dir: string, path: string) => dir === path || dir.startsWith(`${path}/`);

/** The repo's worktrees from `git worktree list`; the main checkout comes first. */
function worktreeEntries(cwd: string): Array<{ path: string; branch?: string }> {
  return gitOut(cwd, "worktree", "list", "--porcelain", "-z").split("\0\0").filter((record) => record.replace(/\0/g, "")).map((record) => {
    const fields = record.split("\0");
    return {
      path: fields.find((field) => field.startsWith("worktree "))?.slice("worktree ".length) ?? "",
      branch: fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length),
    };
  });
}

function inspectWorktree(root: string, target: string, path: string, branch: string, liveCwds: readonly string[]): FlockWorktree {
  let dirty: boolean;
  // A missing or broken worktree counts as dirty, so it is never pruned.
  try { dirty = gitOut(path, "status", "--porcelain").split("\n").some((line) => line && line !== "?? node_modules"); }
  catch { dirty = true; }
  const merged = gitOk(root, "merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD");
  const live = liveCwds.some((cwd) => inside(canonicalDir(cwd), path));
  return { path, branch, root, target, merged, dirty, live };
}

/** Flock-made worktrees of the repos containing `cwds`, once each (only the one holding `within`, if given); repos git can't read are skipped. */
export function flockWorktrees(cwds: Iterable<string>, liveCwds: readonly string[] = [], within?: string): FlockWorktree[] {
  const found = new Map<string, FlockWorktree>();
  const roots = new Set<string>();
  for (const cwd of cwds) {
    let entries: ReturnType<typeof worktreeEntries>;
    try { entries = worktreeEntries(cwd); } catch { continue; }
    const root = entries[0]?.path;
    if (!root || roots.has(root)) continue;
    roots.add(root);
    let target: string;
    try { target = gitOut(root, "branch", "--show-current") || "HEAD"; } catch { target = "HEAD"; }
    for (const { path, branch } of entries.slice(1)) {
      if (within && !inside(within, path)) continue;
      if (branch?.startsWith("pi-intent/") && dirname(path) === join(root, ".worktrees")) found.set(path, inspectWorktree(root, target, path, branch, liveCwds));
    }
  }
  return [...found.values()];
}

/** The flock-made worktree `cwd` lies in, if any. */
export function flockWorktreeAt(cwd: string): FlockWorktree | undefined {
  return flockWorktrees([cwd], [], canonicalDir(cwd))[0];
}

export const canPrune = (worktree: FlockWorktree) => worktree.merged && !worktree.dirty && !worktree.live;

const shellQuote = (text: string) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);

/** The exact manual cleanup: the same steps as the prune, and like it git refuses an unmerged branch or a dirty worktree. */
export function cleanupCommand({ path, root, branch }: Pick<FlockWorktree, "path" | "root" | "branch">): string {
  return `rm -f ${shellQuote(join(path, "node_modules"))} && git -C ${shellQuote(root)} worktree remove ${shellQuote(path)} && git -C ${shellQuote(root)} branch -d ${shellQuote(branch)}`;
}

/** `merged into main · clean`: the state a cleanup depends on. */
export function worktreeState(worktree: FlockWorktree): string {
  return `${worktree.merged ? "merged" : "not merged"} into ${worktree.target} · ${worktree.dirty ? "uncommitted changes" : "clean"}`;
}

/** What a closed child leaves behind and how to remove it (UX-9). */
export function leftBehindLines(worktree: FlockWorktree): string[] {
  return [
    `Left behind: worktree ${worktree.path} on branch ${worktree.branch} (${worktreeState(worktree)}).`,
    `Clean up: ${cleanupCommand(worktree)}`,
    ...(worktree.merged && !worktree.dirty ? [] : ["Git refuses this until the branch is merged and the worktree is clean."]),
  ];
}

/**
 * Remove a merged, clean worktree of a closed child: its `node_modules` link, then `git worktree remove` and `git branch -d`
 * (never forced). The state is checked again first. Returns why it was kept, or undefined once removed.
 */
export function pruneFlockWorktree(worktree: FlockWorktree, liveCwds: readonly string[] = []): string | undefined {
  const now = inspectWorktree(worktree.root, worktree.target, worktree.path, worktree.branch, liveCwds);
  if (now.live) return "a child is running in it";
  if (now.dirty) return "it has uncommitted changes";
  if (!now.merged) return `not merged into ${now.target}`;
  try {
    const link = join(now.path, "node_modules");
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
    gitOut(now.root, "worktree", "remove", now.path);
    gitOut(now.root, "branch", "-d", now.branch);
  } catch (error) {
    return String((error as { stderr?: string }).stderr || (error as Error).message).trim();
  }
}
