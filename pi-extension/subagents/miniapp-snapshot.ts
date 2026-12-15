import { createHash } from "node:crypto";
import { basename } from "node:path";
import { ACTIVITY_LINE_MAX, type ChildActivity, FEED_MAX, RECENT_MAX, RECENT_TEXT_MAX, REMOTE_EXCERPT_MAX, REMOTE_MAX, REMOTE_MESSAGE_MAX, SETTLED_MAX, SNAPSHOT_MAX_BYTES, type ChildState, type ConversationItem, type NeedsYou, type PiInfo, type RemoteEntry, type Snapshot, type SnapshotChild } from "../../miniapp/shared/snapshot.ts";
import { parseReportFields } from "./child-report.ts";
import type { LaunchOptions } from "../../miniapp/shared/launch.ts";
import type { NotifySettings } from "../../miniapp/shared/notify.ts";
import type { SnapshotCost } from "../../miniapp/shared/cost.ts";
import type { FlockEvent } from "./events.ts";
import type { Goal } from "./goal.ts";
import { childRows, sortWidgetRows, worktreeMerged } from "./panel.ts";
import { childReviews } from "./review.ts";
import { redactSnapshot, redactText, redactThenCut, REDACTED, stripTerminal } from "../telegram/snapshot-redact.ts";
import type { RunningSubagent } from "./state.ts";
import type { SubagentActivityState } from "./activity.ts";

/**
 * TG-7: the Mini App's Snapshot v1 of the lead's flock, from what the panel and the Feed show (docs/miniapp.md). Every
 * text is plain (no ANSI), one line, redacted (snapshot-redact.ts: credentials, local paths, and the secrets passed in),
 * then cut; the whole snapshot is redacted again on the way out. No env, no file contents, no report bodies beyond the
 * Feed's own line.
 */

/** Labels tick at this step: a working child's `bash 15s` changes a snapshot at most this often (elapsed ticks in the app). */
export const SNAPSHOT_CLOCK_MS = 15_000;
const TEXT_MAX = 300;
/** What waits on you, at most: the app lists them all at the top. */
const NEEDS_MAX = 20;

/**
 * One plain line, at most `max` characters, without credentials or local paths (snapshot-redact.ts). Redacted before
 * it is cut, so a cut never leaves a credential's first half behind.
 */
export function scrub(text: string, secrets: readonly string[] = [], max = TEXT_MAX): string {
  // rv-47: cut before it came here (a Feed line, a label): its last partial word goes, so no part of a secret is left.
  const whole = /…\s*$/.test(text) ? text.replace(/\S*…\s*$/, "…") : text;
  // rv-56: whole terminal sequences go, their payloads with them (a title, an OSC 52 clipboard), not just their bytes.
  let line = stripTerminal(whole.replace(/\r/g, "\n")).replace(/\s+/g, " ").trim();
  for (const secret of secrets) if (secret.length >= 8) line = line.split(secret).join(REDACTED);
  line = redactText(line);
  return line.length <= max ? line : `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** MA-1: as `scrub`, but its lines kept (a message's Markdown): control characters other than newlines and tabs go. */
export function scrubBlock(text: string, secrets: readonly (string | undefined)[] = [], max = TEXT_MAX): string {
  return redactThenCut(stripTerminal(text.replace(/\r\n?/g, "\n")).trim(), secrets, max);
}

export type SnapshotInput = {
  sessionId: string;
  /** The topic's title. */
  title: string;
  /** The lead's cwd: only its basename goes. */
  cwd: string;
  now: number;
  panel: { flockOn: boolean; autoSpawn: boolean; autoClose?: boolean; reviewMode?: string; telegram?: string; goal?: Goal; rounds?: string; emoji?: boolean };
  agents: RunningSubagent[];
  phases: Map<string, string>;
  events: readonly FlockEvent[];
  unread: number;
  /** MA-13: the TUI's children with unread events (DX-3); rv-58: by their newest event's time. */
  unreadAt?: Readonly<Record<string, number>>;
  /** Launch approvals, review decisions and the lead's own question waiting in the TUI, by their outbox ref. */
  waiting: Iterable<{ ref?: string; kind: "approval" | "gate" | "lead"; text: string; since?: number; options?: string[]; child?: string; commit?: string }>;
  /** M2: the lead is in a turn (the app's message steers it) or idle (it starts one). */
  busy?: boolean;
  /** MA-3: how recent items settled, by ref (`✓ answered in TUI: v2`), oldest first: the last SETTLED_MAX go. */
  settled?: ReadonlyArray<readonly [string, string]>;
  /** MA-1: the conversation (miniapp-conversation.ts), oldest first: its last RECENT_MAX go as `lead.recent`. */
  conversation?: readonly ConversationItem[];
  /** M2: the app may act (the session has Telegram input): needs-you items get their action descriptors. */
  actions?: boolean;
  /** rv-44: reports the review gate holds (not delivered yet), by child and sha, and when held: a pending review's report. */
  held?: ReadonlyArray<{ child: string; sha: string; at: number }>;
  /** Known secrets (the bot token, the relay secret) to cut out wherever they show up. */
  secrets?: readonly string[];
  /** MA-7: pi-flock's version and proto; the lead's model and context use when known. */
  pi?: PiInfo;
  /** MA-8: what the app may ask the lead to launch (miniapp-launch.ts launchBlock: no paths). */
  launch?: LaunchOptions;
  /** MA-11: Peek may be asked for (flock on and `flock.telegram.miniApp.peek` not off). */
  peek?: boolean;
  /** MA-12: what rings on Telegram for this session (shared/notify.ts). */
  notify?: NotifySettings;
  /** MA-14: the session's cost (cost.ts buildCost). */
  cost?: SnapshotCost;
  /** MA-16: the flock's worktrees (miniapp-worktrees.ts: basenames, keys). */
  worktrees?: import("../../miniapp/shared/snapshot.ts").WorktreeRow[];
  /** MA-16 rv-62: the app's last prunes' receipts. */
  prunes?: import("../../miniapp/shared/snapshot.ts").PruneReceipt[];
};

/**
 * rv-55: a goal's revision: its objective, its checks' text and its status (not which are accepted: two accepts in a row
 * stay on one revision). A goal action from the app names the revision it was seen at; another is refused.
 */
export const goalRev = (goal: Pick<Goal, "objective" | "criteria" | "status">) => createHash("sha256").update(JSON.stringify([goal.objective, goal.criteria, goal.status])).digest("hex").slice(0, 12);
/**
 * MA-11: a child's activity for the app: the tool it runs and since when; else (its turn active) a line of what it
 * writes, plain, redacted with the door's secrets and cut to ACTIVITY_LINE_MAX; else since when it waits. Only what
 * changes the line pushes (and pushes stay throttled to one per 2 s).
 */
export function snapshotActivity(activity: SubagentActivityState | undefined, secrets: readonly string[] = []): ChildActivity | undefined {
  if (!activity) return undefined;
  if (activity.toolActive && activity.toolName) return { tool: scrub(activity.toolName, secrets, 40), ...(activity.toolStartedAt ? { since: activity.toolStartedAt } : {}) };
  if (activity.phase === "active") {
    const line = activityTail(activity.lastTextTail ?? activity.lastText, secrets);
    return { ...(line ? { line } : {}), ...(activity.activeSince ? { since: activity.activeSince } : {}) };
  }
  return activity.waitingSince ? { since: activity.waitingSince } : undefined;
}
/**
 * rv-56: what a child writes, as the app may show it: redacted whole (the door's secrets by value, then the patterns)
 * BEFORE it is cut to its last ACTIVITY_LINE_MAX. A tail cut upstream (`…` first) loses its leading partial word first:
 * a secret split by that cut leaves no part behind.
 */
export function activityTail(raw: string | undefined, secrets: readonly string[] = []): string {
  if (!raw) return "";
  const whole = raw.startsWith("…") ? raw.slice(1).replace(/^\S*\s*/, "") : raw;
  const line = scrub(whole, secrets, Infinity);
  if (!line) return "";
  return line.length <= ACTIVITY_LINE_MAX ? (raw.startsWith("…") ? `…${line}` : line) : `…${line.slice(-(ACTIVITY_LINE_MAX - 1))}`;
}
/** rv-55: a check's text as the app shows it (its first 80): what an accept or reject names. */
export const checkSeen = (criterion: string) => scrub(criterion).slice(0, 80);

/** The Snapshot, built at `now` cut to SNAPSHOT_CLOCK_MS (its `updatedAt`), at most SNAPSHOT_MAX_BYTES. */
/** MA-14: the cost card's children at most (by this week's cost). */
export const COST_CHILDREN_MAX = 40;
export function buildSnapshot(input: SnapshotInput): Snapshot {
  const now = Math.floor(input.now / SNAPSHOT_CLOCK_MS) * SNAPSHOT_CLOCK_MS;
  const text = (value: string, max?: number) => scrub(value, input.secrets, max);
  const rows = sortWidgetRows(childRows(input.agents, input.phases, now), false);
  const children: SnapshotChild[] = rows.map(({ agent, state, label, orders, reviewing }) => {
    // rv-40: redacted before it is parsed: a field cut out of its line (`user:pass@host` → branch `pass`) has lost its context.
    const report: { branch?: string; commit?: string } = agent.lastReport ? parseReportFields(redactText(agent.lastReport.text)) : {};
    const branch = report.branch ?? agent.branch;
    const order = orders.accepted.at(-1);
    return {
      name: text(agent.name, 80),
      profile: text(agent.agent ?? "repo", 40),
      state: state as ChildState,
      label: text(label),
      elapsedSec: Math.max(0, Math.floor((now - agent.startTime) / 1000)),
      ...(order ? { order: text(order, 40) } : {}),
      ...(branch ? { branch: text(branch, 120) } : {}),
      ...(report.commit ? { commit: text(report.commit, 40) } : {}),
      questions: [...(agent.questions ?? [])].map(([id, question]) => ({ id: text(id, 40), text: text(question.question ?? id), toUser: question.audience === "user" })),
      reviews: childReviews(agent.registryDir, agent.name).map((record) => ({
        id: text(record.id, 40), verdict: record.state === "done" ? record.verdict ?? "unknown" : record.state, p0: record.p0 ?? 0, p1: record.p1 ?? 0, model: text(record.model ?? "", 80),
      })),
      // M2: orders go to running children; a gate reviewer takes none.
      canOrder: !reviewing,
      // M3: its latest report, to fetch.
      ...(reportAt(agent.name) ? { reportAt: reportAt(agent.name) } : {}),
      // rv-49: its worktree's merge, whatever its state (the app's close warns on it).
      ...(worktreeMerged(agent) !== undefined ? { merged: worktreeMerged(agent) } : {}),
      // MA-11: what it does now (its activity file, as the panel reads it).
      ...((activity) => (activity ? { activity } : {}))(snapshotActivity(agent.activity, input.secrets)),
      ...(input.unreadAt && Object.hasOwn(input.unreadAt, agent.name) ? { unread: true as const, unreadAt: input.unreadAt[agent.name] } : {}),
    };
  });
  const choices = (options: readonly string[] | undefined) => (options?.length ? { choices: options.map((option) => text(option, 120)) } : {});
  // M2: what settles each item from the app (its outbox ref; TG-4's refs), only where the app may act.
  const act = (ref: string | undefined, kind: "answer" | "approve" | "gate", options?: readonly string[]) =>
    input.actions && ref ? { action: { ref, kind, ...choices(kind === "answer" ? options : undefined), allowText: kind === "answer" } } : {};
  const askedAt = (child: string, id: string) => input.events.findLast((event) => event.kind === "question" && event.child === child && event.re === id)?.ts;
  /** M3: a child's latest report (with `commit`: the one of that commit), by its event's time. */
  function reportAt(child: string, commit?: string): number | undefined {
    return input.events.findLast((event) => event.kind === "report" && event.child === child && (!commit || event.commit === commit))?.ts;
  }
  const needsYou: NeedsYou[] = [
    ...rows.flatMap(({ agent }) => [...(agent.questions ?? [])].filter(([, question]) => question.audience === "user").map(([id, question]) => {
      const since = askedAt(agent.name, id);
      return { kind: "question" as const, child: text(agent.name, 80), text: text(question.question ?? id), ...act(`${agent.name}/${id}`, "answer", question.options), ...(since ? { since } : {}) };
    })),
    // Its own launch approval waits in its pane: the app can't settle that one.
    ...children.filter((child) => child.state === "approval").map((child) => ({ kind: "approval" as const, child: child.name, text: `${child.name} waits for a launch approval in its pane` })),
    ...[...input.waiting].map(({ ref, kind, text: what, since, options, child, commit }) => {
      // M3: a review decision links its commit's diff and its report.
      const report = kind === "gate" && child ? reportAt(child, commit) ?? input.held?.find((item) => item.child === child && (!commit || item.sha === commit))?.at : undefined;
      return {
        kind: kind === "gate" ? "review" as const : kind, text: text(what.split("\n")[0]),
        ...act(ref, kind === "approval" ? "approve" : kind === "gate" ? "gate" : "answer", options), ...(since ? { since } : {}),
        ...(kind === "gate" && child ? { child: text(child, 80) } : {}), ...(kind === "gate" && commit ? { commit } : {}), ...(report ? { reportAt: report } : {}),
      };
    }),
  ].slice(0, NEEDS_MAX);
  const goal = input.panel.goal;
  // MA-6: the last REMOTE_MAX remote actions, every text redacted again with the door's secrets.
  const remote: RemoteEntry[] = input.events.flatMap((event) => (event.kind === "remote" && event.remote ? [event.remote] : [])).slice(-REMOTE_MAX).map((entry) => ({
    ...entry, action: text(entry.action, 40),
    ...(entry.target ? { target: text(entry.target, 80) } : {}), ...(entry.ref ? { ref: text(entry.ref, 120) } : {}),
    ...(entry.message ? { message: text(entry.message, REMOTE_MESSAGE_MAX) } : {}), ...(entry.excerpt ? { excerpt: text(entry.excerpt, REMOTE_EXCERPT_MAX) } : {}),
  }));
  let snapshot: Snapshot = {
    v: 1,
    sessionId: input.sessionId,
    title: text(input.title, 128),
    cwd: text(basename(input.cwd.replace(/\/+$/, "")) || "/", 80),
    updatedAt: now,
    switches: {
      flock: input.panel.flockOn, autospawn: input.panel.autoSpawn, autoclose: !!input.panel.autoClose, review: input.panel.reviewMode ?? "off", telegram: input.panel.telegram ?? "off",
      ...(input.panel.rounds ? { rounds: input.panel.rounds } : {}), ...(input.panel.emoji !== undefined ? { emoji: input.panel.emoji } : {}),
    },
    ...(goal ? { goal: { objective: text(goal.objective, 500), status: goal.status, checks: goal.criteria.map((criterion, i) => ({ text: text(criterion), accepted: !!goal.accepted?.[i] })), ...(goal.ticket ? { ticket: text(goal.ticket, 40) } : {}), rev: goalRev(goal) } } : {}),
    children,
    // MA-6: the audit trail goes as `remote`, not in the Feed.
    feed: input.events.filter((event) => event.kind !== "remote").slice(-FEED_MAX).map((event) => ({ at: event.ts, ...(event.child ? { child: text(event.child, 80) } : {}), kind: event.kind, text: text(event.text) })),
    unread: input.unread,
    needsYou,
    ...(remote.length ? { remote } : {}),
    // MA-8: only where the app may act; redacted with the rest below (labels are `…/<basename>`, keys hashes).
    ...(input.actions && input.launch ? { launch: input.launch } : {}),
    // MA-11: Peek may be asked for (flock on, actions on, not switched off).
    ...(input.actions && input.peek ? { peek: true as const } : {}),
    // MA-14: names as everywhere (plain, redacted); at most COST_CHILDREN_MAX children, the costliest (the total has all).
    // MA-16: names as everywhere (plain, redacted, cut); keys and states as they are.
    ...(input.worktrees ? { worktrees: input.worktrees.slice(0, 50).map((row) => ({ ...row, repo: text(row.repo, 80), path: text(row.path, 120), branch: text(row.branch, 120), ...(row.child ? { child: text(row.child, 80) } : {}), ...(row.reason ? { reason: text(row.reason, 160) } : {}) })) } : {}),
    ...(input.prunes?.length ? { prunes: input.prunes.slice(-5).map((receipt) => ({ ...receipt, removed: receipt.removed.map((item) => ({ ...item, name: text(item.name, 120) })), skipped: receipt.skipped.map((item) => ({ ...item, name: text(item.name, 120), reason: text(item.reason, 160) })) })) } : {}),
    ...(input.cost ? { cost: { ...input.cost, children: input.cost.children.slice(0, COST_CHILDREN_MAX).map((child) => ({ ...child, name: text(child.name, 80) })) } } : {}),
    ...(input.notify ? { notify: { kinds: { ...input.notify.kinds }, quiet: input.notify.quiet ? { ...input.notify.quiet } : null } } : {}),
    // MA-7: whole percent (a context that moves by less doesn't push a new snapshot).
    ...(input.pi ? { pi: {
      version: text(input.pi.version, 40), proto: input.pi.proto,
      ...(input.pi.model ? { model: text(input.pi.model, 80) } : {}),
      ...(typeof input.pi.contextPct === "number" && Number.isFinite(input.pi.contextPct) ? { contextPct: Math.max(0, Math.min(100, Math.round(input.pi.contextPct))) } : {}),
    } } : {}),
    ...(input.settled?.length ? { settled: input.settled.slice(-SETTLED_MAX).map(([ref, how]) => ({ ref, text: text(how) })) } : {}),
    ...(input.busy !== undefined ? { lead: { busy: input.busy, ...(input.conversation?.length ? { recent: input.conversation.slice(-RECENT_MAX).map((item) => {
      // rv-45 5: a cut preview says so: the app shows the whole text from the conversation artifact.
      const whole = scrubBlock(item.text, input.secrets, Infinity);
      return whole.length > RECENT_TEXT_MAX ? { ...item, text: scrubBlock(item.text, input.secrets, RECENT_TEXT_MAX), cut: true as const } : { ...item, text: whole };
    }) } : {}) } } : {}),
  };
  // rv-40: every string again, whatever field it came from.
  snapshot = redactSnapshot(snapshot);
  // Far under the relay's limit in practice; a huge flock drops its oldest feed lines first, then its last children.
  while ((snapshot.feed.length || snapshot.children.length) && Buffer.byteLength(JSON.stringify(snapshot)) > SNAPSHOT_MAX_BYTES) {
    if (snapshot.feed.length) snapshot.feed.splice(0, Math.ceil(snapshot.feed.length / 10));
    else snapshot.children.splice(-Math.ceil(snapshot.children.length / 10));
  }
  return snapshot;
}
