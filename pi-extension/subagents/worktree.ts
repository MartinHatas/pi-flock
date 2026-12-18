import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { canonicalDir } from "./agents.ts";
import { flair, QUACK } from "./flair.ts";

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
export type FlockWorktree = { path: string; branch: string; root: string; target: string; merged: boolean; dirty: string | undefined; live: boolean; changed?: true; signal?: MergeSignal; tip?: string };
/** WT-1: why a branch counts as merged (mergeSignalG); `tip`: the branch's commit it was checked at. */
export type MergeSignal = "ancestor" | "upstream-gone+squash" | "mr-merged";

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
  const { signal, tip } = yield* mergeSignalG(root, branch);
  const live = liveCwds.some((cwd) => inside(canonicalDir(cwd), path));
  return { path, branch, root, target, merged: !!signal, dirty, live, ...(signal ? { signal } : {}), ...(tip ? { tip } : {}) };
}

// ── WT-1: merged detection, one function for the manual prune and the auto-prune. The network (a fetch, glab/gh) runs
// only in probeRemote, async and bounded; what it learns is kept per branch tip, and the scan reads it from there. ──
type RemoteEvidence = { goneAfterPush?: true; mrMerged?: true };
// shortcut: never trimmed (a few bytes per probed branch tip, this process only); bound it if a lead ever probes thousands.
const remoteEvidence = new Map<string, RemoteEvidence>();
const evidenceKey = (root: string, branch: string, tip: string) => `${root}\0${branch}\0${tip}`;
const addEvidence = (root: string, branch: string, tip: string, add: RemoteEvidence) => {
  const key = evidenceKey(root, branch, tip);
  remoteEvidence.set(key, { ...remoteEvidence.get(key), ...add });
};

/**
 * Whether `branch` is merged into the main checkout's HEAD, and why: `ancestor` (its tip is in HEAD);
 * `upstream-gone+squash` (its upstream was at this very tip until a fetch --prune found it gone, and HEAD already
 * holds its changes: the commit-tree + git cherry squash check); `mr-merged` (a merged MR/PR's head is this tip).
 * Any failure or doubt: no signal (not merged).
 */
function* mergeSignalG(root: string, branch: string): GitScan<{ signal?: MergeSignal; tip?: string }> {
  let tip: string;
  try { tip = yield* gitOutG(root, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`); } catch { return {}; }
  if (yield* gitOkG(root, "merge-base", "--is-ancestor", tip, "HEAD")) return { signal: "ancestor", tip };
  const seen = remoteEvidence.get(evidenceKey(root, branch, tip));
  if (seen?.mrMerged) return { signal: "mr-merged", tip };
  if (seen?.goneAfterPush && (yield* squashMergedG(root, tip))) return { signal: "upstream-gone+squash", tip };
  return { tip };
}

/** HEAD holds the changes of `tip` (a squash merge): one commit of tip's tree on their merge base, and git cherry calls it applied (`-`). */
function* squashMergedG(root: string, tip: string): GitScan<boolean> {
  try {
    const base = yield* gitOutG(root, "merge-base", "HEAD", tip);
    // A throwaway object (gc removes it); the identity only makes commit-tree work without the user's config.
    const probe = yield* gitOutG(root, "-c", "user.name=pi-flock", "-c", "user.email=pi-flock@localhost", "commit-tree", `${tip}^{tree}`, "-p", base, "-m", "_");
    const lines = (yield* gitOutG(root, "cherry", "HEAD", probe)).split("\n").filter(Boolean);
    return lines.length === 1 && lines[0].startsWith("-");
  } catch {
    return false;
  }
}

/** WT-1: how long one network call (fetch, glab, gh) of a probe may take. */
export const REMOTE_PROBE_TIMEOUT_MS = 10_000;
const NO_PROMPTS = { GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", NO_PROMPT: "1" };
/**
 * One command, killed with its whole process group at `timeoutMs` or on `signal` (an ssh under git fetch, or a shell's
 * child, would otherwise keep the pipes and the wait open). Rejects on any failure; never prompts.
 */
function runBounded(cmd: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    // Its own process group (execFile ignores `detached`), so the kill reaches its children too.
    const child = spawn(cmd, args, { cwd, detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...NO_PROMPTS } });
    let out = "";
    const done = (error?: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (error) reject(error);
      else resolve(out);
    };
    function stop() {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      done(new Error("timed out or aborted"));
    }
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
      if (out.length > 16 * 1024 * 1024) stop();
    });
    child.on("error", done);
    child.on("close", (code) => done(code === 0 ? undefined : new Error(`${cmd} exited with ${code}`)));
  });
}

/** The CLI that knows the remote's host: glab for a GitLab host, gh for a GitHub one, else none. */
function reviewCli(url: string): "glab" | "gh" | undefined {
  const host = (url.match(/^[a-z+]+:\/\/(?:[^@/]*@)?([^/:]+)/i) ?? url.match(/^(?:[^@/]*@)?([^/:]+):/))?.[1]?.toLowerCase() ?? "";
  if (host.includes("gitlab")) return "glab";
  if (host === "github.com" || host.includes("github")) return "gh";
}

/** The merged MR/PR heads of `branch` the CLI lists; throws when it can't say (missing, auth, timeout, odd JSON). */
async function mergedHeads(cli: "glab" | "gh", root: string, branch: string, timeoutMs: number, signal?: AbortSignal): Promise<string[]> {
  const args = cli === "glab" ? ["mr", "list", "--source-branch", branch, "--merged", "-F", "json"] : ["pr", "list", "--head", branch, "--state", "merged", "--json", "headRefOid"];
  const list = JSON.parse(await runBounded(cli, args, root, timeoutMs, signal));
  if (!Array.isArray(list)) throw new Error("not a list");
  return list.map((item) => {
    const sha = item?.[cli === "glab" ? "sha" : "headRefOid"];
    if (typeof sha !== "string" || !sha) throw new Error("no head sha");
    return sha;
  });
}

/**
 * WT-1: what the remote knows about `branches` of the repo at `root` (their tips kept as evidence for mergeSignalG):
 * one bounded `git fetch --prune --all` (when one of them has a remote-tracking ref) and, per branch, the merged MRs
 * via glab or gh when the remote's host matches. A failure or timeout only means no evidence: never merged by it.
 */
export async function probeRemote(root: string, branches: readonly string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? REMOTE_PROBE_TIMEOUT_MS;
  const git = (...args: string[]) => runBounded("git", ["-C", root, ...args], root, timeoutMs, opts.signal);
  const heads = async () => new Map((await git("for-each-ref", "--format=%(refname:short)%00%(objectname)%00%(upstream)%00%(upstream:track)%00%(upstream:remotename)", "refs/heads/"))
    .split("\n").filter(Boolean).map((line) => { const [name, tip, upstream, track, remote] = line.split("\0"); return [name, { tip, upstream, track, remote }] as const; }));
  const remoteRefs = async () => new Map((await git("for-each-ref", "--format=%(refname)%00%(objectname)", "refs/remotes/")).split("\n").filter(Boolean).map((line) => line.split("\0") as [string, string]));
  const before = await heads();
  const tracked = await remoteRefs();
  // The tip each upstream had before the fetch: gone only counts for a branch pushed exactly as it is now.
  const pushed = new Map(branches.flatMap((branch) => {
    const head = before.get(branch);
    return head?.upstream && tracked.get(head.upstream) === head.tip ? [[branch, head.tip] as const] : [];
  }));
  if (pushed.size) {
    try {
      await git("fetch", "--prune", "--all", "--quiet");
      const after = await heads();
      for (const [branch, tip] of pushed) if (after.get(branch)?.track === "[gone]" && after.get(branch)?.tip === tip) addEvidence(root, branch, tip, { goneAfterPush: true });
    } catch {} // No fetch: no gone evidence.
  }
  const urls = new Map<string, string | undefined>();
  for (const branch of branches) {
    const head = before.get(branch);
    if (!head || opts.signal?.aborted) continue;
    const remote = head.remote || "origin";
    if (!urls.has(remote)) urls.set(remote, await git("remote", "get-url", remote).then((url) => url.trim(), () => undefined));
    const cli = reviewCli(urls.get(remote) ?? "");
    if (!cli) continue;
    try {
      if ((await mergedHeads(cli, root, branch, timeoutMs, opts.signal)).includes(head.tip)) addEvidence(root, branch, head.tip, { mrMerged: true });
    } catch {} // Unknown: no evidence.
  }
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
export function flockWorktreesAsync(cwds: Iterable<string>, liveCwds: readonly string[] = [], opts: { strict?: boolean; timeoutMs?: number; within?: string } = {}): Promise<FlockWorktree[]> {
  return runScanAsync(flockWorktreesG([...cwds], liveCwds, opts.within && canonicalDir(opts.within), !!opts.strict), opts.timeoutMs);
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
  // WT-1: plain ancestry reads as before; a squash or MR merge names its signal.
  const how = worktree.signal && worktree.signal !== "ancestor" ? ` (${worktree.signal})` : "";
  return `${worktree.merged ? "merged" : "not merged"} into ${worktree.target}${how} · ${worktree.dirty ?? "clean"}`;
}

/** What a closed child leaves behind and how to remove it (UX-9). No shell command: only the prune checks what it deletes. */
export function leftBehindLines(worktree: FlockWorktree): string[] {
  return [
    `Left behind: worktree ${worktree.path} on branch ${worktree.branch} (${worktreeState(worktree)}).`,
    "Clean up: /flock worktrees (dashboard w) prunes it once the branch is merged and the worktree is clean.",
  ];
}

export const ALREADY_PRUNED = "already pruned";
/**
 * Remove a merged, clean worktree of a closed child: its `node_modules` link (the link only, never its target), then
 * `git worktree remove` (never forced), then its branch. The state is checked again first, all synchronously, so no
 * other prune can run between the check and the removal. The branch: `git branch -d` for an `ancestor` merge; for a
 * squash or MR merge (which -d refuses), `git update-ref -d refs/heads/<branch> <tip>`, deleting it only while it
 * still points at the tip the merge was confirmed for, and its `branch.<name>` config. A listed `tip`/`signal` must
 * still hold. Returns why it was kept, or undefined once removed.
 */
export function pruneFlockWorktree(worktree: FlockWorktree, liveCwds: readonly string[] = []): string | undefined {
  if (worktree.changed) return keepReason(worktree);
  // Gone since the list (the other of a manual prune and the sweep got there first): nothing to do, nothing failed.
  if (!existsSync(worktree.path)) return ALREADY_PRUNED;
  const now = runScanSync(inspectWorktreeG(worktree.root, worktree.target, worktree.path, worktree.branch, liveCwds));
  const kept = keepReason(now);
  if (kept) return kept;
  if (worktree.tip && now.tip !== worktree.tip) return "branch moved since the list";
  if (worktree.signal && now.signal !== worktree.signal) return "merge state changed since the list";
  // Still on the branch flock made: a switch since the list must not get someone's own branch deleted.
  let current: string;
  try { current = gitOut(now.path, "symbolic-ref", "--quiet", "--short", "HEAD"); } catch { current = "a detached HEAD"; }
  if (current !== now.branch || !ownsBranch(now.path, current)) return `not flock's (branch changed to ${current})`;
  try {
    const link = join(now.path, "node_modules");
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
    gitOut(now.root, "worktree", "remove", now.path);
    if (now.signal === "ancestor") gitOut(now.root, "branch", "-d", now.branch);
    else {
      gitOut(now.root, "update-ref", "-d", `refs/heads/${now.branch}`, now.tip!);
      // Its upstream settings; none set is fine.
      gitOk(now.root, "config", "--remove-section", `branch.${now.branch}`);
    }
  } catch (error) {
    return String((error as { stderr?: string }).stderr || (error as Error).message).trim();
  }
}

/** WT-1: one auto-prune's outcome per worktree: removed (with the signal and the branch tip it deleted) or kept and why. */
export type AutoPruneReceipt = {
  removed: Array<{ path: string; branch: string; signal: MergeSignal; tip: string }>;
  kept: Array<{ path: string; branch: string; reason: string }>;
};

/**
 * WT-1: prune the flock worktrees of the repos of `cwds` (only the one holding `within`, if given) that are merged,
 * clean, idle and flock's, each through `prune` (flock's checked prune). Worktrees that are clean and idle but not
 * merged by ancestry get one probeRemote per repo first; then a fresh scan decides. One failure never stops the rest;
 * `signal` stops it between worktrees. Never throws.
 */
export async function autoPruneWorktrees(cwds: readonly string[], opts: { live: () => readonly string[]; prune: (worktree: FlockWorktree) => string | undefined; within?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<AutoPruneReceipt> {
  const receipt: AutoPruneReceipt = { removed: [], kept: [] };
  const scan = () => flockWorktreesAsync(cwds, opts.live(), { within: opts.within });
  let list: FlockWorktree[];
  try {
    list = await scan();
    const unsure = list.filter((worktree) => !worktree.changed && !worktree.live && !worktree.dirty && !worktree.merged);
    for (const root of new Set(unsure.map((worktree) => worktree.root))) {
      if (opts.signal?.aborted) return receipt;
      await probeRemote(root, unsure.filter((worktree) => worktree.root === root).map((worktree) => worktree.branch), { timeoutMs: opts.timeoutMs, signal: opts.signal }).catch(() => {});
    }
    // Read again after the probes: children, changes and branches may have moved meanwhile.
    if (unsure.length) list = await scan();
  } catch {
    return receipt;
  }
  for (const worktree of list) {
    if (opts.signal?.aborted) break;
    let reason = keepReason(worktree);
    if (!reason) {
      // One prune per turn of the event loop: the lead stays responsive through a long sweep.
      await new Promise((resolve) => setImmediate(resolve));
      try { reason = opts.prune(worktree); } catch { reason = "prune failed"; }
    }
    if (reason) receipt.kept.push({ path: worktree.path, branch: worktree.branch, reason });
    else receipt.removed.push({ path: worktree.path, branch: worktree.branch, signal: worktree.signal!, tip: worktree.tip! });
  }
  return receipt;
}

/** A keep reason fit for the Feed: flock's own words pass; anything else (git's error text, with its paths) doesn't. */
const feedReason = (reason: string) => (/^(not |a child is running|already pruned|branch moved|merge state changed)/.test(reason) ? reason : "removal failed (see /fl worktrees)");
/**
 * WT-1: the one Feed line of an auto-prune that removed something: `🧹 auto-pruned 2 worktrees: …/a (mr-merged), …`;
 * the detail has each worktree's receipt (signal and the deleted tip, to restore the branch) or keep reason. Basenames only.
 */
export function autoPruneEvent(receipt: AutoPruneReceipt) {
  const count = receipt.removed.length;
  const text = `auto-pruned ${count} worktree${count === 1 ? "" : "s"}: ${receipt.removed.map((item) => `…/${basename(item.path)} (${item.signal})`).join(", ")}`;
  const detail = [
    ...receipt.removed.map((item) => `removed …/${basename(item.path)} · ${item.branch} · ${item.signal} · tip ${item.tip} (restore: git branch ${item.branch} ${item.tip})`),
    ...receipt.kept.map((item) => `kept …/${basename(item.path)} · ${item.branch}: ${feedReason(item.reason)}`),
  ].join("\n");
  return { kind: "note" as const, level: "info" as const, text: flair(`${QUACK.swept} ${text}`, text), detail };
}
