import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { FEED_MAX, SNAPSHOT_MAX_BYTES, type ChildState, type NeedsYou, type Snapshot, type SnapshotChild } from "../../miniapp/shared/snapshot.ts";
import { parseReportFields } from "./child-report.ts";
import type { FlockEvent } from "./events.ts";
import type { Goal } from "./goal.ts";
import { childRows, sortWidgetRows } from "./panel.ts";
import { childReviews } from "./review.ts";
import type { RunningSubagent } from "./state.ts";

/**
 * TG-7: the Mini App's Snapshot v1 of the lead's flock, from what the panel and the Feed show (docs/miniapp.md). Every
 * text is plain (no ANSI), one line, cut, and scrubbed: absolute paths keep only their last segment, and anything shaped
 * like a secret (the bot token, a bearer, a 64-hex secret, `key=value` credentials) and the secrets passed in are
 * replaced. No env, no file contents, no report bodies beyond the Feed's own line.
 */

/** Labels tick at this step: a working child's `bash 15s` changes a snapshot at most this often (elapsed ticks in the app). */
export const SNAPSHOT_CLOCK_MS = 15_000;
const TEXT_MAX = 300;
/** What waits on you, at most: the app lists them all at the top. */
const NEEDS_MAX = 20;

/** `/a/b/c` or `~/b/c` (two segments or more, so `/fl` and `1/2` stay), not inside a URL or a word. */
const ABSOLUTE_PATH = /(?<![\w.~:/-])(?:~|\/[^\s/'"`<>()[\]{}]+)(?:\/[^\s/'"`<>()[\]{}]*)+/g;
const SECRET_SHAPES: Array<[RegExp, string]> = [
  [/\bbot\d+(?::|%3A)[\w-]+/gi, "bot<token>"],
  [/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, "<token>"],
  [/\bBearer\s+\S+/gi, "Bearer <secret>"],
  [/\b[0-9a-f]{64,}\b/gi, "<secret>"],
  [/\b((?:api[_-]?key|token|secret|password|passwd)\s*[:=]\s*)\S+/gi, "$1<secret>"],
];

/** One plain line, at most `max` characters, without absolute paths or secrets. */
export function scrub(text: string, secrets: readonly string[] = [], max = TEXT_MAX): string {
  let line = stripVTControlCharacters(text).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  for (const secret of secrets) if (secret.length >= 8) line = line.split(secret).join("<secret>");
  for (const [shape, replacement] of SECRET_SHAPES) line = line.replace(shape, replacement);
  line = line.replace(ABSOLUTE_PATH, (path) => `…/${path.split("/").filter(Boolean).at(-1) ?? ""}`);
  return line.length <= max ? line : `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

export type SnapshotInput = {
  sessionId: string;
  /** The topic's title. */
  title: string;
  /** The lead's cwd: only its basename goes. */
  cwd: string;
  now: number;
  panel: { flockOn: boolean; autoSpawn: boolean; autoClose?: boolean; reviewMode?: string; telegram?: string; goal?: Goal };
  agents: RunningSubagent[];
  phases: Map<string, string>;
  events: readonly FlockEvent[];
  unread: number;
  /** Launch approvals, review decisions and the lead's own question waiting in the TUI. */
  waiting: Iterable<{ kind: "approval" | "gate" | "lead"; text: string }>;
  /** Known secrets (the bot token, the relay secret) to cut out wherever they show up. */
  secrets?: readonly string[];
};

/** The Snapshot, built at `now` cut to SNAPSHOT_CLOCK_MS (its `updatedAt`), at most SNAPSHOT_MAX_BYTES. */
export function buildSnapshot(input: SnapshotInput): Snapshot {
  const now = Math.floor(input.now / SNAPSHOT_CLOCK_MS) * SNAPSHOT_CLOCK_MS;
  const text = (value: string, max?: number) => scrub(value, input.secrets, max);
  const rows = sortWidgetRows(childRows(input.agents, input.phases, now), false);
  const children: SnapshotChild[] = rows.map(({ agent, state, label, orders }) => {
    const report: { branch?: string; commit?: string } = agent.lastReport ? parseReportFields(agent.lastReport.text) : {};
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
    };
  });
  const needsYou: NeedsYou[] = [
    ...children.flatMap((child) => child.questions.filter((question) => question.toUser).map((question) => ({ kind: "question" as const, child: child.name, text: question.text }))),
    ...children.filter((child) => child.state === "approval").map((child) => ({ kind: "approval" as const, child: child.name, text: `${child.name} waits for a launch approval in its pane` })),
    ...[...input.waiting].map(({ kind, text: what }) => ({ kind: kind === "gate" ? "review" as const : kind, text: text(what.split("\n")[0]) })),
  ].slice(0, NEEDS_MAX);
  const goal = input.panel.goal;
  const snapshot: Snapshot = {
    v: 1,
    sessionId: input.sessionId,
    title: text(input.title, 128),
    cwd: text(basename(input.cwd.replace(/\/+$/, "")) || "/", 80),
    updatedAt: now,
    switches: { flock: input.panel.flockOn, autospawn: input.panel.autoSpawn, autoclose: !!input.panel.autoClose, review: input.panel.reviewMode ?? "off", telegram: input.panel.telegram ?? "off" },
    ...(goal ? { goal: { objective: text(goal.objective, 500), status: goal.status, checks: goal.criteria.map((criterion, i) => ({ text: text(criterion), accepted: !!goal.accepted?.[i] })) } } : {}),
    children,
    feed: input.events.slice(-FEED_MAX).map((event) => ({ at: event.ts, ...(event.child ? { child: text(event.child, 80) } : {}), kind: event.kind, text: text(event.text) })),
    unread: input.unread,
    needsYou,
  };
  // Far under the relay's limit in practice; a huge flock drops its oldest feed lines first, then its last children.
  while ((snapshot.feed.length || snapshot.children.length) && Buffer.byteLength(JSON.stringify(snapshot)) > SNAPSHOT_MAX_BYTES) {
    if (snapshot.feed.length) snapshot.feed.splice(0, Math.ceil(snapshot.feed.length / 10));
    else snapshot.children.splice(-Math.ceil(snapshot.children.length / 10));
  }
  return snapshot;
}
