import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { closeSurface, pollForExit } from "./tmux.ts";
import { findLastAssistantMessage, getNewEntries, getSessionId, readNameRegistry, summarizeSessionStats } from "./session.ts";
import { advanceStatusState, capStatusLines, formatStatusAggregate, formatTransitionLine } from "./status.ts";
import { formatElapsed } from "./renderers.ts";
import { flockWorktreeAt, leftBehindLines } from "./worktree.ts";
import { finishReview, reviewDetails } from "./review.ts";
import { recordMessage } from "./events.ts";
import { closeNote, deliverPendingQuestion, deliverPendingReport, sendDueReminders, sendFinal, userClosedNote, type FinalMessage, type ParentMessage } from "./orders.ts";
import {
  CLOSE_ON_SHUTDOWN,
  dropLog,
  ownsSession,
  getModuleAbortSignal,
  live,
  observeRunningSubagent,
  PANE_CLOSED,
  refreshChildPhases,
  runningSubagents,
  STATUS_INTERVAL_KEY,
  statusConfig,
  stopTimer,
  updateWidget,
  type RunningSubagent,
  type SubagentResult,
} from "./state.ts";

export function resolveResultPresentation(
  result: Pick<
    SubagentResult,
    "exitCode" | "elapsed" | "summary" | "sessionFile" | "sessionId" | "errorMessage"
  >,
  name: string,
): string {
  // Name is the persistent handle: the same name steers a running subagent or
  // resumes a finished one, so follow-ups always reference it.
  const sessionRef = `\n\nFollow up with subagent_message({ name: "${name}", message: "…" })`;

  if (result.errorMessage === PANE_CLOSED) {
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} (pane closed before it finished).\n\n` +
      `${result.summary}${sessionRef}`
    );
  }

  if (result.errorMessage) {
    // Auto-retry exhausted or other agent-loop error. The subagent did not
    // produce a usable result — surface the underlying provider/network
    // failure so the orchestrator can decide whether to retry, resume, or
    // change approach instead of silently treating the run as completed.
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error — auto-retry exhausted).\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_message.${sessionRef}`
    );
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

/** Interval timer for status transition checks. */
let statusInterval: ReturnType<typeof setInterval> | null = null;
/** SC-2: the lead session the status timer works for (its `pi`). */
let statusWriter: ExtensionAPI | null = null;

/**
 * Status transitions and reminders for `pi`'s session, once a second. SC-2: a launch that ends after its session did
 * starts none; a timer of an ended session gives way to the current one's, and stops itself at its next tick without
 * sending. Nothing a tick throws escapes: it is logged (`NODE_DEBUG=pi-flock`) and the timer stops.
 */
export function startStatusRefresh(pi: ExtensionAPI) {
  if (!statusConfig.enabled || !ownsSession(pi, "status refresh")) return;
  if (statusInterval && statusWriter === pi) return;
  stopStatusRefresh();
  statusWriter = pi;
  const timer: ReturnType<typeof setInterval> = setInterval(() => {
    const stop = () => (statusInterval === timer ? stopStatusRefresh() : clearInterval(timer));
    if (!ownsSession(pi, "status refresh tick")) return stop();
    try {
      statusTick(pi, stop);
    } catch {
      dropLog.write("status refresh stopped: its tick threw");
      stop();
    }
  }, 1000);
  statusInterval = timer;
  statusInterval.unref?.(); // Pi's TUI keeps the process alive; a script or test that never stops it still exits.

  (globalThis as any)[STATUS_INTERVAL_KEY] = statusInterval;
}

function statusTick(pi: ExtensionAPI, stop: () => void): void {
  if (runningSubagents.size === 0) return stop();

  const transitionLines: string[] = [];
  const transitioned = new Set<string>();
  const now = Date.now();
  let shouldRefreshWidget = false;

  for (const running of runningSubagents.values()) {
    observeRunningSubagent(running, now);
    const { nextState, snapshot, transition } = advanceStatusState(running.statusState, now);
    if (nextState.currentKind !== running.statusState.currentKind) {
      shouldRefreshWidget = true;
    }
    running.statusState = nextState;

    // Interactive subagents (long-running, user-driven) intentionally don't
    // wake the parent session on stalled/recovered transitions — the user is
    // working in the subagent's pane, and a steer message here would burn an
    // orchestrator turn on a no-op "still waiting" ping. Widget still updates.
    if (transition && !running.interactive) {
      transitionLines.push(formatTransitionLine(running.name, snapshot, transition));
      transitioned.add(running.name);
    }
  }

  if (shouldRefreshWidget) updateWidget();

  if (now - lastReminderCheck >= REMINDER_CHECK_MS) {
    lastReminderCheck = now;
    refreshChildPhases();
    sendDueReminders(pi, now, live.childPhases);
  }

  if (transitionLines.length > 0) {
    const capped = capStatusLines(transitionLines, statusConfig.lineLimit);
    const message = {
      customType: "subagent_status",
      content: formatStatusAggregate(transitionLines, statusConfig.lineLimit),
      display: true,
      details: { lines: capped.visibleLines, overflow: capped.overflow },
    };
    pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
    recordMessage(message, transitioned.size === 1 ? { child: [...transitioned][0] } : {}, pi);
  }
}

export function stopStatusRefresh(): void {
  if (statusInterval) statusInterval = stopTimer(STATUS_INTERVAL_KEY);
  statusWriter = null;
}

const REMINDER_CHECK_MS = 10_000;
let lastReminderCheck = 0;

export function shouldCloseAfterWatchError(persistent: boolean | undefined, signal: AbortSignal): boolean {
  return !persistent && (!signal.aborted || signal.reason === CLOSE_ON_SHUTDOWN);
}

/**
 * Watch a launched subagent until it exits. Polls for completion, extracts
 * the summary from the session file, cleans up the surface,
 * and removes the entry from runningSubagents.
 */
async function watchSubagent(
  running: RunningSubagent,
  signal: AbortSignal,
  fromEntry = 0,
): Promise<SubagentResult> {
  const { name, task, surface, startTime, sessionFile } = running;

  const watchSignal = AbortSignal.any([signal, getModuleAbortSignal()]);
  try {
    const result = await pollForExit(surface, watchSignal, {
      interval: 1000,
      sessionFile,
      exitFile: running.exitFile,
      errorFile: running.errorFile,
      onTick() {
        observeRunningSubagent(running);
        deliverPendingQuestion(running);
        deliverPendingReport(running);
      },
    });

    watchSignal.throwIfAborted();
    const elapsed = Math.floor((Date.now() - startTime) / 1000);

    deliverPendingReport(running);

    // A reopened session reports only what it wrote since the reopen (`fromEntry` > 0).
    const reopened = fromEntry > 0;
    const summary =
      (existsSync(sessionFile) ? findLastAssistantMessage(getNewEntries(sessionFile, fromEntry)) : null) ??
      (result.errorMessage
        ? `Subagent error: ${result.errorMessage}`
        : result.exitCode !== 0
          ? `${reopened ? "Resumed session" : "Sub-agent"} exited with code ${result.exitCode}`
          : reopened ? "Resumed session exited without new output" : "Sub-agent exited without output");

    const stats = existsSync(sessionFile) ? summarizeSessionStats(sessionFile) : null;
    const subagentSessionId = existsSync(sessionFile) ? getSessionId(sessionFile) : null;

    if (result.errorMessage !== PANE_CLOSED) closeSurface(surface);
    runningSubagents.delete(running.id);

    return {
      name,
      task,
      summary,
      sessionFile,
      ...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
      exitCode: result.exitCode,
      elapsed,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      ...(stats ? { stats } : {}),
    };
  } catch (err: any) {
    // A reload detaches the watcher; it is not permission to close a pane.
    if (shouldCloseAfterWatchError(running.persistent, watchSignal)) {
      try {
        closeSurface(surface);
      } catch {}
    }
    runningSubagents.delete(running.id);

    if (watchSignal.aborted) {
      return {
        name,
        task,
        summary: "Subagent cancelled.",
        exitCode: 1,
        elapsed: Math.floor((Date.now() - startTime) / 1000),
        error: "cancelled",
        sessionFile,
      };
    }
    return {
      name,
      task,
      summary: `Subagent error: ${err?.message ?? String(err)}`,
      exitCode: 1,
      elapsed: Math.floor((Date.now() - startTime) / 1000),
      error: err?.message ?? String(err),
    };
  }
}

/** The ONE terminal message for an exited child: the quiet user-close note or the result card, folded with undelivered work. */
export function completionMessage(running: RunningSubagent, result: SubagentResult): FinalMessage {
  // A gate-launched reviewer's result leads with its review's tag and verdict.
  const review = finishReview(running, result.summary, !!(result.error || result.errorMessage || result.exitCode !== 0));
  return closeNote(running, autoClosedNote(running, userClosedNote(running, result)) ?? {
    message: {
      // A gate-launched reviewer's verdict renders as a review (renderers.ts); the content stays the result the lead reads.
      customType: review ? "subagent_review" : "subagent_result",
      content: `${review ? `${review.line}\n\n` : ""}${resolveResultPresentation(result, running.name)}`,
      display: true,
      details: {
        ...(review ? { review: reviewDetails(review.record) } : {}),
        name: running.name,
        task: running.task,
        agent: running.agent,
        exitCode: result.exitCode,
        elapsed: result.elapsed,
        sessionFile: result.sessionFile,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
        ...(result.stats ? { stats: result.stats } : {}),
      },
    },
    options: { triggerTurn: true, deliverAs: "steer" },
  }, Date.now(), (note) => withLeftBehind(running, note));
}

/** A child `/flock autoclose` closed: the same quiet note, saying why. */
function autoClosedNote(running: RunningSubagent, note: ParentMessage | undefined): ParentMessage | undefined {
  if (!note || !running.autoClosed) return note;
  const reason = "reported done";
  return { ...note, message: { ...note.message, content: `Auto-closed "${running.name}": ${reason}.`, details: { ...note.message.details, autoClosed: reason } } };
}

/**
 * UX-9: the flock-made worktree a child created and left: its lines name the worktree, branch and state, and point to
 * `/flock worktrees`. RG-1c: only its creator (a registry entry with the worktree's `base`) lists it; a child that
 * borrowed it via cwd (a gate-launched reviewer, a spawn given its path) never owned it.
 */
export function leftBehindOf(running: Pick<RunningSubagent, "name" | "cwd" | "registryDir">): string[] {
  if (!running.cwd || !running.registryDir || !readNameRegistry(running.registryDir)[running.name]?.base) return [];
  const worktree = flockWorktreeAt(running.cwd);
  return worktree ? leftBehindLines(worktree) : [];
}

function withLeftBehind(running: RunningSubagent, final: ParentMessage): ParentMessage {
  const leftBehind = leftBehindOf(running);
  if (!leftBehind.length) return final;
  return { ...final, message: { ...final.message, content: `${final.message.content}\n\n${leftBehind.join("\n")}`, details: { ...final.message.details, leftBehind } } };
}

/** WT-1: hears each child that closed (after its close note; not on the lead's own shutdown or reload). index.ts: auto-prune. */
let childClosed: ((running: RunningSubagent) => void) | undefined;
export const onChildClosed = (listener: ((running: RunningSubagent) => void) | undefined) => void (childClosed = listener);

/**
 * Watch a child until it exits and send its completionMessage. Spawn, reopen
 * and reconnect all go through here.
 * `fromEntry`: session entries before a reopen; `sessionId`: the registry's id.
 * `writer` (SC-2): the lead session watching it (its `pi`); what it sends goes there, or nowhere once that session ended.
 */
export function reportWhenDone(running: RunningSubagent, writer: ExtensionAPI, opts: { fromEntry?: number; sessionId?: string } = {}): void {
  // SC-2: launched after its session ended (a late reopen or spawn): not watched here, nothing closed or sent. Its pane is
  // labelled with that session, whose next start reconnects it, or finds it ended and closes it (A2-6).
  if (!ownsSession(writer, `${running.name}'s watcher`)) {
    if (runningSubagents.get(running.id) === running) runningSubagents.delete(running.id);
    return;
  }
  running.writer = writer;
  running.abortController ??= new AbortController();
  watchSubagent(running, running.abortController.signal, opts.fromEntry)
    .then((raw) => {
      // Parent shutdown/reload: this session's pi handle is stale and the
      // child may live on (persistent panes). Report nothing.
      if (raw.error === "cancelled") return;
      // SC-2: its session ended meanwhile: no close here (inbox, orders, `.reports/` as they are); that session's next start does it.
      if (!ownsSession(writer, `${running.name}'s completion`)) return;
      updateWidget();
      const final = completionMessage(running, opts.sessionId ? { ...raw, sessionId: opts.sessionId } : raw);
      sendFinal(running.sessionFile, final, writer);
      // WT-1: only here, on SC-2's owned path, after the close note went to this session: a stale completion returned above.
      try { childClosed?.(running); } catch {} // A listener's failure is its own.
    })
    .catch((err) => {
      if (!ownsSession(writer, `${running.name}'s completion`)) return;
      updateWidget();
      sendFinal(running.sessionFile, {
        message: {
          customType: "subagent_result",
          content: `Sub-agent "${running.name}" error: ${err?.message ?? String(err)}`,
          display: true,
          details: { name: running.name, task: running.task, error: err?.message },
        },
        options: { triggerTurn: true, deliverAs: "steer" },
      }, writer);
    });
}
