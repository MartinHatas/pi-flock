import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * TG-6: the diff behind a report's `branch@sha`, for the Telegram topic's 🧾 diff button: `git diff --stat` and
 * `git diff <default>...<sha>` (from the merge-base with the default branch), in the child's checkout. git runs with
 * execFile (no shell) and a timeout; only committed changes: nothing untracked, nothing outside the repo.
 */

/** TG-7 M3: `numstat` (`git diff --numstat`, a binary file `-\t-`) and `base` (what it is compared with) for the Mini App. */
export type ReportDiff = { stat: string; diff?: string; note?: string; numstat?: string; base?: string } | { error: string };
const DIFF_MAX_BYTES = 1_000_000;
const GIT_TIMEOUT_MS = 15_000;

/**
 * rv-38: git that runs nothing of the repo's or the machine's: no system config, no external diff, a plain pager, no
 * fsmonitor hook; the diff commands add `--no-textconv --no-ext-diff`. Aborted with the press (off, reload, quit).
 */
const GIT_ENV = () => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_EXTERNAL_DIFF;
  return env;
};
const SAFE_DIFF = ["--no-color", "--no-textconv", "--no-ext-diff"];

function git(cwd: string, args: string[], options: { maxBuffer?: number; signal?: AbortSignal } = {}): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile("git", ["-c", "core.fsmonitor=false", "-C", cwd, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: options.maxBuffer ?? 1_000_000, signal: options.signal, env: GIT_ENV() }, (error, stdout) => (error ? reject(error) : resolve(stdout))),
  );
}

/**
 * rv-44: a report's commit, whole: `sha` (hex only) resolved in `cwd` with the same hardened git; undefined when it
 * isn't a commit there, the checkout is gone, or a short sha is ambiguous (git refuses it).
 */
export function resolveCommit(cwd: string, sha: string): string | undefined {
  if (!/^[0-9a-f]{4,40}$/i.test(sha) || !existsSync(cwd)) return;
  try {
    const out = execFileSync("git", ["-c", "core.fsmonitor=false", "-C", cwd, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { encoding: "utf8", timeout: 3_000, env: GIT_ENV(), stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[0-9a-f]{40}$/.test(out) ? out : undefined;
  } catch {
    return;
  }
}

/** The repo's default branch: origin's HEAD, else main, else master. */
async function defaultBranch(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const origin = await git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { signal }).catch(() => "");
  for (const candidate of [origin.trim(), "main", "master", "origin/main", "origin/master"].filter(Boolean)) {
    if (await git(cwd, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], { signal }).then(() => true, () => false)) return candidate;
  }
}

export async function reportDiff(cwd: string, sha: string, options: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<ReportDiff> {
  const { maxBytes = DIFF_MAX_BYTES, signal } = options;
  if (signal?.aborted) return { error: "aborted" };
  // A hex sha only: never an option or a range from a message.
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) return { error: `${sha} isn't a commit` };
  if (!existsSync(cwd)) return { error: `the checkout ${cwd} is gone` };
  const commit = (await git(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { signal }).catch(() => "")).trim();
  if (signal?.aborted) return { error: "aborted" };
  if (!commit) return { error: `${sha} isn't a commit in ${cwd}` };
  const base = await defaultBranch(cwd, signal);
  if (signal?.aborted) return { error: "aborted" };
  if (!base) return { error: `no default branch (main, master or origin's) in ${cwd}` };
  const range = `${base}...${commit}`;
  try {
    const stat = (await git(cwd, ["diff", "--stat", ...SAFE_DIFF, range], { signal })).trimEnd();
    const numstat = (await git(cwd, ["diff", "--numstat", ...SAFE_DIFF, range], { signal })).trimEnd();
    try {
      const diff = await git(cwd, ["diff", ...SAFE_DIFF, range], { maxBuffer: maxBytes, signal });
      return { stat, diff, numstat, base };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { stat, numstat, base, note: `the diff is over ${Math.round(maxBytes / 1000)} kB: the stat only` };
      throw error;
    }
  } catch (error) {
    if (signal?.aborted) return { error: "aborted" };
    return { error: `git diff failed in ${cwd}: ${(error as Error).message.split("\n")[0]}` };
  }
}
