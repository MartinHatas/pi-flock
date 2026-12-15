import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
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

/** Directory and default-branch slug of a worktree for child `name`. */
export const worktreeSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "child";

/** Flock's mark in a worktree's own git dir (`<common dir>/worktrees/<id>/`), holding the branch flock created; git deletes it with the worktree. */
const FLOCK_MARK = "pi-flock-worktree";

/**
 * Why `branch` can't be a new worktree branch in the repo of `cwd`, or undefined when it can: not a valid branch name,
 * checked out in a worktree, already a local branch, or not matching `pattern` (config `worktrees.branchPattern`).
 * `cwd` undefined (a clone that doesn't exist yet): only the name and the pattern are checked.
 */
export function branchError(branch: string, cwd: string | undefined, pattern?: RegExp): string | undefined {
  // `--branch` expands `@{-1}` and the like; only a name that comes back unchanged is literal.
  const format = spawnSync("git", ["check-ref-format", "--branch", branch], { encoding: "utf8" });
  if (format.status !== 0 || format.stdout.trim() !== branch) return `"${branch}" is not a valid Git branch name.`;
  if (pattern && !pattern.test(branch)) return `"${branch}" does not match the configured worktrees.branchPattern ${pattern.source}.`;
  if (!cwd) return undefined;
  let entries: Array<{ path: string; branch?: string }>;
  try { entries = runScanSync(worktreeEntriesG(cwd)); }
  catch (error) { return `Could not read the branches of ${cwd}: ${String((error as { stderr?: string }).stderr || (error as Error).message).trim()}`; }
  const holder = entries.find((entry) => entry.branch === branch);
  if (holder) return `Branch ${branch} is already checked out in ${holder.path}.`;
  if (gitOk(cwd, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`)) return `Branch ${branch} already exists.`;
  return undefined;
}

/**
 * A new worktree `<main checkout>/.worktrees/<slug>-<id>` from committed HEAD, on `opts.branch` (checked with branchError
 * first; nothing is created when it fails) or a new `pi-intent/<slug>-<id>`. Flock's mark goes in the worktree's git dir.
 */
export function createIntentWorktree(cwd: string, name: string, opts: { branch?: string; pattern?: RegExp } = {}) {
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  if (git("rev-parse", "--is-inside-work-tree") !== "true") throw new Error("Intent isolation requires a Git checkout.");
  const subdirectory = relative(realpathSync(git("rev-parse", "--show-toplevel")), realpathSync(cwd));
  const commit = git("rev-parse", "--verify", "HEAD^{commit}");
  const id = `${worktreeSlug(name)}-${randomUUID().slice(0, 8)}`;
  // Git lists the main checkout first, including when invoked from a linked worktree.
  const [mainEntry, mainState] = git("worktree", "list", "--porcelain", "-z").split("\0");
  if (!mainEntry.startsWith("worktree ") || mainState === "bare") {
    throw new Error("A non-bare main checkout is required to store .worktrees/.");
  }
  const invalid = opts.branch === undefined ? undefined : branchError(opts.branch, cwd, opts.pattern);
  if (invalid) throw new Error(`${invalid} No worktree created.`);
  const root = realpathSync(mainEntry.slice("worktree ".length));
  const destination = join(root, ".worktrees");
  const path = join(destination, id);
  const branch = opts.branch ?? `pi-intent/${id}`;
  mkdirSync(destination, { recursive: true });
  if (realpathSync(destination) !== destination) throw new Error(".worktrees/ must not be a symlink.");
  const commonDir = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  ensureWorktreesIgnored(root, join(commonDir, "info", "exclude"));
  git("worktree", "add", "-b", branch, "--", path, commit);
  writeFileSync(join(gitOut(path, "rev-parse", "--absolute-git-dir"), FLOCK_MARK), `${branch}\n`);
  return { path, cwd: join(path, subdirectory), branch, base: commit };
}

/**
 * A flock-made worktree (see isFlockEntry) and what removing it would lose.
 * `target`: the main checkout's current branch (`HEAD` when detached); `merged`: the branch is in that HEAD;
 * `dirty`: why it isn't clean (undefined when clean); `live`: a running child works in it.
 * `changed`: flock made it, but it is now on another branch than the one flock created: not flock's, never pruned.
 */
export type FlockWorktree = { path: string; branch: string; root: string; target: string; merged: boolean; dirty: string | undefined; live: boolean; changed?: true };

const gitOut = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitOk = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { stdio: "ignore" }).status === 0;
const inside = (dir: string, path: string) => dir === path || dir.startsWith(`${path}/`);

const execFileAsync = promisify(execFile);
type GitRunner = (cwd: string, args: string[]) => Promise<string>;
export const runGit: GitRunner = async (cwd, args) => (await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout;

/**
 * True when the worktree's branch has commits, all of them are in the source
 * checkout's HEAD, and nothing is left uncommitted except an untracked
 * `node_modules` symlink. Any git error means "not merged". The lead's row and
 * the child's own card both use it, so they agree on `done · not merged`.
 */
export async function isWorktreeMerged(cwd: string, sourceCwd: string, git: GitRunner = runGit): Promise<boolean> {
  try {
    const dirty = (await git(cwd, ["status", "--porcelain"])).split("\n").filter((line) => line && line !== "?? node_modules");
    if (dirty.length) return false;
    const head = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    // The oldest HEAD reflog entry is the commit the worktree was created at; no new commits → nothing merged.
    const base = (await git(cwd, ["reflog", "show", "--format=%H", "HEAD"])).trim().split("\n").at(-1);
    if (!base || base === head) return false;
    await git(sourceCwd, ["merge-base", "--is-ancestor", head, "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

// ── The flock worktree scan, once: each git call is yielded, so one code path runs synchronously (the TUI tab, the
// prune's re-check) or asynchronously with timeouts (MA-16 rv-62: the Mini App's refresh, off Pi's event loop). ──
/** A git call: its stdout (throws when it fails), or with `ok`, whether it succeeded. */
type GitCall = { cwd: string; args: string[]; ok?: true };
type GitScan<T> = Generator<GitCall, T, string | boolean>;
function* gitOutG(cwd: string, ...args: string[]): GitScan<string> {
  return (yield { cwd, args }) as string;
}
function* gitOkG(cwd: string, ...args: string[]): GitScan<boolean> {
  return (yield { cwd, args, ok: true }) as boolean;
}
/** Runs a scan with blocking git calls. */
export function runScanSync<T>(scan: GitScan<T>): T {
  let step = scan.next();
  while (!step.done) {
    const call = step.value;
    let value: string | boolean;
    try {
      value = call.ok ? gitOk(call.cwd, ...call.args) : gitOut(call.cwd, ...call.args);
    } catch (error) {
      step = scan.throw(error);
      continue;
    }
    step = scan.next(value);
  }
  return step.value;
}
/** rv-62: how long one git call of an async scan may take. */
export const GIT_SCAN_TIMEOUT_MS = 10_000;
/** Runs a scan with async git calls (each with a timeout): the event loop stays free. */
export async function runScanAsync<T>(scan: GitScan<T>, timeoutMs = GIT_SCAN_TIMEOUT_MS): Promise<T> {
  let step = scan.next();
  while (!step.done) {
    const call = step.value;
    let value: string | boolean;
    try {
      const out = await execFileAsync("git", ["-C", call.cwd, ...call.args], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
      value = call.ok ? true : out.stdout.trim();
    } catch (error) {
      // A check that failed is a no (as gitOk); one that timed out is no answer: the scan fails.
      if (call.ok && !(error as { killed?: boolean }).killed) value = false;
      else {
        step = scan.throw(error);
        continue;
      }
    }
    step = scan.next(value);
  }
  return step.value;
}

/** The repo's worktrees from `git worktree list`; the main checkout comes first. */
function* worktreeEntriesG(cwd: string): GitScan<Array<{ path: string; branch?: string }>> {
  return (yield* gitOutG(cwd, "worktree", "list", "--porcelain", "-z")).split("\0\0").filter((record) => record.replace(/\0/g, "")).map((record) => {
    const fields = record.split("\0");
    return {
      path: fields.find((field) => field.startsWith("worktree "))?.slice("worktree ".length) ?? "",
      branch: fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length),
    };
  });
}

/**
 * Why removing the worktree would lose files, or undefined when it is clean. `git worktree remove` deletes ignored files
 * without `--force`, so they count too; only a `node_modules` symlink is exempt (the prune unlinks it, leaving its target).
 */
function* dirtyReasonG(path: string): GitScan<string | undefined> {
  const reasons = new Set<string>();
  try {
    for (const line of (yield* gitOutG(path, "status", "--porcelain", "--ignored", "--untracked-files=normal")).split("\n")) {
      if (!line) continue;
      const code = line.slice(0, 2);
      // A directory is listed with a trailing slash; a symlink never is.
      if (line.slice(3).replace(/\/$/, "") === "node_modules" && (code === "??" || code === "!!")) {
        if (lstatSync(join(path, "node_modules")).isSymbolicLink()) continue;
        reasons.add("node_modules is not a symlink");
      } else reasons.add(code === "!!" ? "ignored files" : "uncommitted changes");
    }
  } catch {
    // A missing or broken worktree counts as dirty, so it is never pruned.
    return "git status failed";
  }
  return reasons.size ? [...reasons].join(", ") : undefined;
}

function* inspectWorktreeG(root: string, target: string, path: string, branch: string, liveCwds: readonly string[]): GitScan<FlockWorktree> {
  const dirty = yield* dirtyReasonG(path);
  const merged = yield* gitOkG(root, "merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD");
  const live = liveCwds.some((cwd) => inside(canonicalDir(cwd), path));
  return { path, branch, root, target, merged, dirty, live };
}

/** The branch in flock's mark of the worktree at `path` (its `.git` file names its git dir); undefined without a mark. */
function markedBranch(path: string): string | undefined {
  try {
    const gitDir = readFileSync(join(path, ".git"), "utf8").match(/^gitdir: (.+)$/m)?.[1]?.trim();
    const mark = gitDir && join(resolve(path, gitDir), FLOCK_MARK);
    return mark && existsSync(mark) ? readFileSync(mark, "utf8").trim() : undefined;
  } catch {
    return undefined;
  }
}

const inWorktreesDir = (root: string, path: string) => dirname(path) === join(root, ".worktrees");
/** Flock owns `branch` in the worktree at `path`: a `pi-intent/*` branch (all flock versions), or the branch its mark names. */
const ownsBranch = (path: string, branch: string) => branch.startsWith("pi-intent/") || markedBranch(path) === branch;

/**
 * A flock-made worktree: `<main checkout>/.worktrees/<dir>` on a branch flock owns (ownsBranch). A user's own worktree,
 * or a flock worktree someone switched to another branch, is not.
 */
const isFlockEntry = (root: string, { path, branch }: { path: string; branch?: string }) =>
  !!branch && inWorktreesDir(root, path) && ownsBranch(path, branch);

/**
 * Flock-made worktrees of the repos containing `cwds`, once each (only the one holding `within`, if given). A repo git
 * can't read is skipped; rv-62 `strict`: it fails the scan instead (a dir that no longer exists is no repo: skipped).
 */
function* flockWorktreesG(cwds: Iterable<string>, liveCwds: readonly string[], within: string | undefined, strict: boolean): GitScan<FlockWorktree[]> {
  const found = new Map<string, FlockWorktree>();
  const roots = new Set<string>();
  for (const cwd of cwds) {
    let entries: Array<{ path: string; branch?: string }>;
    try { entries = yield* worktreeEntriesG(cwd); } catch (error) {
      if (strict && existsSync(cwd)) throw error;
      continue;
    }
    const root = entries[0]?.path;
    if (!root || roots.has(root)) continue;
    roots.add(root);
    let target: string;
    try { target = (yield* gitOutG(root, "branch", "--show-current")) || "HEAD"; } catch { target = "HEAD"; }
    for (const { path, branch } of entries.slice(1)) {
      if (within && !inside(within, path)) continue;
      if (isFlockEntry(root, { path, branch })) found.set(path, yield* inspectWorktreeG(root, target, path, branch!, liveCwds));
      // Flock made it, but it's on another branch now: listed so the user sees why it stays.
      else if (!within && branch && inWorktreesDir(root, path) && markedBranch(path)) found.set(path, { ...(yield* inspectWorktreeG(root, target, path, branch, liveCwds)), changed: true });
    }
  }
  return [...found.values()];
}
/** Flock-made worktrees of the repos containing `cwds` (the TUI tab's list): blocking git calls. */
export function flockWorktrees(cwds: Iterable<string>, liveCwds: readonly string[] = [], within?: string): FlockWorktree[] {
  return runScanSync(flockWorktreesG(cwds, liveCwds, within, false));
}
/** rv-62: the same scan, async (each git call with a timeout); `strict`: a repo git can't read fails it. */
export function flockWorktreesAsync(cwds: Iterable<string>, liveCwds: readonly string[] = [], opts: { strict?: boolean; timeoutMs?: number } = {}): Promise<FlockWorktree[]> {
  return runScanAsync(flockWorktreesG([...cwds], liveCwds, undefined, !!opts.strict), opts.timeoutMs);
}

/** Main checkout of the flock-made worktree `cwd` lies in; undefined outside one or when git can't read it. One `git worktree list`. */
export function flockWorktreeRoot(cwd: string): string | undefined {
  try {
    const [main, ...others] = runScanSync(worktreeEntriesG(cwd));
    const dir = canonicalDir(cwd);
    return main && others.some((entry) => isFlockEntry(main.path, entry) && inside(dir, entry.path)) ? main.path : undefined;
  } catch {
    return undefined;
  }
}

/** The flock-made worktree `cwd` lies in, if any. */
export function flockWorktreeAt(cwd: string): FlockWorktree | undefined {
  return flockWorktrees([cwd], [], canonicalDir(cwd))[0];
}

/** Why a prune keeps the worktree (not flock's, a child running in it, not clean, not merged), or undefined when it can go. */
export function keepReason(worktree: Pick<FlockWorktree, "changed" | "live" | "dirty" | "merged" | "target">): string | undefined {
  if (worktree.changed) return "not flock's (branch changed)";
  if (worktree.live) return "a child is running in it";
  if (worktree.dirty) return `not clean: ${worktree.dirty}`;
  if (!worktree.merged) return `not merged into ${worktree.target}`;
}

export const canPrune = (worktree: FlockWorktree) => !keepReason(worktree);

/** `merged into main · clean`: the state a cleanup depends on; a dirty one names why (`ignored files`, …). */
export function worktreeState(worktree: FlockWorktree): string {
  if (worktree.changed) return "not flock's (branch changed)";
  return `${worktree.merged ? "merged" : "not merged"} into ${worktree.target} · ${worktree.dirty ?? "clean"}`;
}

/** What a closed child leaves behind and how to remove it (UX-9). No shell command: only the prune checks what it deletes. */
export function leftBehindLines(worktree: FlockWorktree): string[] {
  return [
    `Left behind: worktree ${worktree.path} on branch ${worktree.branch} (${worktreeState(worktree)}).`,
    "Clean up: /flock worktrees (dashboard w) prunes it once the branch is merged and the worktree is clean.",
  ];
}

/**
 * Remove a merged, clean worktree of a closed child: its `node_modules` link, then `git worktree remove` and `git branch -d`
 * (never forced). The state is checked again first. Returns why it was kept, or undefined once removed.
 */
export function pruneFlockWorktree(worktree: FlockWorktree, liveCwds: readonly string[] = []): string | undefined {
  if (worktree.changed) return keepReason(worktree);
  const now = runScanSync(inspectWorktreeG(worktree.root, worktree.target, worktree.path, worktree.branch, liveCwds));
  const kept = keepReason(now);
  if (kept) return kept;
  // Still on the branch flock made: a switch since the list must not get someone's own branch deleted.
  let current: string;
  try { current = gitOut(now.path, "symbolic-ref", "--quiet", "--short", "HEAD"); } catch { current = "a detached HEAD"; }
  if (current !== now.branch || !ownsBranch(now.path, current)) return `not flock's (branch changed to ${current})`;
  try {
    const link = join(now.path, "node_modules");
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
    gitOut(now.root, "worktree", "remove", now.path);
    gitOut(now.root, "branch", "-d", now.branch);
  } catch (error) {
    return String((error as { stderr?: string }).stderr || (error as Error).message).trim();
  }
}
