/**
 * Review gate: whether a `reviewer` child checks a writing child's finished work before the lead sees the report.
 * Mode `off | ask | auto` (index.ts keeps `reviewGate.mode` current; off whenever flock mode is off).
 *
 * deliverPendingReport (orders.ts) asks gateReport about each terminal report. A report qualifies when its status is
 * done (not late, cancelled or unknown-order), the child is persistent and can write, and its Branch/commit names a
 * commit with commits past the child's base (the worktree's start commit, else the merge base with the default
 * branch) that no earlier review or skip already covered. A qualifying report is held, its file staying in the
 * child's `.reports/`, until the user decides (`ask`) or the reviewer launched (`auto`); the decision is saved in
 * `<registryDir>/reviews.json` before the report goes on with one trailer line, so a lead restart re-reads the file
 * and delivers it with the same trailer instead of asking again.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { askReview, type ReviewChoice } from "./approval.ts";
import { loadAgentDefaults } from "./agents.ts";
import { parseReportFields } from "./child-report.ts";
import { humanIds, oneLine } from "./display.ts";
import { childOrders } from "./orders.ts";
import { writeAtomic, type OrderReport, type ReportFields } from "./reports.ts";
import { readNameRegistry, readSubagentLoadout } from "./session.ts";
import { live, updateWidget, type ReviewRef, type RunningSubagent } from "./state.ts";

export const REVIEW_MODES = ["off", "ask", "auto"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];
export const nextReviewMode = (mode: ReviewMode): ReviewMode => REVIEW_MODES[(REVIEW_MODES.indexOf(mode) + 1) % REVIEW_MODES.length];
/** In auto, a child's fix loop gets this many reviews; the next one asks the user again. */
export const AUTO_REVIEW_ROUNDS = 3;

/** What index.ts launches: a `reviewer` named `name` (made unique) in `cwd` with `task`, running `review`. Resolves to its name. */
export type ReviewLaunch = { name: string; cwd: string; task: string; review: ReviewRef };

/** Shared with index.ts, which owns the switch and the launch path. Fields, never `export let` (Pi's loader freezes bindings). */
export const reviewGate = {
  mode: "off" as ReviewMode,
  /** The dialog's `a` always: switch to auto and persist it. */
  always: () => {},
  launch: (_spec: ReviewLaunch): Promise<string> => Promise.reject(new Error("no reviewer launcher")),
};

export type ReviewVerdict = "OK" | "OK with notes" | "BLOCK" | "unknown";
export type ReviewRecord = {
  id: string; child: string; re?: string; sha: string; base: string; branch?: string; round: number;
  /** starting: being launched; lost: its reviewer ended while the lead was away, with no result. */
  state: "starting" | "running" | "done" | "failed" | "lost";
  reviewer?: string; error?: string; note?: string;
  verdict?: ReviewVerdict; rawVerdict?: string; p0?: number; p1?: number; findings?: string[];
};
/** The user's (or auto's) decision on one held report, by `<child>/<report file>`. */
type Decision = { child: string; sha: string; review?: string; skipped?: "user" | "headless" };
type Store = { seq: number; reviews: Record<string, ReviewRecord>; decisions: Record<string, Decision> };

/** Stores by registry dir ("" for children without one: memory only). */
const stores = new Map<string, Store>();

function store(registryDir: string | undefined): Store {
  const key = registryDir ?? "";
  let found = stores.get(key);
  if (found) return found;
  found = { seq: 0, reviews: {}, decisions: {} };
  if (registryDir) {
    try {
      const saved = JSON.parse(readFileSync(join(registryDir, "reviews.json"), "utf8"));
      found = { seq: Number(saved?.seq) || 0, reviews: saved?.reviews ?? {}, decisions: saved?.decisions ?? {} };
    } catch {} // None yet, or unreadable: start empty.
  }
  stores.set(key, found);
  return found;
}

/** Save the store; a failure is shown, never thrown: the review goes on, only a restart would ask again. */
function save(registryDir: string | undefined): void {
  if (!registryDir) return;
  try {
    writeAtomic(join(registryDir, "reviews.json"), JSON.stringify(store(registryDir)));
  } catch (error) {
    live.ctx?.ui.notify(`Could not save review decisions in ${registryDir}: ${(error as Error).message}`, "warning");
  }
}

/** A new lead session reads the stores from disk again. */
export function forgetReviewStores(): void {
  stores.clear();
  held.clear();
}

const reviewNumber = (id: string) => Number(id.slice(3)) || 0;
/** A child's reviews, oldest first. */
export function childReviews(registryDir: string | undefined, child: string): ReviewRecord[] {
  return Object.values(store(registryDir).reviews).filter((record) => record.child === child).sort((a, b) => reviewNumber(a.id) - reviewNumber(b.id));
}

/** A review that asks for another round: BLOCK, any P0/P1, or still running. Failed and lost ones reviewed nothing. */
const unresolved = (record: ReviewRecord) => record.state === "starting" || record.state === "running" || record.verdict === "BLOCK" || !!record.p0 || !!record.p1;

/** This review's round in the child's fix loop (reviews since its last clean verdict, plus one) and the latest of them. */
function fixLoop(registryDir: string | undefined, child: string): { round: number; previous?: ReviewRecord } {
  const loop: ReviewRecord[] = [];
  for (const record of childReviews(registryDir, child).reverse()) {
    if (record.state === "failed" || record.state === "lost") continue;
    if (!unresolved(record)) break;
    loop.push(record);
  }
  return { round: loop.length + 1, previous: loop[0] };
}

// ── The trigger ──

const git = (cwd: string, ...args: string[]): string | undefined => {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return undefined;
  }
};

/** The child may change files: its launch allowlist (or, without a saved loadout, its profile) has edit or write, or no restriction. */
export function canWrite(child: Pick<RunningSubagent, "sessionFile" | "agent">): boolean {
  const loadout = readSubagentLoadout(child.sessionFile);
  const tools = loadout ? loadout.toolAllowlist : child.agent ? loadAgentDefaults(child.agent)?.tools ?? null : null;
  return tools === null || tools.split(",").some((tool) => ["edit", "write"].includes(tool.trim()));
}

/** Where the child's work starts: the worktree's start commit from the registry, else the merge base with the default branch. */
function reviewBase(child: Pick<RunningSubagent, "name" | "registryDir">, cwd: string, sha: string): string | undefined {
  const recorded = child.registryDir ? readNameRegistry(child.registryDir)[child.name]?.base : undefined;
  if (recorded && git(cwd, "rev-parse", "--verify", "--quiet", `${recorded}^{commit}`)) return recorded;
  for (const ref of ["origin/HEAD", "main", "master"]) {
    if (!git(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`)) continue;
    const base = git(cwd, "merge-base", ref, sha);
    if (base) return base;
  }
}

/** What a review of `sha` in the child's checkout covers. */
export type ReviewTarget = {
  child: string; cwd: string; registryDir?: string; sessionFile: string; re?: string; branch?: string;
  sha: string; base: string; commits: number; files: number; added: number; deleted: number;
  goal?: string; acceptance?: string; contractChanges?: string; round: number; previous?: ReviewRecord;
};

/** The commit `fields` names in `cwd`, its base and diff size; an error text when there is nothing to review. */
function target(child: RunningSubagent, fields: ReportFields | undefined, re: string | undefined): ReviewTarget | string {
  const cwd = child.cwd;
  if (!cwd) return "no checkout";
  if (!fields?.commit) return "no commit in Branch/commit";
  const sha = git(cwd, "rev-parse", "--verify", "--quiet", `${fields.commit}^{commit}`);
  if (!sha) return `commit ${fields.commit} not found in ${cwd}`;
  const base = reviewBase(child, cwd, sha);
  if (!base) return "no base commit (worktree start or default branch)";
  const commits = Number(git(cwd, "rev-list", "--count", `${base}..${sha}`)) || 0;
  const stat = git(cwd, "diff", "--shortstat", `${base}..${sha}`) ?? "";
  const count = (pattern: RegExp) => Number(stat.match(pattern)?.[1]) || 0;
  const order = re ? childOrders(child).get(re) : undefined;
  return {
    child: child.name, cwd, registryDir: child.registryDir, sessionFile: child.sessionFile, re, branch: fields.branch, sha, base, commits,
    files: count(/(\d+) files? changed/), added: count(/(\d+) insertions?/), deleted: count(/(\d+) deletions?/),
    goal: order?.goal, acceptance: order?.acceptance, contractChanges: fields.contractChanges,
    ...fixLoop(child.registryDir, child.name),
  };
}

/** The sha was reviewed (or is being reviewed), or its review skipped: a later done report on it doesn't ask again. A failed or lost review doesn't count. */
function covered(registryDir: string | undefined, child: string, sha: string): boolean {
  const { reviews, decisions } = store(registryDir);
  return Object.values(reviews).some((record) => record.child === child && record.sha === sha && record.state !== "failed" && record.state !== "lost")
    || Object.values(decisions).some((decision) => decision.child === child && decision.sha === sha && decision.skipped);
}

/** Trigger 2a–2e: the review target of a terminal report, or why it doesn't qualify. */
export function reviewTrigger(child: RunningSubagent, payload: OrderReport, late: boolean): ReviewTarget | string {
  if (payload.fields?.status !== "done") return "status not done";
  if (late || payload.status === "cancelled" || payload.status === "unknown-order") return "late, cancelled or unknown order";
  if (!child.persistent) return "one-shot child";
  if (!canWrite(child)) return "read-only profile";
  const found = target(child, payload.fields, payload.re);
  if (typeof found === "string") return found;
  if (!found.commits) return "no new commits";
  if (covered(child.registryDir, child.name, found.sha)) return "commit already reviewed";
  return found;
}

// ── Holding reports ──

type Held = { child: string; sessionFile: string; re?: string };
/** Reports held for a decision, by report file. */
const held = new Map<string, Held>();

/** Orders of a child whose report the gate holds: not open, not unreported (closeNote). */
export function heldReports(sessionFile: string): string[] {
  return [...held.values()].flatMap((entry) => (entry.sessionFile === sessionFile && entry.re ? [entry.re] : []));
}

const short = (sha: string) => sha.slice(0, 7);

function trailer(registryDir: string | undefined, decision: Decision): string {
  if (decision.skipped === "headless") return `Review skipped: no UI to ask. /flock review ${decision.child} starts one.`;
  if (decision.skipped) return "Review skipped by user.";
  const record = decision.review ? store(registryDir).reviews[decision.review] : undefined;
  if (!record || record.state === "failed") return `Review ${decision.review} could not start${record?.error ? `: ${oneLine(record.error)}` : ""}. /flock review ${decision.child} retries.`;
  if (record.state === "lost") return `Review ${record.id} was lost: its reviewer ended while the lead was away, with no verdict. /flock review ${decision.child} starts another.`;
  return `Review ${record.id} started (${record.reviewer}); wait for its verdict before merging.`;
}

/**
 * The gate for one terminal report (deliverPendingReport). `{ hold: true }`: keep the file, nothing is sent; `redeliver`
 * runs once the decision is saved. Otherwise deliver now, with `trailer` when a decision was made.
 */
export function gateReport(child: RunningSubagent, payload: OrderReport, file: string, late: boolean, redeliver: () => void): { hold: true } | { trailer?: string } {
  // Held: its decision (or the reviewer launch after it) is still running.
  if (held.has(file)) return { hold: true };
  const envelope = `${child.name}/${basename(file)}`;
  const decision = store(child.registryDir).decisions[envelope];
  if (decision) return { trailer: trailer(child.registryDir, decision) };
  if (reviewGate.mode === "off") return {};
  const found = reviewTrigger(child, payload, late);
  if (typeof found === "string") return {};
  held.set(file, { child: child.name, sessionFile: child.sessionFile, re: payload.re });
  updateWidget();
  void decide(found, envelope, file).then(redeliver, (error) => {
    held.delete(file);
    live.ctx?.ui.notify(`Review gate for ${child.name} failed: ${(error as Error)?.message ?? error}; the report goes on unreviewed.`, "warning");
    redeliver();
  });
  return { hold: true };
}

/** The dialog's summary of a review target. */
export function reviewSummary(found: ReviewTarget): string[] {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return [
    `${found.branch ? `${found.branch}@` : ""}${short(found.sha)} · ${plural(found.commits, "commit")} · ${plural(found.files, "file")} +${found.added} −${found.deleted}`,
    `Goal: ${found.goal ?? "(no Goal line in the order)"}`,
    ...(found.round > 1 ? [`Round ${found.round}${found.previous ? ` · previous ${verdictLine(found.previous)}` : ""}`] : []),
  ];
}

async function decide(found: ReviewTarget, envelope: string, file: string): Promise<void> {
  const auto = reviewGate.mode === "auto" && found.round <= AUTO_REVIEW_ROUNDS;
  const title = `${found.child}${found.re ? ` · ${found.re}` : ""}${reviewGate.mode === "auto" && !auto ? ` · round ${found.round}, auto paused` : ""}`;
  const choice: ReviewChoice = auto ? { action: "review" } : await askReview(live.ctx ?? { hasUI: false } as any, { title, lines: reviewSummary(found) }, live.pi?.events);
  if (choice.action === "always") reviewGate.always();
  const decisions = store(found.registryDir).decisions;
  if (choice.action === "skip") {
    decisions[envelope] = { child: found.child, sha: found.sha, skipped: choice.headless ? "headless" : "user" };
    save(found.registryDir);
  } else {
    // Saved with the review's id, before the launch: a lead that stops meanwhile still delivers the report with its review.
    await startReview(found, choice.note, (id) => { decisions[envelope] = { child: found.child, sha: found.sha, review: id }; });
  }
  held.delete(file);
  updateWidget();
}

// ── The reviewer ──

/** The reviewer's task: what to review, against what, and what earlier rounds found. */
export function reviewTask(found: ReviewTarget, id: string, note?: string): string {
  const previous = found.previous;
  return [
    `Review the work of flock child "${found.child}"${found.re ? ` on order ${found.re}` : ""} (review ${id}, round ${found.round}).`,
    "",
    `Checkout: ${found.cwd} (the child's own; read-only: never edit, check out, stash or commit).`,
    `Diff range: ${found.base}..${found.sha}${found.branch ? ` (branch ${found.branch})` : ""}, ${found.commits} commit(s). Start with \`git log --oneline ${found.base}..${found.sha}\` and \`git diff ${found.base}..${found.sha}\`; the child may commit more meanwhile, so review this range, not HEAD.`,
    "",
    `Goal: ${found.goal ?? "(no Goal line in the order)"}`,
    "",
    "Acceptance:",
    found.acceptance ?? "(none in the order)",
    ...(found.contractChanges ? ["", "Contract changes the child reported (check the diff matches them):", found.contractChanges] : []),
    ...(note ? ["", `Focus from the user: ${note}`] : []),
    ...(previous ? [
      "",
      `Previous review ${previous.id} (round ${found.round - 1}): ${verdictLine(previous)}. Its findings:`,
      ...(previous.findings?.length ? previous.findings.map((line) => `- ${line}`) : ["- (none recorded)"]),
      "Check whether each is fixed, and say so.",
    ] : []),
    "",
    "End with your review format: one `Finding:` line per issue tagged P0, P1 or P2, and a `Merge verdict:` line (BLOCK, OK, or OK with notes).",
  ].join("\n");
}

/** Record review `rv-N` (`decided` adds what else goes in the same save), launch its reviewer, record how that went. */
async function startReview(found: ReviewTarget, note?: string, decided?: (id: string) => void): Promise<ReviewRecord> {
  const reviews = store(found.registryDir);
  const id = `rv-${++reviews.seq}`;
  decided?.(id);
  const record: ReviewRecord = {
    id, child: found.child, ...(found.re ? { re: found.re } : {}), sha: found.sha, base: found.base, ...(found.branch ? { branch: found.branch } : {}),
    round: found.round, state: "starting", ...(note ? { note } : {}),
  };
  reviews.reviews[id] = record;
  save(found.registryDir); // the id is never handed out twice
  updateWidget();
  try {
    record.reviewer = await reviewGate.launch({ name: `review-${found.child}`, cwd: found.cwd, task: reviewTask(found, id, note), review: { id, child: found.child, re: found.re, sha: found.sha } });
    record.state = "running";
  } catch (error) {
    record.state = "failed";
    record.error = (error as Error)?.message ?? String(error);
  }
  save(found.registryDir);
  updateWidget();
  return record;
}

/**
 * `/flock review <child>` or dashboard `r`: review the commit of the child's last report, in any mode. Needs only a
 * commit with commits past the base. Resolves to what the user is told; the lead gets a quiet note.
 */
export async function reviewNow(child: RunningSubagent): Promise<{ ok: boolean; text: string }> {
  const fields = child.lastReport?.text ? parseReportFields(child.lastReport.text) : undefined;
  if (!fields) return { ok: false, text: `${child.name} has no report to review yet.` };
  const found = target(child, fields, child.lastReport?.re);
  if (typeof found === "string") return { ok: false, text: `Cannot review ${child.name}: ${found}.` };
  if (!found.commits) return { ok: false, text: `Cannot review ${child.name}: ${short(found.sha)} has no commits past its base ${short(found.base)}.` };
  const record = await startReview(found);
  if (record.state === "failed") return { ok: false, text: `Review ${record.id} of ${child.name} could not start: ${record.error}` };
  const text = `You started review ${record.id} of "${child.name}"${found.re ? ` ${found.re}` : ""} @${short(found.sha)} (${record.reviewer}); its verdict arrives as the reviewer's result.`;
  live.pi?.sendMessage({ customType: "flock_review", content: text, display: true, details: { id: record.id, child: child.name, re: found.re, sha: found.sha, reviewer: record.reviewer } }, { triggerTurn: false });
  return { ok: true, text: humanIds(text) };
}

// ── The verdict ──

/** Tolerant parse of a reviewer's output: its `Merge verdict:` line and P0/P1/P2 finding lines. */
export function parseReview(text: string): { verdict: ReviewVerdict; raw?: string; p0: number; p1: number; findings: string[] } {
  const clean = (line: string) => line.replace(/[*_`]/g, "").trim();
  const raw = text.split(/\r?\n/).map(clean).reverse().find((line) => /^(?:[-+>]\s*)?(?:merge\s+)?verdict\s*:/i.test(line))?.replace(/^.*?verdict\s*:\s*/i, "").trim();
  const verdict: ReviewVerdict = !raw ? "unknown" : /^block/i.test(raw) ? "BLOCK" : /^ok\s+with\s+notes/i.test(raw) ? "OK with notes" : /^ok\b/i.test(raw) ? "OK" : "unknown";
  const findings: string[] = [];
  let p0 = 0;
  let p1 = 0;
  for (const line of text.split(/\r?\n/).map(clean)) {
    // `- Finding: P1, …`, `- P0: …`, `1. [P1] …`, `### P1 …`; never the format's own `P0/P1/P2` template line.
    const match = line.match(/^[-+>#\s]*(?:\d+[.)]\s*)?(?:finding\s*:?\s*)?[[(]?P([012])\b(?!\s*\/)/i);
    if (!match) continue;
    if (match[1] === "0") p0++;
    if (match[1] === "1") p1++;
    if (match[1] !== "2") findings.push(line.replace(/^[-+>#\s]*(?:\d+[.)]\s*)?/, "").slice(0, 300));
  }
  return { verdict, ...(raw ? { raw: raw.slice(0, 80) } : {}), p0, p1, findings: findings.slice(0, 20) };
}

/** `BLOCK · 1 P0 · 2 P1`; an unrecognised verdict is shown as such. */
function verdictLine(record: Pick<ReviewRecord, "verdict" | "rawVerdict" | "p0" | "p1" | "state">): string {
  const word = record.state === "failed" ? "FAILED" : record.verdict === "unknown" || !record.verdict ? (record.rawVerdict ? `unknown verdict "${record.rawVerdict}"` : "no verdict") : record.verdict;
  return `${word} · ${record.p0 ?? 0} P0 · ${record.p1 ?? 0} P1`;
}

/**
 * A gate-launched reviewer finished (watch.ts completionMessage): record its verdict and return the tag line its
 * result leads with, `Review rv-N of <child> <wo-N> @<sha>: <VERDICT> · n P0 · n P1`. Undefined for other children.
 */
export function finishReview(reviewer: Pick<RunningSubagent, "review" | "registryDir">, summary: string, failed: boolean): { line: string; record: ReviewRecord } | undefined {
  const ref = reviewer.review;
  if (!ref) return;
  const reviews = store(reviewer.registryDir);
  const record: ReviewRecord = reviews.reviews[ref.id] ?? { id: ref.id, child: ref.child, re: ref.re, sha: ref.sha, base: "", round: 1, state: "running" };
  reviews.reviews[ref.id] = record;
  const parsed = parseReview(summary);
  Object.assign(record, failed && parsed.verdict === "unknown"
    ? { state: "failed", error: "the reviewer failed" }
    : { state: "done", verdict: parsed.verdict, ...(parsed.raw ? { rawVerdict: parsed.raw } : {}), p0: parsed.p0, p1: parsed.p1, findings: parsed.findings });
  save(reviewer.registryDir);
  updateWidget();
  return { line: `Review ${ref.id} of ${ref.child}${ref.re ? ` ${ref.re}` : ""} @${short(ref.sha)}: ${verdictLine(record)}`, record };
}

/** Lead start: a review whose reviewer is not running (it ended while the lead was away) never reports; mark it lost. */
export function reconcileReviews(registryDir: string, running: ReadonlySet<string>): void {
  const reviews = store(registryDir);
  let changed = false;
  for (const record of Object.values(reviews.reviews)) {
    if ((record.state === "starting" || record.state === "running") && !(record.reviewer && running.has(record.reviewer))) {
      record.state = "lost";
      changed = true;
    }
  }
  if (changed) save(registryDir);
}

// ── What the panel shows ──

/** `review pending` (held for a decision), `reviewing`, or `reviewed: <verdict>` for a child's latest review. */
export function reviewStatus(child: Pick<RunningSubagent, "name" | "sessionFile" | "registryDir">): string | undefined {
  if ([...held.values()].some((entry) => entry.sessionFile === child.sessionFile)) return "review pending";
  const latest = childReviews(child.registryDir, child.name).at(-1);
  if (!latest) return;
  if (latest.state === "starting" || latest.state === "running") return "reviewing";
  if (latest.state === "done") return `reviewed: ${latest.verdict === "unknown" ? "no verdict" : latest.verdict}`;
}

/** Autoclose waits while a review is pending or running, and never closes a child whose latest verdict is BLOCK. */
export function reviewHoldsClose(child: Pick<RunningSubagent, "name" | "sessionFile" | "registryDir">): boolean {
  const status = reviewStatus(child);
  return status === "review pending" || status === "reviewing" || status === "reviewed: BLOCK";
}
