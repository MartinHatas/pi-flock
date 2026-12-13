/**
 * TG-7: the Mini App's data, shared by the Pi side (pi-extension/telegram/miniapp.ts builds and pushes it), the relay
 * (miniapp/relay stores and serves it) and the web app (miniapp/web renders it). docs/miniapp.md documents it.
 *
 * Only what the dashboard shows: no secrets, no env, no file contents, no absolute paths, no ANSI.
 */

export const SNAPSHOT_VERSION = 1;
/** The Feed's last events in a snapshot. */
export const FEED_MAX = 50;
/** A PUT body's limit. */
export const SNAPSHOT_MAX_BYTES = 256 * 1024;
/** A session id in a path: Pi's session ids (UUIDs) and its `pid-<n>` fallback. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A child's state, the panel's widget state (panel.ts WIDGET_PHASE keys). */
export type ChildState =
  | "starting" | "active" | "working" | "waiting" | "idle" | "stalled" | "asking" | "approval" | "reported"
  | "leadReading" | "nextQueued" | "parked" | "reportedLocal" | "ready" | "unmerged" | "interrupted" | "failed";
/** Colour family of a state: the panel's phases (palette.ts PALETTE). */
export type Tone = "working" | "question" | "approval" | "reported" | "done" | "ready" | "interrupted" | "failed";

/** Flock's emoji set per state (panel glyphs with emoji on; working is the duck the header counts with). */
export const CHILD_STATES: Record<ChildState, { emoji: string; tone: Tone }> = {
  starting: { emoji: "🥚", tone: "ready" },
  active: { emoji: "🦆", tone: "working" },
  working: { emoji: "🦆", tone: "working" },
  waiting: { emoji: "💤", tone: "ready" },
  idle: { emoji: "💤", tone: "ready" },
  stalled: { emoji: "🧊", tone: "failed" },
  asking: { emoji: "❓", tone: "question" },
  approval: { emoji: "🛂", tone: "approval" },
  reported: { emoji: "⏳", tone: "reported" },
  leadReading: { emoji: "📖", tone: "reported" },
  nextQueued: { emoji: "📮", tone: "reported" },
  parked: { emoji: "🛌", tone: "ready" },
  reportedLocal: { emoji: "📨", tone: "reported" },
  ready: { emoji: "🏁", tone: "done" },
  unmerged: { emoji: "🏁", tone: "done" },
  interrupted: { emoji: "🛑", tone: "interrupted" },
  failed: { emoji: "🍳", tone: "failed" },
};

export type Switches = { flock: boolean; autospawn: boolean; autoclose: boolean; review: string; telegram: string };
export type GoalSnapshot = { objective: string; status: "active" | "paused" | "complete"; checks: Array<{ text: string; accepted: boolean }> };
export type ChildQuestion = { id: string; text: string; toUser: boolean };
/** `verdict`: `OK`, `OK with notes`, `BLOCK`, `unknown` once done; else the review's state (`starting`, `running`, `failed`, `lost`). */
export type ChildReview = { id: string; verdict: string; p0: number; p1: number; model: string };
/** `elapsedSec`: at the snapshot's `updatedAt`; the app adds the time since. `order`: the running order's id (`wo-3`). */
export type SnapshotChild = {
  name: string; profile: string; state: ChildState; label: string; elapsedSec: number;
  order?: string; branch?: string; commit?: string; questions: ChildQuestion[]; reviews: ChildReview[];
};
export type FeedItem = { at: number; child?: string; kind: string; text: string };
/** What waits on the user: a child's question to you, a launch approval, a review decision, the lead's own question. */
export type NeedsYou = { kind: "question" | "approval" | "review" | "lead"; child?: string; text: string };

export type Snapshot = {
  v: 1;
  sessionId: string;
  /** The Telegram topic's title: `<ticket> · <cwd basename>`. */
  title: string;
  /** The lead's cwd basename. */
  cwd: string;
  /** When Pi built it (ms since the epoch). */
  updatedAt: number;
  switches: Switches;
  goal?: GoalSnapshot;
  children: SnapshotChild[];
  /** The last FEED_MAX events, oldest first. */
  feed: FeedItem[];
  /** Children with events newer than the user last looked at them. */
  unread: number;
  needsYou: NeedsYou[];
};

export type Counts = { children: number; working: number; asking: number; reported: number; done: number; failed: number };
/** One row of `GET /api/v1/app/sessions`. `online`: pushed within 90 s. `needsYou`: how many things wait on you. */
export type SessionSummary = { sessionId: string; title: string; updatedAt: number; online: boolean; needsYou: number; counts: Counts };
/** One Server-Sent Event of `GET /api/v1/app/events`: a snapshot changed (`online: false`: it went offline; `removed`: gone). */
export type SessionEvent = { sessionId: string; updatedAt: number; online?: boolean; removed?: boolean };

/** Children per tone family, for the session cards. */
export function snapshotCounts(snapshot: Pick<Snapshot, "children">): Counts {
  const counts: Counts = { children: snapshot.children.length, working: 0, asking: 0, reported: 0, done: 0, failed: 0 };
  for (const child of snapshot.children) {
    const tone = CHILD_STATES[child.state]?.tone;
    if (tone === "working") counts.working++;
    else if (tone === "question" || tone === "approval") counts.asking++;
    else if (tone === "reported") counts.reported++;
    else if (tone === "done") counts.done++;
    else if (tone === "failed" || tone === "interrupted") counts.failed++;
  }
  return counts;
}

/** What Pi compares before a push: the snapshot without its clock (elapsed as each child's start). */
export function snapshotKey(snapshot: Snapshot): string {
  const at = snapshot.updatedAt / 1000;
  return JSON.stringify({ ...snapshot, updatedAt: 0, children: snapshot.children.map((child) => ({ ...child, elapsedSec: at - child.elapsedSec })) });
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown) => typeof value === "string";
const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value);

/** Why `value` is no Snapshot v1 of `sessionId` (the shape the app relies on), or undefined. */
export function snapshotProblem(value: unknown, sessionId: string): string | undefined {
  if (!isObject(value)) return "not an object";
  if (value.v !== SNAPSHOT_VERSION) return "v must be 1";
  if (value.sessionId !== sessionId) return "sessionId must match the path";
  if (!isString(value.title) || !isString(value.cwd) || !isNumber(value.updatedAt) || !isNumber(value.unread)) return "title, cwd, updatedAt and unread are required";
  if (!isObject(value.switches)) return "switches must be an object";
  if (value.goal !== undefined && !(isObject(value.goal) && isString(value.goal.objective) && Array.isArray(value.goal.checks))) return "goal is malformed";
  if (!Array.isArray(value.children) || !value.children.every((child) => isObject(child) && isString(child.name) && isString(child.state) && isNumber(child.elapsedSec) && Array.isArray(child.questions) && Array.isArray(child.reviews))) return "children are malformed";
  if (!Array.isArray(value.feed) || value.feed.length > FEED_MAX || !value.feed.every((item) => isObject(item) && isNumber(item.at) && isString(item.text))) return `feed must be at most ${FEED_MAX} events`;
  if (!Array.isArray(value.needsYou) || !value.needsYou.every((item) => isObject(item) && isString(item.kind) && isString(item.text))) return "needsYou is malformed";
  return undefined;
}
