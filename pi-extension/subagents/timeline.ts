import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { parseReportFields, workOrderSection } from "./child-report.ts";
import { humanIds, modelText, oneLine } from "./display.ts";
import { childOrders } from "./orders.ts";
import { ACCENT, PALETTE, RESET, REVIEW_PALETTE, paint, paintReview } from "./palette.ts";
import { REPORT_BADGES } from "./renderers.ts";
import type { ReportFields, ReportStatus } from "./reports.ts";
import { childDecisions, childReviews, recordState, reviewModel, savedReviewMode, type Decision, type ReviewMode, type ReviewRecord } from "./review.ts";
import { readNameRegistry, readSubagentLoadout, type ClosedChild, type NameRegistryEntry } from "./session.ts";
import { formatElapsedDuration } from "./status.ts";
import { live, runningSubagents, type OrderRecord, type RunningSubagent } from "./state.ts";

/**
 * DT-1: a child's timeline for the dashboard's detail pane, live or closed, built from durable records only: the lead
 * session's entries (orders sent, reports, verdicts, questions and answers, infos, close notes, review-mode switches),
 * the child's orders.json (Goal and Acceptance), reviews.json (reviews and gate decisions) and the name registry.
 * buildTimeline is pure; childTimeline gathers its records; timelineLines renders it at a width.
 */

type Who = "lead" | "you";
export type TimelineEvent = { at?: number; re?: string } & (
  | { kind: "report"; envelope?: string; status: ReportStatus; chip: string; text: string; fields?: ReportFields; followUp?: boolean; late?: boolean; aborted?: boolean; fixes?: { review: string; from: string; to: string } }
  | { kind: "review"; id: string; record?: ReviewRecord; text?: string; doneAt?: number }
  | { kind: "gate"; text: string; sha?: string }
  | { kind: "question"; id: string; audience?: string; text?: string; settled?: boolean; answers: Array<{ at?: number; who: string; text: string }> }
  | { kind: "info"; who: Who; text: string }
  | { kind: "cancel"; who: Who }
  | { kind: "close"; text: string }
);
/** One order and what happened on it, oldest first; `id` "" holds what came before any order. */
export type TimelineOrder = { id: string; at?: number; from?: string; text?: string; record?: OrderRecord; events: TimelineEvent[] };
/** `ran`: how long its closed launches ran (ms, from their close notes); `since`: when its live launch started. */
export type TimelineHeader = {
  cwd?: string; branch?: string; commit?: string; model?: string; worktree?: string;
  opened?: number; closed?: number; ran?: number; since?: number;
};
/** DX-11: where an order or event starts in timelineLines, and its full text. */
export type TimelineEntry = { line: number; text: string };
export type Timeline = { header: TimelineHeader; orders: TimelineOrder[]; cwd?: string };

/** What buildTimeline reads; `entries` is the lead session's branch. */
export type TimelineSource = {
  name: string;
  entries: readonly unknown[];
  orders?: ReadonlyMap<string, OrderRecord>;
  reviews?: ReviewRecord[];
  /** `envelope`: the `<child>/<report file>` key reviews.json keeps each decision under (childDecisions). */
  decisions?: Array<Decision & { envelope?: string }>;
  registry?: NameRegistryEntry;
  /** The child's latest report in memory: shown when the lead session has none (no entry for it yet). */
  lastReport?: { re?: string; status: ReportStatus; chip: string; text: string };
  cwd?: string; sourceCwd?: string; branch?: string; model?: string; merged?: boolean; checkoutRemoved?: boolean;
  /** Live: when its current launch started (ms); undefined for a closed child. */
  startTime?: number;
};

type Entry = { type?: string; customType?: string; timestamp?: string; content?: unknown; details?: any; data?: unknown; message?: any };

const orderNumber = (id: string) => Number(id.match(/^wo-(\d+)$/)?.[1]) || 0;
const sameSha = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
const short = (sha: string) => sha.slice(0, 7);

/** The child's timeline from its records: one block per order, each with its reports, reviews, gate decisions, questions, infos and closes. */
export function buildTimeline(src: TimelineSource): Timeline {
  const { name } = src;
  const calls = new Map<string, any>();
  const blocks = new Map<string, TimelineOrder>();
  const events: TimelineEvent[] = [];
  const questions = new Map<string, Extract<TimelineEvent, { kind: "question" }>>();
  const verdicts = new Map<string, { at?: number; text: string }>();
  const modes: Array<{ at: number; mode: ReviewMode }> = [];
  const header: TimelineHeader = {};
  let elapsed = 0;
  let closeText: string | undefined;

  const block = (id: string) => {
    let found = blocks.get(id);
    if (!found) blocks.set(id, (found = { id, events: [] }));
    return found;
  };
  const question = (id: string) => {
    let found = questions.get(id);
    if (!found) {
      questions.set(id, (found = { kind: "question", id, answers: [] }));
      events.push(found);
    }
    return found;
  };
  const send = (kind: string, id: string | undefined, re: string | undefined, at: number | undefined, who: Who, text: string | undefined, reopened?: boolean) => {
    if (kind === "order" && id) {
      const order = block(id);
      Object.assign(order, { at: order.at ?? at, from: `${who === "lead" ? "the lead" : "you"}${reopened ? ", reopening it" : ""}`, text: order.text ?? text });
    } else if (kind === "info") events.push({ kind: "info", at, who, text: text ?? "" });
    else if (kind === "cancel") events.push({ kind: "cancel", at, re, who });
    else if (kind === "answer") {
      const asked = re ? question(re) : [...questions.values()].at(-1);
      if (asked) asked.answers.push({ at, who: who === "lead" ? "the lead" : "you", text: text ?? "" });
    }
  };

  for (const entry of src.entries as Entry[]) {
    const at = Date.parse(entry?.timestamp ?? "") || undefined;
    // FS-1 saves the mode in `flock-settings` (`review`); earlier sessions in `flock-review` (`mode`).
    if (entry?.type === "custom" && (entry.customType === "flock-review" || entry.customType === "flock-settings")) {
      const mode = entry.customType === "flock-review" ? savedReviewMode(entry.data) : savedReviewMode({ mode: entry.data?.review, v: 2 });
      if (mode && at) modes.push({ at, mode });
      continue;
    }
    if (entry?.type === "message") {
      const message = entry.message;
      if (message?.role === "assistant") for (const part of message.content ?? []) if (part?.type === "toolCall") calls.set(part.id, part.arguments ?? {});
      if (message?.role !== "toolResult") continue;
      const details = message.details;
      if (details?.name !== name || details.error) continue;
      const args = calls.get(message.toolCallId) ?? {};
      if (message.toolName === "subagent") {
        header.opened ??= at;
        const order = block(details.messageId ?? "wo-1");
        Object.assign(order, { at: order.at ?? at, from: "the lead, at spawn", text: order.text ?? args.task ?? details.task });
      } else if (message.toolName === "subagent_message") {
        send(details.kind ?? args.kind ?? "order", details.messageId, details.re ?? args.re, at, "lead", args.message ?? details.text, details.status === "started");
      }
      continue;
    }
    if (entry?.type !== "custom_message") continue;
    const details = entry.details ?? {};
    const content = typeof entry.content === "string" ? entry.content : "";
    switch (entry.customType) {
      case "subagent_report": {
        if (details.name !== name) break;
        const fields: ReportFields | undefined = details.fields;
        let text = content.slice(content.indexOf(":\n\n") + 3);
        // The gate's trailer shows as its own gate entry.
        if (typeof details.review === "string" && text.endsWith(`\n\n${details.review}`)) text = text.slice(0, -details.review.length - 2);
        const status: ReportStatus = fields?.status ?? (details.status === "cancelled" ? "cancelled" : "unknown");
        events.push({ kind: "report", at, re: details.re, envelope: details.envelope, status, chip: fields ? reportChip(fields) : details.status ?? "reported", text, fields, followUp: !!details.followUp, late: !!details.late, aborted: !!details.aborted });
        break;
      }
      case "subagent_review":
        if (details.review?.child === name && details.review.id) verdicts.set(details.review.id, { at, text: content });
        break;
      case "flock_review":
        if (details.child === name) events.push({ kind: "gate", at, re: details.re, text: `you started ${details.id} by hand${details.reviewer ? ` (${details.reviewer})` : ""}` });
        break;
      case "flock_user_message":
        if (details.name === name) send(details.kind, details.id, details.re, at, "you", details.full ?? details.text, details.reopened);
        break;
      case "subagent_question":
        if (details.name !== name || !details.id) break;
        Object.assign(question(details.id), { at: question(details.id).at ?? at, re: details.re, audience: details.audience, text: details.question });
        if (details.settled) question(details.id).settled = true;
        break;
      case "subagent_user_question": {
        if (details.name !== name || !details.id) break;
        const asked = question(details.id);
        if (details.state === "user-answered") asked.answers.push({ at, who: "you in its pane", text: details.status === "cancelled" ? "(cancelled)" : "(answered in its pane)" });
        else Object.assign(asked, { at: asked.at ?? at, re: details.re, audience: "user", text: details.question });
        break;
      }
      case "subagent_result": case "subagent_undelivered":
        if (details.name !== name) break;
        events.push({ kind: "close", at, text: content });
        header.closed = at;
        closeText = content;
        elapsed += Number(details.elapsed) || 0;
        break;
    }
  }

  for (const [id, record] of src.orders ?? []) block(id).record = record;
  // No report in the lead session: the one in memory, else the registry's chip (its text was never kept there).
  const kept = src.lastReport ?? (src.registry?.lastReport && { ...src.registry.lastReport, text: "" });
  if (!events.some((event) => event.kind === "report") && kept) {
    const { re, status, chip, text } = kept;
    events.push({ kind: "report", re, status, chip, text, fields: text ? parseReportFields(text) : undefined });
  }
  const reviews = src.reviews ?? [];
  const reports = events.filter((event): event is Extract<TimelineEvent, { kind: "report" }> => event.kind === "report");
  const seen = new Set<string>();
  for (const decision of src.decisions ?? []) {
    const record = decision.review ? reviews.find((review) => review.id === decision.review) : undefined;
    // Its own report first: a decision reused for another report of the same commit carries the first report's order.
    const own = decision.envelope ? reports.find((report) => report.envelope && `${name}/${report.envelope}` === decision.envelope) : undefined;
    const re = own?.re ?? decision.re ?? record?.re ?? reports.find((report) => report.fields?.commit && sameSha(report.fields.commit, decision.sha))?.re;
    const at = decision.at ?? record?.at;
    const text = gateText(decision, at ? modes.filter((mode) => mode.at <= at).at(-1)?.mode : undefined);
    // Reports of one commit share one decision: show it once per order.
    if (seen.has(`${re}\0${text}`)) continue;
    seen.add(`${re}\0${text}`);
    events.push({ kind: "gate", at, re, text, sha: decision.sha });
  }
  // After the gate decisions, so a decision shows before the review it started.
  for (const record of reviews) {
    const verdict = verdicts.get(record.id);
    events.push({ kind: "review", at: record.at ?? verdict?.at, re: record.re, id: record.id, record, text: record.text ?? verdict?.text, doneAt: record.doneAt ?? verdict?.at });
    verdicts.delete(record.id);
  }
  // A verdict in the lead session whose record reviews.json no longer has.
  for (const [id, verdict] of verdicts) events.push({ kind: "review", at: verdict.at, id, text: verdict.text, doneAt: verdict.at });

  // Changes after a review: a report of an order saved as fixing it (RB-2 `fixes`; `null`: none), else (orders from
  // before RB-2) the first report after a finished review, on another commit.
  const used = new Set<string>();
  for (const report of reports) {
    const commit = report.fields?.commit;
    if (!commit || report.late || report.at === undefined) continue;
    const link = report.re ? src.orders?.get(report.re)?.fixes : undefined;
    const reviewed = link !== undefined ? reviews.find((review) => review.id === link)
      : reviews.filter((review) => review.state === "done" && (review.doneAt ?? review.at ?? Infinity) < report.at!).at(-1);
    if (!reviewed || used.has(reviewed.id) || sameSha(reviewed.sha, commit)) continue;
    used.add(reviewed.id);
    report.fixes = { review: reviewed.id, from: reviewed.sha, to: commit };
  }

  // Each event to its order: by `re` (a question's answers come with it), else the order sent last before it.
  const ordered = [...blocks.values()].sort((a, b) => orderNumber(a.id) - orderNumber(b.id));
  for (const event of events) {
    const id = event.re && /^wo-\d+$/.test(event.re) ? event.re : undefined;
    const target = id ? block(id)
      : (event.at !== undefined ? ordered.filter((order) => order.at !== undefined && order.at <= event.at!).at(-1) : ordered.at(-1)) ?? ordered.at(-1) ?? block("");
    target.events.push(event);
  }
  const orders = [...blocks.values()].sort((a, b) => orderNumber(a.id) - orderNumber(b.id));
  // A held report reaches the lead after its gate decision and review start: those follow the report they are about.
  const reported = (order: TimelineOrder, sha: string) => order.events.find((event) => event.kind === "report" && event.fields?.commit && sameSha(event.fields.commit, sha))?.at;
  for (const order of orders) {
    const key = (event: TimelineEvent) => {
      const sha = event.kind === "gate" ? event.sha : event.kind === "review" ? event.record?.sha : undefined;
      const after = sha ? reported(order, sha) : undefined;
      return Math.max(event.at ?? Infinity, after ?? -Infinity);
    };
    order.events.sort((a, b) => key(a) - key(b));
  }

  const latest = reports.filter((report) => report.fields?.commit).at(-1)?.fields;
  const saved = src.registry?.lastReport;
  header.commit = latest?.commit ?? saved?.commit;
  header.branch = latest?.branch ?? saved?.branch ?? src.branch;
  header.cwd = src.cwd;
  header.model = src.model;
  if (elapsed) header.ran = elapsed * 1000;
  if (src.startTime !== undefined) Object.assign(header, { since: src.startTime, closed: undefined });
  if (src.cwd && src.sourceCwd && src.cwd !== src.sourceCwd) {
    const merged = closeText?.match(/\b(not merged|merged) into ([^\s)·,]+)/);
    header.worktree = src.checkoutRemoved ? "(checkout removed)"
      : src.merged !== undefined ? (src.merged ? "merged" : "unmerged")
      : merged ? `${merged[1] === "merged" ? "merged" : "unmerged"} into ${merged[2]}` : src.startTime !== undefined ? "checking…" : "(not recorded)";
  }
  return { header, orders, cwd: src.checkoutRemoved ? undefined : src.cwd };
}

/** A report's chip, as reports.ts formatReportChip, without the branch: the entry shows `branch@sha` itself. */
function reportChip(fields: ReportFields): string {
  return [fields.status, fields.contractChanges ? "contract changes" : "", fields.openQuestions ? "open questions" : ""].filter(Boolean).join(" · ");
}

/** What the gate decided on a report, who decided and why (a pass-over past the round cap from its `capped`); `mode`: the review gate mode at the time, when known. */
/** A saved cap: JSON keeps `unlimited` (Infinity) as null. */
const roundsWord = (max: number | null) => (max === null || max === Infinity ? "unlimited" : String(max));

function gateText(decision: Decision, mode: ReviewMode | undefined): string {
  if (decision.capped) return `– review cap (${decision.capped.rounds}/${roundsWord(decision.capped.max)}): passed on unreviewed, merge on green tests`;
  const handed = decision.delegated ? "you handed it to the lead (l); " : "";
  if (decision.lead === "pending") return `${handed}waits for the lead's review decision`;
  if (decision.lead === "review") return `${handed}the lead started ${decision.review ?? "a review"}`;
  if (decision.lead === "skip") return `${handed}the lead skipped the review: ${oneLine(decision.reason ?? "")}`;
  if (decision.lead === "none") return decision.left ? `lead: no review (the gate switched from auto to ${decision.left} first)` : `${handed}lead: no review (its run ended without a decision)`;
  if (decision.skipped === "user") return "held for you · you skipped the review";
  if (decision.skipped === "headless") return "review skipped: no UI to ask";
  if (decision.skipped === "error") return `review not decided: the dialog failed${decision.error ? ` (${oneLine(decision.error)})` : ""}`;
  const id = decision.review ?? "a review";
  if (mode === "always") return `review gate always started ${id}`;
  return `held for you${mode ? ` (gate ${mode})` : ""} · you chose ${id}`;
}

/** The selected child's timeline from its records; undefined for a name with neither a live child nor a closed one. */
export function childTimeline(name: string, closed: readonly ClosedChild[] = []): Timeline | undefined {
  const agent = [...runningSubagents.values()].find((child) => child.name === name && !child.review) as RunningSubagent | undefined;
  const gone = agent ? undefined : closed.find((child) => child.name === name);
  if (!agent && !gone) return;
  const sessionFile = (agent ?? gone)!.sessionFile;
  const registryDir = agent?.registryDir ?? gone?.registryDir;
  const loadout = readSubagentLoadout(sessionFile);
  const model = loadout?.model ? `${loadout.model}${loadout.thinking ? `:${loadout.thinking}` : ""}` : undefined;
  return buildTimeline({
    name,
    entries: live.ctx?.sessionManager.getBranch() ?? [],
    // A closed child's ledger is read from disk each build; a live one's is the lead's own copy.
    orders: childOrders(agent ?? { sessionFile }),
    // RN-1: a record from before models were kept gets the one its reviewer's session ran, when that file is still there.
    reviews: childReviews(registryDir, name).map((record) => (record.model ? record : { ...record, model: reviewModel(registryDir, record) })),
    decisions: childDecisions(registryDir, name),
    registry: registryDir ? readNameRegistry(registryDir)[name] : undefined,
    lastReport: agent?.lastReport,
    cwd: agent?.cwd ?? gone?.cwd,
    sourceCwd: agent?.sourceCwd ?? loadout?.sourceCwd,
    branch: agent?.branch,
    model,
    merged: agent?.merged,
    checkoutRemoved: gone?.checkoutRemoved,
    startTime: agent?.startTime,
  });
}

// ── Changes after a review: git, off the render path ──

/** How the timeline runs git; a test swaps `run`. `version` counts finished reads; `changed` repaints the dashboard. */
export const timelineGit = {
  run: (cwd: string, args: string[]) => new Promise<string>((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 5000, maxBuffer: 1 << 20 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  }),
  version: 0,
  changed: () => {},
};
const FIXES_LINES = 30;
const fixesCache = new Map<string, string[]>();

/**
 * `git log --oneline from..to` and `git diff --stat from to` in `cwd`, read once per range in the background and cached;
 * a placeholder until then, `(checkout removed)` without the checkout.
 */
export function fixesLines(cwd: string | undefined, from: string, to: string): string[] {
  const key = `${cwd}\0${from}\0${to}`;
  const cached = fixesCache.get(key);
  if (cached) return cached;
  if (!cwd || !existsSync(cwd)) {
    fixesCache.set(key, ["(checkout removed)"]);
    return fixesCache.get(key)!;
  }
  fixesCache.set(key, ["(reading git log…)"]);
  void Promise.all([timelineGit.run(cwd, ["log", "--oneline", "--no-decorate", `${from}..${to}`]), timelineGit.run(cwd, ["diff", "--stat", from, to])])
    .then(([log, stat]) => {
      const lines = [...log.split("\n"), ...stat.split("\n")].map((line) => line.trimEnd()).filter(Boolean);
      return lines.length > FIXES_LINES ? [...lines.slice(0, FIXES_LINES), `… ${lines.length - FIXES_LINES} more lines`] : lines.length ? lines : ["(no commits in the range)"];
    }, () => [`(range ${short(from)}..${short(to)} not found in the checkout)`])
    .then((lines) => {
      fixesCache.set(key, lines);
      timelineGit.version++;
      timelineGit.changed();
    });
  return fixesCache.get(key)!;
}

// ── Rendering ──

const DIM = PALETTE.ready.ansi;
const BOLD = "\x1b[1m";
const AMBER = PALETTE.question.ansi;
const dim = (text: string) => `${DIM}${text}${RESET}`;
/** A line of child or lead text, safe for the overlay: control sequences gone, tabs as spaces, indentation kept. */
const clean = (line: string) => stripVTControlCharacters(line).replace(/\t/g, "  ").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trimEnd();

/** `08:12`, or `12-09 08:12` on another day than `now`. */
export function clock(at: number | undefined, now = Date.now()): string {
  if (at === undefined) return "";
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${two(date.getHours())}:${two(date.getMinutes())}`;
  return date.toDateString() === new Date(now).toDateString() ? time : `${two(date.getMonth() + 1)}-${two(date.getDate())} ${time}`;
}

/** The header's fields after the child's own line: cwd, branch@sha, worktree, model, opened/closed and runtime. */
export function headerFields(header: TimelineHeader, now = Date.now()): Array<[string, string]> {
  const runtime = header.ran || header.since !== undefined ? (header.ran ?? 0) + (header.since !== undefined ? Math.max(0, now - header.since) : 0) : undefined;
  const when = [header.opened ? `opened ${clock(header.opened, now)}` : "", header.closed ? `closed ${clock(header.closed, now)}` : "", runtime ? `ran ${formatElapsedDuration(runtime)}` : ""].filter(Boolean).join(" · ");
  return [
    ...(header.branch || header.commit ? [["branch", `${header.branch ?? ""}${header.commit ? `@${short(header.commit)}` : ""}`] as [string, string]] : []),
    ...(header.worktree ? [["worktree", header.worktree] as [string, string]] : []),
    ["model", header.model ?? dim("profile default")],
    ...(when ? [["time", when] as [string, string]] : []),
  ];
}

/** A Goal heading on its own (`## Goal`, `Goal:`): not the goal's first line. */
const GOAL_HEADING = /^(#{1,6}\s*)?\**goal\**\s*:?\**$/i;
const REPORT_LABEL = /^[ \t>*_+-]*(status|changes|contract changes|verification|invariants|branch\s*\/\s*commit|open questions)[*_]*[ \t]*:/i;

/**
 * The timeline as lines `width` wide, oldest order first, everything expanded; `anchors`: the first line of each order
 * (`wo-N`), review (`rv-N`), question (`q-N`) and an order's latest report (`report:wo-N`), for jumping there. `fixes`
 * reads a range's commits (fixesLines). DX-3 `seen`: a `── new ──` rule before the first entry after it, when an entry
 * before it was seen. DX-11 `entries`: each order's and event's first line and its full text, for `y`.
 */
export function timelineLines(timeline: Timeline, width: number, fixes: (cwd: string | undefined, from: string, to: string) => string[] = fixesLines, now = Date.now(), seen?: number): { lines: string[]; anchors: Map<string, number>; entries: TimelineEntry[] } {
  const lines: string[] = [];
  const anchors = new Map<string, number>();
  const entries: TimelineEntry[] = [];
  const entry = (text: string) => entries.push({ line: lines.length, text });
  const w = Math.max(8, width);
  let ruled = seen === undefined;
  let seenAny = false;
  /** Before an entry at `at`: the rule, if it is the first unseen one after a seen one. */
  const rule = (at: number | undefined) => {
    if (ruled || at === undefined) return;
    if (at <= seen!) return void (seenAny = true);
    ruled = true;
    if (seenAny) lines.push(`${AMBER}${BOLD}── new ${"─".repeat(Math.max(2, w - 7))}${RESET}`);
  };
  /** `text` wrapped under `indent` spaces, each row painted with `colour` (child text is cleaned first). */
  const block = (text: string, indent: number, colour?: (line: string) => string | undefined) => {
    for (const source of text.split(/\r?\n/)) {
      const line = clean(source);
      const ansi = colour?.(line);
      const rows = line ? wrapTextWithAnsi(line, Math.max(4, w - indent)) : [""];
      lines.push(...rows.map((row) => (row ? `${" ".repeat(indent)}${ansi ? `${ansi}${row}${RESET}` : row}` : "")));
    }
  };
  /** A first line (marker, time, summary), continued under the summary. */
  const head = (text: string, indent = 2) => lines.push(...wrapTextWithAnsi(text, Math.max(4, w - indent)).map((row, i) => `${" ".repeat(i ? indent + 2 : indent)}${row}`));

  if (!timeline.orders.length) return { lines: [dim("No orders yet.")], anchors, entries };
  for (const order of timeline.orders) {
    const full = order.text ?? "";
    const acceptance = workOrderSection(full, "acceptance", 4000) || order.record?.acceptance || "";
    // An order without a Goal section is all goal.
    const goal = workOrderSection(full, "goal", 4000) || (acceptance ? "" : full) || order.record?.goal || "";
    const first = [goal, order.record?.text ?? ""].flatMap((text) => text.split("\n")).map(oneLine).find((line) => line && !GOAL_HEADING.test(line));
    rule(order.at);
    if (lines.length) lines.push("");
    if (order.id) anchors.set(order.id, lines.length);
    entry(full || order.record?.text || "");
    const title = order.id ? `${humanIds(order.id)}${first ? ` · ${first}` : ""}` : "before any order";
    const clipped = visibleWidth(`━━ ${title}`) > w;
    lines.push(`${ACCENT}${BOLD}${truncateToWidth(`━━ ${title}`, w, "…")}${RESET}`);
    const meta = [order.from ? `sent by ${order.from}` : "", clock(order.at, now), order.record?.state ?? ""].filter(Boolean).join(" · ");
    if (meta) lines.push(dim(`   ${meta}`));
    if (order.id) {
      const goalRest = goal.split("\n").map(clean).filter(Boolean);
      // The whole Goal under the title, unless the title shows all of it.
      if (goalRest.length > 1 || (goalRest[0] && (clipped || oneLine(goalRest[0]) !== first))) {
        lines.push(dim("   Goal"));
        block(goal, 5);
      }
      if (acceptance) {
        lines.push(dim("   Acceptance"));
        block(acceptance, 5);
      }
      if (!goal && !acceptance) lines.push(dim("   Goal (not recorded)"));
    }
    for (const event of order.events) renderEvent(event);
  }
  return { lines, anchors, entries };

  function renderEvent(event: TimelineEvent) {
    const time = event.at !== undefined ? `${clock(event.at, now)} ` : "";
    rule(event.at);
    switch (event.kind) {
      case "report": {
        const badge = REPORT_BADGES[event.status] ?? REPORT_BADGES.unknown;
        const ref = event.fields?.branch || event.fields?.commit ? ` · ${event.fields.branch ?? ""}${event.fields.commit ? `@${short(event.fields.commit)}` : ""}` : "";
        const flags = [event.followUp ? `${AMBER}follow-up typed in its pane${RESET}` : "", event.late ? "late, ignored" : "", event.aborted ? "aborted" : ""].filter(Boolean).join(" · ");
        lines.push("");
        // Each report by its handoff envelope (the feed's Enter); `report:wo-N` is the order's latest.
        if (event.envelope) anchors.set(`report:${event.envelope}`, lines.length);
        if (event.re) anchors.set(`report:${event.re}`, lines.length);
        entry(event.text);
        head(`${paint(badge.phase, `${badge.glyph} ${time}report ${event.chip}`)}${ref}${flags ? ` · ${flags}` : ""}`);
        if (event.fixes) {
          head(`${REVIEW_PALETTE.ok.ansi}↻ fixes ${event.fixes.review}${RESET} ${dim(`· ${short(event.fixes.from)}..${short(event.fixes.to)}`)}`, 4);
          block(fixes(timeline.cwd, event.fixes.from, event.fixes.to).join("\n"), 6, () => DIM);
        }
        if (!event.text.trim()) return void lines.push(dim("    report text (not recorded)"));
        let section = "";
        block(event.text, 4, (line) => {
          const label = line.match(REPORT_LABEL)?.[1]?.toLowerCase().replace(/\s+/g, " ");
          if (label) section = label;
          if (section === "contract changes" && event.fields?.contractChanges) return PALETTE.reported.ansi;
          if (section === "open questions" && event.fields?.openQuestions) return AMBER;
        });
        return;
      }
      case "review": {
        const record = event.record;
        const state = record ? recordState(record) : undefined;
        const chip = state ? paintReview(state.phase, `${REVIEW_PALETTE[state.phase].glyph} ${state.text}`) : "";
        const counts = record?.state === "done" ? `P0 ${record.p0 ?? 0} · P1 ${record.p1 ?? 0}` : "";
        // Cached lines: a running review shows its start, not an age that would go stale.
        const took = record?.at !== undefined ? (record.doneAt !== undefined ? formatElapsedDuration(record.doneAt - record.at) : record.state === "running" || record.state === "starting" ? `running since ${clock(record.at, now)}` : "") : "";
        const meta = [counts, record?.reviewer ?? "", record ? modelText(record.model) : "", took].filter(Boolean).join(" · ");
        lines.push("");
        anchors.set(event.id, lines.length);
        entry(event.text ?? "");
        head(`${BOLD}◆ ${time}${event.id}${record ? ` round ${record.round}` : ""}${RESET} ${chip}${meta ? ` ${dim(`· ${meta}`)}` : ""}`);
        if (record?.note) head(dim(`focus: ${record.note}`), 4);
        if (record?.error) head(`${REVIEW_PALETTE.failed.ansi}${record.error}${RESET}`, 4);
        // A verdict after the review's start may be new on its own (rv-18).
        rule(event.doneAt);
        if (event.text) block(event.text, 4, (line) => (/\bP[01]\b/.test(line) ? REVIEW_PALETTE.block.ansi : undefined));
        else if (record?.state === "done" || !record) lines.push(dim("    verdict (not recorded)"));
        return;
      }
      case "gate":
        entry(event.text);
        return head(`${REVIEW_PALETTE.lead.ansi}◇ ${time}gate${RESET} ${dim("·")} ${oneLine(event.text)}`);
      case "question": {
        const to = event.audience === "user" ? `${BOLD}for YOU${RESET}${AMBER}` : "for the lead";
        lines.push("");
        anchors.set(event.id, lines.length);
        entry([event.text ?? "", ...event.answers.map((answer) => `${answer.who} answered:\n${answer.text}`)].join("\n\n"));
        head(`${AMBER}? ${time}${humanIds(event.id)} ${to}${RESET}`);
        block(event.text ?? "(not recorded)", 4);
        for (const answer of event.answers) {
          rule(answer.at);
          head(`${PALETTE.done.ansi}↳ ${clock(answer.at, now)}${answer.at !== undefined ? " " : ""}${answer.who} answered${RESET}`, 4);
          block(answer.text, 6);
        }
        if (!event.answers.length) head(dim(event.settled ? "↳ settled before it reached the lead" : "↳ not answered yet"), 4);
        return;
      }
      case "info":
        entry(event.text);
        head(`${dim(`◌ ${time}`)}${event.who === "lead" ? "parked by lead" : "info from you"}:`);
        return block(event.text, 4, () => DIM);
      case "cancel":
        return head(dim(`⊘ ${time}${event.re ? humanIds(event.re) : "order"} cancelled by ${event.who === "lead" ? "the lead" : "you"}`));
      case "close":
        lines.push("");
        entry(event.text);
        head(`${dim(`○ ${time}`)}${BOLD}closed${RESET}`);
        return block(event.text, 4, () => DIM);
    }
  }
}
