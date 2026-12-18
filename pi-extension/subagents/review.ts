/**
 * Review gate: whether a `reviewer` child checks a writing child's finished work before the lead sees the report.
 * Mode `off | ask | auto | always` (index.ts keeps `reviewGate.mode` current; off whenever flock mode is off).
 *
 * deliverPendingReport (orders.ts) asks gateReport about each terminal report. A report qualifies when its status is
 * done (not late, cancelled or unknown-order), the child is persistent and can write, and its Branch/commit names a
 * commit with commits past the child's base (the worktree's start commit, else the merge base with the default
 * branch) that no earlier review or skip already covered. `ask` holds a qualifying report, its file staying in the
 * child's `.reports/`, until the user decides; `always` holds it until the reviewer launched; `auto` delivers it at
 * once with a hint line and the lead decides with subagent_review (its run settling undecided records `lead: no
 * review`). A report past the round cap (reviewGate.maxRounds reviews in the report's fix chain) goes on at once in every
 * mode, with no review and the trailer `Review cap reached …`. The decision is saved in `<registryDir>/reviews.json`
 * before the report goes on with one trailer line, so a lead restart re-reads the file and delivers it with the same
 * trailer instead of asking again.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { askReview, type ReviewChoice } from "./approval.ts";
import { loadAgentDefaults } from "./agents.ts";
import { parseReportFields, structuralLines, workOrderSection } from "./child-report.ts";
import { humanIds, modelText, oneLine } from "./display.ts";
import { childOrders, confirmHandoffs } from "./orders.ts";
import { writeAtomic, type OrderReport, type ReportFields } from "./reports.ts";
import { readNameRegistry, readSubagentLoadout, sessionModel } from "./session.ts";
import { live, sendOwn, updateWidget, type ReviewRef, type RunningSubagent } from "./state.ts";
import { recordEvent, recordMessage } from "./events.ts";
import { REVIEW_CAP_TEXT, REVIEW_PALETTE, type ReviewPhase } from "./palette.ts";

/** off: no gate. ask: the user decides. auto: the lead decides (subagent_review). always: the reviewer starts. */
export const REVIEW_MODES = ["off", "ask", "auto", "always"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];
export const nextReviewMode = (mode: ReviewMode): ReviewMode => REVIEW_MODES[(REVIEW_MODES.indexOf(mode) + 1) % REVIEW_MODES.length];
/** Reviews per fix loop before the gate passes a report on unreviewed (`/flock review rounds`); Infinity: no cap. */
export type ReviewRounds = number;
export const DEFAULT_REVIEW_ROUNDS: ReviewRounds = 1;
/** `3` or `unlimited` (Infinity), from a command or a saved entry; undefined for anything else. */
export function parseReviewRounds(value: unknown): ReviewRounds | undefined {
  if (value === "unlimited") return Infinity;
  const rounds = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof rounds === "number" && Number.isInteger(rounds) && rounds >= 1 ? rounds : undefined;
}
/** `1`, `unlimited`: the cap in words, as `/flock review rounds` takes it. */
export const roundsText = (rounds: ReviewRounds) => (rounds === Infinity ? "unlimited" : String(rounds));
/**
 * The mode a persisted `flock-review` entry means. RG-1 wrote `{ mode }` with `auto` = reviewer starts, today's
 * `always`; entries written since carry `v: 2`.
 */
export function savedReviewMode(data: unknown): ReviewMode | undefined {
  const { mode, v } = (data ?? {}) as { mode?: unknown; v?: unknown };
  if (!(REVIEW_MODES as readonly unknown[]).includes(mode)) return undefined;
  return v === 2 ? mode as ReviewMode : mode === "auto" ? "always" : mode as ReviewMode;
}

/** What index.ts launches: a `reviewer` named `name` (made unique) in `cwd` with `task`, running `review`. Resolves to its name and the model it launched with (launch.ts launchModelName). */
/** `signal`: the lead session's review work; aborted (shutdown, reload), the launch must not send the reviewer's command. */
export type ReviewLaunch = { name: string; cwd: string; task: string; review: ReviewRef; signal?: AbortSignal };

/** Shared with index.ts, which owns the switch and the launch path. Fields, never `export let` (Pi's loader freezes bindings). */
export const reviewGate = {
  mode: "off" as ReviewMode,
  /** Max reviews per fix loop; index.ts keeps it current (session entry, else config.json `review.maxRounds`). */
  maxRounds: DEFAULT_REVIEW_ROUNDS as ReviewRounds,
  /** The dialog's `a` always: switch to always and persist it. */
  always: () => {},
  launch: (_spec: ReviewLaunch): Promise<{ name: string; model?: string }> => Promise.reject(new Error("no reviewer launcher")),
  /** The set of reports waiting for the lead's decision changed: subagent_review is active in auto, or while any waits. */
  leadTool: () => {},
};

/**
 * A pending decision the lead may make now: in auto any, else only one the user handed over with the dialog's `l`
 * (`delegated`). One rule for offering subagent_review and for running it.
 */
const leadMay = (decision: Decision) => decision.lead === "pending" && (!!decision.delegated || reviewGate.mode === "auto");

/** subagent_review is offered: the gate is on (RB-2: its `record` works in any mode), or a report the user handed to the lead (`l`) waits. */
export function leadToolWanted(): boolean {
  return reviewGate.mode !== "off" || [...stores.values()].some((reviews) => Object.values(reviews.decisions).some(leadMay));
}

/**
 * Set the gate mode. Leaving auto, the reports still waiting for the lead's decision in auto are recorded as `lead: no
 * review`, which releases autoclose; reports the user handed over with `l` stay the lead's to decide.
 */
export function setGateMode(mode: ReviewMode): void {
  reviewGate.mode = mode;
  let changed = false;
  if (mode !== "auto") {
    for (const [registryDir, reviews] of stores) {
      if (!endAutoPending(reviews, mode)) continue;
      save(registryDir || undefined);
      changed = true;
    }
  }
  reviewGate.leadTool();
  // The mode's own callers refresh the panel; only dropped decisions change it here.
  if (changed) updateWidget();
}

export type ReviewVerdict = "OK" | "OK with notes" | "BLOCK" | "unknown";
export type ReviewRecord = {
  id: string; child: string; re?: string; sha: string; base: string; branch?: string; round: number;
  /** starting: being launched; lost: its reviewer ended while the lead was away, with no result. */
  state: "starting" | "running" | "done" | "failed" | "lost";
  reviewer?: string; error?: string; note?: string;
  /** RN-1: `provider/model[:thinking]` the reviewer ran on: its launch model (a fallback included), corrected from its session at finish. Missing before RN-1. */
  model?: string;
  verdict?: ReviewVerdict; rawVerdict?: string; p0?: number; p1?: number; p2?: number; findings?: string[];
  /** When it started and finished (ms); missing in RG-1 records. */
  at?: number; doneAt?: number;
  /** The reviewer's output, cut to REVIEW_TEXT_MAX: the dashboard timeline's full verdict. */
  text?: string;
  /** RB-2 `lead`: a review the lead ran itself and recorded with subagent_review({name, record}). */
  source?: "lead";
};
/** A review target's size, for the auto hint. */
type Stat = { commits: number; files: number; added: number; deleted: number };
/**
 * The decision on one held report, by `<child>/<report file>`: the review it got, or why none (`skipped`: by the user, no UI
 * to ask, or the dialog failed with `error`). `lead`: the lead decides (auto): `pending` until it calls subagent_review
 * (`review`, `skip` with `reason`) or its run settles without a decision (`none`). `delivered`: the report reached the
 * lead, so the next settled run without a decision is `none`. `delegated`: the user handed it to the lead with the
 * dialog's `l`, so it stays the lead's in any mode. `left`: a `none` because the gate left auto (to this mode) first.
 * `capped`: passed on unreviewed past the round cap, after `rounds` of `max` reviews. `contractChanges`, `verification`,
 * `invariants`: the report's, for the reviewer's task. `at`: when it was decided (ms).
 */
export type Decision = {
  child: string; sha: string; review?: string; skipped?: "user" | "headless" | "error"; error?: string;
  lead?: "pending" | "review" | "skip" | "none"; reason?: string; re?: string; branch?: string; contractChanges?: string; verification?: string; invariants?: string; stat?: Stat;
  delivered?: boolean; delegated?: boolean; left?: ReviewMode; capped?: { rounds: number; max: number }; at?: number;
};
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
  // Decisions read from disk follow today's mode, as a mode change does: auto's pending ones end outside auto, and
  // subagent_review is offered for a report the user handed over with `l`.
  if (registryDir) {
    if (reviewGate.mode !== "auto" && endAutoPending(found, reviewGate.mode)) save(registryDir);
    reviewGate.leadTool();
  }
  return found;
}

/** Record the pending decisions auto left to the lead (not `l` ones) as `lead: no review`, `left` for mode `mode`. True when any changed. */
function endAutoPending(reviews: Store, mode: ReviewMode): boolean {
  const dropped = Object.values(reviews.decisions).filter((decision) => decision.lead === "pending" && !decision.delegated);
  for (const decision of dropped) {
    Object.assign(decision, { lead: "none", left: mode, at: Date.now() });
    delete decision.delivered;
  }
  return dropped.length > 0;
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

/** Review work of this lead session (dialogs, decisions); session shutdown aborts it. Fields, never `export let`. */
const reviewSession = { controller: new AbortController() };

/** Session shutdown: open and pending review dialogs close and decide nothing; held reports stay on disk for the next session. */
export function abortReviews(): void {
  reviewSession.controller.abort();
}

/** A new lead session: earlier review work is aborted, and the stores are read from disk again. */
export function forgetReviewStores(): void {
  abortReviews();
  reviewSession.controller = new AbortController();
  stores.clear();
  held.clear();
  launching.clear();
}

const reviewNumber = (id: string) => Number(id.slice(3)) || 0;
/** A child's reviews, oldest first. */
export function childReviews(registryDir: string | undefined, child: string): ReviewRecord[] {
  return Object.values(store(registryDir).reviews).filter((record) => record.child === child).sort((a, b) => reviewNumber(a.id) - reviewNumber(b.id));
}

/** The gate's decisions on a child's reports (reviews.json), oldest first, with each one's `<child>/<report file>` key: the dashboard timeline. */
export function childDecisions(registryDir: string | undefined, child: string): Array<Decision & { envelope: string }> {
  return Object.entries(store(registryDir).decisions).filter(([, decision]) => decision.child === child)
    .map(([envelope, decision]) => ({ ...decision, envelope })).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

/** The most of a reviewer's output a review keeps (reviews.json). */
const REVIEW_TEXT_MAX = 12_000;

/**
 * RQ-1: `round-1: N reviews · BLOCK x% · P0+P1 y/review` over the last 10 finished round-1 reviews (by id); undefined
 * without any. Records from disk are untrusted: anything not a finished round-1 review is left out.
 */
export function roundOneStats(records: readonly unknown[]): string | undefined {
  const last = records.filter((record): record is ReviewRecord => {
    const r = record as ReviewRecord | null;
    return !!r && typeof r === "object" && typeof r.id === "string" && r.round === 1 && r.state === "done";
  }).sort((a, b) => reviewNumber(a.id) - reviewNumber(b.id)).slice(-10);
  if (!last.length) return undefined;
  const blocked = last.filter((record) => record.verdict === "BLOCK").length;
  const findings = last.reduce((sum, record) => sum + (Number(record.p0) || 0) + (Number(record.p1) || 0), 0);
  return `round-1: ${last.length} reviews · BLOCK ${Math.round((blocked / last.length) * 100)}% · P0+P1 ${(findings / last.length).toFixed(1)}/review`;
}

/**
 * roundOneStats of this session's reviews: the loaded store, else (rv-65) a read of reviews.json that is neither kept
 * nor written back, so a cold read never ends pending decisions as store() does. Missing or corrupt: nothing shows.
 */
export function roundOneSummary(registryDir: string | undefined): string | undefined {
  if (!registryDir) return undefined;
  let reviews: unknown = stores.get(registryDir)?.reviews;
  if (!reviews) {
    try {
      reviews = JSON.parse(readFileSync(join(registryDir, "reviews.json"), "utf8"))?.reviews;
    } catch {
      return undefined;
    }
  }
  return roundOneStats(reviews && typeof reviews === "object" ? Object.values(reviews) : []);
}

/** A finished review that asks for a fix: BLOCK or any P0/P1. */
const blocking = (record: ReviewRecord) => record.verdict === "BLOCK" || !!record.p0 || !!record.p1;

/**
 * RB-2: the review an order fixes, from its text as sent: the highest-numbered `rv-N` its Goal section names (up to the
 * next section or any `#` heading; the whole text when it has no Goal section) that is a finished blocking review of
 * this child, i.e. one whose findings it can carry. Undefined when it names none.
 */
export function fixedReview(registryDir: string | undefined, child: string, text: string): string | undefined {
  const reviews = store(registryDir).reviews;
  // The Goal ends at any heading too (`## Findings`, `### Notes`), not only at the work-order sections; rv-41: also
  // right after an empty Goal (the cut comes before the trim).
  const goal = workOrderSection(text, "goal", Infinity, true);
  // An empty Goal names nothing; only an order with no Goal heading or `Goal:` line is read whole.
  // rv-46: a Goal heading inside a fence or a quote is none; with no Goal, quoted text (a reviewer's notes) names nothing.
  const structure = structuralLines(text).join("\n");
  const scope = goal || (/^[ \t]*(?:#{1,6}[ \t]+(?:\*\*)?goal\b|(?:\*\*)?goal(?:\*\*)?[ \t]*:)/im.test(structure) ? "" : structure);
  const named = [...scope.matchAll(/\brv-(\d+)\b/g)].map((match) => `rv-${Number(match[1])}`);
  return named.filter((id) => reviews[id]?.child === child && reviews[id].state === "done" && blocking(reviews[id]))
    .sort((a, b) => reviewNumber(b) - reviewNumber(a))[0];
}

/**
 * The one round rule, at gate handoff, in the dialog, at subagent_review's launch and in the reviewer task, for a report
 * on order `re`, with the latest review of its fix chain. RB-2: when the order `fixes` rv-N, 1 + the blocking chain rv-N,
 * the review rv-N's own order fixes, and so on; else 1. A clean verdict ends a chain (no order fixes it), and other
 * orders never touch it. Over the cap iff round > maxRounds.
 */
function roundFor(registryDir: string | undefined, child: Pick<RunningSubagent, "name" | "sessionFile" | "orders">, re: string | undefined): { round: number; previous?: ReviewRecord } {
  const orders = childOrders(child);
  const order = re ? orders.get(re) : undefined;
  if (order && order.fixes === undefined) return legacyRound(registryDir, child.name);
  const reviews = store(registryDir).reviews;
  const chain: ReviewRecord[] = [];
  for (let fixes = order?.fixes; fixes && !chain.some((record) => record.id === fixes);) {
    const record = reviews[fixes];
    if (record?.child !== child.name || record.state !== "done" || !blocking(record)) break;
    chain.push(record);
    fixes = record.re ? orders.get(record.re)?.fixes : undefined;
  }
  return { round: chain.length + 1, previous: chain[0] };
}

/**
 * The rule before RB-2, for an order created before it (no `fixes` recorded): 1 + the completed blocking reviews in the
 * child's current fix loop, and the latest of them. Starting, running, failed and lost reviews have no findings yet, so
 * work reported meanwhile is not a fix. A clean verdict ends the loop, and so does a report passed on without a review
 * (a skip, the lead's none, the round cap).
 */
function legacyRound(registryDir: string | undefined, child: string): { round: number; previous?: ReviewRecord } {
  const ended = Math.max(0, ...Object.values(store(registryDir).decisions)
    .filter((decision) => decision.child === child && !decision.review && decision.lead !== "pending").map((decision) => decision.at ?? 0));
  const loop: ReviewRecord[] = [];
  for (const record of childReviews(registryDir, child).reverse()) {
    if (record.state !== "done") continue;
    if (!blocking(record) || (record.at ?? 0) < ended) break;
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

/** What a review of `sha` in the child's checkout covers: `base..sha`, or (`single`) the commit's own patch. */
export type ReviewTarget = {
  child: string; cwd: string; registryDir?: string; sessionFile: string; re?: string; branch?: string;
  sha: string; base: string; single?: boolean; commits: number; files: number; added: number; deleted: number;
  goal?: string; acceptance?: string; failureSemantics?: string; contractChanges?: string; verification?: string; invariants?: string; round: number; previous?: ReviewRecord;
};

/** Git's empty tree: what a root commit's patch is taken against. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * The commit `fields` names in `cwd`, its base and diff size; an error text when there is nothing to review. `manual`: with
 * no base, or no commits past it (HEAD at the default branch's tip), the commit's own patch (`<sha>^!`, a root commit
 * against the empty tree). The automatic trigger keeps the strict range.
 */
function target(child: RunningSubagent, fields: ReportFields | undefined, re: string | undefined, manual = false): ReviewTarget | string {
  const cwd = child.cwd;
  if (!cwd) return "no checkout";
  if (!fields?.commit) return "no commit in Branch/commit";
  const sha = git(cwd, "rev-parse", "--verify", "--quiet", `${fields.commit}^{commit}`);
  if (!sha) return `commit ${fields.commit} not found in ${cwd}`;
  let base = reviewBase(child, cwd, sha);
  if (!base && !manual) return "no base commit (worktree start or default branch)";
  let commits = base ? Number(git(cwd, "rev-list", "--count", `${base}..${sha}`)) || 0 : 0;
  const single = manual && !commits;
  if (single) {
    base = git(cwd, "rev-parse", "--verify", "--quiet", `${sha}^`) || EMPTY_TREE;
    commits = 1;
  }
  const stat = git(cwd, "diff", "--shortstat", base!, sha) ?? "";
  const count = (pattern: RegExp) => Number(stat.match(pattern)?.[1]) || 0;
  const order = re ? childOrders(child).get(re) : undefined;
  return {
    child: child.name, cwd, registryDir: child.registryDir, sessionFile: child.sessionFile, re, branch: fields.branch, sha, base: base!, ...(single ? { single } : {}), commits,
    files: count(/(\d+) files? changed/), added: count(/(\d+) insertions?/), deleted: count(/(\d+) deletions?/),
    goal: order?.goal, acceptance: order?.acceptance, ...(order?.failureSemantics ? { failureSemantics: order.failureSemantics } : {}), contractChanges: fields.contractChanges, verification: fields.verification, invariants: fields.invariants,
    ...roundFor(child.registryDir, child, re),
  };
}

/**
 * What already decided `sha` for this child: its latest review (running or done; a failed or lost one reviewed nothing),
 * else the user's skip. A later done report on the same commit shares it instead of asking again.
 */
function priorDecision(registryDir: string | undefined, child: string, sha: string): Decision | undefined {
  const record = childReviews(registryDir, child).filter((review) => review.sha === sha && review.state !== "failed" && review.state !== "lost").at(-1);
  if (record) return { child, sha, review: record.id };
  // The lead deciding, or having decided without a review, covers the commit too.
  const skip = Object.values(store(registryDir).decisions).find((decision) => decision.child === child && decision.sha === sha
    && (decision.skipped === "user" || decision.skipped === "headless" || !!decision.capped || decision.lead === "skip" || decision.lead === "none" || (decision.lead === "pending" && leadMay(decision))));
  if (!skip) return;
  const { review: _review, delivered: _delivered, ...shared } = skip;
  return shared;
}

/** Trigger 2a–2d: the review target of a terminal report, or why it doesn't qualify. */
function qualify(child: RunningSubagent, payload: OrderReport, late: boolean): ReviewTarget | string {
  // A gate-launched reviewer never starts a review, whatever its profile says.
  if (child.review) return "reviewer child";
  if (payload.fields?.status !== "done") return "status not done";
  if (late || payload.status === "cancelled" || payload.status === "unknown-order") return "late, cancelled or unknown order";
  if (!child.persistent) return "one-shot child";
  if (!canWrite(child)) return "read-only profile";
  const found = target(child, payload.fields, payload.re);
  if (typeof found === "string") return found;
  if (!found.commits) return "no new commits";
  return found;
}

/** Trigger 2a–2e: as qualify, and the commit not already reviewed or skipped for this child. */
export function reviewTrigger(child: RunningSubagent, payload: OrderReport, late: boolean): ReviewTarget | string {
  const found = qualify(child, payload, late);
  if (typeof found === "string") return found;
  return priorDecision(child.registryDir, child.name, found.sha) ? "commit already reviewed" : found;
}

// ── Holding reports ──

/** A report held for a decision; `leader`: the held report of the same commit whose decision this one shares. */
/** `branch`, `contractChanges`, `verification`, `invariants`: this report's own, so a decision released to several reports keeps each one's. */
/** `at`: when the gate took it (TG-7 M3: the Mini App fetches the held report by it). */
type Held = { child: string; sessionFile: string; registryDir?: string; re?: string; branch?: string; contractChanges?: string; verification?: string; invariants?: string; sha: string; envelope: string; redeliver: () => void; leader?: string; at: number };
/** Reports held for a decision, by report file. */
const held = new Map<string, Held>();

/** Orders of a child whose report the gate holds: not open, not unreported (closeNote). */
export function heldReports(sessionFile: string): string[] {
  return [...held.values()].flatMap((entry) => (entry.sessionFile === sessionFile && entry.re ? [entry.re] : []));
}

/**
 * TG-7 M3 (rv-44): the reports the gate holds for `child`, not yet delivered to the lead: the report file, its order,
 * branch, the resolved sha, when held. The Mini App shows a pending review's report and diff from these, and nothing
 * reaches the lead early.
 */
export function heldReportsOf(child: string): Array<{ file: string; re?: string; branch?: string; sha: string; at: number }> {
  return [...held].filter(([, entry]) => entry.child === child).map(([file, entry]) => ({ file, sha: entry.sha, at: entry.at, ...(entry.re ? { re: entry.re } : {}), ...(entry.branch ? { branch: entry.branch } : {}) }));
}

/** The gate holds a report of this child: its close note waits behind it (sendFinal). */
export function holdsReport(sessionFile: string): boolean {
  return [...held.values()].some((entry) => entry.sessionFile === sessionFile);
}

const short = (sha: string) => sha.slice(0, 7);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The auto hint: what the lead decides on, and the two calls that decide it. */
export function autoHint(child: string, sha: string, stat: Stat | undefined): string {
  const size = stat ? `${plural(stat.commits, "commit")} · ${plural(stat.files, "file")} +${stat.added} −${stat.deleted} ` : "";
  return `Review gate auto: ${size}@${short(sha)}; call subagent_review({name:"${child}"}) to review, or subagent_review({name:"${child}", skip:true, reason:"…"}).`;
}

/** The chip a report's trailer renders as: `◇ lead deciding`, `◉ rv-2 started`, `– review skipped`, `! rv-2 could not start`. */
export type ReviewChip = { phase: ReviewPhase; text: string };
function trailerChip(registryDir: string | undefined, decision: Decision): ReviewChip {
  if (decision.lead === "pending") return { phase: "lead", text: REVIEW_PALETTE.lead.word };
  const skip = skipState(decision);
  if (skip) return decision.skipped === "error" ? { phase: "failed", text: "review not decided" } : skip;
  const record = decision.review ? store(registryDir).reviews[decision.review] : undefined;
  if (!record || record.state === "failed") return { phase: "failed", text: `${decision.review ?? "review"} could not start` };
  if (record.state === "lost") return { phase: "failed", text: `${record.id} lost` };
  if (record.state === "done") return recordState(record);
  return { phase: "reviewing", text: `${record.id} started` };
}

/** The line a report past the round cap goes on with; subagent_review refuses such a report with it too. */
const capText = (child: string, capped: { rounds: number; max: number }) => `Review cap reached (${capped.rounds}/${capped.max} rounds): merge on green tests; /flock review ${child} to review anyway.`;
/** A report past the round cap: what its decision records. */
const overCap = (found: ReviewTarget) => (found.round > reviewGate.maxRounds ? { rounds: found.round - 1, max: reviewGate.maxRounds } : undefined);

function trailer(registryDir: string | undefined, decision: Decision): string {
  if (decision.capped) return capText(decision.child, decision.capped);
  if (decision.lead === "pending") return autoHint(decision.child, decision.sha, decision.stat);
  if (decision.lead === "skip") return `Review skipped by the lead: ${oneLine(decision.reason ?? "")}`;
  if (decision.lead === "none") return decision.left
    ? `Review not started: the review gate switched from auto to ${decision.left} before the lead decided (lead: no review).`
    : "Review not started: the lead's run ended without a review decision (lead: no review).";
  if (decision.skipped === "headless") return `Review skipped: no UI to ask. /flock review ${decision.child} starts one.`;
  if (decision.skipped === "error") return `Review not decided: the review dialog failed${decision.error ? ` (${oneLine(decision.error)})` : ""}. /flock review ${decision.child} starts one.`;
  if (decision.skipped) return "Review skipped by user.";
  const record = decision.review ? store(registryDir).reviews[decision.review] : undefined;
  if (!record || record.state === "failed") return `Review ${decision.review} ${record?.reviewer ? "failed" : "could not start"}${record?.error ? `: ${oneLine(record.error)}` : ""}. /flock review ${decision.child} retries.`;
  if (record.state === "lost") return `Review ${record.id} was lost: its reviewer ended while the lead was away, with no verdict. /flock review ${decision.child} starts another.`;
  if (record.state === "done") return `Review ${record.id} of ${short(record.sha)} (${record.reviewer}) returned ${verdictLine(record)}.`;
  return `Review ${record.id} started (${record.reviewer}); wait for its verdict before merging.`;
}

/** A decided report: its trailer line for the lead, and the chip it renders as. */
const gated = (registryDir: string | undefined, decision: Decision) => ({ trailer: trailer(registryDir, decision), chip: trailerChip(registryDir, decision) });

/**
 * A delivered report's review line as its decision reads now (orders.ts rebuilds a queued report before each send);
 * `fallback`: what the gate said, when no decision is stored for it.
 */
export function gateTrailer(child: Pick<RunningSubagent, "name" | "registryDir">, file: string, fallback: { trailer?: string; chip?: ReviewChip }): [string | undefined, ReviewChip | undefined] {
  const decision = store(child.registryDir).decisions[`${child.name}/${basename(file)}`];
  const now = decision ? gated(child.registryDir, decision) : fallback;
  return [now.trailer, now.chip];
}

/**
 * The gate for one terminal report (deliverPendingReport). `{ hold: true }`: keep the file, nothing is sent; `redeliver`
 * runs once the decision is saved. Otherwise deliver now, with `trailer` when a decision applies. A report on a commit
 * already decided, or being decided, for this child shares that decision: one review, its id on every such report.
 */
export function gateReport(child: RunningSubagent, payload: OrderReport, file: string, late: boolean, redeliver: () => void): { hold: true } | { trailer?: string; chip?: ReviewChip } {
  // Held: its decision (or the reviewer launch after it) is still running.
  if (held.has(file)) return { hold: true };
  const envelope = `${child.name}/${basename(file)}`;
  const reviews = store(child.registryDir);
  const decision = reviews.decisions[envelope];
  if (decision) return gated(child.registryDir, decision);
  if (reviewGate.mode === "off") return {};
  const found = qualify(child, payload, late);
  if (typeof found === "string") return {};
  const entry: Held = { child: child.name, sessionFile: child.sessionFile, registryDir: child.registryDir, re: payload.re, branch: found.branch, contractChanges: found.contractChanges, verification: found.verification, invariants: found.invariants, sha: found.sha, envelope, redeliver, at: Date.now() };
  const leader = [...held].find(([, other]) => !other.leader && other.child === child.name && other.sha === found.sha)?.[0];
  if (leader) {
    held.set(file, { ...entry, leader });
    return { hold: true };
  }
  const prior = priorDecision(child.registryDir, child.name, found.sha);
  // A review of this commit still launching (a manual one, say): the report waits until its launch succeeds or fails.
  const pending = prior?.review ? launching.get(prior.review) : undefined;
  if (prior && pending) {
    held.set(file, entry);
    updateWidget();
    const signal = reviewSession.controller.signal;
    void pending.then(() => { if (!signal.aborted) settle(file, prior); });
    return { hold: true };
  }
  if (prior) {
    // A pending lead decision is shared by commit, but each report keeps its own order and contract changes.
    const { re: _re, ...shared } = prior;
    const decision = prior.lead === "pending" ? { ...leadDecision(found, !!prior.delegated), at: prior.at } : { ...shared, ...(found.re ? { re: found.re } : {}) };
    reviews.decisions[envelope] = decision;
    save(child.registryDir);
    return gated(child.registryDir, decision);
  }
  // Past the round cap, in any mode: the report goes on now, unreviewed, and ends its fix chain.
  const capped = overCap(found);
  if (capped) {
    const decision: Decision = { child: child.name, sha: found.sha, ...(found.re ? { re: found.re } : {}), capped, at: Date.now() };
    reviews.decisions[envelope] = decision;
    save(child.registryDir);
    updateWidget();
    return gated(child.registryDir, decision);
  }
  // Auto: the report goes on now, and the lead decides.
  if (reviewGate.mode === "auto") {
    const decision = leadDecision(found);
    reviews.decisions[envelope] = decision;
    save(child.registryDir);
    updateWidget();
    return gated(child.registryDir, decision);
  }
  held.set(file, entry);
  updateWidget();
  void decide(found, envelope, file, reviewSession.controller.signal);
  return { hold: true };
}

/** The lead decides on `found` (auto, or the dialog's `l`: `delegated`), with what its review will need. */
function leadDecision(found: ReviewTarget, delegated = false): Decision {
  return {
    child: found.child, sha: found.sha, lead: "pending", ...(found.re ? { re: found.re } : {}), ...(found.branch ? { branch: found.branch } : {}),
    ...(found.contractChanges ? { contractChanges: found.contractChanges } : {}), ...(found.verification ? { verification: found.verification } : {}), ...(found.invariants ? { invariants: found.invariants } : {}), ...(delegated ? { delegated } : {}),
    stat: { commits: found.commits, files: found.files, added: found.added, deleted: found.deleted }, at: Date.now(),
  };
}

/** The dialog's summary of a review target. */
export function reviewSummary(found: ReviewTarget): string[] {
  const commits = git(found.cwd, "log", "--oneline", "--no-decorate", "-6", `${found.base}..${found.sha}`)?.split("\n").filter(Boolean) ?? [];
  return [
    `${found.branch ? `${found.branch}@` : ""}${short(found.sha)} · ${plural(found.commits, "commit")} · ${plural(found.files, "file")} +${found.added} −${found.deleted}`,
    `Goal: ${found.goal ?? "(no Goal line in the order)"}`,
    ...(commits.length ? ["", ...commits.slice(0, 5).map((line) => `  ${line}`), ...(found.commits > 5 ? [`  … ${found.commits - 5} more`] : [])] : []),
  ];
}

/** The dialog title: `<child> · <wo-N> · round N (last: <verdict>)`. */
export function reviewTitle(found: ReviewTarget): string {
  const last = found.previous ? ` (last: ${recordState(found.previous).text})` : "";
  return `${found.child}${found.re ? ` · ${found.re}` : ""} · round ${found.round}${last}`;
}

/** The `d` view: the diff's stat, then its patch, cut at REVIEW_DIFF_LINES. */
function reviewDiff(found: ReviewTarget): string[] {
  const stat = git(found.cwd, "diff", "--stat", found.base, found.sha)?.split("\n") ?? [];
  const patch = git(found.cwd, "diff", found.base, found.sha)?.split("\n") ?? ["(the diff could not be read)"];
  const lines = [...stat, "", ...patch];
  return lines.length > REVIEW_DIFF_LINES ? [...lines.slice(0, REVIEW_DIFF_LINES), `… ${lines.length - REVIEW_DIFF_LINES} more lines: git diff ${short(found.base)} ${short(found.sha)} in ${found.cwd}`] : lines;
}
const REVIEW_DIFF_LINES = 5000;

/**
 * Decide a held report: auto, or the user's answer. Session shutdown (`signal`) decides nothing: the report file stays
 * for the next session, which asks again (or finds the review saved before its launch). A dialog that fails decides once:
 * the report goes on unreviewed, saying so.
 */
async function decide(found: ReviewTarget, envelope: string, file: string, signal: AbortSignal): Promise<void> {
  // SC-2: the lead session the held report came to; its decision is never recorded in another.
  const writer = live.pi;
  // RB-2: the report's order, so a review recorded later for this commit finds it.
  const base = { child: found.child, sha: found.sha, ...(found.re ? { re: found.re } : {}) };
  let decision: Decision;
  try {
    const always = reviewGate.mode === "always";
    const ask = { title: reviewTitle(found), lines: reviewSummary(found), diff: () => reviewDiff(found), mode: reviewGate.mode, child: found.child, sha: found.sha };
    const choice: ReviewChoice = always ? { action: "review" } : await askReview(live.ctx ?? { hasUI: false } as any, ask, live.pi?.events, signal);
    if (signal.aborted || choice.aborted) return;
    if (choice.action === "always") reviewGate.always();
    if (choice.action === "skip") decision = { ...base, skipped: choice.headless ? "headless" : "user", at: Date.now() };
    // `l`: this report goes the auto path; subagent_review accepts it whatever the mode.
    else if (choice.action === "lead") decision = leadDecision(found, true);
    else {
      // Saved with the review's id, before the launch: a lead that stops meanwhile still delivers the report with its review.
      const decisions = store(found.registryDir).decisions;
      decision = { ...base, review: (await startOrShare(found, choice.note, (id) => { decisions[envelope] = { ...base, review: id }; })).record.id };
      if (signal.aborted) return;
    }
  } catch (error) {
    if (signal.aborted) return;
    decision = { ...base, skipped: "error", error: (error as Error)?.message ?? String(error), at: Date.now() };
  }
  recordEvent(gateEvent(found, decision, reviewGate.mode === "always"), writer);
  settle(file, decision);
}

/** DX-1: the gate's decision on a held report, as a feed event. */
export function gateEvent(found: Pick<ReviewTarget, "child" | "sha" | "re">, decision: Decision, always: boolean): Parameters<typeof recordEvent>[0] {
  const what = decision.skipped === "user" ? "you skipped the review"
    : decision.skipped === "headless" ? "review skipped: no UI to ask"
    : decision.skipped === "error" ? `review not decided: the dialog failed${decision.error ? ` (${oneLine(decision.error)})` : ""}`
    : decision.lead ? "you handed the review decision to the lead"
    : always ? `review gate always started ${decision.review}` : `you chose review ${decision.review}`;
  return { kind: "gate", level: decision.skipped === "error" ? "error" : "info", child: found.child, re: decision.review ?? found.re, text: `${found.child} ◇ ${what} @${short(found.sha)}` };
}

/** Save `decision` for the held report `leader` and every report sharing it, release them, and deliver each once. */
function settle(leader: string, decision: Decision): void {
  const released = [...held].filter(([file, entry]) => file === leader || entry.leader === leader);
  // A copy each: whether the lead has seen a report (`delivered`) is per report.
  for (const [file, entry] of released) {
    const copy: Decision = { ...decision };
    // A decision is per commit, but each report keeps its own order (and a lead decision (`l`) its contract changes).
    delete copy.re;
    if (entry.re) copy.re = entry.re;
    if (decision.lead === "pending") {
      delete copy.branch; delete copy.contractChanges; delete copy.verification; delete copy.invariants;
      Object.assign(copy, entry.branch ? { branch: entry.branch } : {}, entry.contractChanges ? { contractChanges: entry.contractChanges } : {}, entry.verification ? { verification: entry.verification } : {}, entry.invariants ? { invariants: entry.invariants } : {});
    }
    store(entry.registryDir).decisions[entry.envelope] = copy;
    held.delete(file);
  }
  for (const dir of new Set(released.map(([, entry]) => entry.registryDir))) save(dir);
  if (decision.lead) reviewGate.leadTool();
  updateWidget();
  for (const [, entry] of released) entry.redeliver();
}

// ── The reviewer ──

/** RQ-1: the repo/ops profiles' "Before you report" checklist in one line, so the reviewer can tell which apply. */
const INVARIANTS_LINE = "The invariants, by number: 1 prerequisites confirmed before acting; 2 shared state re-read after each await or IO, authorized only from a fresh read; 3 cleanup on every path, success only from a confirmation; 4 concurrent operations on one resource serialized; 5 identity by an immutable key, never position, count or latest; 6 no secret, absolute path or raw error text in any output; 7 FIFO order across async boundaries and reloads.";

/** The reviewer's task: what to review, against what, the round, and what earlier rounds found. */
export function reviewTask(found: ReviewTarget, id: string, note?: string): string {
  const previous = found.previous;
  return [
    `Review the work of flock child "${found.child}"${found.re ? ` on order ${found.re}` : ""} (review ${id}, round ${found.round} of max ${roundsText(reviewGate.maxRounds)}).`,
    "Major issues only (see your profile): P0/P1 for what breaks in normal use, at most 3 one-line P2 notes, no nits.",
    "",
    `Checkout: ${found.cwd} (the child's own; read-only: never edit, check out, stash or commit).`,
    // The exact diff that sized the review: a merge's own `git show` is empty after a clean merge, its first-parent diff is not.
    found.single
      ? `Commit: ${found.sha}${found.branch ? ` (branch ${found.branch})` : ""}, its own change only (no work-start range: ${found.base === EMPTY_TREE ? "a root commit, diffed against the empty tree" : "nothing past the default branch, diffed against its first parent"}). Read its message with \`git log -1 ${found.sha}\` and review \`git diff ${found.base} ${found.sha}\`; the child may commit more meanwhile, so review this diff, not HEAD.`
      : `Diff range: ${found.base}..${found.sha}${found.branch ? ` (branch ${found.branch})` : ""}, ${found.commits} commit(s). Start with \`git log --oneline ${found.base}..${found.sha}\` and review \`git diff ${found.base} ${found.sha}\`; the child may commit more meanwhile, so review this diff, not HEAD.`,
    "",
    `Goal: ${found.goal ?? "(no Goal line in the order)"}`,
    "",
    "Acceptance:",
    found.acceptance ?? "(none in the order)",
    "",
    ...(found.failureSemantics ? ["Failure semantics (from the order; check the diff holds to them):", found.failureSemantics, ""] : []),
    `The child's verification: ${found.verification ? oneLine(found.verification) : "(none in its report)"}`,
    found.verification
      ? "Don't re-run the full test suite the child already ran; run targeted test files for the code you check, and say what you ran and which slow or integration checks you skipped."
      : "Run targeted test files for the code you check, not the full suite, and say what you ran and which slow or integration checks you skipped.",
    "",
    // RQ-1: the repo/ops profiles' checklist; the child names the test that proves each invariant that applies.
    `The child's Invariants claims:${found.invariants ? `\n${found.invariants}` : " (none in its report)"}`,
    INVARIANTS_LINE,
    "Check each claim against the code and tests: the named test exists and proves it. Flag an invariant the diff needs but marks n/a or leaves out. Same bar: only what breaks in normal use is P0/P1.",
    ...(found.contractChanges ? ["", "Contract changes the child reported (check the diff matches them):", found.contractChanges] : []),
    ...(note ? ["", `Focus from the user: ${note}`] : []),
    ...(previous ? [
      "",
      `Previous review ${previous.id} (round ${found.round - 1}): ${verdictLine(previous)}. Its findings:`,
      ...(previous.findings?.length ? previous.findings.map((line) => `- ${line}`) : ["- (none recorded)"]),
      "Check whether each is fixed, and say so. Review only these fixes and regressions they cause; don't open new areas.",
    ] : []),
    "",
    "End with your review format: one `Finding:` line per issue tagged P0, P1 or P2, and a `Merge verdict:` line (BLOCK only with a P0 or P1; else OK, or OK with notes).",
  ].join("\n");
}

/** Reviews whose reviewer is launching, by id: a report or manual review of the same commit waits on it. */
const launching = new Map<string, Promise<ReviewRecord>>();

/** The child's review of `sha` that is starting or running: there is one at a time, whichever entry point started it. */
function activeReview(registryDir: string | undefined, child: string, sha: string): ReviewRecord | undefined {
  return childReviews(registryDir, child).find((record) => record.sha === sha && (record.state === "starting" || record.state === "running"));
}

/** Join the active review of the target's commit (after its launch settles), else start one. `decided`: as startReview. */
async function startOrShare(found: ReviewTarget, note?: string, decided?: (id: string) => void): Promise<{ record: ReviewRecord; shared: boolean }> {
  const active = activeReview(found.registryDir, found.child, found.sha);
  if (!active) return { record: await startReview(found, note, decided), shared: false };
  decided?.(active.id);
  return { record: (await launching.get(active.id)) ?? active, shared: true };
}

/** Record review `rv-N` (`decided` adds what else goes in the same save), launch its reviewer, record how that went. */
function startReview(found: ReviewTarget, note?: string, decided?: (id: string) => void): Promise<ReviewRecord> {
  const reviews = store(found.registryDir);
  const id = `rv-${++reviews.seq}`;
  decided?.(id);
  const record: ReviewRecord = {
    id, child: found.child, ...(found.re ? { re: found.re } : {}), sha: found.sha, base: found.base, ...(found.branch ? { branch: found.branch } : {}),
    round: found.round, state: "starting", ...(note ? { note } : {}), at: Date.now(),
  };
  reviews.reviews[id] = record;
  save(found.registryDir); // the id is never handed out twice
  updateWidget();
  const signal = reviewSession.controller.signal;
  const launched = (async () => {
    try {
      const launched = await reviewGate.launch({ name: `review-${found.child}`, cwd: found.cwd, task: reviewTask(found, id, note), review: { id, child: found.child, re: found.re, sha: found.sha }, signal });
      record.reviewer = launched.name;
      if (launched.model) record.model = launched.model;
      record.state = "running";
    } catch (error) {
      record.state = "failed";
      record.error = (error as Error)?.message ?? String(error);
    }
    launching.delete(id);
    // A shut-down session's store is gone: the next one finds this review starting and marks it lost.
    if (!signal.aborted) save(found.registryDir);
    updateWidget();
    return record;
  })();
  launching.set(id, launched);
  return launched;
}

/**
 * The commit a manual review takes: the last report's (in memory, else the one the registry kept, which survives a lead
 * reload), else the HEAD of the child's checkout.
 */
function manualTarget(child: RunningSubagent): { fields: ReportFields; re?: string } {
  const fields = child.lastReport?.text ? parseReportFields(child.lastReport.text) : undefined;
  if (fields?.commit) return { fields, re: child.lastReport?.re };
  const saved = child.registryDir ? readNameRegistry(child.registryDir)[child.name]?.lastReport : undefined;
  // rv-65: the claims saved with that report only; none saved, none (never an older report's).
  if (saved?.commit) return { fields: { status: saved.status, commit: saved.commit, ...(saved.branch ? { branch: saved.branch } : {}), ...(typeof saved.invariants === "string" && saved.invariants ? { invariants: saved.invariants } : {}) }, re: saved.re };
  const branch = child.cwd ? git(child.cwd, "branch", "--show-current") : undefined;
  return { fields: { status: "unknown", commit: "HEAD", ...(branch ? { branch } : {}) } };
}

/**
 * `/flock review <child>` or dashboard `r`: review the commit of the child's last report (or its checkout's HEAD) now, in
 * any mode. Needs only a commit: the range from the child's base, else the commit's own patch. One review per commit at a
 * time: a running one is joined, not doubled. Resolves to what the user is told; the lead gets a quiet note.
 */
export async function reviewNow(child: RunningSubagent): Promise<{ ok: boolean; text: string }> {
  // SC-2: the lead session that asked; the note after the reviewer's launch goes there, or nowhere once it ended.
  const writer = live.pi;
  const { fields, re } = manualTarget(child);
  const found = target(child, fields, re, true);
  if (typeof found === "string") return { ok: false, text: `Cannot review ${child.name}: ${found}.` };
  const { record, shared } = await startOrShare(found);
  if (record.state === "failed") return { ok: false, text: `Review ${record.id} of ${child.name} could not start: ${record.error}` };
  if (shared) return { ok: true, text: `Review ${record.id} of ${child.name} @${short(found.sha)} is already running (${record.reviewer}); its verdict arrives as the reviewer's result.` };
  const text = `You started review ${record.id} of "${child.name}"${found.re ? ` ${found.re}` : ""} @${short(found.sha)} (${record.reviewer}); its verdict arrives as the reviewer's result.`;
  const message = { customType: "flock_review", content: text, display: true, details: { id: record.id, child: child.name, re: found.re, sha: found.sha, reviewer: record.reviewer } };
  if (sendOwn(writer, message, { triggerTurn: false })) recordMessage(message, {}, writer);
  return { ok: true, text: humanIds(text) };
}

// ── The lead decides (auto) ──

/** The child's decisions the lead still has to make (leadMay), by envelope; oldest first. */
function leadPending(registryDir: string | undefined, child: string): Array<[string, Decision]> {
  return Object.entries(store(registryDir).decisions)
    .filter(([, decision]) => decision.child === child && leadMay(decision))
    .sort(([, a], [, b]) => (a.at ?? 0) - (b.at ?? 0));
}

/** A report whose decision is the lead's reached its session (orders.ts apply): its next settled run decides. */
export function reviewDelivered(child: Pick<RunningSubagent, "name" | "registryDir">, file: string): void {
  const decision = store(child.registryDir).decisions[`${child.name}/${basename(file)}`];
  if (decision?.lead !== "pending" || decision.delivered) return;
  decision.delivered = true;
  save(child.registryDir);
}

/** The lead's run settled: each delivered report it left undecided is recorded as `lead: no review`. */
export function leadRunSettled(): void {
  for (const [registryDir, reviews] of stores) {
    const decisions = Object.values(reviews.decisions);
    // The decision is per commit: a report of the same commit still queued shares `lead: no review`.
    const undecided = new Set(decisions.filter((decision) => decision.lead === "pending" && decision.delivered).map((decision) => `${decision.child}\0${decision.sha}`));
    let changed = false;
    for (const decision of decisions) {
      if (decision.lead !== "pending" || !undecided.has(`${decision.child}\0${decision.sha}`)) continue;
      Object.assign(decision, { lead: "none", at: Date.now() });
      delete decision.delivered;
      changed = true;
    }
    if (changed) save(registryDir || undefined);
  }
  reviewGate.leadTool();
  updateWidget();
}

export type LeadReviewResult = { ok: boolean; text: string; details: Record<string, unknown> };

/**
 * subagent_review: the lead's decision on a child's work, and nothing else. Its only target is a report the lead has
 * received (`delivered`, after confirmHandoffs) that waits for the lead's decision (leadMay: auto, or handed over with
 * `l`). Several such reports on different commits need `sha`. That commit is reviewed (`note` for the reviewer) or
 * skipped with `reason`. Anything else (nothing waiting, a report still queued or held for the user, a commit already
 * decided) is refused and launches nothing: only the user's `/flock review <child>` reviews outside a decision.
 * RB-2 `record`: in any mode, record a review the lead ran itself (recordReview).
 */
export async function leadReview(child: RunningSubagent, params: { note?: string; skip?: boolean; reason?: string; sha?: string; record?: LeadRecord }): Promise<LeadReviewResult> {
  const anyway = `To review it anyway, ask the user to run /flock review ${child.name}.`;
  const refuse = (text: string, override = true) => ({ ok: false, text: override ? `${text} ${anyway}` : text, details: { name: child.name, error: text } });
  if (child.review) return refuse(`"${child.name}" is a reviewer; review the child it reviews.`, false);
  if (params.record) return reviewGate.mode === "off" ? refuse("Recording a review needs the review gate on; it is off.", false) : recordReview(child, params.record);
  // A report already in the lead's session counts as received, even if its handoff wasn't confirmed yet.
  confirmHandoffs();
  const pending = leadPending(child.registryDir, child.name);
  const seen = pending.filter(([, decision]) => decision.delivered);
  if (!seen.length) {
    if (pending.length) return refuse(`The report of "${child.name}" @${short(pending.at(-1)![1].sha)} that waits for your review decision hasn't reached you yet; decide once it arrives.`, false);
    if (holdsReport(child.sessionFile)) return refuse(`The report of "${child.name}" waits for the user's review decision in the lead pane; it is not yours to decide.`);
    if (reviewGate.mode !== "auto") return refuse(`subagent_review decides only reports in review gate auto, or ones the user hands you with the dialog's l; the gate is ${reviewGate.mode} and no report of "${child.name}" waits for your decision.`);
    return refuse(`No report of "${child.name}" waits for your review decision.`);
  }
  const wanted = params.sha?.trim();
  const commits = [...new Map(seen.map(([, decision]) => [decision.sha, decision])).values()];
  const matching = wanted ? commits.filter(({ sha }) => sha.startsWith(wanted) || wanted.startsWith(sha)) : commits;
  const list = commits.map(({ sha, re }) => `@${short(sha)}${re ? ` (${re})` : ""}`).join(", ");
  if (!matching.length) return refuse(`No report of "${child.name}" @${wanted} waits for your review decision; waiting: ${list}.`);
  if (matching.length > 1) return refuse(`Several reports of "${child.name}" wait for your review decision: ${list}. Call subagent_review again with sha set to one of them.`, false);
  const latest = matching[0];
  // Every report of the same commit shares the decision, a queued one too.
  const decide = (decision: Omit<Decision, "child" | "sha">) => {
    for (const [, entry] of pending) if (entry.sha === latest.sha) Object.assign(entry, decision, { at: Date.now() });
    save(child.registryDir);
    reviewGate.leadTool();
    updateWidget();
  };
  if (params.skip) {
    const reason = params.reason?.trim();
    if (!reason) return refuse("A skip needs a reason: subagent_review({name, skip: true, reason: \"…\"}).", false);
    decide({ lead: "skip", reason });
    return { ok: true, text: `Review of "${child.name}" @${short(latest.sha)} skipped: ${oneLine(reason)}.`, details: { name: child.name, sha: latest.sha, skipped: true, reason } };
  }
  // The report's own fields, so the reviewer gets its order and contract changes like a gate-started review.
  const fields = { status: "done" as const, commit: latest.sha, ...(latest.branch ? { branch: latest.branch } : {}), ...(latest.contractChanges ? { contractChanges: latest.contractChanges } : {}), ...(latest.verification ? { verification: latest.verification } : {}), ...(latest.invariants ? { invariants: latest.invariants } : {}) };
  const found = target(child, fields, latest.re, true);
  if (typeof found === "string") return refuse(`Cannot review ${child.name}: ${found}.`, false);
  // The round as at handoff, now: a blocking review finished since makes this report a fix, and past the cap it goes unreviewed.
  const capped = !activeReview(child.registryDir, child.name, found.sha) && overCap(found);
  if (capped) {
    for (const [, entry] of pending) {
      if (entry.sha !== latest.sha) continue;
      delete entry.lead; delete entry.delivered;
      Object.assign(entry, { capped, at: Date.now() });
    }
    save(child.registryDir);
    reviewGate.leadTool();
    updateWidget();
    const text = capText(child.name, capped);
    return { ok: false, text, details: { name: child.name, sha: latest.sha, error: text } };
  }
  const note = params.note?.trim() || undefined;
  const { record, shared } = await startOrShare(found, note, (id) => decide({ lead: "review", review: id }));
  const details = { name: child.name, id: record.id, re: found.re, sha: found.sha, reviewer: record.reviewer, state: record.state, ...(note ? { note } : {}) };
  if (record.state === "failed") return { ok: false, text: `Review ${record.id} of "${child.name}" could not start: ${record.error}. /flock review ${child.name} retries.`, details: { ...details, error: record.error } };
  return {
    ok: true,
    text: `Review ${record.id} of "${child.name}"${found.re ? ` ${found.re}` : ""} @${short(found.sha)} ${shared ? "is already running" : "started"} (${record.reviewer}); wait for its verdict, tagged "Review ${record.id} of …", before merging.`,
    details,
  };
}

/** RB-2: a review the lead ran itself (its own reviewer), as subagent_review's `record` takes it. */
export type LeadRecord = { sha?: string; verdict?: string; p0?: number; p1?: number; p2?: number; reviewer?: string; text?: string };
const VERDICTS: ReviewVerdict[] = ["OK", "OK with notes", "BLOCK"];

/**
 * RB-2 subagent_review({name, record}): store a review the lead ran outside the gate as a done review (`source: "lead"`),
 * so a fix order naming its id counts as the next round of its chain, and it shows in the dashboard. Its order is the
 * one whose report named the commit (a gate decision, else the child's last report). P0/P1/P2 counts not given are read
 * from `text`. A report of that commit waiting for the lead's decision is decided by it.
 */
function recordReview(child: RunningSubagent, given: LeadRecord): LeadReviewResult {
  const refuse = (text: string) => ({ ok: false, text, details: { name: child.name, error: text } });
  const verdict = VERDICTS.find((word) => word.toLowerCase() === given.verdict?.trim().toLowerCase());
  if (!given.sha?.trim() || !verdict) return refuse(`A recorded review needs sha and verdict (${VERDICTS.join(", ")}): subagent_review({name, record: {sha, verdict, p0, p1, reviewer, text}}).`);
  const found = target(child, { status: "done", commit: given.sha.trim() }, undefined, true);
  if (typeof found === "string") return refuse(`Cannot record a review of ${child.name}: ${found}.`);
  const sameCommit = (sha?: string) => !!sha && (sha.startsWith(found.sha) || found.sha.startsWith(sha));
  const reported = child.lastReport?.text ? parseReportFields(child.lastReport.text).commit : undefined;
  // Decisions from before RB-2 have no order: then the gate's own review of the commit (a failed one too) has it.
  const re = childDecisions(child.registryDir, child.name).filter((decision) => decision.sha === found.sha && decision.re).at(-1)?.re
    ?? childReviews(child.registryDir, child.name).filter((record) => record.sha === found.sha && record.re).at(-1)?.re
    ?? (sameCommit(reported) ? child.lastReport?.re : undefined);
  const parsed = parseReview(given.text ?? "");
  const count = (value: number | undefined, fallback: number) => (Number.isInteger(value) && value! >= 0 ? value! : fallback);
  const reviews = store(child.registryDir);
  const id = `rv-${++reviews.seq}`;
  const now = Date.now();
  const record: ReviewRecord = {
    id, child: child.name, ...(re ? { re } : {}), sha: found.sha, base: found.base, ...(found.branch ? { branch: found.branch } : {}),
    round: roundFor(child.registryDir, child, re).round, state: "done", source: "lead", ...(given.reviewer?.trim() ? { reviewer: given.reviewer.trim() } : {}),
    verdict, p0: count(given.p0, parsed.p0), p1: count(given.p1, parsed.p1), p2: count(given.p2, parsed.p2), findings: parsed.findings,
    at: now, doneAt: now, ...(given.text ? { text: given.text.slice(0, REVIEW_TEXT_MAX) } : {}),
  };
  reviews.reviews[id] = record;
  for (const [, decision] of leadPending(child.registryDir, child.name)) if (decision.sha === found.sha) Object.assign(decision, { lead: "review", review: id, at: now });
  save(child.registryDir);
  reviewGate.leadTool();
  updateWidget();
  const fix = blocking(record) ? ` Name ${id} in the Goal of the fix order: its report is round ${record.round + 1}.` : "";
  return {
    ok: true,
    text: `Recorded review ${id} of "${child.name}"${re ? ` ${re}` : ""} @${short(found.sha)}: ${verdictLine(record)} (round ${record.round}).${fix}`,
    details: { name: child.name, id, ...(re ? { re } : {}), sha: found.sha, state: record.state, source: "lead", round: record.round, verdict, p0: record.p0, p1: record.p1 },
  };
}

// ── The verdict ──

/** Tolerant parse of a reviewer's output: its `Merge verdict:` line and P0/P1/P2 finding lines. */
export function parseReview(text: string): { verdict: ReviewVerdict; raw?: string; p0: number; p1: number; p2: number; findings: string[] } {
  const clean = (line: string) => line.replace(/[*_`]/g, "").trim();
  const raw = text.split(/\r?\n/).map(clean).reverse().find((line) => /^(?:[-+>]\s*)?(?:merge\s+)?verdict\s*:/i.test(line))?.replace(/^.*?verdict\s*:\s*/i, "").trim();
  const verdict: ReviewVerdict = !raw ? "unknown" : /^block/i.test(raw) ? "BLOCK" : /^ok\s+with\s+notes/i.test(raw) ? "OK with notes" : /^ok\b/i.test(raw) ? "OK" : "unknown";
  const findings: string[] = [];
  let p0 = 0;
  let p1 = 0;
  let p2 = 0;
  for (const line of text.split(/\r?\n/).map(clean)) {
    // `- Finding: P1, …`, `- P0: …`, `1. [P1] …`, `### P1 …`; never the format's own `P0/P1/P2` template line.
    const match = line.match(/^[-+>#\s]*(?:\d+[.)]\s*)?(?:finding\s*:?\s*)?[[(]?P([012])\b(?!\s*\/)/i);
    if (!match) continue;
    if (match[1] === "0") p0++;
    if (match[1] === "1") p1++;
    if (match[1] === "2") p2++;
    if (match[1] !== "2") findings.push(line.replace(/^[-+>#\s]*(?:\d+[.)]\s*)?/, "").slice(0, 300));
  }
  return { verdict, ...(raw ? { raw: raw.slice(0, 80) } : {}), p0, p1, p2, findings: findings.slice(0, 20) };
}

/** `BLOCK · 1 P0 · 2 P1`; an unrecognised verdict is shown as such. */
function verdictLine(record: Pick<ReviewRecord, "verdict" | "rawVerdict" | "p0" | "p1" | "state">): string {
  const word = record.state === "failed" ? "FAILED" : record.verdict === "unknown" || !record.verdict ? (record.rawVerdict ? `unknown verdict "${record.rawVerdict}"` : "no verdict") : record.verdict;
  return `${word} · ${record.p0 ?? 0} P0 · ${record.p1 ?? 0} P1`;
}

/**
 * RN-1: the model the reviewer's session actually ran, when it differs from `recorded`: another `provider/model`, or the
 * same one with another thinking level (`off`: no suffix). A session with no thinking level recorded keeps the recorded one.
 */
function actualModel(sessionFile: string | undefined, recorded: string | undefined): string | undefined {
  const actual = sessionFile ? sessionModel(sessionFile) : undefined;
  if (!actual) return;
  const full = actual.thinking && actual.thinking !== "off" ? `${actual.model}:${actual.thinking}` : actual.model;
  if (recorded === full || (!actual.thinking && recorded?.startsWith(`${actual.model}:`))) return;
  return full;
}

/** Legacy records' models read from their reviewer's session once, by `<registryDir>\0<id>`; reviews.json is not rewritten for them. */
const derivedModels = new Map<string, string | undefined>();

/**
 * RN-1: the model a review ran on: recorded, else (a record from before RN-1) read from its reviewer's session file via
 * the registry, while that file exists. The read is bounded (session.ts sessionModel) and never on the render path: the
 * first call schedules it and returns undefined (`model not recorded`), and the panel and dashboard repaint once it is in.
 */
export function reviewModel(registryDir: string | undefined, record: ReviewRecord): string | undefined {
  if (record.model || !record.reviewer || !registryDir) return record.model;
  const key = `${registryDir}\0${record.id}`;
  // A reviewer still launching has no session yet: ask again later.
  if (derivedModels.has(key) || record.state === "starting") return derivedModels.get(key);
  derivedModels.set(key, undefined);
  const reviewer = record.reviewer;
  setImmediate(() => {
    derivedModels.set(key, actualModel(readNameRegistry(registryDir)[reviewer]?.sessionFile, undefined));
    if (derivedModels.get(key)) updateWidget();
  });
}

/**
 * RN-1: what a child reviews, when it is a gate reviewer: its live review ref, else the review record naming it as the
 * reviewer. For a live child (`live`) only a starting or running review counts: a finished reviewer reopened with
 * subagent_message is a child of its own. Undefined for any other child.
 */
export function reviewerOf(child: Pick<RunningSubagent, "name" | "registryDir"> & { review?: ReviewRef | null }, live = true): { id: string; child: string } | undefined {
  if (child.review) return child.review;
  return Object.values(store(child.registryDir).reviews)
    .find((record) => record.reviewer === child.name && (!live || record.state === "starting" || record.state === "running"));
}

/** A review by its id. */
export function reviewRecord(registryDir: string | undefined, id: string): ReviewRecord | undefined {
  return store(registryDir).reviews[id];
}

/**
 * A gate-launched reviewer finished (watch.ts completionMessage): record its verdict and the model its session ran, and
 * return the tag line its result leads with, `Review rv-N of <child> <wo-N> @<sha>: <VERDICT> · n P0 · n P1 · by <model>`.
 * Undefined for other children.
 */
export function finishReview(reviewer: Pick<RunningSubagent, "review" | "registryDir"> & Partial<Pick<RunningSubagent, "sessionFile">>, summary: string, failed: boolean): { line: string; record: ReviewRecord } | undefined {
  const ref = reviewer.review;
  if (!ref) return;
  const reviews = store(reviewer.registryDir);
  const record: ReviewRecord = reviews.reviews[ref.id] ?? { id: ref.id, child: ref.child, re: ref.re, sha: ref.sha, base: "", round: 1, state: "running" };
  reviews.reviews[ref.id] = record;
  const parsed = parseReview(summary);
  // A failed reviewer's verdict is not authoritative, however good it reads: its commit is not reviewed.
  Object.assign(record, failed
    ? { state: "failed", error: "the reviewer failed", verdict: undefined, p0: undefined, p1: undefined, p2: undefined }
    : { state: "done", verdict: parsed.verdict, ...(parsed.raw ? { rawVerdict: parsed.raw } : {}), p0: parsed.p0, p1: parsed.p1, p2: parsed.p2, findings: parsed.findings });
  Object.assign(record, { doneAt: Date.now(), text: summary.slice(0, REVIEW_TEXT_MAX) });
  const actual = actualModel(reviewer.sessionFile, record.model);
  if (actual) record.model = actual;
  save(reviewer.registryDir);
  updateWidget();
  return { line: `Review ${ref.id} of ${ref.child}${ref.re ? ` ${ref.re}` : ""} @${short(ref.sha)}: ${verdictLine(record)} · ${record.model ? `by ${record.model}` : modelText(undefined)}`, record };
}

/** What a review message's renderer needs: ids, verdict counts, its chip and its P0/P1 headlines. */
export function reviewDetails(record: ReviewRecord) {
  const { phase, text } = recordState(record);
  return { id: record.id, child: record.child, re: record.re, sha: record.sha, round: record.round, ...(record.model ? { model: record.model } : {}), verdict: record.verdict, p0: record.p0, p1: record.p1, p2: record.p2, phase, text, findings: record.findings ?? [] };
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

/** What a child's review stands at, in the review palette's words; `id`: the review it is about. */
export type ReviewState = { phase: ReviewPhase; text: string; id?: string; record?: ReviewRecord };

/** `BLOCK 1·P0 2·P1`, `OK`, `OK +2 notes`, `reviewing rv-2`, `review failed`: one review's chip. */
export function recordState(record: ReviewRecord): ReviewState {
  const base = { id: record.id, record };
  if (record.state === "starting" || record.state === "running") return { ...base, phase: "reviewing", text: `reviewing ${record.id}` };
  if (record.state === "failed" || record.state === "lost") return { ...base, phase: "failed", text: REVIEW_PALETTE.failed.word };
  const counts = [record.p0 ? `${record.p0}·P0` : "", record.p1 ? `${record.p1}·P1` : ""].filter(Boolean).join(" ");
  if (record.verdict === "BLOCK" || counts) return { ...base, phase: "block", text: [record.verdict === "BLOCK" || !record.verdict || record.verdict === "unknown" ? "BLOCK" : record.verdict, counts].filter(Boolean).join(" ") };
  if (record.verdict === "OK") return { ...base, phase: "ok", text: record.p2 ? `OK +${record.p2} notes` : "OK" };
  if (record.verdict === "OK with notes") return { ...base, phase: "ok", text: `OK +${record.p2 || ""}${record.p2 ? " " : ""}notes` };
  return { ...base, phase: "failed", text: "no verdict" };
}

/** A decision that left the child's work unreviewed, as a state; undefined for one that started a review. */
function skipState(decision: Decision): ReviewState | undefined {
  if (decision.capped) return { phase: "skipped", text: REVIEW_CAP_TEXT };
  if (decision.lead === "skip") return { phase: "skipped", text: `lead skipped: ${oneLine(decision.reason ?? "")}` };
  if (decision.lead === "none") return { phase: "skipped", text: "lead: no review" };
  if (decision.skipped) return { phase: "skipped", text: REVIEW_PALETTE.skipped.word };
}

/** RC-1: `fixing rv-3 · 1 P0 4 P1`: a blocking review whose findings went back to the child. */
function fixingState(record: ReviewRecord): ReviewState {
  const counts = [record.p0 ? `${record.p0} P0` : "", record.p1 ? `${record.p1} P1` : ""].filter(Boolean).join(" ");
  return { id: record.id, record, phase: "fixing", text: `fixing ${record.id}${counts ? ` · ${counts}` : ""}` };
}

/**
 * Where a child's review stands: a decision the user must make (`review?`), the lead deciding (auto), a reviewer
 * running, else the latest outcome: its last review's verdict, or a later skip. A blocking verdict reads `fixing` while an
 * open order saved as fixing it (RB-2 `fixes`) waits or runs. Without such a link (no open order with `fixes` saved: an
 * answer, or orders from before RB-2) it reads `fixing` once an order or answer reached the child after it finished
 * (RX-1 `reply`, which the child's next report clears). Undefined when its work never met the gate.
 */
export function reviewState(child: Pick<RunningSubagent, "name" | "sessionFile" | "registryDir"> & Partial<Pick<RunningSubagent, "lastReport" | "reply" | "orders">>): ReviewState | undefined {
  if ([...held.values()].some((entry) => entry.sessionFile === child.sessionFile)) return { phase: "decision", text: REVIEW_PALETTE.decision.word };
  if (leadPending(child.registryDir, child.name).length) return { phase: "lead", text: REVIEW_PALETTE.lead.word };
  const reviews = childReviews(child.registryDir, child.name);
  const active = reviews.filter((record) => record.state === "starting" || record.state === "running").at(-1);
  if (active) return recordState(active);
  const latest = reviews.at(-1);
  const skip = Object.values(store(child.registryDir).decisions)
    .filter((decision) => decision.child === child.name && skipState(decision))
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).at(-1);
  const outcome = skip && (!latest || (skip.at ?? 0) > (latest.at ?? 0)) ? { sha: skip.sha, state: skipState(skip) } : latest && { sha: latest.sha, state: recordState(latest) };
  // An outcome about an older commit than the child's last report says nothing about its current work.
  const commit = child.lastReport?.text ? parseReportFields(child.lastReport.text).commit : undefined;
  if (outcome && commit && !(outcome.sha.startsWith(commit) || commit.startsWith(outcome.sha))) return;
  const record = outcome?.state?.record;
  if (record && outcome.state!.phase === "block") {
    const open = [...childOrders(child).values()].filter((order) => order.state === "queued" || order.state === "accepted");
    if (open.some((order) => order.fixes === record.id)) return fixingState(record);
    const reply = child.reply;
    const linked = open.some((order) => order.fixes !== undefined);
    if (!linked && reply?.kind === "turn" && record.doneAt && (reply.at ?? 0) > record.doneAt) return fixingState(record);
  }
  return outcome?.state;
}

/** The plain words of reviewState (`review?`, `lead deciding`, `reviewing rv-2`, `BLOCK 1·P0`, `OK`, …). */
export function reviewStatus(child: Pick<RunningSubagent, "name" | "sessionFile" | "registryDir">): string | undefined {
  return reviewState(child)?.text;
}

/**
 * Autoclose waits while any review of the child is pending, waits for the lead's decision, or is running, and while the latest finished review of its
 * current work (the commit of its last report; any, when that names none) is BLOCK or has a P0 or P1: the lead has
 * a fix to send. A newer commit with no review of its own is not held by an older one's findings.
 */
export function reviewHoldsClose(child: Pick<RunningSubagent, "name" | "sessionFile" | "registryDir" | "lastReport">): boolean {
  if ([...held.values()].some((entry) => entry.sessionFile === child.sessionFile) || leadPending(child.registryDir, child.name).length) return true;
  if (childReviews(child.registryDir, child.name).some((record) => record.state === "starting" || record.state === "running")) return true;
  const commit = child.lastReport?.text ? parseReportFields(child.lastReport.text).commit : undefined;
  const latest = childReviews(child.registryDir, child.name)
    .filter((record) => record.state === "done" && (!commit || record.sha.startsWith(commit) || commit.startsWith(record.sha)))
    .at(-1);
  return !!latest && (latest.verdict === "BLOCK" || !!latest.p0 || !!latest.p1);
}
