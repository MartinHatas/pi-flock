import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { OrderMeta } from "../../miniapp/shared/snapshot.ts";
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { formatInboxMessage, inboxPending, queueInboxMessage, scanInbox } from "./child-inbox.ts";
import { reportGist, workOrderAcceptance, workOrderGoal, workOrderSection } from "./child-report.ts";
import type { ReportedStep } from "./palette.ts";
import { contractConsumers, contractRelayNote, deliverQuestions, deliverReports, enqueue, readReportSeq, formatReportChip, COMPACT_FAILURES, isCloseEnvelope, isInboxNote, isCompacted, isInternalContract, isOrderAck, isShellTimeout, isTakeover, isUserQuestionNote, MESSAGE_KINDS, parseInboxLine, queuedFiles, writeAtomic, type CloseEnvelope, type ClosePlan, type CompactFailure, type InboxMessage, type InboxNote, type MessageKind, type OrderReport, type OrderTakeover, type UserQuestionNote, userQuestionLine } from "./reports.ts";
import { dueReminderItems, loadReminderConfig } from "./reminders.ts";
import { canWrite, fixedReview, gateReport, gateTrailer, heldReports, holdsReport, reviewDelivered, type ReviewChip } from "./review.ts";
import { ringBell } from "./tmux.ts";
import { resolveCommit } from "./report-diff.ts";
import { allocateMessageId, closedChildren, getSessionId, readNameRegistry, readSubagentLoadout, recordLastReport } from "./session.ts";
import { createStatusState, forceStatusAfterInterrupt } from "./status.ts";
import { formatElapsed, formatTokens } from "./renderers.ts";
import { humanIds, oneLine, wholeDuration } from "./display.ts";
import { markSeen, recordEvent, recordMessage } from "./events.ts";
import {
  childWriter,
  live,
  observeRunningSubagent,
  ownsSession,
  sendOwn,
  PANE_CLOSED,
  runningSubagents,
  updateWidget,
  type OrderRecord,
  type OrderState,
  type RunningSubagent,
  type SubagentResult,
} from "./state.ts";

const ORDER_STATES = new Set<string>(["queued", "accepted", "reported", "cancelled"]);

/** Orders of a child, restored from `${sessionFile}.orders.json` (written by the parent) on first use. */
type OrderTracking = Pick<RunningSubagent, "sessionFile" | "orders">;

export function childOrders(running: OrderTracking): Map<string, OrderRecord> {
  if (running.orders) return running.orders;
  running.orders = new Map();
  try {
    const saved = JSON.parse(readFileSync(`${running.sessionFile}.orders.json`, "utf8"));
    for (const [id, value] of Object.entries(saved ?? {})) {
      // `"accepted"` (older files) or `{ state, goal?, text?, acceptance?, failureSemantics?, fixes? }`.
      const { state, goal, text, acceptance, failureSemantics, fixes } = typeof value === "string" ? { state: value } : (value as { state?: unknown; goal?: unknown; text?: unknown; acceptance?: unknown; failureSemantics?: unknown; fixes?: unknown }) ?? {};
      if (!ORDER_STATES.has(state as string)) continue;
      const str = (field: unknown) => (typeof field === "string" && field ? field : undefined);
      running.orders.set(id, { state: state as OrderState, goal: str(goal), text: str(text), ...(str(acceptance) ? { acceptance: str(acceptance) } : {}), ...(str(failureSemantics) ? { failureSemantics: str(failureSemantics) } : {}), ...(fixes === null || str(fixes) ? { fixes: str(fixes) ?? null } : {}) });
    }
  } catch {}
  return running.orders;
}

/** An order's first non-blank line on one line, cut to 120 characters: what the dashboard shows for it. */
export function orderFirstLine(text: string): string {
  const line = oneLine(text.split("\n").find((part) => part.trim()) ?? "");
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/**
 * Record an order's state; `text` (the order as sent) stores its `Goal:` line and first line for the dashboard.
 * Read-modify-write of the ledger on disk: another record of the same child (an earlier launch's late report,
 * confirmed after a reopen) must not write back its stale copy (A2-4). RB-2: an order created (queued, with its text)
 * for a named child records the review it fixes, or `fixes: null`.
 */
export function setOrderState(running: OrderTracking & Partial<Pick<RunningSubagent, "name" | "registryDir">>, id: string, state: OrderState, text?: string): void {
  running.orders = undefined;
  const orders = childOrders(running);
  // A terminal state never goes back to open (late or duplicate ack).
  const current = orders.get(id);
  if ((current?.state === "reported" || current?.state === "cancelled") && (state === "queued" || state === "accepted")) return;
  const goal = text === undefined ? "" : workOrderGoal(text);
  const first = text === undefined ? "" : orderFirstLine(text);
  // The Acceptance section feeds a review of the order's work (review.ts).
  const acceptance = (text === undefined ? "" : workOrderAcceptance(text)) || current?.acceptance;
  const failureSemantics = (text === undefined ? "" : workOrderSection(text, "failure semantics")) || current?.failureSemantics;
  const fixes = current ? current.fixes : state === "queued" && text !== undefined && running.name ? fixedReview(running.registryDir, running.name, text) ?? null : undefined;
  orders.set(id, { state, goal: goal || current?.goal, text: first || current?.text, ...(acceptance ? { acceptance } : {}), ...(failureSemantics ? { failureSemantics } : {}), ...(fixes !== undefined ? { fixes } : {}) });
  try {
    // `{ state, goal?, text?, acceptance?, failureSemantics?, fixes? }`, or just the state when it has none; JSON drops the undefined ones.
    const saved = Object.fromEntries([...orders].map(([order, record]) => [order, record.goal || record.text || record.acceptance || record.failureSemantics || record.fixes !== undefined ? record : record.state]));
    writeFileSync(`${running.sessionFile}.orders.json`, JSON.stringify(saved));
  } catch {} // Tracking only: delivery never depends on it.
}

/** The child's current scoped goal: from the latest started order that had a `Goal:` line, as the child keeps it. */
export function currentOrderGoal(running: OrderTracking): string | undefined {
  return [...childOrders(running).values()].filter(({ state, goal }) => (state === "accepted" || state === "reported") && goal).at(-1)?.goal;
}

/** Open orders of a child: the accepted ones (oldest first) and the queued ones. */
export function openOrders(running: Pick<RunningSubagent, "sessionFile" | "orders">): { accepted: string[]; queued: string[] } {
  const entries = [...childOrders(running)];
  return {
    accepted: entries.filter(([, { state }]) => state === "accepted").map(([id]) => id),
    queued: entries.filter(([, { state }]) => state === "queued").map(([id]) => id),
  };
}

/** Compact widget label: `wo-7`, `wo-7 +2 queued`, or `+1 queued`. */
export function openOrdersLabel(running: Pick<RunningSubagent, "sessionFile" | "orders">): string {
  const { accepted, queued } = openOrders(running);
  return [accepted.at(-1), queued.length ? `+${queued.length} queued` : ""].filter(Boolean).join(" ");
}

/** Next `wo-N` / `m-N` id for a child: from its registry entry, else (no registry) an in-memory counter. Throws when a registry-backed child has no entry or its counter can't be saved. */
function nextMessageId(running: Pick<RunningSubagent, "name" | "registryDir" | "idSeq">, kind: MessageKind): string {
  const counter = kind === "order" ? "order" : "message";
  if (running.registryDir) return allocateMessageId(running.registryDir, running.name, counter);
  running.idSeq ??= { order: 0, message: 0 };
  return `${counter === "order" ? "wo" : "m"}-${++running.idSeq[counter]}`;
}

export function resolveRunningByName(name: string):
  | { running: RunningSubagent }
  | { error: string } {
  const requestedName = name.trim();
  if (!requestedName) {
    return { error: "Provide the exact display name of a running subagent." };
  }

  const matches = Array.from(runningSubagents.values()).filter((running) => running.name === requestedName);
  if (matches.length === 1) return { running: matches[0] };
  if (matches.length === 0) {
    const names = Array.from(runningSubagents.values()).map((r) => r.name);
    const hint = names.length
      ? ` Currently running: ${[...new Set(names)].join(", ")}.`
      : " No subagents are currently running.";
    return { error: `No running subagent named "${requestedName}".${hint}` };
  }

  const candidates = matches.map((running) => `${running.name} [${running.id}]`).join(", ");
  return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
}

/**
 * Deliver a follow-up message to a running subagent. Pi children get it via
 * their inbox, one file per message (submitted by subagent-done.ts as a follow-up
 * turn) so it survives whatever the pane UI is doing — open selectors, half
 * typed input, scrolled views.
 */
export function steerSubagent(
  running: RunningSubagent,
  message: string,
  envelope: { id: string; kind: MessageKind; re?: string; pane?: true; from?: "miniapp" } = { id: "", kind: "order" },
): { ok: true } | { error: string } {
  const text = message.trim();
  try {
    const { id, kind, re, pane, from } = envelope;
    queueInboxMessage(running.sessionFile, { v: 2, ...(id ? { id } : {}), kind, ...(re ? { re } : {}), text, ...(pane ? { pane, ...(from ? { from } : {}) } : {}) });
    return { ok: true };
  } catch (error: any) {
    return {
      error:
        `Failed to deliver message to subagent "${running.name}": ` +
        `${error?.message ?? String(error)}`,
    };
  }
}

/** Validate `kind`/`re` of a subagent_message call; an error text, or undefined when valid. */
export function messageKindError(kind: string, re: string | undefined, message: string): string | undefined {
  if (!(MESSAGE_KINDS as readonly string[]).includes(kind)) return `Unknown kind "${kind}". Use one of: ${MESSAGE_KINDS.join(", ")}.`;
  if (kind === "cancel" && !re) return "`re` is required for kind cancel: the id of the order to cancel (e.g. wo-7).";
  if (kind !== "cancel" && !message) return "`message` is required to steer a running subagent.";
  return undefined;
}

/** Tool result text for a queued message; states its id so the orchestrator can match the report. */
function queuedMessageText(name: string, id: string, kind: MessageKind, re?: string): string {
  switch (kind) {
    case "info": return `Info ${id} queued for "${name}". The child sees it on its next turn; no turn, no report.`;
    case "answer": return `Answer ${id}${re ? ` re ${re}` : ""} queued for "${name}". It continues the child's current order; no new report.`;
    case "cancel": return `Cancel ${id} for ${re} queued for "${name}". Expect one report on ${re}: status cancelled, or unknown-order if it is not open.`;
    default: return `Order ${id} queued for "${name}". It starts after the child's current order; expect exactly one report on ${id}.`;
  }
}

/** `from`: a pane answer's source when not Telegram (TG-7 M2: the Mini App), for the child's wording. */
export function handleSubagentSteer(params: { name?: string; message?: string; kind?: string; re?: string; pane?: true; from?: "miniapp" }) {
  const message = params.message?.trim() ?? "";
  const kind = (params.kind ?? "order") as MessageKind;
  const re = params.re?.trim() || undefined;
  const invalid = messageKindError(kind, re, message);
  if (invalid) return { content: [{ type: "text" as const, text: invalid }], details: { error: invalid } };

  const resolved = resolveRunningByName(params.name ?? "");
  if ("error" in resolved) {
    return {
      content: [{ type: "text" as const, text: resolved.error }],
      details: { error: resolved.error },
    };
  }

  const running = resolved.running;
  const now = Date.now();
  observeRunningSubagent(running, now);

  let messageId: string;
  try {
    messageId = nextMessageId(running, kind);
  } catch (error: any) {
    // A2-8: an id that wasn't saved would be handed out again; nothing is sent.
    const text = `Message not sent to "${running.name}": could not save its id in ${running.registryDir} (${error?.code ?? error?.message ?? error}). Retry.`;
    return { content: [{ type: "text" as const, text }], details: { error: text, id: running.id, name: running.name } };
  }
  const steer = steerSubagent(running, message, { id: messageId, kind, re, ...(params.pane && kind === "answer" ? { pane: params.pane, ...(params.from ? { from: params.from } : {}) } : {}) });
  if ("error" in steer) {
    return {
      content: [{ type: "text" as const, text: steer.error }],
      details: { error: steer.error, id: running.id, name: running.name },
    };
  }
  if (kind === "order") setOrderState(running, messageId, "queued", message);
  running.autoCloseWait = "message";
  const info = kind === "info" ? orderFirstLine(message) : undefined;
  // Read after the send: a report the child wrote meanwhile counts as answered (calm), never the other way round.
  const seq = childReportSeq(running);
  recordReply(running, info === undefined ? "turn" : "info", seq, info, now);
  // Mirrors the child: an answer `re q-N` settles that question; any other answer, order or cancel settles all.
  if (kind !== "info") {
    if (kind === "answer" && re && running.questions?.has(re)) running.questions.delete(re);
    else running.questions?.clear();
  }

  running.statusState = forceStatusAfterInterrupt(running.statusState, now);
  updateWidget();

  return {
    content: [{ type: "text" as const, text: queuedMessageText(running.name, messageId, kind, re) }],
    details: { id: running.id, name: running.name, status: "steered", messageId, kind, ...(re ? { re } : {}), ...(info !== undefined ? { text: info } : {}), seq },
  };
}

/**
 * The user messages a child from the `/flock` dashboard: the exact subagent_message
 * path (ids, envelope, orders.json, inbox, question tracking), then a display-only
 * note so the lead's model sees it on its next turn.
 */
/** `meta` (MA-2): an order made of diff comments in the Mini App, kept on its event. */
/** `writer` (SC-2): the lead session the send comes from; once another is current nothing is sent. */
export function sendUserMessage(params: { name: string; kind: MessageKind; message: string; re?: string; pane?: true; from?: "miniapp"; meta?: OrderMeta }, writer: ExtensionAPI | null = live.pi) {
  const { meta, ...send } = params;
  if (!ownsSession(writer, `flock_user_message to ${params.name}`)) {
    const text = `Message not sent to "${params.name}": its lead session ended.`;
    return { content: [{ type: "text" as const, text }], details: { error: text, name: params.name } };
  }
  const result = handleSubagentSteer(send);
  const details = result.details as { error?: string; name?: string; messageId?: string; seq?: number };
  if (details.error) return result;
  noteUserMessage({ name: details.name!, kind: params.kind, id: details.messageId!, re: params.re, text: params.message, seq: details.seq, ...(meta ? { meta } : {}) }, writer);
  return result;
}

/** The lead's quiet note for a message the user sent from the dashboard: its first line only, no turn; `full` keeps the whole text for the dashboard timeline. */
/** `seq`: the report it answers (RX-1), so a lead reload can tell. */
/** `writer` (SC-2): the lead session the send was made in (a reopen ends after its launch); dropped once another is current. */
export function noteUserMessage(note: { name: string; kind: MessageKind; id: string; re?: string; text: string; reopened?: boolean; seq?: number; meta?: OrderMeta }, writer: ExtensionAPI | null = live.pi) {
  const { name, kind, id, re, reopened, seq } = note;
  const firstLine = note.text.trim().split("\n")[0];
  const message = {
    customType: "flock_user_message",
    content: `${reopened ? `You reopened "${name}" with order ${id}` : `You sent ${kind} ${id}${re ? ` re ${re}` : ""} to "${name}"`}${firstLine ? `: ${firstLine}` : ""}`,
    display: true,
    details: { name, kind, id, ...(re ? { re } : {}), ...(reopened !== undefined ? { reopened } : {}), text: firstLine, ...(note.text.trim() !== firstLine ? { full: note.text.trim() } : {}), ...(seq !== undefined ? { seq } : {}) },
  };
  if (!sendOwn(writer, message, { triggerTurn: false })) return;
  recordMessage(message, note.meta ? { meta: note.meta } : {}, writer);
  // DX-3: the user's own send is nothing new to them.
  markSeen(name, undefined, writer);
}

/**
 * Spawn into a cwd/intent already held by a running child: reuse it only when
 * the caller named it or gave no name; a different name is an error so the
 * work order never lands in a child the caller did not ask for.
 */
export function handleOccupiedSpawn(
  params: { name?: string; task: string },
  existing: { name: string },
  cwd: string,
) {
  const requested = params.name?.trim();
  if (requested && requested !== existing.name) {
    const err =
      `Directory ${cwd} already has running child "${existing.name}". Send the order to it with ` +
      `subagent_message({ name: "${existing.name}" }), or spawn with a distinct intent (new worktree) or worktree: true.`;
    return { content: [{ type: "text" as const, text: err }], details: { error: "occupied", existing: existing.name } };
  }
  const result = handleSubagentSteer({ name: existing.name, message: params.task });
  if ("error" in result.details) return result;
  return {
    content: [{ type: "text" as const, text: `Reused running child "${existing.name}" in ${cwd}; no new pane. ${result.content[0].text}` }],
    details: { ...result.details, status: "steered" as const, reused: true },
  };
}

const reminderConfig = loadReminderConfig();

/** P-9: wake the orchestrator once per long-unanswered question or idle open order (interactive children too). */
export function sendDueReminders(pi: ExtensionAPI, now: number, phases: Map<string, string>, config = reminderConfig): void {
  const lines: string[] = [];
  const about = new Set<string>();
  for (const running of runningSubagents.values()) {
    const open = openOrders(running).accepted.at(-1);
    // A2-35: an order whose report is queued or on its way to a busy lead is not idle without a report.
    const order = open && !reportsInFlight(running.sessionFile).has(open) ? open : undefined;
    const phase = phases.get(running.surface);
    // Settled phases mean the child got its answers (e.g. the human answered in the pane).
    if (phase && phase !== "question" && phase !== "working") running.questions?.clear();
    const questions = [...(running.questions ?? [])].map(([id, { re, inPane, delivered }]) => ({ id, re, inPane, pending: !inPane && !delivered }));
    for (const { line, question } of dueReminderItems(running.reminders ??= new Map(), { name: running.name, phase, order, questions }, now, config)) {
      // A question open in the child's pane is the user's: toast and bell in the lead, never a model steer.
      // DX-5: a feed event, not a toast; the panel row and the bell keep it in sight.
      if (question && running.questions?.get(question)?.inPane) {
        recordEvent({ kind: "status", level: "warn", child: running.name, re: question, text: `⏰ ${humanIds(line)} Answer it in its pane: /fl → f.` }, pi);
        ringBell(`${running.name} still waits for your answer in its pane`);
      } else {
        lines.push(line);
        about.add(running.name);
      }
    }
  }
  if (!lines.length) return;
  const message = { customType: "subagent_status", content: lines.join("\n"), display: true, details: { lines, overflow: 0 } };
  pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
  recordMessage(message, about.size === 1 ? { child: [...about][0] } : {}, pi);
  updateWidget();
}

/**
 * A2-4: what a child queued for the lead (report, question, note, close note)
 * takes effect, and its file goes, only once its envelope (the file name, in
 * `details.envelope`) is in the lead's session. One drain sends them. A
 * message that starts a turn goes only while the lead is idle, one at a time:
 * Pi keeps a steer sent to a busy lead in memory, where Esc drops it or a later
 * run takes it, so it could be neither confirmed nor resent safely. A
 * display-only one goes any time (Pi appends it when the turn ends). A sent
 * message is lost once a lead run settled after it without it in the session
 * (Esc came before it was appended), or no run took it up in time (its run
 * failed to start); see inFlight. Then it is sent again, up to
 * HANDOFF_SENDS times in all. After a lead restart the files are read again:
 * one already in the session takes effect without a resend.
 */
/** `rebuild`: the message as it reads now, made again before every send (a report's review line follows its decision). */
/** `writer` (SC-2): the lead session the child's work belongs to; another session never gets it (the file stays for its next scan). */
type Handoff = ParentMessage & { writer: ExtensionAPI | null; file: string; sessionFile: string; re?: string; apply: () => void; settled?: () => ParentMessage | undefined; rebuild?: () => ParentMessage; sends: number; attempt?: { settles: number; at: number }; gaveUp?: boolean };
const handoffs = new Map<string, Handoff>();
const HANDOFF_SENDS = 3;
const HANDOFF_RETRY_MS = 1000;
/** A child's terminal messages: they reach the lead in the order queued (drainHandoffs). */
const TERMINAL = new Set(["subagent_report", "subagent_result", "subagent_undelivered", "subagent_review"]);
/** UC-1: the terminal messages that close a child (close note, result card, a reviewer's verdict), whatever closed it. */
const CLOSES = new Set(["subagent_result", "subagent_undelivered", "subagent_review"]);
/** A send no lead run took up (its run failed to start) counts as lost after this long. */
const ATTEMPT_TIMEOUT_MS = 30_000;
let drainTimer: ReturnType<typeof setTimeout> | undefined;
/** agent_settled count of this lead session: a send is lost once a run that followed it settled without it. */
let settles = 0;

function inLeadSession(envelope: string): boolean {
  const entries = (live.ctx?.sessionManager.getEntries() ?? []) as Array<{ type: string; details?: { envelope?: unknown } }>;
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].type === "custom_message" && entries[i].details?.envelope === envelope) return true;
  return false;
}

function confirmHandoff(envelope: string, handoff: Handoff): boolean {
  if (!inLeadSession(envelope)) return false;
  handoffs.delete(envelope);
  handoff.apply();
  // DX-1: one event per message, when it lands; one sent by an earlier lead session (before a /reload) recorded its own.
  const event = handoff.sends ? recordMessage(handoff.message, {}, handoff.writer) : undefined;
  // UC-1: the lead handled the closed child's work, so it is seen up to its close; anything later is unread again.
  const name = handoff.message.details?.name;
  if (CLOSES.has(handoff.message.customType) && typeof name === "string") markSeen(name, event?.ts ?? Date.now(), handoff.writer);
  try {
    unlinkSync(handoff.file);
  } catch {} // Gone already; a leftover file is read again and confirmed without a resend.
  updateWidget();
  return true;
}

/**
 * The last send of `handoff` may still land: Pi reports idle while agent_settled handlers run but holds a
 * turn-starting send until they finish, so looking idle proves nothing. It is lost once a run settled after
 * it (the run it started, or the one that took it up) without it being in the session, or once no run took it
 * up within ATTEMPT_TIMEOUT_MS while the lead was idle.
 */
function inFlight(handoff: Handoff, idle: boolean): boolean {
  const { attempt } = handoff;
  return !!attempt && settles === attempt.settles && !(idle && Date.now() - attempt.at >= ATTEMPT_TIMEOUT_MS);
}

/** Confirm what reached the lead session; send what is due (see Handoff). */
function drainHandoffs(): void {
  const idle = !live.ctx || live.ctx.isIdle();
  const turn = (handoff: Handoff) => handoff.options.triggerTurn !== false;
  let waiting = false;
  for (const [envelope, handoff] of handoffs) confirmHandoff(envelope, handoff);
  let turnBusy = !idle || [...handoffs.values()].some((handoff) => turn(handoff) && inFlight(handoff, idle));
  // RG-1b: a child's terminal message (report, close note) waits until its earlier ones are in the session; a quiet close
  // note would otherwise pass reports a busy lead can't take yet.
  const terminalAhead = new Set<string>();
  const behind = (handoff: Handoff) => {
    if (!TERMINAL.has(handoff.message.customType)) return false;
    if (terminalAhead.has(handoff.sessionFile)) return true;
    if (handoff.sends < HANDOFF_SENDS || inFlight(handoff, idle)) terminalAhead.add(handoff.sessionFile); // one given up never lands
    return false;
  };
  for (const [envelope, handoff] of handoffs) {
    // SC-2: its session ended: dropped here, its file stays for that session's next scan.
    if (!ownsSession(handoff.writer, `${handoff.message.customType} message`)) {
      handoffs.delete(envelope);
      continue;
    }
    if (behind(handoff)) {
      waiting = true;
      continue;
    }
    if (inFlight(handoff, idle)) {
      waiting = true;
      continue;
    }
    if (handoff.sends >= HANDOFF_SENDS) {
      if (!handoff.gaveUp) live.ctx?.ui.notify(`${handoff.message.content.split("\n")[0]} — not in this session after ${HANDOFF_SENDS} sends; it stays in ${handoff.file} and is sent again after /reload.`, "warning");
      handoff.gaveUp = true;
      continue;
    }
    // A2-26: a question answered while it waited (the lead was busy) goes as a display-only note, never as a question again.
    const settled = handoff.settled?.();
    if (settled) {
      handoff.message = { ...settled.message, details: { ...settled.message.details, envelope } };
      handoff.options = settled.options;
      handoff.settled = undefined;
    }
    const now = handoff.rebuild?.();
    if (now) {
      handoff.message = { ...now.message, details: { ...now.message.details, envelope } };
      handoff.options = now.options;
    }
    waiting = true;
    if (turn(handoff) && turnBusy) continue;
    if (turn(handoff)) turnBusy = true;
    handoff.sends++;
    handoff.attempt = { settles, at: Date.now() };
    handoff.writer!.sendMessage(handoff.message, handoff.options);
    // A terminal message in the session at once: what follows it from the same child may go now. Only a terminal one
    // set the barrier; a question or note confirming leaves it.
    if (confirmHandoff(envelope, handoff) && TERMINAL.has(handoff.message.customType)) terminalAhead.delete(handoff.sessionFile);
  }
  // Watcher ticks drain too, but a child that ended while the lead was away has none.
  if (waiting && !drainTimer) {
    drainTimer = setTimeout(() => {
      drainTimer = undefined;
      drainHandoffs();
    }, HANDOFF_RETRY_MS);
    drainTimer.unref?.();
  }
}

/**
 * Send what `build` makes of queued `file` to the lead; it takes effect (`apply`) when confirmed.
 * `re`: the order a terminal report closes, so a close note doesn't list it as unreported meanwhile.
 * `settled`: what to send instead once the message no longer needs the lead (checked before every send).
 * Returns false: the file stays until then.
 */
/** `writer` (SC-2): the lead session the child's work belongs to; once another is current nothing is handed off. */
function handOff(file: string, sessionFile: string, writer: ExtensionAPI | null, build: () => ParentMessage & { apply?: () => void; re?: string; settled?: Handoff["settled"]; rebuild?: Handoff["rebuild"] }): false {
  const envelope = basename(file);
  if (!ownsSession(writer, `${envelope} handoff`)) return false;
  if (!handoffs.has(envelope)) {
    const { message, options, apply = () => {}, re, settled, rebuild } = build();
    handoffs.set(envelope, { writer, message: { ...message, details: { ...message.details, envelope } }, options, file, sessionFile, re, apply, settled, rebuild, sends: 0 });
  }
  drainHandoffs();
  return false;
}

/**
 * The lead's run settled: reports it took may autoclose (A2-32); a send it didn't take up is lost;
 * confirm what reached its session, then `confirmed` (what the settled run saw is known), then send what is due.
 */
export function settleHandoffs(confirmed: () => void = () => {}): void {
  settles++;
  for (const running of runningSubagents.values()) {
    if (running.autoCloseWait === "lead-run") running.autoCloseWait = undefined;
    // RX-1: a lead run settled since the reconnect: from now on no reply means waiting.
    running.unsure = undefined;
  }
  confirmHandoffs();
  confirmed();
  drainHandoffs();
}

/** Take effect for every message already in the lead's session (subagent_review must see what the lead has). Sends nothing. */
export function confirmHandoffs(): void {
  for (const [envelope, handoff] of handoffs) confirmHandoff(envelope, handoff);
}

/** Session shutdown: what is still in flight stays on disk for the next lead session that watches the child. */
export function dropHandoffs(): void {
  handoffs.clear();
  clearTimeout(drainTimer);
  drainTimer = undefined;
}

/**
 * Orders of a child whose terminal report is on its way to the lead: handed off, held by the review gate, or still queued
 * in its `.reports/` (e.g. waiting behind a held one). A close must not close them; their reports do.
 */
function reportsInFlight(sessionFile: string): Set<string> {
  const queued: string[] = [];
  try {
    for (const file of queuedFiles(`${sessionFile}.reports`)) {
      try {
        const payload = JSON.parse(readFileSync(file, "utf8"));
        if (payload?.v === 2 && payload.state === "report" && typeof payload.re === "string" && payload.status !== "unknown-order") queued.push(payload.re);
      } catch {} // Unreadable or gone meanwhile: not counted.
    }
  } catch {}
  return new Set([...[...handoffs.values()].flatMap((handoff) => (handoff.sessionFile === sessionFile && handoff.re ? [handoff.re] : [])), ...heldReports(sessionFile), ...queued]);
}

/** RX-1: the number of the latest report the child wrote: its own counter, or the latest the lead took if higher. */
export function childReportSeq(running: Pick<RunningSubagent, "sessionFile" | "reportSeq">): number {
  return Math.max(readReportSeq(running.sessionFile), running.reportSeq ?? 0);
}

/**
 * RX-1: something reached the child after its report `seq`. A reply to a later report replaces one to an earlier report;
 * among replies to the same report an info never replaces a turn (an order still on its way wins).
 */
export function recordReply(running: Pick<RunningSubagent, "reply">, kind: NonNullable<RunningSubagent["reply"]>["kind"], seq: number, text?: string, at?: number): void {
  const current = running.reply;
  if (current && (current.seq > seq || (current.seq === seq && kind === "info" && current.kind === "turn"))) return;
  running.reply = { kind, seq, ...(text !== undefined ? { text } : {}), ...(at !== undefined ? { at } : {}) };
}

/** Dashboard `n` is out until a lead run settles after it, or no run took it up within ATTEMPT_TIMEOUT_MS while the lead was idle (as inFlight). */
const askingLead = ({ askedLead }: Pick<RunningSubagent, "askedLead">) =>
  !!askedLead && askedLead.settles === settles && !((!live.ctx || live.ctx.isIdle()) && Date.now() - askedLead.at >= ATTEMPT_TIMEOUT_MS);

/**
 * RX-1: who acts next on a child whose pane says `reported`. `reading`: the lead's run that took its report is going
 * (A2-32 `lead-run`), a report of it is on its way to the lead, or `n` asked the lead. Then from what reached it since
 * the report (`reply`): `parked` an info; an order, answer or cancel `queued` until the child took it, then `local`
 * (calm, like a turn the user typed). Nothing: `queued` while its inbox has something (a done report shows `reported`
 * only then); after a lead reload with nothing established, `local` (calm) until a lead run settles; else `waiting`: the
 * lead's run ended and nothing at all reached the child.
 */
export function reportedStep(running: RunningSubagent): ReportedStep {
  if (running.autoCloseWait === "lead-run" || askingLead(running) || reportsInFlight(running.sessionFile).size) return "reading";
  const pending = () => openOrders(running).queued.length > 0 || inboxPending(running.sessionFile);
  if (running.reply?.kind === "info") return "parked";
  if (running.reply?.kind === "turn") return pending() ? "queued" : "local";
  if (running.reply?.kind === "local") return "local";
  if (running.lastReport?.status === "done" || pending()) return "queued";
  return running.unsure ? "local" : "waiting";
}

/** Dashboard `n` applies: the child waits for its next step, or (after a lead reload) nothing is known to have reached it. */
export function canAskLead(running: RunningSubagent): boolean {
  const step = reportedStep(running);
  return step === "waiting" || (step === "local" && !!running.unsure && !running.reply);
}

/** `"api" waits for your next step on wo-3 (partial: <gist>). …`: what dashboard `n` sends the lead. */
export function askLeadText(running: Pick<RunningSubagent, "name" | "lastReport">): string {
  const report = running.lastReport;
  const gist = report && reportGist(report.text);
  const about = report ? ` (${report.status}${gist ? `: ${oneLine(gist).slice(0, 200)}` : ""})` : "";
  return `"${running.name}" waits for your next step${report?.re ? ` on ${report.re}` : ""}${about}. Reply with an order, answer, or close it.`;
}

/**
 * RX-1 dashboard `n`: ask the lead for the next step of a child waiting for it. It reads `lead reading` until a lead run
 * settles after it, so a second press sends nothing; a send no run took up frees it after 30 s idle. False when the child isn't waiting.
 */
export function askLeadFor(running: RunningSubagent, phase: string | undefined): boolean {
  // SC-2: the lead session whose child it is; once another is current, nothing is asked.
  const writer = childWriter(running);
  if (phase !== "reported" || !canAskLead(running) || !ownsSession(writer, "flock_ask_lead message")) return false;
  running.askedLead = { settles, at: Date.now() };
  const message = { customType: "flock_ask_lead", content: askLeadText(running), display: true, details: { name: running.name, ...(running.lastReport?.re ? { re: running.lastReport.re } : {}) } };
  writer!.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
  recordMessage(message, {}, writer);
  markSeen(running.name, undefined, writer);
  updateWidget();
  return true;
}

/** P-10: the human took over a child mid-order. Display-only; the order stays open. */
function takeoverMessage(running: RunningSubagent, payload: OrderTakeover): ParentMessage {
  return {
    message: {
      customType: "subagent_takeover",
      content: `Sub-agent "${running.name}": ${payload.report}`,
      display: true,
      details: { name: running.name, agent: running.agent, re: payload.re },
    },
    options: { triggerTurn: false },
  };
}

/** A starting child will not run some inbox messages (maybe delivered, or pre-upgrade); the lead decides. */
function inboxNoteMessage(running: RunningSubagent, payload: InboxNote): ParentMessage {
  return {
    message: {
      customType: "subagent_inbox_note",
      content: `Sub-agent "${running.name}": ${payload.report}`,
      display: true,
      details: { name: running.name, agent: running.agent, state: payload.state, ids: payload.ids },
    },
    options: { triggerTurn: true, deliverAs: "steer" },
  };
}

/** TG-4: a child's choice labels, as sent (strings only, at most 8); undefined without any. */
const labels = (options: unknown): string[] | undefined => {
  const list = Array.isArray(options) ? options.filter((option): option is string => typeof option === "string" && !!option.trim()).slice(0, 8) : [];
  return list.length ? list : undefined;
};

/** An in-pane question opens on `asked-user` and settles on `user-answered` (answered or cancelled). */
function trackUserQuestion(running: Pick<RunningSubagent, "questions">, note: { state?: unknown; id: string; re?: string; question?: string; options?: unknown }): void {
  const options = labels(note.options);
  if (note.state === "asked-user") (running.questions ??= new Map()).set(note.id, { re: note.re, audience: "user", question: note.question, inPane: true, ...(options ? { options } : {}) });
  else running.questions?.delete(note.id);
}

/**
 * UX2-06: a reconnected child's in-pane questions, from the lead's own notes (its session branch): an
 * `asked-user` note with no later `user-answered` note is still open. A later close message for the
 * child settles all of them (a reopened child with the same name asks anew). rv-33: likewise its questions to the user
 * routed through the lead (`subagent_question`, choices included), settled the way a live send settles them: an answer
 * `re` that question, any other send but an info all of them (the lead's subagent_message results, your dashboard sends).
 */
export function restoreUserQuestions(running: Pick<RunningSubagent, "name" | "questions">, branch: readonly unknown[]): void {
  for (const entry of branch as Array<{ type?: string; customType?: string; details?: any; message?: any }>) {
    const message = entry?.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === "subagent_message" ? entry.message : undefined;
    const details = entry?.type === "custom_message" ? entry.details : message?.details;
    if (details?.name !== running.name) continue;
    if (entry.customType === "subagent_result" || entry.customType === "subagent_review" || entry.customType === "subagent_undelivered") running.questions?.clear();
    else if (entry.customType === "subagent_user_question" && typeof details.id === "string") trackUserQuestion(running, details);
    else if (entry.customType === "subagent_question" && details.audience === "user" && !details.settled && typeof details.id === "string") {
      const options = labels(details.options);
      (running.questions ??= new Map()).set(details.id, { ...(details.re ? { re: details.re } : {}), audience: "user", question: details.question, ...(options ? { options } : {}) });
    } else if ((message || entry.customType === "flock_user_message") && typeof details.kind === "string" && !details.error && details.kind !== "info") {
      if (details.kind === "answer" && details.re && running.questions?.has(details.re)) running.questions.delete(details.re);
      else running.questions?.clear();
    }
  }
}

/**
 * RX-1: a reconnected child, from the lead's branch: its latest report (`lastReport`, `reportSeq`) and the replies stamped
 * with a report number (subagent_message results, notes of dashboard sends), kept by number as live (recordReply), not by
 * entry order. Without a reply to the child's latest written report it is `unsure`: calm until a lead run settles. Not in
 * the branch: a turn the user typed in its pane, an `n` the lead never answered, and sends from before report numbers.
 */
export function restoreReply(running: Pick<RunningSubagent, "name" | "sessionFile" | "reply" | "reportSeq" | "lastReport" | "unsure">, branch: readonly unknown[]): void {
  const args = new Map<string, any>();
  for (const entry of branch as Array<{ type?: string; customType?: string; content?: unknown; details?: any; message?: any; timestamp?: string }>) {
    const message = entry?.type === "message" ? entry.message : undefined;
    if (message?.role === "assistant") for (const part of message.content ?? []) if (part?.type === "toolCall") args.set(part.id, part.arguments);
    const details = entry?.type === "custom_message" ? entry.details : message?.role === "toolResult" && message.toolName === "subagent_message" ? message.details : undefined;
    if (details?.name !== running.name || details.error) continue;
    if (entry.customType === "subagent_result") {
      running.reply = running.lastReport = running.reportSeq = undefined;
    } else if (entry.customType === "subagent_report" && !details.late) {
      const { fields, status, re } = details;
      const content = typeof entry.content === "string" ? entry.content : "";
      // A done report isn't restored: autoclose stays as before a reload (A2-32 holds aren't persisted).
      running.lastReport = (fields?.status ?? status) === "done" ? undefined : { re, status: fields?.status ?? (status === "cancelled" ? "cancelled" : "unknown"), chip: fields ? formatReportChip(fields) : status ?? "reported", text: content.slice(content.indexOf(":\n\n") + 3) };
      if (typeof details.seq === "number") running.reportSeq = Math.max(running.reportSeq ?? 0, details.seq);
    } else if ((message || entry.customType === "flock_user_message") && typeof details.kind === "string" && typeof details.seq === "number") {
      // RC-1: when it was sent, from the entry; none known, no fix counts as sent after a verdict.
      const at = Date.parse(entry.timestamp ?? "") || (typeof message?.timestamp === "number" ? message.timestamp : undefined);
      // Older results carry no `text`: the info is the call's `message` argument.
      if (details.kind === "info") recordReply(running, "info", details.seq, orderFirstLine(String(details.text ?? args.get(message?.toolCallId)?.message ?? "")), at);
      else recordReply(running, "turn", details.seq, undefined, at);
    }
  }
  const latest = childReportSeq(running);
  if (running.reply && running.reply.seq < latest) running.reply = undefined;
  running.unsure = !running.reply || undefined;
}

/**
 * U-8: the child asks the user in its own pane. Track it for the panel and dashboard
 * (`inPane`: Enter focuses the pane, `a` doesn't apply) and leave the lead model a
 * display-only record of the question and, later, whether it was answered or cancelled (never the answer, A2-2).
 */
function userQuestionNoteMessage(running: RunningSubagent, payload: UserQuestionNote): ParentMessage {
  trackUserQuestion(running, payload);
  updateWidget();
  return {
    message: {
      customType: "subagent_user_question",
      content: `Sub-agent "${running.name}": ${userQuestionLine(payload)}`,
      display: true,
      details: { name: running.name, agent: running.agent, id: payload.id, state: payload.state, ...(payload.re ? { re: payload.re } : {}), question: payload.question, ...(payload.state === "user-answered" ? { status: payload.status === "cancelled" ? "cancelled" : "answered" } : {}), ...(payload.state === "asked-user" && labels(payload.options) ? { options: labels(payload.options) } : {}), ...(payload.state === "user-answered" && payload.via === "lead" ? { via: "lead", ...(payload.from === "miniapp" ? { from: "miniapp" } : {}) } : {}) },
    },
    options: { triggerTurn: false },
  };
}

/**
 * Detect `ask_question` signals from a still-running subagent and notify the
 * orchestrator without ending the subagent. Each subagent has its own
 * `${sessionFile}.ask.d/` queue and its own
 * watcher. Every queued question is delivered once, in order, as its own
 * message so each keeps its own reply hint and details.
 */
export function deliverPendingQuestion(running: RunningSubagent): void {
  deliverQuestions(running.sessionFile, (payload, file) => handOff(file, running.sessionFile, childWriter(running), () => {
    const name = running.name; // unique per session (deduped at spawn) — targets the reply
    const sessionId = existsSync(running.sessionFile) ? getSessionId(running.sessionFile) : null;
    const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
    const { id, re, audience, options, multiSelect } = payload;
    const fresh = !running.questions?.has(id);
    const optionLabels = labels(options?.map((option) => option?.label));
    (running.questions ??= new Map()).set(id, { re, audience, question: payload.question, ...(optionLabels ? { options: optionLabels } : {}) });
    const toUser = audience === "user";
    // A headless child routes the user's question here; tell the user where to answer, once per question.
    if (toUser && fresh && live.ctx?.hasUI) {
      live.ctx.ui.notify(`${name} asks you: ${oneLine(payload.question)} — /flock then a, or answer in its pane`, "warning");
    } else if (fresh && live.ctx?.hasUI && !live.ctx.isIdle()) {
      // A2-26: a busy lead (a long tool call, an approval dialog) sees it only when its run ends; tell the human now.
      // DX-5: no toast, and no event of its own: the feed records the question when it reaches the lead (confirmHandoff).
      // Until then the bell, the panel row and the dashboard's open question (`a`) keep it in sight.
      ringBell(`${name} asks the lead: ${oneLine(payload.question).slice(0, 120)}`);
    }
    const reply = `subagent_message({ name: "${name}", kind: "answer", re: "${id}", message: "…" })`;
    const replyHint = `\n\nReply with ${reply} — the same name works whether it is still running or has since exited. It stays open until you reply.`;
    const userHint = toUser
      ? "\n\nThe child asked for the USER's decision: ask the user (ask_user_question) and relay the answer; do not answer yourself."
      : "";
    const choices = options?.length ? `\n\nOptions${multiSelect ? " (pick any)" : ""}: ${options.map((o) => o.label).join(" · ")}` : "";
    const details = {
      name,
      agent: running.agent,
      question: payload.question,
      id,
      ...(re ? { re } : {}),
      ...(audience ? { audience } : {}),
      ...(sessionId ? { sessionId } : {}),
      // rv-33: the choices' labels, so a reload restores them (details never reach the model).
      ...(optionLabels ? { options: optionLabels } : {}),
    };

    return {
      message: {
        customType: "subagent_question",
        content: `Sub-agent "${name}" asks ${id}${re ? ` (re ${re})` : ""} (${formatElapsed(elapsed)}):\n\n${payload.question}${choices}${userHint}${replyHint}`,
        display: true,
        details,
      },
      options: { triggerTurn: true, deliverAs: "steer" },
      // Its reminder waits until the lead has it (A2-26).
      apply: () => {
        const open = running.questions?.get(id);
        if (open) open.delivered = true;
      },
      // Answered (dashboard `a`, or the lead's own reply) or settled by the child before it went: a record, no turn.
      settled: () => running.questions?.has(id) ? undefined : {
        message: {
          customType: "subagent_question",
          content: `Sub-agent "${name}" asked ${id}${re ? ` (re ${re})` : ""}, settled before it reached you (answered, or the child moved on); no reply needed:\n\n${payload.question}`,
          display: true,
          details: { ...details, settled: true },
        },
        options: { triggerTurn: false },
      },
    };
  }));
}

/**
 * Candidate consumers of a provider's contract change: the session's live and closed children in other repos that can act
 * on it (RL-1): persistent and writing (repo/ops-like). Never an auto-exit or read-only child, nor a gate-launched reviewer.
 */
function relayCandidates(provider: RunningSubagent) {
  const open = [...runningSubagents.values()].filter((child) => child.persistent && !child.review && canWrite(child));
  const closed = provider.registryDir ? closedChildren(provider.registryDir, new Set([...runningSubagents.values()].map((child) => child.name))) : [];
  const consumers = closed.filter((child) => !child.autoExit && canWrite(child));
  return contractConsumers(provider, [...open.map(({ name, cwd }) => ({ name, cwd })), ...consumers.map(({ name, cwd }) => ({ name, cwd, closed: true }))]);
}

/**
 * Deliver a persistent child's per-turn reports (`${sessionFile}.reports/`,
 * written by subagent-done.ts) to the orchestrator. The child keeps running.
 */
export function deliverPendingReport(running: RunningSubagent): void {
  // SC-2: the lead session whose child it is; once another is current its reports stay on disk for that session's next scan.
  const writer = childWriter(running);
  if (!ownsSession(writer, `${running.name}'s reports`)) return;
  // A terminal message held by the review gate keeps its place: later reports and the close note of this child wait
  // behind it (the lead gets them in order, lastReport stays the newest), while acks and notes go on.
  let behindHeld = false;
  deliverReports(running.sessionFile, (payload, file) => {
    // Acks only move the order to accepted: no message, no turn.
    if (isOrderAck(payload)) {
      setOrderState(running, payload.re, "accepted");
      updateWidget();
      return true;
    }
    if (isShellTimeout(payload)) {
      recordEvent({ kind: "note", level: "warn", child: running.name, text: `${running.name} shell command timed out after ${wholeDuration(payload.seconds)}` }, writer);
      return true;
    }
    if (isCompacted(payload)) {
      // Only a reason from the fixed set reaches the Feed; anything else from the child (raw error text) is `failed`.
      const raw = payload as { reason?: unknown; error?: unknown };
      const failure = raw.reason !== undefined || raw.error !== undefined ? ((COMPACT_FAILURES as readonly unknown[]).includes(raw.reason) ? (raw.reason as CompactFailure) : "failed") : undefined;
      const text = failure === "stuck" ? `${running.name} compaction stuck`
        : failure ? `${running.name} compaction failed: ${failure}`
        : `${running.name} compacted ${formatTokens(payload.before)}${Number.isFinite(payload.after) ? ` → ~${formatTokens(payload.after!)}` : ""}`;
      recordEvent({ kind: "note", level: failure ? "warn" : "info", child: running.name, text }, writer);
      return true;
    }
    if (isTakeover(payload)) return handOff(file, running.sessionFile, writer, () => takeoverMessage(running, payload));
    if (isInboxNote(payload)) return handOff(file, running.sessionFile, writer, () => inboxNoteMessage(running, payload));
    if (isUserQuestionNote(payload)) return handOff(file, running.sessionFile, writer, () => userQuestionNoteMessage(running, payload));
    if (behindHeld) return false;
    if (isCloseEnvelope(payload)) return handOff(file, running.sessionFile, writer, () => ({ ...closeEnvelopeMessage(payload), apply: () => payload.cleanup && runClosePlan(payload.cleanup, running) }));
    // The review gate may hold a done report until the user decides; the file stays until then.
    const gate = gateReport(running, payload, file, isLateReport(running, payload), () => deliverPendingReport(running));
    if ("hold" in gate) {
      behindHeld = true;
      return false;
    }
    return handOff(file, running.sessionFile, writer, () => {
      // The review line as the decision reads at each send: one made in auto may have ended since (a mode change).
      const current = () => reportMessage(running, payload, ...gateTrailer(running, file, gate));
      const message = current();
      // In auto, the lead's run that took the report decides its review (review.ts).
      return { ...message, rebuild: current, apply: () => { message.apply?.(); reviewDelivered(running, file); } };
    });
  });
}

/**
 * One report per order: an order already closed (by a close note or an earlier report) is final, so a
 * late report (e.g. an aborted one queued as the pane died, delivered after reopen) is display-only.
 * A2-25: a follow-up the human's turn produced after a non-done report replaces that report.
 */
function isLateReport(running: RunningSubagent, { re, status, followUp }: OrderReport): boolean {
  const current = re ? childOrders(running).get(re)?.state : undefined;
  return !followUp && status !== "unknown-order" && (current === "reported" || current === "cancelled");
}

/** A terminal report for the lead; `apply` closes its order and records it as the latest report. `trailer`: the review gate's line, rendered as `reviewChip`. */
function reportMessage(running: RunningSubagent, payload: OrderReport, trailer?: string, reviewChip?: ReviewChip): ParentMessage & { apply?: () => void; re?: string } {
  const { name, agent, cwd, intent } = running;
  const { aborted, re, status, followUp } = payload;
  // rv-44: the commit kept whole (resolved in the child's checkout), so a short sha in the report never stands for another.
  const short = payload.fields?.commit && payload.fields.commit.length < 40 && cwd ? resolveCommit(cwd, payload.fields.commit) : undefined;
  const fields = short && payload.fields ? { ...payload.fields, commit: short } : payload.fields;
  if (isLateReport(running, payload)) {
    return {
      message: {
        customType: "subagent_report",
        content: `Sub-agent "${name}": late report on ${re}${aborted ? " (aborted)" : ""}, ignored: ${re} is already closed.\n\n${payload.report}`,
        display: true,
        details: { name, agent, cwd, intent, aborted, re, late: true, ...(status ? { status } : {}), ...(fields ? { fields } : {}) },
      },
      options: { triggerTurn: false },
    };
  }
  // With fields the chip already carries the status.
  const flags = [followUp ? "follow-up typed in its pane" : "", aborted ? "aborted" : "", fields ? "" : status ?? ""].filter(Boolean).join(", ");
  const chip = fields ? ` [${formatReportChip(fields)}]` : "";
  const lastReport = { re, status: fields?.status ?? (status === "cancelled" ? "cancelled" as const : "unknown" as const), chip: fields ? formatReportChip(fields) : status ?? "reported", text: payload.report };
  const consumers = fields?.contractChanges && !isInternalContract(fields.contractChanges) ? relayCandidates(running) : undefined;
  return {
    message: {
      customType: "subagent_report",
      content: `Sub-agent "${name}"${intent ? ` (${intent})` : ""}${cwd ? ` [${cwd}]` : ""} reports${re ? ` on ${re}` : ""}${flags ? ` (${flags})` : ""}${chip}:\n\n${payload.report}` +
        (consumers ? `\n\n${contractRelayNote(consumers)}` : "") + (trailer ? `\n\n${trailer}` : ""),
      display: true,
      details: { name, agent, cwd, intent, aborted, ...(re ? { re } : {}), ...(status ? { status } : {}), ...(fields ? { fields } : {}), ...(followUp ? { followUp } : {}), ...(consumers ? { consumers: consumers.map((child) => child.name) } : {}), ...(trailer ? { review: trailer } : {}), ...(reviewChip ? { reviewChip } : {}), ...(payload.seq !== undefined ? { seq: payload.seq } : {}) },
    },
    options: { triggerTurn: true, deliverAs: "steer" },
    ...(re && status !== "unknown-order" ? { re } : {}),
    apply: () => {
      if (re && status !== "unknown-order") setOrderState(running, re, status === "cancelled" ? "cancelled" : "reported");
      running.lastReport = lastReport;
      running.autoCloseWait = live.ctx && !live.ctx.isIdle() ? "lead-run" : undefined;
      // RX-1: a reply stamped with this report's number or later (sent once the child had written it) stays; an older child
      // without numbers starts over.
      if (running.reply && (payload.seq === undefined || running.reply.seq < payload.seq)) running.reply = undefined;
      if (payload.seq !== undefined) running.reportSeq = Math.max(running.reportSeq ?? 0, payload.seq);
      running.unsure = undefined;
      // The commit lets a manual review find it after a lead reload (review.ts), with this report's own Invariants claims (rv-65).
      if (running.registryDir) recordLastReport(running.registryDir, name, { re, status: lastReport.status, chip: lastReport.chip, ...(fields?.commit ? { commit: fields.commit } : {}), ...(fields?.branch ? { branch: fields.branch } : {}), ...(fields?.invariants ? { invariants: fields.invariants } : {}) });
    },
  };
}

/**
 * Only the human ends a persistent child, and its work already reached the
 * orchestrator per turn via `.reports/`. Return a display-only note (no turn,
 * no repeated summary) for that exit; undefined for every other result.
 */
export function userClosedNote(running: Pick<RunningSubagent, "name" | "agent" | "persistent"> & Partial<Pick<RunningSubagent, "closedFrom">>, result: SubagentResult) {
  const closed = running.persistent && !result.error &&
    (result.errorMessage === PANE_CLOSED || (result.exitCode === 0 && !result.errorMessage));
  if (!closed) return undefined;
  return {
    message: {
      customType: "subagent_result",
      content: `Sub-agent "${running.name}" ${running.closedFrom ? `closed from ${running.closedFrom}` : "closed by the user"}`,
      display: true,
      details: {
        name: running.name,
        agent: running.agent,
        exitCode: result.exitCode,
        elapsed: result.elapsed,
        sessionFile: result.sessionFile,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        closed: true,
        ...(running.closedFrom ? { closedFrom: running.closedFrom } : {}),
      },
    },
    options: { triggerTurn: false },
  };
}

export type ParentMessage = { message: { customType: string; content: string; display: boolean; details?: any }; options: { triggerTurn: boolean; deliverAs?: "steer" } };

/**
 * Inbox messages still queued (`lines`) or taken but not deleted (`maybe`) for a
 * closed child, read without touching them, except what `skip` names. `errors`
 * names each file that could not be read; the others are still listed. `plan`
 * moves their raw lines to `${inbox}.undelivered-<ts>` and marks pre-upgrade
 * archives listed (its `orders` are filled in by the caller).
 */
function readUndelivered(sessionFile: string, now: number, skip: ReadonlySet<string>): { lines: InboxMessage[]; maybe: InboxMessage[]; archives: string[]; file?: string; errors: string[]; plan: ClosePlan } {
  const scan = scanInbox(sessionFile, skip);
  // Pre-upgrade archives stay on disk; renamed `.listed` so the next close doesn't list them again.
  const archives = scan.archives.map(({ dir, messages }) => {
    const ids = messages.map((message) => message.id).filter(Boolean);
    return `${dir}.listed: ${messages.length} message(s)${ids.length ? ` (${ids.join(", ")})` : ""}`;
  });
  const parse = (line: string) => parseInboxLine(line) ?? { kind: "order" as const, text: line };
  const raw = [...scan.undelivered, ...scan.maybeDelivered];
  const file = raw.length ? `${sessionFile}.inbox.undelivered-${now}` : undefined;
  const plan: ClosePlan = { ...(file ? { undelivered: file } : {}), lines: raw, files: file ? scan.files : [], archives: scan.archives.map(({ dir }) => dir), orders: [] };
  return { lines: scan.undelivered.map(parse), maybe: scan.maybeDelivered.map(parse), archives, file, errors: scan.errors, plan };
}

/** Carry out a close's plan; safe to repeat. A step that fails leaves its files for the saved note's next run. */
function runClosePlan(plan: ClosePlan, orders: OrderTracking): void {
  for (const dir of plan.archives) {
    if (!existsSync(dir)) continue;
    try {
      renameSync(dir, `${dir}.listed`);
    } catch {}
  }
  if (plan.undelivered && plan.files.length) {
    try {
      if (!statSync(plan.undelivered, { throwIfNoEntry: false })?.isFile()) writeAtomic(plan.undelivered, plan.lines.join("\n") + "\n");
      for (const taken of plan.files) {
        try {
          unlinkSync(taken);
        } catch {}
      }
    } catch {} // Not moved: the inbox files stay until the lines are kept.
  }
  for (const id of plan.orders) setOrderState(orders, id, "reported");
}

/** Finish the plans of this child's saved, not yet delivered closes; what they name is not listed again. */
function resumeSavedCloses(running: OrderTracking): { paths: Set<string>; orders: Set<string> } {
  const covered = { paths: new Set<string>(), orders: new Set<string>() };
  let files: string[] = [];
  try {
    files = queuedFiles(`${running.sessionFile}.reports`);
  } catch {}
  for (const file of files) {
    let payload: any;
    try {
      payload = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const plan = isCloseEnvelope(payload) ? payload.cleanup : undefined;
    if (!plan) continue;
    runClosePlan(plan, running);
    for (const path of [...plan.files, ...plan.archives]) covered.paths.add(path);
    for (const id of plan.orders) covered.orders.add(id);
  }
  return covered;
}

/**
 * A terminal message; `envelope`: its file in the child's `.reports/` when it was saved there to be retried (sendFinal).
 * `onConfirm`: the close to run once the lead has it, when it couldn't be saved.
 */
export type FinalMessage = ParentMessage & { envelope?: string; onConfirm?: () => void };

/**
 * The ONE terminal message for a closed child. `result` is what the close
 * would say on its own (the quiet user-close note or the result steer). Inbox
 * lines the child never took and orders it accepted but never reported are
 * listed in a single `subagent_undelivered` steer instead. Every open order is
 * closed here: this message (or an auto-exit child's final result) is its reply.
 * `finish` completes the message (e.g. worktree lines). A2-6: the message is saved
 * in the child's `.reports/` (`envelope`) before the inbox is moved and the
 * orders closed; if it can't be saved, both wait until the lead has it (`onConfirm`).
 */
export function closeNote(
  running: Pick<RunningSubagent, "name" | "agent" | "sessionFile" | "persistent" | "orders">,
  result: ParentMessage,
  now = Date.now(),
  finish: (note: ParentMessage) => ParentMessage = (note) => note,
): FinalMessage {
  const covered = resumeSavedCloses(running);
  const undelivered = readUndelivered(running.sessionFile, now, covered.paths);
  // An order whose report is on its way to the lead is not open: the report closes it. Nor is one a saved close closes.
  const inFlight = new Set([...reportsInFlight(running.sessionFile), ...covered.orders]);
  const open = openOrders(running);
  const accepted = open.accepted.filter((id) => !inFlight.has(id));
  const queued = open.queued.filter((id) => !inFlight.has(id));
  const listed = new Set([...undelivered.lines, ...undelivered.maybe].map((line) => line.id).filter(Boolean));
  // An auto-exit child's final result answers every order it took.
  const unreported = running.persistent
    ? [...accepted.map((id) => `${id} (accepted)`), ...queued.filter((id) => !listed.has(id)).map((id) => `${id} (queued, never picked up)`)]
    : [];
  const closeOrders = [...accepted, ...queued];
  // Saved before anything is closed; unsaved, it is sent from memory and the close runs once the lead has it.
  const saveThenClose = (final: ParentMessage, plan: ClosePlan): FinalMessage => {
    let envelope: string;
    try {
      envelope = saveFinal(running.sessionFile, final, plan);
    } catch {
      return { ...final, onConfirm: () => runClosePlan(plan, running) };
    }
    runClosePlan(plan, running);
    return { ...final, envelope };
  };
  const error = undelivered.errors.join("; ");
  if (!error && !undelivered.lines.length && !undelivered.maybe.length && !undelivered.archives.length && !unreported.length) {
    return closeOrders.length ? saveThenClose(finish(result), { lines: [], files: [], archives: [], orders: closeOrders }) : finish(result);
  }

  const show = (line: InboxMessage) => {
    const text = line.text.length > 500 ? `${line.text.slice(0, 500)}…` : line.text;
    return line.id || line.kind !== "order" ? formatInboxMessage(line).replace("]\n", "] ") : text;
  };
  const texts = undelivered.lines.map(show);
  const maybe = undelivered.maybe.map(show);
  const closed = result.message.details?.closed;
  const sections = [
    closed ? `Sub-agent "${running.name}" ${typeof result.message.details?.closedFrom === "string" ? `closed from ${result.message.details.closedFrom}` : "closed by the user"} with open work.` : result.message.content,
    ...(unreported.length ? [`Orders accepted but never reported:\n${unreported.map((line) => `- ${line}`).join("\n")}`] : []),
    ...(texts.length ? [`${texts.length} undelivered message(s):\n\n${texts.map((text, i) => `${i + 1}. ${text}`).join("\n\n")}`] : []),
    ...(maybe.length ? [`${maybe.length} message(s) taken but not finished when it stopped; they may have been delivered already:\n\n${maybe.map((text, i) => `${i + 1}. ${text}`).join("\n\n")}`] : []),
    ...(undelivered.archives.length ? [`Pre-upgrade messages, not run (archived):\n${undelivered.archives.map((line) => `- ${line}`).join("\n")}`] : []),
    ...(error ? [`Part of its inbox could not be read: ${error}. Verify before assuming queued messages ran.`] : []),
    `Resend with subagent_message({ name: "${running.name}", message: "…" }); it reopens the session.`,
  ];
  const note = finish({
    message: {
      customType: "subagent_undelivered",
      content: sections.join("\n\n"),
      display: true,
      details: {
        ...result.message.details,
        name: running.name,
        agent: running.agent,
        messages: texts,
        openOrders: unreported,
        ...(undelivered.file ? { undeliveredFile: undelivered.file } : {}),
        ...(maybe.length ? { maybeDelivered: maybe } : {}),
        ...(undelivered.archives.length ? { preUpgrade: undelivered.archives } : {}),
        ...(error ? { error } : {}),
      },
    },
    options: { triggerTurn: true, deliverAs: "steer" },
  });
  return saveThenClose(note, { ...undelivered.plan, orders: closeOrders });
}

/** Save a terminal message in the child's `.reports/` (CloseEnvelope), with its close's plan; returns its file. Throws when it can't. */
function saveFinal(sessionFile: string, final: ParentMessage, cleanup?: ClosePlan): string {
  const { customType, content, details = {} } = final.message;
  if (customType !== "subagent_undelivered" && customType !== "subagent_result" && customType !== "subagent_review") throw new Error(`not a terminal message: ${customType}`);
  return enqueue(`${sessionFile}.reports`, { v: 2, state: "closed", customType, triggerTurn: !!final.options.triggerTurn, report: content, details, ...(cleanup ? { cleanup } : {}) } satisfies CloseEnvelope);
}

/** The message a saved terminal message (CloseEnvelope) stands for. */
function closeEnvelopeMessage(payload: CloseEnvelope): ParentMessage {
  return {
    message: { customType: payload.customType, content: payload.report, display: true, details: payload.details },
    options: payload.triggerTurn ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: false },
  };
}

/**
 * Send a child's terminal message (close note or result card): saved in its `.reports/` first (closeNote
 * already did when it closed something) and delivered like a report (A2-4), so Esc or a lead restart doesn't
 * lose it. One that can't be saved is retried from memory for this lead session.
 */
/** `writer` (SC-2): the lead session whose child it is (saved first: another session finds the file on its next scan). */
export function sendFinal(sessionFile: string, final: FinalMessage, writer: ExtensionAPI | null = live.pi): void {
  const { envelope, onConfirm, ...message } = final;
  let file = envelope;
  if (!file && !onConfirm) {
    try {
      file = saveFinal(sessionFile, message);
    } catch {}
  }
  // Saved behind a report the review gate holds: that report's release delivers it, in order (deliverPendingReport).
  if (file && holdsReport(sessionFile)) return;
  // Unsaved: kept in memory and retried like a saved one for this lead session.
  handOff(file ?? join(`${sessionFile}.reports`, `unsaved-${randomUUID()}.json`), sessionFile, writer, () => ({ ...message, apply: onConfirm }));
}

/**
 * A2-6: lead start. A child of this lead (`registryDir`, `owner`) with no pane
 * on the tmux server it was launched on (`listPanes(socket)`: every flock child
 * pane's state there) ended while the lead was away, and no watcher will read
 * what it left: deliver its queued questions and reports, then one close note
 * for its open orders and inbox (none when nothing is open). `running`: names
 * already watched. A child whose server isn't recorded (launched before it was)
 * or can't be listed is left alone: it may still run there.
 */
export function reconcileEndedChildren(registryDir: string, owner: string, listPanes: (socket: string) => Array<{ owner?: unknown; name?: unknown; sessionFile?: unknown }>, running: ReadonlySet<string>): void {
  const servers = new Map<string, ReturnType<typeof listPanes> | null>();
  const panesOn = (socket: string) => {
    if (!servers.has(socket)) {
      try {
        servers.set(socket, listPanes(socket));
      } catch {
        servers.set(socket, null);
      }
    }
    return servers.get(socket)!;
  };
  for (const [name, entry] of Object.entries(readNameRegistry(registryDir))) {
    const sessionFile = entry?.sessionFile;
    if (typeof sessionFile !== "string" || running.has(name) || typeof entry.tmuxSocket !== "string") continue;
    const panes = panesOn(entry.tmuxSocket);
    if (!panes || panes.some((pane) => pane.sessionFile === sessionFile || (pane.owner === owner && pane.name === name))) continue;
    const loadout = readSubagentLoadout(sessionFile);
    const child: RunningSubagent = {
      id: `ended-${name}`, name, task: "", surface: "", startTime: Date.now(), sessionFile, registryDir,
      agent: loadout?.agent ?? undefined, cwd: loadout?.cwd ?? undefined, intent: loadout?.intent,
      persistent: true, interactive: true, statusState: createStatusState({ startTimeMs: Date.now() }),
    };
    deliverPendingQuestion(child);
    deliverPendingReport(child);
    const quiet: ParentMessage = {
      message: { customType: "subagent_result", content: `Sub-agent "${name}" ended while the lead was away.`, display: true, details: { name, agent: child.agent } },
      options: { triggerTurn: false },
    };
    const note = closeNote(child, quiet);
    if (note !== quiet) sendFinal(sessionFile, note);
  }
}
