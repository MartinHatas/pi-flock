import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RecapCursor } from "./progress.ts";
import type { ReminderClocks } from "./reminders.ts";
import type { ReportStatus } from "./reports.ts";
import type { SessionStats } from "./session.ts";
import { readChildPhases } from "./tmux.ts";
import { loadStatusConfig, observeStatus, type SubagentStatusState } from "./status.ts";
import { readSubagentActivityFile, type ActivityReadResult, type SubagentActivityState } from "./activity.ts";
import { debuglog } from "node:util";

export const WIDGET_INTERVAL_KEY = Symbol.for("pi-subagents/widget-interval");
export const STATUS_INTERVAL_KEY = Symbol.for("pi-subagents/status-interval");
export const CLOSE_ON_SHUTDOWN = Symbol("close child panes on session shutdown");
export const POLL_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");

/** Clear the timer published under `key` and null the key. Node's clearTimeout also clears intervals. */
export function stopTimer(key: symbol): null {
  clearTimeout((globalThis as any)[key] ?? undefined);
  (globalThis as any)[key] = null;
  return null;
}

export function getModuleAbortSignal(): AbortSignal {
  return ((globalThis as any)[POLL_ABORT_KEY] as AbortController).signal;
}

// Survive /reload: clear timers and abort poll loops from the previous module load.
// /reload re-imports the extension, giving fresh module-level state, but closures from
// the old module keep running. This runs first among the extension's side effects (before the
// status config read below), so a failed load still clears the previous one. See https://github.com/HazAT/pi-interactive-subagents/issues/5
{
  stopTimer(WIDGET_INTERVAL_KEY);
  stopTimer(STATUS_INTERVAL_KEY);
  const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
  if (prevAbort) prevAbort.abort();
  (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
}

export const statusConfig = loadStatusConfig();

export const PANE_CLOSED = "tmux pane closed";

/**
 * Result from running a single subagent.
 */
export interface SubagentResult {
  name: string;
  task: string;
  summary: string;
  sessionFile?: string;
  /** Canonical session header id, used for follow-ups via subagent_message. */
  sessionId?: string;
  exitCode: number;
  elapsed: number;
  error?: string;
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  /** Aggregate usage/model/tool stats parsed from the completed session file. */
  stats?: SessionStats;
}

/**
 * State for a launched (but not yet completed) subagent.
 */
export interface RunningSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  surface: string;
  startTime: number;
  sessionFile: string;
  launchScriptFile?: string;
  /** Written by the launch script with Pi's exit code once Pi returned (A2-9). Absent for children launched before it existed. */
  exitFile?: string;
  /** The child's error sidecar for this launch (A2-9); without it, `${sessionFile}.exit`. */
  errorFile?: string;
  activityFile?: string;
  activity?: SubagentActivityState;
  abortController?: AbortController;
  statusState: SubagentStatusState;
  /**
   * When true, status transitions (stalled/recovered) do not wake the parent
   * session via a steer message. The widget still updates locally. Used for
   * long-running agents where the user drives the conversation in the
   * subagent's pane (e.g. repo).
   */
  interactive: boolean;
  /**
   * Non-auto-exit pi child (e.g. the `repo` agent). Reports each
   * orchestrator-initiated turn via `.reports/` and keeps its pane open — even
   * across orchestrator exit/reload. Only the human closes it.
   */
  persistent?: boolean;
  /** Resolved working directory the child runs in. */
  cwd?: string;
  sourceCwd?: string;
  intent?: string;
  /** Worktree branch is merged into the source checkout (best-effort, refreshed every 10s). */
  merged?: boolean;
  mergedCheckedAt?: number;
  /** Closed by `/flock autoclose`; its close note says so. */
  autoClosed?: boolean;
  /** MA-5: closed from the Mini App: its close note and Feed line say so. */
  closedFrom?: "the Mini App";
  /**
   * A2-32: why autoclose holds this child's latest report. `lead-run`: the lead's run that took it
   * hasn't ended. `message`: the lead (or the user) sent the child something since; the next report decides.
   */
  autoCloseWait?: "lead-run" | "message";
  /**
   * RX-1: what reached the child since its latest report, for who acts next (orders.ts reportedStep): `turn` an order,
   * answer or cancel; `info` an info (`text`: its first line); `local` a turn the user typed in its pane. `seq`: the number
   * of the latest report the child had written then (reports.ts readReportSeq); it answers reports up to that one, and a
   * report with a higher number clears it. Among replies to one report an info never replaces a turn. `at`: when it was
   * sent (ms; from the lead's branch after a reload): a turn after a blocking verdict means the fix is under way (RC-1).
   */
  reply?: { kind: "turn" | "info" | "local"; seq: number; text?: string; at?: number };
  /** RX-1: the number of the child's latest report the lead took (its `seq`). */
  reportSeq?: number;
  /** RX-1: reconnected after a lead reload with no reply established for its latest report: calm until a lead run settles. */
  unsure?: boolean;
  /** RX-1 dashboard `n`: when it asked the lead (time and lead settle count); it holds until a lead run settles, or 30 s idle. */
  askedLead?: { settles: number; at: number };
  /** Spawner artifact dir whose name registry holds this child's v2 id counters. */
  registryDir?: string;
  /** Protocol v2 orders by id; loaded lazily from `${sessionFile}.orders.json`. */
  orders?: Map<string, OrderRecord>;
  /** In-memory id counters, used only when the child has no registry entry. */
  idSeq?: { order: number; message: number };
  /** P-9 reminder clocks per (condition, id). */
  reminders?: ReminderClocks;
  /**
   * P-6 open questions by id: routed to the orchestrator, or (`inPane`, U-8) asked of the user in the child's own pane.
   * `delivered`: the question is in the lead's session (A2-26: only then does its reminder run).
   */
  questions?: Map<string, { re?: string; audience?: string; question?: string; inPane?: boolean; delivered?: boolean; options?: string[] }>;
  /** A `reviewer` the review gate launched: the review it runs (review.ts); its result is tagged with it. */
  review?: ReviewRef;
  /** Latest terminal report, for the dashboard. */
  lastReport?: { re?: string; status: ReportStatus; chip: string; text: string };
  /** Current git branch of `cwd` (best-effort, refreshed every 10s). */
  branch?: string;
  branchCheckedAt?: number;
  /** Latest `ac-recap` read from the child's session file (refreshed every 10s). */
  recapCursor?: RecapCursor;
  recapCheckedAt?: number;
  /** SC-2: the lead session this child's work belongs to (its `pi`, set when it is watched: reportWhenDone); see childWriter. */
  writer?: ExtensionAPI | null;
}

/** What a gate-launched reviewer reviews: review id, the writing child, its order and the reviewed commit. */
export type ReviewRef = { id: string; child: string; re?: string; sha: string };

export type OrderState = "queued" | "accepted" | "reported" | "cancelled";
/**
 * One order: its state, its `Goal:` line if it had one, its first line as sent (the dashboard's order list and cancel confirm) and its Acceptance and (rv-65, optional) Failure semantics sections (a review's task).
 * RB-2 `fixes`: recorded when the order is created (queued): the review whose findings it fixes (review.ts fixedReview), `null` for none; missing on orders from before RB-2.
 */
export type OrderRecord = { state: OrderState; goal?: string; text?: string; acceptance?: string; failureSemantics?: string; fixes?: string | null };

/** All currently running subagents, keyed by id. */
export const runningSubagents = new Map<string, RunningSubagent>();

// When this extension is loaded inside a subagent that itself spawns children
// (e.g. a worker delegating to scout/researcher), `subagent-done.ts` runs in the
// same process and needs to know whether this session still has children in
// flight — so it can suppress auto-exit and keep the session open until they all
// report back. Expose a live count through a process-global symbol that both
// modules share. (subagent-done.ts reads it; if absent it assumes zero.)
const RUNNING_CHILDREN_COUNT_KEY = Symbol.for("pi-subagents/running-children-count");
(globalThis as any)[RUNNING_CHILDREN_COUNT_KEY] = () => runningSubagents.size;

/**
 * Mutable state shared across modules. Fields of one object, never `export let`:
 * Pi's extension loader (jiti interopDefault) memoizes each imported binding on first read.
 */
export const live = {
  /** Latest ExtensionContext from session_start, used for widget updates. */
  ctx: null as ExtensionContext | null,
  /** Latest ExtensionAPI, used to deliver ask_question notifications from the watcher. */
  pi: null as ExtensionAPI | null,
  /** Latest `@pi-child-phase` per pane id, refreshed once per slow widget tick. */
  childPhases: new Map<string, string>(),
};

/** SC-2: a write whose session ended is logged here (`NODE_DEBUG=pi-flock`); tests listen by replacing `write`. */
export const dropLog = { write: debuglog("pi-flock") as (format: string, ...args: unknown[]) => void };

/**
 * rv-69/SC-2: `writer` is the session some work belongs to (its `pi`, taken when the work started). Pi keeps this module
 * for the next session (/new, /fork, /resume), so `live.pi` may be another session's by the time the work ends: only
 * while `writer` is still the current session does the work write; else it is dropped and logged, never sent to the next.
 */
export function ownsSession(writer: ExtensionAPI | null | undefined, what: string): boolean {
  if (writer && live.pi === writer) return true;
  dropLog.write("%s dropped: its session ended", what);
  return false;
}
/** An entry for `writer`'s session (rv-69). */
export const appendOwn = (writer: ExtensionAPI | null | undefined, type: string, data: unknown) => {
  if (ownsSession(writer, `${type} entry`)) writer!.appendEntry(type, data);
};
/** A message for `writer`'s session; false when dropped. */
export function sendOwn(writer: ExtensionAPI | null | undefined, message: Parameters<ExtensionAPI["sendMessage"]>[0], options?: Parameters<ExtensionAPI["sendMessage"]>[1]): boolean {
  if (!ownsSession(writer, `${message.customType} message`)) return false;
  writer!.sendMessage(message, options);
  return true;
}
/** The session `running`'s work belongs to: its writer; one never watched (a lead-start reconcile, a test) is the current one. */
export const childWriter = (running: Pick<RunningSubagent, "writer">) => (running.writer === undefined ? live.pi : running.writer);

/** Panel refresh hook: index.ts installs the panel's updateWidget, so modules below the panel can refresh it. */
let widgetRefresh = () => {};
export const onWidgetRefresh = (refresh: () => void) => { widgetRefresh = refresh; };
export const updateWidget = () => widgetRefresh();

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  if (activity.activeScope === "provider") return "provider";
  if (activity.activeScope === "streaming") return "streaming";
  return activity.activeScope;
}

export function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  const activityFile = running.activityFile;
  const read: ActivityReadResult = activityFile
    ? readSubagentActivityFile(activityFile, running.id)
    : { ok: false, reason: "missing" };

  if (read.ok) {
    running.activity = read.activity;
    running.statusState = observeStatus(running.statusState, {
      snapshot: "present",
      updatedAt: read.activity.updatedAt,
      sequence: read.activity.sequence,
      phase: read.activity.phase,
      active: read.activity.phase === "active",
      activeScope: read.activity.activeScope,
      activeSince: read.activity.activeSince,
      waitingSince: read.activity.waitingSince,
      latestEvent: read.activity.latestEvent,
      activityLabel: activityLabel(read.activity),
    }, observedAt);
    return;
  }

  running.statusState = observeStatus(running.statusState, {
    snapshot: read.reason,
    snapshotError: read.error,
  }, observedAt);
}

/** Pane phases for the widget; a tmux failure must never break rendering. */
function readPanePhases(): Map<string, string> {
  try {
    return readChildPhases();
  } catch {
    return new Map();
  }
}

/** Re-read `live.childPhases` from tmux; the panel tick and the status tick both refresh it. */
export function refreshChildPhases(): void {
  live.childPhases = readPanePhases();
}
