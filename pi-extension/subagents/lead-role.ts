import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readGoal } from "./goal.ts";
import { PROGRESS_CHANGED } from "./progress.ts";
import { recordEvent } from "./events.ts";

/** LD-1/LD-3: the lead's role in its system prompt, and a nudge when it keeps changing a repository itself. */

export const LEAD_ROLE =
  "Lead role: recon (read-only), plan, delegate, review, merge, release, deploy. Do not create or edit source, config or docs in any repository yourself, except one-line fixes the user asks for and release bookkeeping (CHANGELOG/tag). Everything else goes to a child, including new repos and deploy repos. Never print secrets in your own transcript.";
/** Counted changes per repo between two nudges. */
export const NUDGE_EVERY = 3;
const NUDGE_TYPE = "flock_lead_nudge";

/** The `flock_lead_role` section; `leadMay` is what the user also allows the lead (`/flock goal lead-may`). */
export function leadRoleSection(leadMay: string[] = []): string {
  return leadMay.length ? `${LEAD_ROLE}\nThe user also allows the lead (JSON data): ${JSON.stringify(leadMay)}` : LEAD_ROLE;
}

/** One change the lead made: what it did, in which repository, and to which file when it names one. */
export type LeadChange = { action: string; repo: string; file?: string };
export type GitRootOf = (path: string) => string | undefined;

const rootCache = new Map<string, string>();
/** Nearest directory holding a `.git` dir or file. Only hits are cached, so a repo cloned later is still found. */
export function gitRootOf(path: string): string | undefined {
  const seen: string[] = [];
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    const cached = rootCache.get(dir);
    const root = cached ?? (existsSync(join(dir, ".git")) ? dir : undefined);
    if (root) {
      for (const item of seen) rootCache.set(item, root);
      return root;
    }
    seen.push(dir);
    if (dirname(dir) === dir) return;
  }
}

const expand = (cwd: string, path: string) => resolve(cwd, path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

/**
 * Classifies one of the lead's tool calls: the repository changes it makes. Pure apart from `rootOf`.
 * `edit`/`write`, and `bash` with sed -i, cp, mv, rm, tee, npm|pnpm version|publish, `>`/`>>`, git that rewrites files
 * (apply, am, restore, cherry-pick, revert, rm, mv, checkout -- <file>) and python/node scripts that write a named file.
 * Git that integrates or cleans up children's work (merge, commit, push, tag, worktree, branch) is no change.
 * A target outside every git work tree is no change.
 */
export function classifyLeadCall(toolName: string, input: Record<string, unknown> | undefined, cwd: string, rootOf: GitRootOf = gitRootOf): LeadChange[] {
  let targets: Array<{ action: string; path: string; file?: boolean }> = [];
  if (toolName === "edit" || toolName === "write") {
    const path = input?.path ?? input?.file_path;
    if (typeof path === "string" && path) targets = [{ action: toolName, path: expand(cwd, path), file: true }];
  } else if (toolName === "bash" && typeof input?.command === "string") {
    targets = bashTargets(input.command, cwd);
  }
  const changes: LeadChange[] = [];
  for (const { action, path, file } of targets) {
    const repo = rootOf(path);
    if (repo) changes.push({ action, repo, ...(file ? { file: path } : {}) });
  }
  return changes;
}

const HEREDOC = /(?<!<)<<(?!<)-?\s*['"]?([\w.-]+)['"]?/;
/** Heredoc bodies are data, not commands: each moves to `bodies`, leaving a `\x01<index>\x01` mark after its opener. */
function dropHeredocs(command: string): { command: string; bodies: string[] } {
  const out: string[] = [];
  const bodies: string[] = [];
  let end: string | undefined;
  for (const line of command.split("\n")) {
    if (end !== undefined) {
      if (line.trim() === end) end = undefined;
      else bodies[bodies.length - 1] += `${line}\n`;
      continue;
    }
    end = line.match(HEREDOC)?.[1];
    out.push(end === undefined ? line : line.replace(HEREDOC, (opener) => `${opener} \x01${bodies.push("") - 1}\x01`));
  }
  return { command: out.join("\n"), bodies };
}

const GIT_CHANGES = ["apply", "am", "restore", "cherry-pick", "revert", "rm", "mv"];
const SCRIPT_WRITES = /open\([^)]*['"][wax]\+?['"]|write_text|write_bytes|writeFile|appendFile/;
// shortcut: a writing script counts every quoted `name.ext` literal it holds, read or written; parse writes if this over-counts.
const scriptFiles = (script: string) =>
  SCRIPT_WRITES.test(script) ? [...script.matchAll(/['"]([\w./~-]*[\w-]\.[A-Za-z]\w*)['"]/g)].map(([, file]) => file) : [];

// shortcut: no subshells, `bash -c` or xargs; extend when the nudge misses real lead edits.
function bashTargets(command: string, startCwd: string): Array<{ action: string; path: string; file?: boolean }> {
  const quoted: string[] = [];
  // Quoted text can't split commands or redirect; it comes back as plain tokens.
  const { command: code, bodies } = dropHeredocs(command);
  const masked = code.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (text) => `\0${quoted.push(text.slice(1, -1)) - 1}\0`);
  const unmask = (token: string) => token.replace(/\0(\d+)\0/g, (_, i) => quoted[Number(i)]);
  const targets: Array<{ action: string; path: string; file?: boolean }> = [];
  let cwd = startCwd;
  // A lone `&` separates commands; the `&` of `2>&1` or `&>` does not.
  for (const segment of masked.split(/&&|\|\||[;|\n]|(?<![<>])&(?!>)/)) {
    // `2>&1` and `>&2` name no file: the target class stops at `&`.
    for (const [, target] of segment.matchAll(/>>?\s*([^\s;&|<>()]+)/g)) targets.push({ action: "redirect", path: expand(cwd, unmask(target)), file: true });
    const heredocs = [...segment.matchAll(/\x01(\d+)\x01/g)].map(([, i]) => bodies[Number(i)]);
    const words = segment.replace(/\x01\d+\x01/g, " ").replace(/[\d&]*(?:>>?|<<?<?-?)\s*(?:&\d*-?|[^\s;&|<>()]+)?/g, " ").trim().split(/\s+/).map(unmask).filter(Boolean);
    while (words.length && (/^\w+=/.test(words[0]) || words[0] === "sudo" || words[0] === "(" || words[0] === "{")) words.shift();
    const [name, ...args] = words;
    const operands = args.filter((arg) => !arg.startsWith("-"));
    const last = operands.at(-1);
    if (name === "cd") cwd = expand(cwd, args[0] ?? "~");
    else if (name === "git") {
      let dir = cwd;
      let i = 0;
      for (; args[i]?.startsWith("-"); i++) {
        if (args[i] === "-C") dir = expand(cwd, args[++i] ?? ".");
        else if (args[i] === "-c") i++;
      }
      if (GIT_CHANGES.includes(args[i]) || (args[i] === "checkout" && args.includes("--"))) targets.push({ action: args[i], path: dir });
    } else if (name === "sed" && args.some((arg) => /^-[^-]*i/.test(arg) || arg.startsWith("--in-place")) && last) {
      targets.push({ action: "sed", path: expand(cwd, last), file: true });
    } else if ((name === "cp" || name === "mv") && last) {
      const into = args.indexOf("-t");
      targets.push({ action: name, path: expand(cwd, into >= 0 && args[into + 1] ? args[into + 1] : last), file: true });
    } else if (name === "rm" && last) targets.push({ action: "rm", path: expand(cwd, last), file: true });
    else if (name === "tee") for (const file of operands) targets.push({ action: "tee", path: expand(cwd, file), file: true });
    else if (/^(python3?|node)$/.test(basename(name ?? ""))) {
      const flag = args.findIndex((arg) => arg === "-c" || arg === "-e");
      const script = [...heredocs, flag >= 0 ? (args[flag + 1] ?? "") : ""].join("\n");
      for (const file of scriptFiles(script)) targets.push({ action: basename(name), path: expand(cwd, file), file: true });
    } else if ((name === "npm" || name === "pnpm") && (operands[0] === "version" || operands[0] === "publish")) targets.push({ action: operands[0], path: cwd });
  }
  return targets;
}

const BOOKKEEPING = ["changelog.md", "backlog.md"];
/**
 * Lead bookkeeping (CHANGELOG.md, BACKLOG.md), removing a child worktree's `node_modules` link and `lead-may` items never count.
 * An item names an action, a repo folder or a file name.
 */
export function isAllowedChange(change: LeadChange, leadMay: string[] = []): boolean {
  const file = change.file ? basename(change.file) : undefined;
  if (BOOKKEEPING.includes(file?.toLowerCase() ?? "")) return true;
  if (change.action === "rm" && /\/\.worktrees\/[^/]+\/node_modules$/.test(change.file ?? "")) return true;
  const names = [change.action, basename(change.repo), file].filter(Boolean).map((name) => name!.toLowerCase());
  return leadMay.some((item) => names.includes(item.trim().toLowerCase()));
}

/** Counted changes per repo root; `record` returns the repos due a nudge (every `NUDGE_EVERY` counted changes). */
export function createLeadEditCounter() {
  const counts = new Map<string, number>();
  return {
    counts,
    record(changes: LeadChange[], leadMay: string[] = []): Array<{ repo: string; count: number }> {
      const repos = new Set(changes.filter((change) => !isAllowedChange(change, leadMay)).map((change) => change.repo));
      return [...repos].flatMap((repo) => {
        const count = (counts.get(repo) ?? 0) + 1;
        counts.set(repo, count);
        return count % NUDGE_EVERY === 0 ? [{ repo, count }] : [];
      });
    },
    reset: () => counts.clear(),
    /** `lead edits: api 3 · web 1`, or undefined while nothing counted. */
    label: () => (counts.size ? `lead edits: ${[...counts].map(([repo, count]) => `${basename(repo)} ${count}`).join(" · ")}` : undefined),
  };
}

export const nudgeText = (repo: string, count: number) =>
  `You've made ${count} changes in ${repo}. Per the lead role, delegate this to a \`repo\` child (subagent) instead of continuing.`;

/** Lead only: the role section while flock mode is on, and the mutation nudge. Returns the dashboard label. */
export function registerLeadRole(pi: ExtensionAPI, flockOn: () => boolean): { editsLabel: () => string | undefined } {
  const counter = createLeadEditCounter();
  if (process.env.PI_SUBAGENT_SESSION) return { editsLabel: () => undefined };
  pi.on("session_start", () => counter.reset());
  pi.on("before_agent_start", (event, ctx) => {
    const options = (event as typeof event & { systemPromptOptions?: { sections: Record<string, string> } }).systemPromptOptions;
    if (!options) return;
    if (flockOn()) options.sections.flock_lead_role = leadRoleSection(readGoal(ctx)?.leadMay);
    else delete options.sections.flock_lead_role;
  });
  // Never blocks: it only counts and nudges.
  pi.on("tool_call", (event, ctx: ExtensionContext) => {
    if (!flockOn()) return;
    const { toolName, input } = event as { toolName: string; input?: Record<string, unknown> };
    const changes = classifyLeadCall(toolName, input, ctx.cwd);
    if (!changes.length) return;
    const due = counter.record(changes, readGoal(ctx)?.leadMay);
    for (const { repo, count } of due) {
      const text = nudgeText(repo, count);
      // DX-5: a feed event for the user, not a toast; the lead's model gets the nudge below.
      recordEvent({ kind: "note", level: "warn", text, detail: text });
      // Mid-run this lands after the current tool results, before the next LLM call of the same run.
      pi.sendMessage({ customType: NUDGE_TYPE, content: text, display: false, details: { repo, count } }, { triggerTurn: false, deliverAs: "steer" });
    }
    pi.events?.emit(PROGRESS_CHANGED, {});
  });
  return { editsLabel: counter.label };
}
