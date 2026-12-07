import { registerProgress, showProgress, type ProgressState } from "./progress.ts";
import { FLOCK_SHORTCUT, flockCompletions, runFlock, type FlockHost } from "./flock-command.ts";
/**
 * Extension loaded into sub-agents.
 * - Shows agent identity + available tools as a styled widget above the editor (toggle with Ctrl+Alt+O)
 * - Provides an `ask_question` tool: questions for the orchestrator go through the parent;
 *   questions for the user open a dialog in this pane (U-8)
 *
 * Subagents do NOT self-terminate via a tool. Auto-exit agents shut down
 * automatically when their agent loop ends (see the `agent_end` handler);
 * interactive agents end when the human exits the pane.
 *
 * An orchestrator `ask_question` keeps the session OPEN: it queues a `${sessionFile}.ask.d/`
 * signal the parent's watcher picks up, parks the session in a "waiting" state
 * (auto-exit is suppressed for that turn via `awaitingAnswer`), and the parent
 * replies with subagent_message — which lands as the subagent's next turn.
 */
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Box, Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, linkSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  parseInbox,
  queueQuestion,
  queueReport,
  REPORT_STATUSES,
  type InboxMessage,
  type OrderReport,
  type QuestionAudience,
  type QueuedQuestion,
  type UserQuestionNote,
  type ReportFields,
  type ReportStatus,
} from "./reports.ts";
import { paneBadge, ringBell } from "./tmux.ts";
import { askInPane } from "./question-dialog.ts";
import { PALETTE, reducedMotion } from "./palette.ts";
import { displayPath } from "./display.ts";
import { createSubagentActivityRecorder } from "./activity.ts";

/**
 * Number of child subagents this session itself still has in flight.
 *
 * When this extension is loaded inside a subagent that can spawn its own
 * children (e.g. a worker delegating to scout/researcher), `index.ts` runs in
 * the same process and publishes a live count through a shared process-global
 * symbol. A subagent that spawns children and then writes a "waiting for
 * results" message would otherwise auto-exit the instant that turn ends —
 * killing the session before its children report back. Reading this count lets
 * `agent_end` keep the session open until every child has finished and its
 * result has been delivered.
 *
 * Returns 0 when the spawning tools aren't loaded (scout/researcher, or a
 * standalone session), so those agents auto-exit exactly as before.
 */
export function runningChildrenCount(): number {
  const fn = (globalThis as any)[Symbol.for("pi-subagents/running-children-count")];
  if (typeof fn !== "function") return 0;
  try {
    const n = fn();
    return typeof n === "number" && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function shouldAutoExitOnAgentEnd(messages: any[] | undefined): boolean {
  // Manual input should not strand an auto-exit subagent. If the latest agent
  // turn completed normally, close the session. Escape/abort still leaves it
  // open for inspection or another prompt.
  //
  // stopReason: "error" (e.g. exhausted retries on a provider overload) also
  // returns true — we want to shut down so the parent is woken up — but we
  // pair this with findLatestAssistantError() so the parent learns it was an
  // error, not a clean completion.
  if (messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.role === "assistant") {
        return msg.stopReason !== "aborted";
      }
    }
  }

  return true;
}

export interface SubagentErrorInfo {
  errorMessage: string;
  stopReason: "error";
}

/**
 * If the last assistant message in the turn ended with `stopReason: "error"`
 * (typically auto-retry exhausted on an overload / rate limit / server error),
 * return its error info so the parent orchestrator can surface a clear
 * failure instead of silently treating the run as completed.
 *
 * Returns `null` when the latest assistant turn completed normally or was
 * aborted by the user (handled separately by shouldAutoExitOnAgentEnd).
 */
export function findLatestAssistantError(
  messages: any[] | undefined,
): SubagentErrorInfo | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    if (msg.stopReason !== "error") return null;
    const raw = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
    return {
      errorMessage: raw || "Subagent agent loop ended with stopReason=error (no errorMessage field).",
      stopReason: "error",
    };
  }
  return null;
}

/** Prefix of every orchestrator message the child submits (`[orchestrator order wo-7]`, `[orchestrator answer]`, …). */
export const ORCHESTRATOR_MARKER = "[orchestrator";

/** The text the child's model sees for one inbox message. */
export function formatInboxMessage(message: InboxMessage): string {
  if (message.kind === "answer") return `[orchestrator answer${message.re ? ` re ${message.re}` : ""}]\n${message.text}`;
  if (message.kind === "info") return `[orchestrator info${message.id ? ` ${message.id}` : ""}]\n${message.text}`;
  return `[orchestrator order${message.id ? ` ${message.id}` : ""}]\n${message.text}`;
}

/** Text on one line, control sequences removed (bell and tmux messages, lead notes). */
const oneLine = (text: string) => stripVTControlCharacters(text).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim();

/** True for a submitted work order (`[orchestrator order …]`). */
export function isOrderText(text: string): boolean {
  return text.startsWith("[orchestrator order");
}

let lastTakenTs = 0;
/** `${inbox}.taken.<pid>.<ts>`; ts stays unique and increasing so taken files sort in queue order. */
function takenPath(inbox: string): string {
  lastTakenTs = Math.max(Date.now(), lastTakenTs + 1);
  return `${inbox}.taken.${process.pid}.${lastTakenTs}`;
}

/** Taken files left beside `inbox` (oldest first), e.g. by a child that crashed mid-send. */
export function listTakenFiles(inbox: string): string[] {
  const prefix = `${basename(inbox)}.taken.`;
  let names: string[] = [];
  try {
    names = readdirSync(dirname(inbox)).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
  const ts = (name: string) => Number(name.split(".").pop()) || 0;
  return names.sort((a, b) => ts(a) - ts(b)).map((name) => join(dirname(inbox), name));
}

/**
 * Put the lines of `files` back in front of whatever is queued in `inbox` now,
 * then delete them. The new inbox is hard-linked into place so a concurrent
 * append from the parent is never overwritten; it gets picked up and queued last.
 */
export function requeueInFront(inbox: string, files: string[]): void {
  const sources = [...files];
  let content = sources.map((file) => readFileSync(file, "utf8")).filter(Boolean).map((raw) => raw.endsWith("\n") ? raw : `${raw}\n`).join("");
  const staged = `${takenPath(inbox)}.requeue`;
  for (;;) {
    if (existsSync(inbox)) {
      const taken = takenPath(inbox);
      renameSync(inbox, taken);
      sources.push(taken);
      content += readFileSync(taken, "utf8");
    }
    writeFileSync(staged, content);
    try {
      linkSync(staged, inbox);
      break;
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  for (const file of [staged, ...sources]) {
    try {
      unlinkSync(file);
    } catch {}
  }
}

/**
 * Hand every message queued in `${sessionFile}.inbox` (JSONL, appended by the
 * parent's subagent_message) to `send`. Rename first so a concurrent append
 * lands in a fresh inbox; delete the taken file only after `send` returned, and
 * on a throw put its lines back in front of the inbox for the next tick.
 * Messages `send` returns are not consumed yet: they go back in front of the
 * inbox, so queued orders stay on disk (and count as undelivered on close).
 * Returns the consumed messages.
 */
export function drainInbox(sessionFile: string, send: (messages: InboxMessage[]) => InboxMessage[] | void): InboxMessage[] {
  const inbox = `${sessionFile}.inbox`;
  if (!existsSync(inbox)) return [];
  const taken = takenPath(inbox);
  try {
    renameSync(inbox, taken);
  } catch {
    return [];
  }
  const messages = parseInbox(readFileSync(taken, "utf8"));
  let keep: InboxMessage[] = [];
  try {
    const out = messages.length ? send(messages) : undefined;
    if (Array.isArray(out)) keep = out;
  } catch {
    try {
      requeueInFront(inbox, [taken]);
    } catch {
      // The taken file stays: re-queued on the next start or reported by the parent on close.
    }
    return [];
  }
  try {
    if (keep.length) {
      writeFileSync(taken, keep.map((message) => JSON.stringify(message)).join("\n") + "\n");
      requeueInFront(inbox, [taken]);
    } else {
      unlinkSync(taken);
    }
  } catch {}
  return messages.filter((message) => !keep.includes(message));
}

/** Peek without taking: does the inbox hold anything the child can act on now? */
export function inboxHasWork(sessionFile: string, canStartOrder: boolean): boolean {
  try {
    return parseInbox(readFileSync(`${sessionFile}.inbox`, "utf8")).some((message) => canStartOrder || message.kind !== "order");
  } catch {
    return false;
  }
}

/** Text of the latest assistant message in an agent_end `messages` array. */
export function lastAssistantText(messages: any[] | undefined): string {
  if (!messages) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    const content = msg.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
      return content
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("\n")
        .trim();
    }
    return "";
  }
  return "";
}

/** Read the scoped objective from a work order, not the parent's overall goal. */
export function workOrderGoal(text: string): string {
  const match = text.match(/^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?Goal(?::(?:\*\*)?|\*\*:)[ \t]*([^\r\n]+)/im);
  return (match?.[1] ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(0, 240);
}

/** Lifecycle phase a child publishes on its tmux pane as `@pi-child-phase`. */
export type ChildPhase = "working" | "question" | "review" | "done" | "interrupted" | "failed" | "ready";

// Labels of the `repo` profile's report format; a multi-line value runs up to the next one.
const REPORT_LABEL = /^[ \t>*_+-]*(status|changes|contract changes|verification|branch\s*\/\s*commit|open questions)[*_]*[ \t]*:[ \t*_]*(.*)$/i;
const NONE_VALUES = new Set(["none", "n/a", "na"]);
// Words around a branch/commit value that are neither.
const REF_FILLER = new Set(["branch", "commit", "sha", "on", "at", "head", "uncommitted", "not", "committed", "yet", "none", "n/a", "na", "read-only"]);

/** Value without markdown wrapping; undefined for empty, "none" or "n/a". */
function fieldValue(raw: string | undefined): string | undefined {
  const value = (raw ?? "").trim().replace(/^[*_]+|[*_]+$/g, "").trim();
  const bare = value.replace(/^[`"']+|[`"'.]+$/g, "").toLowerCase();
  // "none. If you want…" or "n/a (read-only)" still mean none.
  const lead = bare.match(/^(none|n\/a|na)(?=$|[\s.,;:(—-])/)?.[1];
  return value && !NONE_VALUES.has(bare) && !lead ? value : undefined;
}

/** Split a `Branch/commit:` value like `feature/x @ abc1234` or `abc1234 on main (uncommitted)`. */
function parseRef(value: string | undefined): Pick<ReportFields, "branch" | "commit"> {
  const tokens = (value ?? "").split(/[\s,;@()`*]+/).map((token) => token.replace(/[:.]+$/, "")).filter(Boolean);
  const commit = tokens.find((token) => /^(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/i.test(token));
  const branch = tokens.find((token) => token !== commit && !REF_FILLER.has(token.toLowerCase()) && /^[\w./-]+$/.test(token));
  return { ...(branch ? { branch } : {}), ...(commit ? { commit } : {}) };
}

/**
 * Structured fields from a report in the `repo` format (`Status:`, `Contract changes:`,
 * `Branch/commit:`, `Open questions:`). Tolerates bold labels, bullets and quotes; a value
 * continues on following lines until the next known label, a code fence, a heading, or a
 * blank line after content. The first occurrence of a label wins.
 */
export function parseReportFields(report: string): ReportFields {
  const values = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of report.split(/\r?\n/)) {
    const label = line.match(REPORT_LABEL);
    if (label) {
      const key = label[1].toLowerCase().replace(/\s+/g, "");
      current = values.has(key) ? undefined : [label[2]];
      if (current) values.set(key, current);
    } else if (/^\s*(```|#)/.test(line) || (!line.trim() && current?.some((part) => part.trim()))) {
      current = undefined;
    } else {
      current?.push(line);
    }
  }
  const get = (key: string) => fieldValue(values.get(key)?.join("\n"));
  const word = (values.get("status")?.[0] ?? "").match(/^[a-z-]+/i)?.[0]?.toLowerCase();
  const status: ReportStatus = (REPORT_STATUSES as readonly string[]).includes(word ?? "") ? word as ReportStatus : "unknown";
  const contractChanges = get("contractchanges");
  const openQuestions = get("openquestions");
  return {
    status,
    ...(contractChanges ? { contractChanges } : {}),
    ...parseRef(get("branch/commit")),
    ...(openQuestions ? { openQuestions } : {}),
  };
}

/** True when a report's first `Status:` line says done (markdown emphasis and list bullets tolerated). */
export function reportSaysDone(report: string): boolean {
  return parseReportFields(report).status === "done";
}

/** Next `q-N` for this session; the counter lives in `${sessionFile}.questions.json` so a restarted child continues it. */
export function nextQuestionId(sessionFile: string): string {
  const file = `${sessionFile}.questions.json`;
  let last = 0;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))?.last;
    if (Number.isInteger(raw) && raw > 0) last = raw;
  } catch {}
  writeFileSync(file, JSON.stringify({ last: last + 1 }), { mode: 0o600 });
  return `q-${last + 1}`;
}

/**
 * Questions still pending after a submitted message. Answers tagged `re q-N` clear only
 * those questions; an answer without `re` (or `re` naming no pending question), any other
 * orchestrator message, and any human input clear all of them.
 */
export function remainingQuestions(text: string, fromOrchestrator: boolean, pending: ReadonlySet<string>): Set<string> {
  if (!fromOrchestrator) return new Set();
  const answered = [...text.matchAll(/\[orchestrator answer(?: re ([^\]\s]+))?\]/g)].map((match) => match[1]);
  if (!answered.length || answered.some((re) => !re || !pending.has(re))) return new Set();
  return new Set([...pending].filter((id) => !answered.includes(id)));
}

/** Phase after a turn ends; a running agent is always `working`. */
export function childPhase(turn: {
  running: boolean;
  awaitingAnswer: boolean;
  aborted?: boolean;
  failed?: boolean;
  /** Status of the report queued for the orchestrator this turn, if any. */
  reportStatus?: ReportStatus;
  inboxPending?: boolean;
}): ChildPhase {
  if (turn.running) return "working";
  if (turn.awaitingAnswer) return "question";
  if (turn.aborted) return "interrupted";
  if (turn.failed) return "failed";
  if (turn.reportStatus === undefined) return "ready";
  return turn.reportStatus === "done" && !turn.inboxPending ? "done" : "review";
}

const SPINNER_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/**
 * Cycles `@pi-child-spin` on the pane border while working. One async tmux
 * call per frame; a frame is skipped while the previous call is in flight,
 * and stop() unsets the option once nothing is in flight.
 */
export function createBorderSpinner(
  intervalMs = 250,
  // Tests pass a fake runner; `done` fires when the call finishes.
  run: (args: string[], done: () => void) => void = (args, done) => void execFile("tmux", args, { timeout: 2000 }, done),
) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let pane = "";
  let busy = false;
  let shown = false;
  let frame = 0;
  const tmux = (args: string[]) => {
    busy = true;
    run(args, () => {
      busy = false;
      if (!timer && shown) clear();
    });
  };
  const clear = () => {
    if (busy) return;
    shown = false;
    tmux(["set-option", "-p", "-u", "-t", pane, "@pi-child-spin"]);
  };
  return {
    start(target: string) {
      if (timer) return;
      pane = target;
      timer = setInterval(() => {
        if (busy) return;
        shown = true;
        tmux(["set-option", "-p", "-t", pane, "@pi-child-spin", [...SPINNER_FRAMES][frame++ % 10]]);
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      if (shown) clear();
    },
  };
}

export default function (pi: ExtensionAPI) {
  let toolNames: string[] = [];
  let expanded = false;

  // Read subagent identity from env vars (set by parent orchestrator)
  let goalState: ChildPhase = "ready";
  const borderSpinner = createBorderSpinner();
  let publishedPhase = "";
  // Lets the parent's layout and widget see at a glance which panes need the human or can close.
  // The pane border line takes the state colour too (pane-border-style is per pane since tmux 3.x).
  const publishPhase = () => {
    const pane = process.env.TMUX_PANE;
    if (!pane || publishedPhase === goalState) return;
    publishedPhase = goalState;
    try {
      execFileSync("tmux", ["set-option", "-p", "-t", pane, "@pi-child-phase", goalState, ";", "set-option", "-p", "-t", pane, "pane-border-style", `fg=${PALETTE[goalState].tmux}`], { stdio: "ignore", timeout: 2000 });
    } catch {
      // Best effort: the pane may be gone or tmux unavailable.
    }
    if (goalState === "working" && !reducedMotion()) borderSpinner.start(pane);
    else borderSpinner.stop();
  };
  /** Where the human answers a pending question: here, or from the lead's dashboard. */
  const QUESTION_NEXT_STEP = { full: "Waiting for an answer · type it here, or /flock → a in the lead", short: "answer here, or /flock → a in lead" };
  /** U-8: a user question is open in this pane's dialog. */
  const DIALOG_NEXT_STEP = { full: "answer the question below", short: "answer the question below" };
  // Open user-question dialogs, and the phase to go back to when the last one closes.
  let dialogsOpen = 0;
  let phaseBeforeDialog: ChildPhase = "working";
  const goalBadges = {
    ready: { glyph: PALETTE.ready.glyph, label: "READY", color: "dim" },
    working: { glyph: PALETTE.working.glyph, label: "WORKING", color: "accent" },
    question: { glyph: PALETTE.question.glyph, label: "WAITING FOR ANSWER", color: "warning", attention: true },
    review: { glyph: PALETTE.review.glyph, label: "REPORTED · REVIEW", color: "accent", attention: true },
    done: { glyph: PALETTE.done.glyph, label: "READY TO CLOSE", color: "success" },
    interrupted: { glyph: PALETTE.interrupted.glyph, label: "INTERRUPTED", color: "warning" },
    failed: { glyph: PALETTE.failed.glyph, label: "FAILED", color: "error" },
  } as const;
  let scopedGoal = process.env.PI_SUBAGENT_GOAL ?? "";
  const subagentName = process.env.PI_SUBAGENT_NAME ?? "";
  const subagentAgent = process.env.PI_SUBAGENT_AGENT ?? "";
  const autoExit = process.env.PI_SUBAGENT_AUTO_EXIT === "1";
  const recorder = createSubagentActivityRecorder({
    runningChildId: process.env.PI_SUBAGENT_ID,
    activityFile: process.env.PI_SUBAGENT_ACTIVITY_FILE,
  });

  // Focus of this pane, refreshed in the background at most every 2s so the pulse never blocks rendering.
  let focused = false;
  let focusCheckedAt = 0;
  function paneFocused(): boolean {
    const pane = process.env.TMUX_PANE;
    if (pane && Date.now() - focusCheckedAt >= 2000) {
      focusCheckedAt = Date.now();
      execFile("tmux", ["display-message", "-p", "-t", pane, "#{pane_active}#{window_active}"], { timeout: 2000 }, (error, stdout) => {
        focused = !error && String(stdout).trim() === "11";
      });
    }
    return focused;
  }

  /** Bold `◆5 api` in the pane's badge colour, as the lead panel shows it. */
  const cardIdentity = () => {
    const badge = paneBadge(process.env.TMUX_PANE ?? "");
    const name = subagentName || subagentAgent;
    return `\x1b[1m${badge ? `${badge.ansi}${badge.label}\x1b[39m${name ? " " : ""}` : ""}${name}\x1b[22m`;
  };
  // Repo children get the full card in roomy panes; short-lived children only ever need one line.
  const progressState = (): ProgressState => {
    const badge = goalBadges[goalState];
    return {
      title: badge.label,
      glyph: badge.glyph,
      color: badge.color,
      phase: goalState,
      spinning: goalState === "working",
      attention: "attention" in badge,
      objective: scopedGoal,
      summary: subagentName || subagentAgent,
      identity: cardIdentity(),
      order: cardOrder,
      location: displayPath(process.cwd()),
      details: [`Checkout: ${process.cwd()}`],
      ...(goalState === "question" ? { next: dialogsOpen ? DIALOG_NEXT_STEP : QUESTION_NEXT_STEP } : {}),
    };
  };
  const refreshProgress = registerProgress(pi, progressState, { compact: subagentAgent === "repo" ? "auto" : "always", hint: "Ctrl+Alt+O tools", focused: paneFocused });

  function renderWidget(ctx: { ui: { setWidget: Function } }, _theme: any) {
    refreshProgress();
    // The tools list is on demand only: panes are small and the card already names the agent.
    if (!expanded) {
      ctx.ui.setWidget("subagent-tools", undefined);
      return;
    }
    ctx.ui.setWidget(
      "subagent-tools",
      (_tui: any, theme: any) => {
        const box = new Box(1, 0, (text: string) => theme.bg("toolSuccessBg", text));

        const label = subagentAgent || subagentName;
        const agentTag = label ? theme.bold(theme.fg("accent", `[${label}]`)) : "";
        const countInfo = theme.fg("dim", ` — ${toolNames.length} available`);
        const hint = theme.fg("muted", "  (Ctrl+Alt+O to collapse)");

        const toolList = toolNames
          .map((name: string) => theme.fg("dim", name))
          .join(theme.fg("muted", ", "));

        box.addChild(new Text(`${agentTag}${countInfo}${hint}\n${toolList}`, 0, 0));
        return box;
      },
      { placement: "aboveEditor" },
    );
  }

  let agentStarted = false;
  // Set when ask_question is called; suppresses auto-exit so the session stays
  // open while it waits for the orchestrator's reply. Cleared on `input` once
  // every pending question is answered (see remainingQuestions); `input` fires
  // both for a reply steered into the current run and for one starting a turn.
  let awaitingAnswer = false;
  // Ids (`q-N`) of the questions still waiting for an answer.
  let pendingQuestions = new Set<string>();
  // Persistent (non-auto-exit) children report each orchestrator-initiated turn
  // back via a `${sessionFile}.reports/` queue and stay open. The first turn is
  // the orchestrator's task; later turns count only when submitted from the
  // inbox (source "extension" + ORCHESTRATOR_MARKER). Turns the human types in
  // the pane stay silent.
  let reportPending = !autoExit;
  // Protocol v2 order the pending report answers (`re`). The first turn's
  // order comes from the parent via PI_SUBAGENT_ORDER; later ones from the inbox.
  const initialOrder = process.env.PI_SUBAGENT_ORDER || undefined;
  let openOrderId = initialOrder;
  // The card keeps showing the last order after its report.
  let cardOrder = initialOrder;
  // Order the orchestrator cancelled while it was running; its report says `cancelled`.
  let cancelRequested: string | undefined;
  let agentRunning = false;
  let initialTurnEnded = false;
  let inboxTimer: ReturnType<typeof setInterval> | null = null;
  // Set when an inbox message started a turn from idle, cleared on agent_start.
  // pi checks isStreaming only after async input handlers, so a second send in
  // that window would also try to start a turn and be dropped.
  // shortcut: expires after 10s in case the turn never starts (send failed); a smarter retry is only needed if that shows up in practice.
  let inboxStartingAt = 0;

  // Show widget + status bar on session start
  pi.on("session_start", (_event, ctx) => {
    recorder.sessionStart();
    const tools = pi.getAllTools();
    toolNames = tools.map((t) => t.name).sort();

    if (!scopedGoal && subagentAgent === "repo") {
      const first = ctx.sessionManager?.getBranch?.().find((entry) => entry.type === "message" && entry.message.role === "user");
      if (first?.type === "message" && first.message.role === "user") {
        const content = first.message.content;
        scopedGoal = workOrderGoal(typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join("\n"));
      }
    }
    // A resumed pane keeps the outcome it published before (e.g. READY TO CLOSE) until a new turn runs.
    const pane = process.env.TMUX_PANE;
    if (pane && !agentStarted && goalState === "ready") {
      try {
        const previous = execFileSync("tmux", ["show-options", "-pqv", "-t", pane, "@pi-child-phase"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
        if (previous === "done" || previous === "review") goalState = publishedPhase = previous;
      } catch {
        // Best effort: no tmux, or the option is unset.
      }
    }
    renderWidget(ctx, null);
    publishPhase();
    const badge = paneBadge(process.env.TMUX_PANE ?? "");
    // The card and pane border already carry the name; the footer only matches the pane colour.
    if (badge && ctx.hasUI) ctx.ui.setStatus("repo-child", `${badge.ansi}${badge.label}\x1b[0m`);

    // Orchestrator messages arrive through a file inbox, not tmux keystrokes,
    // so delivery never depends on what the pane UI is showing.
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    if (sessionFile && !inboxTimer) {
      // A child that died mid-send left its taken lines behind: they go first.
      const stale = listTakenFiles(`${sessionFile}.inbox`);
      if (stale.length) {
        try {
          requeueInFront(`${sessionFile}.inbox`, stale);
        } catch {
          // Files stay put; the parent reports them as undelivered on close.
        }
      }
      inboxTimer = setInterval(() => inboxTick(sessionFile, ctx), 500);
    }
  });

  const closeOrder = (sessionFile: string, re: string, status: NonNullable<OrderReport["status"]>, report: string) =>
    queueReport(sessionFile, { v: 2, re, state: "report", status, report, aborted: false });

  /** Act on a drained inbox batch; returns the orders that must wait for a later turn. */
  function deliverInbox(sessionFile: string, messages: InboxMessage[], ctx: any, idle: boolean, canStartOrder: boolean): InboxMessage[] {
    let orders = messages.filter((message) => message.kind === "order");
    for (const cancel of messages.filter((message) => message.kind === "cancel")) {
      const re = cancel.re!;
      if (re === openOrderId && (reportPending || autoExit) && agentRunning) {
        cancelRequested = re;
        ctx.abort?.();
      } else if (re === openOrderId && reportPending) {
        // Parked on its order (waiting for an answer): close it now.
        reportPending = false;
        awaitingAnswer = false;
        pendingQuestions = new Set();
        openOrderId = undefined;
        closeOrder(sessionFile, re, "cancelled", `Order ${re} cancelled while waiting for an answer.`);
        goalState = "ready";
        publishPhase();
      } else if (orders.some((order) => order.id === re)) {
        orders = orders.filter((order) => order.id !== re);
        closeOrder(sessionFile, re, "cancelled", `Order ${re} cancelled before it started.`);
      } else {
        closeOrder(sessionFile, re, "unknown-order", `No open or queued order ${re}; cancel ignored.`);
      }
    }
    for (const info of messages.filter((message) => message.kind === "info")) {
      pi.sendMessage({ customType: "orchestrator_info", content: formatInboxMessage(info), display: true }, { deliverAs: "nextTurn" });
    }
    const answers = messages.filter((message) => message.kind === "answer");
    // One user message per tick: several sends in one tick race each other.
    if (answers.length) {
      pi.sendUserMessage(answers.map(formatInboxMessage).join("\n\n"), { deliverAs: idle ? "followUp" : "steer" });
      if (idle) inboxStartingAt = Date.now();
      return orders;
    }
    if (!canStartOrder || !orders.length) return orders;
    // One order per turn: the next one waits for this one's report.
    const [order, ...rest] = orders;
    openOrderId = order.id;
    if (order.id) cardOrder = order.id;
    cancelRequested = undefined;
    if (!autoExit) reportPending = true;
    if (order.id) queueReport(sessionFile, { v: 2, re: order.id, state: "accepted" });
    pi.sendUserMessage(formatInboxMessage(order), { deliverAs: "followUp" });
    if (idle) inboxStartingAt = Date.now();
    return rest;
  }

  function inboxTick(sessionFile: string, ctx: any) {
    // Answers and info may arrive mid-run; persistent children start orders only when idle.
    if (!autoExit && !agentStarted) return;
    if (Date.now() - inboxStartingAt < 10_000) return;
    const idle = ctx.isIdle();
    // Pi can run queued follow-ups inside the same agent loop: wait for the
    // previous order's report so each persistent work order gets its own.
    const canStartOrder = autoExit || (initialTurnEnded && idle && !reportPending);
    if (!inboxHasWork(sessionFile, canStartOrder)) return;
    drainInbox(sessionFile, (messages) => deliverInbox(sessionFile, messages, ctx, idle, canStartOrder));
  }

  // P-10: orders the human already took over; the orchestrator hears once per order.
  const takenOver = new Set<string>();
  /** Tell the orchestrator (display-only) when the human types into a child mid-order, answers to a question included. */
  function noteTakeover(fromOrchestrator: boolean) {
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    const re = openOrderId;
    if (fromOrchestrator || !agentStarted || !sessionFile || !re || !(autoExit || reportPending) || takenOver.has(re)) return;
    takenOver.add(re);
    try {
      queueReport(sessionFile, { v: 2, re, state: "takeover", report: `User took over during ${re}` });
    } catch {} // Notice only: the human's turn must not fail on it.
  }

  pi.on("input", (event) => {
    recorder.input();
    const text = String((event as any)?.text ?? "");
    const fromOrchestrator = (event as any)?.source === "extension" && text.startsWith(ORCHESTRATOR_MARKER);
    noteTakeover(fromOrchestrator);
    if (!autoExit) {
      if (fromOrchestrator) {
        // An answer continues the open order; only an order opens a report.
        if (isOrderText(text)) {
          reportPending = true;
          const goal = subagentAgent === "repo" ? workOrderGoal(text.replace(/^\[orchestrator[^\]]*\]\s?/, "")) : "";
          if (goal) scopedGoal = goal;
        }
      }
      // A human prompt on an idle session is their own turn. Mid-run human
      // steers don't cancel an orchestrator turn's report, and neither does a
      // human answering a pending ask_question: that turn finishes the work order.
      else if (agentStarted && !agentRunning && !awaitingAnswer) reportPending = false;
    }
    // A submitted message is the orchestrator's (or a human's) reply — the
    // pending ask_question has been answered, however it was delivered. Clear
    // here, not only on agent_start, because a reply steered in *mid-run* is
    // absorbed into the current run (pi's `steer` behavior injects it before
    // the next LLM call): no new agent_start fires, so without this the flag
    // would stay set and agent_end would park the session as `waiting` even
    // though the answer already arrived and was consumed. (The `input` event
    // fires for mid-run steers because prompt() emits it before queueing.)
    // With several questions pending, answers tagged `re q-N` clear only theirs.
    pendingQuestions = remainingQuestions(text, fromOrchestrator, pendingQuestions);
    awaitingAnswer = pendingQuestions.size > 0;
  });

  pi.on("before_agent_start", () => {
    recorder.beforeAgentStart();
  });

  pi.on("agent_start", (_event, ctx) => {
    goalState = "working";
    publishPhase();
    if (ctx?.hasUI) renderWidget(ctx, null);
    inboxStartingAt = 0;
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    if (!agentStarted && initialOrder && sessionFile) {
      try {
        queueReport(sessionFile, { v: 2, re: initialOrder, state: "accepted" });
      } catch {}
    }
    agentStarted = true;
    agentRunning = true;
    recorder.agentStart();
  });

  pi.on("agent_end", (event, ctx) => {
    initialTurnEnded = true;
    agentRunning = false;
    const messages = (event as any).messages as any[] | undefined;

    // Report to the orchestrator without exiting. Skip while an ask_question is
    // pending (the question already went up; the reply re-arms the report).
    const reportFile = process.env.PI_SUBAGENT_SESSION;
    const aborted = !shouldAutoExitOnAgentEnd(messages);
    let reportStatus: ReportStatus | undefined;
    const cancelled = !!cancelRequested && cancelRequested === openOrderId;
    const errorInfo = findLatestAssistantError(messages);
    if (cancelled) {
      awaitingAnswer = false;
      pendingQuestions = new Set();
    }
    if (((!autoExit && reportPending && !awaitingAnswer) || cancelled) && reportFile) {
      reportPending = false;
      const re = openOrderId;
      openOrderId = cancelRequested = undefined;
      try {
        const text = lastAssistantText(messages) || "(no assistant text)";
        const fields = parseReportFields(text);
        if (cancelled) fields.status = "cancelled";
        else if (errorInfo && fields.status === "unknown") fields.status = "failed";
        queueReport(reportFile, { v: 2, ...(re ? { re } : {}), state: "report", ...(cancelled ? { status: "cancelled" as const } : {}), report: text, aborted, fields });
        reportStatus = fields.status;
      } catch {
        // Best effort — the human can still relay the result manually.
      }
    }
    goalState = childPhase({
      running: false,
      awaitingAnswer,
      aborted,
      failed: !!errorInfo,
      reportStatus,
      inboxPending: !!reportFile && existsSync(`${reportFile}.inbox`),
    });
    if (ctx?.hasUI) renderWidget(ctx, null);
    // Never shut down while this session still has work in flight:
    //  - awaitingAnswer: an ask_question is pending the orchestrator's reply.
    //  - runningChildrenCount(): this subagent spawned its own children and is
    //    waiting for their results (delivered as steered turns). Exiting now
    //    would strand those children and drop their results.
    // In both cases the session parks as `waiting` and resumes when the next
    // turn lands.
    const hasPendingChildren = runningChildrenCount() > 0;
    const shouldExit =
      !awaitingAnswer &&
      !hasPendingChildren &&
      autoExit &&
      shouldAutoExitOnAgentEnd(messages);

    if (shouldExit) {
      // Surface stopReason: "error" turns (auto-retry exhausted, provider
      // overload, etc.) to the parent via the .exit sidecar so the watcher
      // can report a clear failure with the underlying error message.
      // Without this the parent would only see exit code 0 and a stale
      // assistant message, mistaking the crash for a successful completion.
      const sessionFile = process.env.PI_SUBAGENT_SESSION;
      if (errorInfo && sessionFile) {
        try {
          writeFileSync(
            `${sessionFile}.exit`,
            JSON.stringify({
              type: "error",
              errorMessage: errorInfo.errorMessage,
              stopReason: errorInfo.stopReason,
            }),
          );
        } catch {
          // Best effort — even without the sidecar, watcher's session-file
          // fallback can still recover the errorMessage.
        }
      }

      recorder.agentEndDone();
      ctx.shutdown();
      return;
    }

    recorder.agentEndWaiting();
    // Auto-exit children stay `working` until they close themselves.
    publishPhase();
  });

  pi.on("turn_start", (event) => {
    recorder.turnStart((event as any).turnIndex);
  });

  pi.on("turn_end", (event) => {
    recorder.turnEnd((event as any).turnIndex);
  });

  pi.on("before_provider_request", () => {
    recorder.beforeProviderRequest();
  });

  pi.on("after_provider_response", () => {
    recorder.afterProviderResponse();
  });

  pi.on("message_update", (event) => {
    recorder.messageUpdate((event as any).assistantMessageEvent?.type, event.message);
  });

  pi.on("tool_execution_start", (event) => {
    recorder.toolExecutionStart((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_call", (event) => {
    recorder.toolCall((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_execution_update", (event) => {
    recorder.toolExecutionUpdate((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_result", (event) => {
    recorder.toolResult((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_execution_end", (event) => {
    recorder.toolExecutionEnd((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("session_shutdown", (event) => {
    if (inboxTimer) clearInterval(inboxTimer);
    inboxTimer = null;
    borderSpinner.stop();
    recorder.sessionShutdown((event as any).reason);
  });

  // Toggle expand/collapse with Ctrl+Alt+O
  const toggleTools = (ctx: ExtensionContext) => {
    expanded = !expanded;
    renderWidget(ctx, null);
  };
  pi.registerShortcut("ctrl+alt+o", { description: "Toggle subagent tools widget", handler: toggleTools });

  // /flock in a child pane: an `inChild` state makes runFlock use only these three host methods.
  const childState = () => ({ inChild: { repo: subagentAgent === "repo", toolsShown: expanded }, children: [], flockOn: false, autoApprove: false });
  const flockHost: Pick<FlockHost, "state" | "progress" | "toggleTools"> = {
    state: childState,
    progress: (ctx) => showProgress(ctx, progressState()),
    toggleTools,
  };
  const openFlock = (args: string, ctx: ExtensionContext) => runFlock(args, ctx, flockHost as FlockHost);
  pi.registerCommand("flock", {
    description: "Flock menu: progress, tools list",
    getArgumentCompletions: (prefix) => flockCompletions(prefix, childState(), () => []),
    handler: openFlock,
  });
  pi.registerShortcut(FLOCK_SHORTCUT, { description: "Open the /flock menu", handler: (ctx) => openFlock("", ctx) });

  /**
   * U-8: ask the human in a dialog in this pane and block until they answer. The pane
   * shows `question` (amber pulse, border `●`, bell once); the lead gets display-only notes.
   */
  async function askUserInPane(ui: any, sessionFile: string, question: QueuedQuestion, signal?: AbortSignal) {
    const { id, re } = question;
    const note = (payload: Omit<UserQuestionNote, "v">) => {
      try {
        queueReport(sessionFile, { v: 2, ...(re ? { re } : {}), ...payload } as UserQuestionNote);
      } catch {} // Notice only: the dialog must still open.
    };
    if (!dialogsOpen++) phaseBeforeDialog = goalState;
    goalState = "question";
    publishPhase();
    refreshProgress();
    ringBell(`${question.name} asks you: ${oneLine(question.question).slice(0, 120)}`);
    note({ state: "asked-user", id, question: question.question, report: `asks YOU in its pane ${id}${re ? ` (re ${re})` : ""}: ${question.question}` });
    let answer: string | undefined;
    try {
      answer = await askInPane(ui, question, signal);
    } finally {
      if (!--dialogsOpen) goalState = phaseBeforeDialog;
      publishPhase();
      refreshProgress();
      note({ state: "user-answered", id, ...(answer !== undefined ? { answer } : {}), report: answer !== undefined ? `answered ${id}: ${oneLine(answer).slice(0, 200)}` : `${id} cancelled by the user` });
    }
    return {
      content: [{ type: "text" as const, text: answer !== undefined ? `User answered: ${answer}` : "User cancelled the question." }],
      details: { id, ...(re ? { re } : {}), audience: "user" as const, question: question.question, ...(answer !== undefined ? { answer } : { cancelled: true }) },
    };
  }

  pi.registerTool({
    name: "ask_question",
    label: "ask_question",
    description:
      "Ask the orchestrator (the parent agent that spawned you) or the human user a single question. " +
      "Use this when requirements are ambiguous, a decision would materially affect your work, you're blocked, " +
      "or you need information or confirmation you don't have. Prefer asking over guessing. " +
      "Set `audience: \"user\"` when only the human user can decide (preferences, approvals, product or risk calls): " +
      "a dialog opens in your own pane and the tool returns the user's answer (`User answered: …` or `User cancelled the question.`). " +
      "When the answer is a choice, pass `options` (up to 6, the user can still type their own) and `multiSelect` if several may apply. " +
      "The default `audience: \"orchestrator\"` returns a question id (`q-N`) at once; stop and wait, the reply arrives as your next message `[orchestrator answer re q-N]`. " +
      "Ask exactly one question per call; make separate calls for unrelated questions.",
    promptSnippet:
      "Use this tool to ask the orchestrator (or, with audience \"user\", the human in a dialog in your pane) one clarifying, missing-requirement, preference, or decision question before continuing — instead of guessing.",
    promptGuidelines: [
      "Ask exactly one question per tool call.",
      "If you need answers to multiple things, make separate ask_question calls instead of bundling them.",
      "Prefer this tool over guessing when requirements, preferences, or implementation choices are unclear.",
      "Use it when multiple valid paths exist and the right one depends on the orchestrator's intent.",
      "Give enough context in the question that the orchestrator can answer without re-reading your whole task.",
      "Use audience \"user\" when only the human can decide; it opens a dialog in your pane and the tool result is their answer. The default is \"orchestrator\".",
      "Offer `options` when the answer is a choice (max 6, short labels, optional description); the user can always type their own answer.",
      "Use multiSelect: true only when several options may apply together.",
      "After an orchestrator question, stop and wait — the reply will arrive as your next message, tagged with the question id (`re q-N`).",
    ],
    parameters: Type.Object({
      question: Type.String({
        description:
          "The single freeform question. Include enough context to answer it directly.",
      }),
      audience: Type.Optional(Type.Union([Type.Literal("orchestrator"), Type.Literal("user")], {
        description:
          "Who must decide: \"orchestrator\" (default) answers itself; \"user\" asks the human user in a dialog in your pane and returns their answer.",
      })),
      options: Type.Optional(Type.Array(Type.Object({
        label: Type.String({ description: "Short answer the user can pick." }),
        description: Type.Optional(Type.String({ description: "Optional detail shown next to the option." })),
      }), {
        maxItems: 6,
        description: "Optional choices (max 6). Omit for a free-text answer; the user can always type their own.",
      })),
      multiSelect: Type.Optional(Type.Boolean({ description: "Allow picking several options; the answer lists them joined with \", \"." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const sessionFile = process.env.PI_SUBAGENT_SESSION;
      if (!sessionFile) {
        throw new Error(
          "ask_question is only available in subagent contexts. " +
            "PI_SUBAGENT_SESSION environment variable is not set.",
        );
      }

      // Keep the session open: suppress auto-exit for this turn and park in the
      // "waiting" phase. The parent's watcher picks up the `.ask.d/` signal and
      // notifies the orchestrator, who replies via subagent_message.
      const audience: QuestionAudience = params.audience === "user" ? "user" : "orchestrator";
      const options = (params.options ?? [])
        .map(({ label, description }) => ({ label: label.trim(), ...(description?.trim() ? { description: description.trim() } : {}) }))
        .filter(({ label }) => label)
        .slice(0, 6);
      const id = nextQuestionId(sessionFile);
      const re = openOrderId;
      const question: QueuedQuestion = {
        v: 2,
        id,
        ...(re ? { re } : {}),
        audience,
        name: process.env.PI_SUBAGENT_NAME ?? "subagent",
        agent: process.env.PI_SUBAGENT_AGENT ?? "",
        question: params.question,
        ...(options.length ? { options, ...(params.multiSelect ? { multiSelect: true } : {}) } : {}),
      };
      // The human sees this pane: ask them here. Headless children route it through the lead.
      if (audience === "user" && ctx?.hasUI) return askUserInPane(ctx.ui, sessionFile, question, signal);
      awaitingAnswer = true;
      pendingQuestions.add(id);
      recorder.askQuestion();
      // Queued, not a single file: several calls in one turn must not overwrite each other.
      queueQuestion(sessionFile, question);

      return {
        content: [
          {
            type: "text",
            text:
              `Question ${id} sent to the ${audience === "user" ? "user (via the orchestrator; this pane has no UI)" : "orchestrator"}. ` +
              "Stop here and wait — do not continue working or assume an answer. " +
              `Their reply will arrive as your next message, tagged \`re ${id}\`.`,
          },
        ],
        details: { id, ...(re ? { re } : {}), audience, question: params.question },
      };
    },

    renderCall(args, theme) {
      const text =
        theme.fg("toolTitle", theme.bold("ask_question ")) +
        ((args as any).audience === "user" ? theme.fg("warning", "→ user ") : "") +
        theme.fg("muted", String((args as any).question ?? ""));
      return new Text(text, 0, 0);
    },
  });

}
