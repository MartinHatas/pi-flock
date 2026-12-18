import { launchProblem, type LaunchOptions, type LaunchRequest } from "./launch.ts";
import { notifyOf, notifyShapeProblem, type NotifyChange, type NotifySettings } from "./notify.ts";
import { budgetOf, budgetShapeProblem, type BudgetChange, type SnapshotCost } from "./cost.ts";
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

/** MA-9 `rounds` (`1`…, `unlimited`) and `emoji`: absent from an older Pi (unknown, never assumed). */
export type Switches = { flock: boolean; autospawn: boolean; autoclose: boolean; review: string; telegram: string; rounds?: string; emoji?: boolean };
/** MA-10 `ticket`: the goal's ticket key (`ABC-1234`), when it has one. */
/** rv-55 `rev`: the goal's revision (a hash of its objective, checks and status): a goal action names the one it was seen at. */
export type GoalSnapshot = { objective: string; status: "active" | "paused" | "complete"; checks: Array<{ text: string; accepted: boolean }>; ticket?: string; rev?: string };
export type ChildQuestion = { id: string; text: string; toUser: boolean };
/** `verdict`: `OK`, `OK with notes`, `BLOCK`, `unknown` once done; else the review's state (`starting`, `running`, `failed`, `lost`). */
export type ChildReview = { id: string; verdict: string; p0: number; p1: number; model: string };
/**
 * `elapsedSec`: at the snapshot's `updatedAt`; the app adds the time since. `order`: the running order's id (`wo-3`).
 * M2 `canOrder`: the app may send it an order (a running child, not a gate reviewer); absent in M1 snapshots.
 */
export type SnapshotChild = {
  name: string; profile: string; state: ChildState; label: string; elapsedSec: number;
  order?: string; branch?: string; commit?: string; questions: ChildQuestion[]; reviews: ChildReview[];
  canOrder?: boolean;
  /** M3: when its latest report came (the event log's time: `fetch` a `report` by it). */
  reportAt?: number;
  /** rv-49: a flock-worktree child's branch is merged into the default branch (false until checked); none outside a worktree. */
  merged?: boolean;
  /** MA-11: what it does now, from its activity file. */
  activity?: ChildActivity;
  /** MA-13: the TUI has unread events of it (DX-3's flag: no count); absent when it has none. */
  unread?: true;
  /** rv-58: its newest event's time while unread: a later one is new unread, seen again (the app's dwell re-arms). */
  unreadAt?: number;
};
/**
 * MA-11: a child's activity: the tool it runs (since it started), else a line of what it writes (plain, redacted, ≤ 200,
 * since its turn went active), else since when it waits (idle). The app counts the time itself.
 */
export type ChildActivity = { tool?: string; line?: string; since?: number };
export const ACTIVITY_LINE_MAX = 200;
export type FeedItem = { at: number; child?: string; kind: string; text: string };
/**
 * M2: how the app can settle a needs-you item. `ref` is the item's outbox ref (`<child>/<q-N>`, `lead/<toolCallId>`,
 * `launch-<n>`, `review-<n>`); `kind` the action that settles it; `choices` the labels an `answer` may pick by index;
 * `allowText`: a free-text answer is allowed too.
 */
export type NeedsYouAction = { ref: string; kind: "answer" | "approve" | "gate"; choices?: string[]; allowText: boolean };
/**
 * What waits on the user: a child's question to you, a launch approval, a review decision, the lead's own question.
 * M2: `action` when the app can settle it (absent: only in the TUI or the child's pane), `since` when it started waiting (ms).
 */
export type NeedsYou = {
  kind: "question" | "approval" | "review" | "lead"; child?: string; text: string; action?: NeedsYouAction; since?: number;
  /** M3, a review decision: the commit to review (`fetch` its `diff`) and its report's time (`fetch` the `report`). */
  commit?: string; reportAt?: number;
};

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
  /**
   * M2: the lead is in a turn (`steer` goes into it) or idle (`steer` starts a new turn); absent in M1 snapshots.
   * MA-1 `recent`: the conversation's last RECENT_MAX items (the Lead segment opens on them at once).
   */
  lead?: { busy: boolean; recent?: ConversationItem[] };
  /** MA-3: how the last SETTLED_MAX items settled (`✓ answered in TUI: v2`), by ref: a late Open in app says so. */
  settled?: Array<{ ref: string; text: string }>;
  /** MA-6: the last REMOTE_MAX remote actions (Telegram, the Mini App), oldest first. */
  remote?: RemoteEntry[];
  /** MA-7: the Pi it came from. */
  pi?: PiInfo;
  /** MA-8: what the app may ask the lead to launch (profiles, keyed dirs, templates); only where the app may act. */
  launch?: LaunchOptions;
  /** rv-54: the last snapshot before publishing ended (telegram off): it takes no actions (the relay answers 409). */
  accepting?: false;
  /** MA-12: what rings on Telegram for this session (shared/notify.ts), as Pi applies it; absent from an older Pi. */
  notify?: NotifySettings;
  /** MA-14: what the flock cost today and this week (shared/cost.ts), the budget and its alert; absent from an older Pi. */
  cost?: SnapshotCost;
  /** MA-16: the flock's worktrees (the TUI tab's source and prunable rule), at most 50; absent from an older Pi. */
  worktrees?: WorktreeRow[];
  /** MA-16 rv-62: the last prunes the app asked for (at most 5): what was removed and what was skipped, by action id. */
  prunes?: PruneReceipt[];
  /** MA-11: Peek (a child's pane) may be fetched: flock on, actions on, `flock.telegram.miniApp.peek` not off. */
  peek?: true;
} & RelayStamp;
/**
 * MA-7: pi-flock's version and its Telegram poller proto (TG-2c); the lead's model id and context use (whole percent),
 * when Pi knows them. Freshness is the relay's own `receivedAt`, never a time in the body (a keepalive stays the same body).
 */
export type PiInfo = { version: string; proto: number; model?: string; contextPct?: number };
declare const __FLOCK_BUILD__: string | undefined;
/** MA-7: the relay's and the app's build (build.mjs: a hash of their sources); `dev` unbuilt. */
export const BUILD_ID: string = typeof __FLOCK_BUILD__ === "string" ? __FLOCK_BUILD__ : "dev";
export const SETTLED_MAX = 20;

// ── MA-6: the audit trail (docs/miniapp.md#audit-trail-and-second-confirmation-ma-6) ──

export type RemoteSurface = "telegram" | "miniapp";
export type RemoteResult = "done" | "already" | "rejected" | "error" | "expired";
/**
 * One state-changing remote action, as Pi took it. `action`: its kind (`steer`, `order`, `answer`, `approve`, `decline`,
 * `review`, `skip`, `lead-decides`, `stop`, `close`); `target`: the child it is about; `ref`: the item it settled (an
 * outbox ref). `message`: Pi's reason when not done (redacted, ≤ 120); `excerpt`: a steer's, order's or answer's first
 * 60 characters (redacted, then cut). No other user text.
 */
export type RemoteEntry = {
  at: number; surface: RemoteSurface; action: string; target?: string; ref?: string; userId: number; result: RemoteResult;
  message?: string; excerpt?: string;
};
export const REMOTE_MAX = 50;
export const REMOTE_EXCERPT_MAX = 60;
export const REMOTE_MESSAGE_MAX = 120;

// ── MA-1: the lead conversation (docs/miniapp.md#lead-conversation-ma-1) ──

/**
 * A user message (`source`: typed in the TUI, sent from Telegram or from the app) or the lead's final text of a turn
 * (never a tool call, its thinking or the text between tool calls). Redacted, then cut.
 */
export type ConversationItem = { at: number; role: "lead" | "user"; source?: "tui" | "telegram" | "miniapp"; text: string; cut?: true };
/** The snapshot's `lead.recent`: this many items, each at most RECENT_TEXT_MAX characters. */
export const RECENT_MAX = 3;
export const RECENT_TEXT_MAX = 1500;
/** The `conversation` artifact: the last this many items (before `eventAt`, when asked), each ≤ 8000 characters, ≤ 64 KB. */
export const CONVERSATION_ITEMS = 20;
export const CONVERSATION_TEXT_MAX = 8000;
export const CONVERSATION_MAX_BYTES = 64_000;

export type Counts = { children: number; working: number; asking: number; reported: number; done: number; failed: number };
/** One row of `GET /api/v1/app/sessions`. `online`: pushed within 90 s. `needsYou`: how many things wait on you. */
/**
 * MA-7 (set by the relay, never by Pi): `receivedAt`, its last PUT for the session on its clock (keepalives included);
 * `ageMs`, how long ago that was when it answered (skew-free for the app); `relay.version`, its build.
 */
export type RelayStamp = { receivedAt?: number; ageMs?: number; relay?: { version: string } };
/** MA-13 `unread`: the snapshot's (the TUI's children with unread events); absent from a relay before it. */
/**
 * MA-16: one flock worktree: its repo's and its own basename (never a path), branch, the child in it, whether it is
 * merged and clean, and prunable (the TUI's rule) or why not; `key`: this session's id for it (a prune request names it).
 */
/** WT-1 `signal`: why it counts as merged (`ancestor`, `upstream-gone+squash`, `mr-merged`). */
export type WorktreeRow = { key: string; repo: string; path: string; branch: string; child?: string; merged: boolean; signal?: string; clean: boolean; prunable: boolean; reason?: string };
export const WORKTREE_KEY = /^[0-9a-f]{12}$/;
/** MA-16 rv-62: a prune's receipt (Pi's own): `id` the action's; each worktree by its key and basename (`…/<dir>`). */
/** WT-1: a removed one's `signal`, the branch `tip` it deleted (to restore it) and rv-71 `steps` (checkout, ref, config). */
export type PruneReceipt = { id: string; at: number; removed: Array<{ key: string; name: string; signal?: string; tip?: string; steps?: string[] }>; skipped: Array<{ key: string; name: string; reason: string }> };
/** MA-14 `cost`: the snapshot's total today and this week (USD). */
export type SessionSummary = { sessionId: string; title: string; updatedAt: number; online: boolean; needsYou: number; counts: Counts; unread?: number; cost?: { today: number; week: number } } & RelayStamp;
/** One Server-Sent Event of `GET /api/v1/app/events`: a snapshot changed (`online: false`: it went offline; `removed`: gone). */
/** MA-7: `receivedAt` with every PUT's event; `keepalive`: the same body again (only fresher: nothing to fetch). */
export type SessionEvent = { sessionId: string; updatedAt: number; online?: boolean; removed?: boolean; receivedAt?: number; keepalive?: true };

// ── M2: actions (docs/miniapp.md#actions) ──

/** An action's body from the app; `id` is the app's UUID, the idempotency key. */
export type ActionRequest = { id: string } & (
  | { kind: "answer"; ref: string; choice?: number; text?: string }
  | { kind: "approve"; ref: string; yes: boolean }
  | { kind: "gate"; ref: string; decision: "review" | "skip" | "lead" }
  | { kind: "steer"; text: string }
  | { kind: "order"; child: string; text: string }
  | { kind: "stop" }
  // MA-5: close a child (its pane and session; the worktree stays), the TUI's own close.
  | { kind: "close"; child: string }
  // M3: an artifact built on demand (docs/miniapp.md#artifacts-m3); `done`'s message is its artifact id.
  | { kind: "fetch"; what: "diff" | "report" | "timeline"; child: string; commit?: string; eventAt?: number }
  // MA-11: Peek: the child's pane, its last ~60 lines, captured now (redacted at Pi's door).
  | { kind: "fetch"; what: "pane"; child: string; commit?: undefined; eventAt?: undefined }
  // MA-1: the lead's conversation, the items before `eventAt` when given ("Load earlier").
  | { kind: "fetch"; what: "conversation"; child?: undefined; commit?: undefined; eventAt?: number }
  // MA-8: ask the lead to launch a child (shared/launch.ts): the lead decides and launches, never the app.
  | ({ kind: "launch-request" } & LaunchRequest)
  // MA-9: one of the lead's switches, through `/fl`'s own setters (SETTING_VALUES).
  | { kind: "setting"; name: SettingName; value: string }
  // MA-10: the goal, through `/fl goal`'s own handler; `check`: 0-based, for accept and reject only.
  // rv-55: `rev` the goal's revision as seen; `checkText` the check's text as seen (its first 80), for accept and reject.
  | { kind: "goal"; op: GoalOp; rev: string; check?: number; checkText?: string }
  // MA-12: what rings (shared/notify.ts): `{type, mode}` or `{quiet}`, exactly one.
  | ({ kind: "notify" } & NotifyChange)
  // MA-13: seen as the TUI marks it: one child (opening it), or all (`M`).
  | { kind: "seen"; child: string; all?: undefined }
  | { kind: "seen"; all: true; child?: undefined }
  // MA-14: the session's budget: daily and/or weekly, a positive number (USD) or null (none).
  | ({ kind: "budget" } & BudgetChange)
  // MA-16 rv-62: prune exactly these worktrees (the keys the operator confirmed): Pi does it, checked again.
  | { kind: "prune-request"; keys: string[] }
);
export type ActionKind = ActionRequest["kind"];
/** MA-10: what the app may do to the goal (`/fl goal check|uncheck <n>`, `pause`, `resume`, `complete`). */
export const GOAL_OPS = ["accept", "reject", "pause", "resume", "complete"] as const;
export const GOAL_REV = /^[0-9a-f]{12}$/;
export type GoalOp = (typeof GOAL_OPS)[number];
/** MA-9: the switches the app may set, and their values (as `/fl` takes them). */
export const SETTING_VALUES = {
  autospawn: ["on", "off"],
  autoclose: ["on", "off"],
  review: ["off", "ask", "auto", "always"],
  rounds: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "unlimited"],
  emoji: ["on", "off"],
  telegram: ["on", "off"],
} as const satisfies Record<string, readonly string[]>;
export type SettingName = keyof typeof SETTING_VALUES;
/** A name and value on the allowlist. */
export const settingAllowed = (name: string, value: string) => Object.hasOwn(SETTING_VALUES, name) && (SETTING_VALUES[name as SettingName] as readonly string[]).includes(value);
/** What a `fetch` asks for: a child's diff, report or timeline (M3), the lead's conversation (MA-1). */
export type FetchSpec = Extract<ActionRequest, { kind: "fetch" }> extends infer A ? (A extends unknown ? Omit<A, "id" | "kind"> : never) : never;
/**
 * What Pi gets: the request plus the Telegram user id the relay verified, when it was queued (relay clock) and, rv-43,
 * how old it was when handed out (`ageMs`), so Pi keeps the deadline on its own clock.
 */
export type QueuedAction = ActionRequest & { userId: number; queuedAt: number; ageMs?: number };
/** An action not taken (or answered) within this expires; Pi never runs one past it. */
export const ACTION_EXPIRE_MS = 2 * 60_000;
/** `queued` → (`picked`) → `done` | `already` | `rejected` | `error` | `expired`. */
/** M3 `building`: Pi is building an artifact (a `fetch`), not yet done. */
export type ActionStatus = "queued" | "picked" | "building" | "done" | "already" | "rejected" | "error" | "expired";
export type ActionResultStatus = "done" | "already" | "rejected" | "error";
export const RESULT_STATUSES: readonly ActionResultStatus[] = ["done", "already", "rejected", "error"];
/** One `event: action` SSE event, and `GET …/actions/:id`. */
export type ActionEvent = { sessionId: string; id: string; status: ActionStatus; message?: string };
export const ACTION_TEXT_MAX = 4000;
export const ACTION_ID = /^[A-Za-z0-9-]{8,64}$/;
/** A ref as Pi emits it: `<child>/<q-N>` (a child's name may hold spaces), `lead/<id>`, `launch-<n>`, `review-<n>`. */
const ACTION_REF = /^(?=.*\S)[^\u0000-\u001f\u007f]{1,160}$/;

/** Why `body` is no valid action, or undefined. */
export function actionProblem(body: unknown): string | undefined {
  if (!isObject(body)) return "not an object";
  if (typeof body.id !== "string" || !ACTION_ID.test(body.id)) return "id must be 8-64 letters, digits or dashes";
  const text = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= ACTION_TEXT_MAX;
  const ref = () => typeof body.ref === "string" && ACTION_REF.test(body.ref);
  switch (body.kind) {
    case "answer":
      if (!ref()) return "ref is required";
      if (body.choice === undefined && body.text === undefined) return "choice or text is required";
      if (body.choice !== undefined && !(Number.isInteger(body.choice) && (body.choice as number) >= 0 && (body.choice as number) < 100)) return "choice must be an index";
      if (body.text !== undefined && !text(body.text)) return `text must be 1-${ACTION_TEXT_MAX} characters`;
      return undefined;
    case "approve":
      return !ref() ? "ref is required" : typeof body.yes !== "boolean" ? "yes must be a boolean" : undefined;
    case "gate":
      return !ref() ? "ref is required" : !["review", "skip", "lead"].includes(body.decision as string) ? "decision must be review, skip or lead" : undefined;
    case "steer":
      return text(body.text) ? undefined : `text must be 1-${ACTION_TEXT_MAX} characters`;
    case "order":
      return typeof body.child !== "string" || !body.child || body.child.length > 80 ? "child is required" : text(body.text) ? undefined : `text must be 1-${ACTION_TEXT_MAX} characters`;
    case "stop":
      return undefined;
    case "close":
      return typeof body.child !== "string" || !body.child || body.child.length > 80 ? "child is required" : undefined;
    case "launch-request":
      return launchProblem(body);
    case "goal": {
      if (!(GOAL_OPS as readonly unknown[]).includes(body.op)) return `op must be one of ${GOAL_OPS.join(", ")}`;
      if (typeof body.rev !== "string" || !GOAL_REV.test(body.rev)) return "rev is required: the goal's revision as seen";
      const indexed = body.op === "accept" || body.op === "reject";
      if (indexed) {
        if (!(Number.isInteger(body.check) && (body.check as number) >= 0 && (body.check as number) < 100)) return "check is required: the check's index (0-based)";
        return typeof body.checkText === "string" && body.checkText.length > 0 && body.checkText.length <= 80 ? undefined : "checkText is required: the check's text as seen (at most 80 characters)";
      }
      return body.check === undefined && body.checkText === undefined ? undefined : `no check for ${body.op}`;
    }
    case "notify":
      return notifyShapeProblem(body);
    case "budget":
      return budgetShapeProblem(body);
    case "prune-request": {
      const keys = body.keys;
      return Array.isArray(keys) && keys.length >= 1 && keys.length <= 50 && keys.every((key) => typeof key === "string" && WORKTREE_KEY.test(key)) && new Set(keys).size === keys.length
        ? undefined : "keys must be the 1-50 distinct worktree keys (12 hex) the operator confirmed";
    }
    case "seen": {
      const child = typeof body.child === "string" && body.child.length > 0 && body.child.length <= 80;
      return (child && body.all === undefined) || (body.all === true && body.child === undefined) ? undefined : "seen takes child or all: true";
    }
    case "setting": {
      if (typeof body.name !== "string" || !Object.hasOwn(SETTING_VALUES, body.name)) return `name must be one of ${Object.keys(SETTING_VALUES).join(", ")}`;
      const values = SETTING_VALUES[body.name as SettingName];
      return typeof body.value === "string" && (values as readonly string[]).includes(body.value) ? undefined : `${body.name} must be one of ${values.join(", ")}`;
    }
    case "fetch":
      if (body.what === "conversation") return body.eventAt === undefined || (Number.isSafeInteger(body.eventAt) && (body.eventAt as number) > 0) ? undefined : "eventAt must be a time";
      if (typeof body.child !== "string" || !body.child || body.child.length > 80) return "child is required";
      if (body.what === "diff") return typeof body.commit === "string" && /^[0-9a-f]{7,40}$/i.test(body.commit) ? undefined : "a diff needs a hex commit";
      if (body.what === "report") return Number.isSafeInteger(body.eventAt) && (body.eventAt as number) > 0 ? undefined : "a report needs eventAt";
      return body.what === "timeline" || body.what === "pane" ? undefined : "what must be diff, report, timeline, pane or conversation";
    default:
      return "unknown kind";
  }
}

/** Only the fields of its kind: what the relay queues. */
export function actionOf(body: Record<string, unknown>): ActionRequest {
  const id = body.id as string;
  switch (body.kind) {
    case "answer": return { id, kind: "answer", ref: body.ref as string, ...(body.choice !== undefined ? { choice: body.choice as number } : {}), ...(body.text !== undefined ? { text: body.text as string } : {}) };
    case "approve": return { id, kind: "approve", ref: body.ref as string, yes: body.yes as boolean };
    case "gate": return { id, kind: "gate", ref: body.ref as string, decision: body.decision as "review" | "skip" | "lead" };
    case "steer": return { id, kind: "steer", text: body.text as string };
    case "order": return { id, kind: "order", child: body.child as string, text: body.text as string };
    case "close": return { id, kind: "close", child: body.child as string };
    case "notify": return { id, kind: "notify", ...notifyOf(body) };
    case "budget": return { id, kind: "budget", ...budgetOf(body) };
    case "prune-request": return { id, kind: "prune-request", keys: [...(body.keys as string[])] };
    case "seen": return body.all === true ? { id, kind: "seen", all: true } : { id, kind: "seen", child: body.child as string };
    case "setting": return { id, kind: "setting", name: body.name as SettingName, value: body.value as string };
    case "goal": return { id, kind: "goal", op: body.op as GoalOp, rev: body.rev as string, ...(body.check !== undefined ? { check: body.check as number, checkText: body.checkText as string } : {}) };
    case "launch-request": return {
      id, kind: "launch-request", profile: body.profile as string, cwdKey: body.cwdKey as string, worktree: body.worktree as boolean,
      ...(body.name !== undefined ? { name: body.name as string } : {}), task: body.task as string,
    };
    case "fetch": return body.what === "conversation" ? { id, kind: "fetch", what: "conversation", ...(body.eventAt !== undefined ? { eventAt: body.eventAt as number } : {}) } : {
      id, kind: "fetch", what: body.what as "diff" | "report" | "timeline" | "pane", child: body.child as string,
      ...(body.what === "diff" ? { commit: body.commit as string } : {}), ...(body.what === "report" ? { eventAt: body.eventAt as number } : {}),
    } as ActionRequest;
    default: return { id, kind: "stop" };
  }
}

// ── M3: artifacts (docs/miniapp.md#artifacts-m3) ──

/** An artifact's limit on the relay (each), and the relay's total (oldest evicted first); kept 10 min. */
export const ARTIFACT_MAX_BYTES = 1_000_000;
export const ARTIFACTS_TOTAL_BYTES = 20_000_000;
export const ARTIFACT_TTL_MS = 10 * 60_000;

export type DiffLine = { t: "+" | "-" | " "; s: string };
export type DiffFile = { file: string; hunks: Array<{ header: string; lines: DiffLine[] }>; binary?: boolean; truncated?: boolean };
/** `base`: what it is compared with (the default branch's merge-base); `note`: why lines are missing (the diff was too large). */
export type DiffArtifact = {
  kind: "diff"; child: string; commit: string; base: string;
  stat: Array<{ file: string; added: number; removed: number; binary?: boolean }>;
  files: DiffFile[]; truncated?: boolean; note?: string;
};
/** A report's sections (`Status`, `Changes`, … and its `#` headings), as written; the app renders a safe markdown subset. */
/** rv-45 `truncated`: its longest sections were cut to fit the relay's limit. */
export type ReportArtifact = { kind: "report"; child: string; at: number; title: string; status: string; sections: Array<{ heading: string; text: string }>; re?: string; branch?: string; commit?: string; truncated?: true };
/**
 * A child's history, oldest first. `fixes`: the review an order fixes (`rv-N`); `commit`: a report's or review's commit
 * (`fetch` its diff); a report's `at` is its event's time (`fetch` the report).
 */
export type TimelineItem = {
  at: number; kind: "order" | "report" | "review" | "question" | "answer" | "note"; id?: string; title: string;
  status?: string; verdict?: string; p0?: number; p1?: number; fixes?: string; commit?: string;
  /** MA-2: an order made of diff comments in the Mini App. */
  meta?: OrderMeta;
};
/** MA-2: an order made of diff comments: how many, on which commit. */
export type OrderMeta = { from: "diff"; comments: number; commit: string };
/** rv-45 `truncated`: its oldest items were left out to fit the relay's limit. */
export type TimelineArtifact = { kind: "timeline"; child: string; items: TimelineItem[]; truncated?: true };
/** MA-1: the conversation, oldest first; `truncated`: earlier items exist (fetch them with `eventAt` = the first's `at`). */
export type ConversationArtifact = { kind: "conversation"; items: ConversationItem[]; truncated?: boolean };
/** MA-11: a child's pane, its last lines (plain, redacted), captured `at`; `truncated`: its oldest lines went (≤ 32 KB). */
export type PaneArtifact = { kind: "pane"; child: string; at: number; lines: string[]; truncated?: true };
export type Artifact = DiffArtifact | ReportArtifact | TimelineArtifact | ConversationArtifact | PaneArtifact;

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
