import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalDir } from "./agents.ts";
import { displayPath } from "./display.ts";

/** Where `repo:` clones land: `PI_FLOCK_WORKSPACE`, default `~/workspace`. */
export function workspaceRoot(): string {
  return canonicalDir(expandHome(process.env.PI_FLOCK_WORKSPACE?.trim() || "~/workspace"));
}

export function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** Repo name of a git URL (`https://host/group/name.git`, `git@host:group/name.git`, `file:///path/name.git`), or undefined. */
export function repoName(url: string): string | undefined {
  if (/\s/.test(url)) return undefined;
  let path: string | undefined;
  if (/^(https?|ssh|file):\/\//.test(url)) {
    try { path = new URL(url).pathname; } catch { return undefined; }
  } else path = url.match(/^[\w.-]+@[\w.-]+:(.+)$/)?.[1];
  const name = path?.replace(/\/+$/, "").split("/").pop()?.replace(/\.git$/, "");
  return name && name !== "." && name !== ".." && /^[\w.-]+$/.test(name) ? name : undefined;
}

// No credential prompt: a pane-less tool call can't answer it, so git fails fast instead.
const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0" });
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnv() }).trim();
// Network calls run async so a slow remote never freezes the lead's UI.
const gitAsync = async (cwd: string | undefined, ...args: string[]) =>
  (await promisify(execFile)("git", [...(cwd ? ["-C", cwd] : []), ...args], { encoding: "utf8", env: gitEnv(), timeout: 300_000 })).stdout.trim();

/** Error text of a failed git call: its stderr, not the whole command line. */
const gitError = (error: unknown) => String((error as { stderr?: string }).stderr || (error as Error).message).trim();

/** `…/name.git`, `…/name/` and `…/name` are one remote. */
const sameRemote = (url: string) => url.replace(/\/+$/, "").replace(/\.git$/, "");

/**
 * Plan a `repo:` spawn before approval: the clone path and the cwd. Throws on a bad URL, a `cwd` outside the clone,
 * or an existing directory that isn't a clone of `url`. Nothing is cloned or fetched here.
 */
export function planClone(url: string, cwd?: string): { path: string; cwd: string; exists: boolean } {
  const name = repoName(url);
  if (!name) throw new Error(`repo must be a git URL (https or ssh), got "${url}".`);
  const path = join(workspaceRoot(), name);
  const target = cwd ? resolve(expandHome(cwd)) : path;
  const inside = relative(path, target);
  if (inside === ".." || inside.startsWith("../") || isAbsolute(inside)) throw new Error(`cwd ${cwd} must be ${path} or lie inside it (the clone of ${url}).`);
  const exists = existsSync(path);
  if (exists) checkClone(url, path);
  return { path, cwd: target, exists };
}

/** Throw unless `path` is the root of a Git clone whose `origin` is `url`. */
function checkClone(url: string, path: string): void {
  let origin: string;
  // The clone's own origin, not that of a repo the folder happens to sit in.
  try { origin = canonicalDir(git(path, "rev-parse", "--show-toplevel")) === canonicalDir(path) ? git(path, "remote", "get-url", "origin") : ""; }
  catch { origin = ""; }
  if (!origin) throw new Error(`${path} exists but is not a Git clone with an origin. Move it, or pass its path as cwd without repo.`);
  if (sameRemote(origin) !== sameRemote(url)) throw new Error(`${path} is a clone of ${origin}, not ${url}. Remove or rename it, or set PI_FLOCK_WORKSPACE.`);
}

/**
 * Clone `url` into `path`, or fetch an existing clone. The checkout is checked again here, not only in `planClone`:
 * it may have appeared or changed while the launch waited for approval (A1-09). Rejects with a readable error.
 */
export async function ensureClone(url: string, path: string): Promise<"cloned" | "fetched"> {
  const exists = existsSync(path);
  if (exists) checkClone(url, path);
  try {
    if (exists) {
      await gitAsync(path, "fetch", "--quiet", "origin");
      return "fetched";
    }
    mkdirSync(dirname(path), { recursive: true });
    await gitAsync(dirname(path), "clone", "--quiet", "--", url, path);
    return "cloned";
  } catch (error) {
    throw new Error(exists ? `Could not fetch ${url} in ${displayPath(path)}: ${gitError(error)}` : `Could not clone ${url} into ${displayPath(path)}: ${gitError(error)}`);
  }
}

/** True for a Git checkout with no commit yet (fresh empty clone, or `git init` with nothing committed). */
export function hasNoCommits(cwd: string): boolean {
  if (!existsSync(cwd)) return false;
  const inside = spawnSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  if (inside.status !== 0 || inside.stdout.trim() !== "true") return false;
  return spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).status !== 0;
}

/** True when the remote answers with no refs at all. Unreachable or slow remotes count as not empty; the clone reports them. */
export async function remoteIsEmpty(url: string): Promise<boolean> {
  try { return (await gitAsync(undefined, "ls-remote", "--", url)) === ""; }
  catch { return false; }
}

/** The branch the remote's HEAD points to (the one a clone creates locally), or undefined when it can't be read. */
export async function remoteDefaultBranch(url: string): Promise<string | undefined> {
  try { return (await gitAsync(undefined, "ls-remote", "--symref", "--", url, "HEAD")).match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)?.[1]; }
  catch { return undefined; }
}

/** Resolve `context_files` (absolute or `~/`) and name any that are missing or unreadable. */
export function checkContextFiles(paths: string[]): { files: string[]; error?: string } {
  const files = paths.map((path) => expandHome(path.trim()));
  const bad = paths.filter((_, i) => {
    if (!isAbsolute(files[i])) return true;
    try { accessSync(files[i], constants.R_OK); return false; }
    catch { return true; }
  });
  return bad.length
    ? { files, error: `context_files must be absolute (or ~/) paths that exist and are readable. Not found or not readable: ${bad.join(", ")}` }
    : { files };
}

/** The work order with a `Read these first:` section listing `paths` (not their contents). */
export function withReadFirst(task: string, paths: readonly string[]): string {
  const unique = [...new Set(paths)];
  return unique.length ? `${task.trimEnd()}\n\nRead these first:\n${unique.map((path) => `- ${path}`).join("\n")}` : task;
}

export const EMPTY_REPO_PREVIEW = "Empty repository: no worktree; the first child works in the checkout";
export const EMPTY_REPO_ORDER =
  "This repository has no commits yet. Commit on a branch, push it and open a Draft MR/PR. " +
  "If `main` doesn't exist yet, ask the user with ask_question (audience: \"user\") before pushing the first commit to `main`.";

/** Detail lines of the launch preview. `model`: the launch's `Model:` line; `branch`: the new worktree's branch. */
export function launchPreviewLines(p: {
  agent: string; directory: string; intent?: string; clone?: string; clonePath?: string; empty: boolean; isolate: boolean; branch?: string; readFirst: readonly string[]; model: string; modelNotes?: readonly string[];
}): string[] {
  return [
    `Profile: ${p.agent}`,
    p.model,
    ...(p.modelNotes ?? []),
    ...(p.clone && p.clonePath ? [`Clone: ${p.clone} → ${displayPath(p.clonePath)}`] : []),
    `Directory: ${displayPath(p.directory)}`,
    ...(p.intent ? [`Intent: ${p.intent}`] : []),
    ...(p.empty ? [EMPTY_REPO_PREVIEW] : p.isolate ? ["Creates a branch and Git worktree under the main checkout’s .worktrees/ from committed HEAD.", ...(p.branch ? [`Branch: ${p.branch}`] : [])] : []),
    ...(p.readFirst.length ? ["Read first:", ...[...new Set(p.readFirst)].map((path) => `  ${displayPath(path)}`)] : []),
  ];
}
