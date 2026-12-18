import { registerProgress, showProgress, type ProgressState } from "./progress.ts";
import { FLOCK_COMMANDS, FLOCK_SHORTCUT, flockCompletions, runFlock, type FlockHost } from "./flock-command.ts";
/**
 * Extension loaded into sub-agents.
 * - Shows agent identity + available tools as a styled widget above the editor (toggle with /flock → Tools list)
 * - Provides an `ask_question` tool: questions for the orchestrator go through the parent;
 *   questions for the user open a dialog in this pane (U-8)
 *
 * Subagents do NOT self-terminate via a tool. Auto-exit agents shut down
 * automatically when their agent run settles (see the `agent_settled` handler);
 * interactive agents end when the human exits the pane.
 *
 * An orchestrator `ask_question` keeps the session OPEN: it queues a `${sessionFile}.ask.d/`
 * signal the parent's watcher picks up, parks the session in a "waiting" state
 * (auto-exit is suppressed for that turn via `awaitingAnswer`), and the parent
 * replies with subagent_message — which lands as the subagent's next turn.
 */
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  queueQuestion,
  queueReport,
  userQuestionLine,
  type InboxMessage,
  type OrderReport,
  type QueuedQuestion,
  type UserQuestionNote,
  type ReportStatus,
} from "./reports.ts";
import { focusLeadPane, paneBadge, readChildReviewMark, readChildStepMark, readLeadEmoji, ringBell, setChildEmojiMark } from "./tmux.ts";
import { TMUX_TIMEOUT } from "./tmux-timeout.ts";
import { emojiOn, setEmoji } from "./flair.ts";
import { askInPane } from "./question-dialog.ts";
import { PALETTE, reducedMotion, type ReportedStep, type ReviewPhase } from "./palette.ts";
import { displayPath, oneLine } from "./display.ts";
import { createSubagentActivityRecorder } from "./activity.ts";
import { forwardActivityEvents } from "./child-activity.ts";
import { registerChildShellTimeout } from "./child-shell-timeout.ts";
import { createChildCompactor } from "./child-compact.ts";
import { drainInbox, formatInboxMessage, infoBody, inboxHasWork, inboxPending, isOrderText, leadHeadings, openInbox, ORCHESTRATOR_MARKER, pickInbox, retryInbox } from "./child-inbox.ts";
import { findLatestAssistantError, lastAssistantText, modelErrorText, parseReportFields, runningChildrenCount, shouldAutoExitOnAgentEnd, workOrderGoal } from "./child-report.ts";
import { cardTitle, childPhase, createBorderSpinner, nextStep, readPhase, reviewCard, UNMERGED_NEXT_STEP, UNMERGED_TITLE, type ChildPhase } from "./child-phase.ts";
import { askQuestionTool, buildQuestion, remainingQuestions } from "./child-question.ts";
import { APPROVAL_DIALOG } from "./approval.ts";
import { flockWorktreeRoot, isWorktreeMerged } from "./worktree.ts";
import { footerBits, registerFooter } from "./footer.ts";
import { registerRecap } from "./recap.ts";

/** Turn state a child hands to its next instance across `/reload` (A2-7). */
const RELOAD_STATE = Symbol.for("pi-flock/child-reload-state");
type ReloadState = {
  agentStarted: boolean;
  initialTurnEnded: boolean;
  reportPending: boolean;
  openOrderId: string | undefined;
  cardOrder: string | undefined;
  cancelRequested: string | undefined;
  awaitingAnswer: boolean;
  lastReportStatus: ReportStatus | undefined;
  reportedOrder: string | undefined;
  scopedGoal: string;
  goalState: ChildPhase;
  failedText: string | undefined;
  pendingQuestions: string[];
  takenOver: string[];
};

export default function (pi: ExtensionAPI) {
  let toolNames: string[] = [];
  let expanded = false;

  // Read subagent identity from env vars (set by parent orchestrator)
  let goalState: ChildPhase = "ready";
  // UX-4: status of the last report; local turns keep showing it until the next order arrives.
  let lastReportStatus: ReportStatus | undefined;
  // A2-25: order the last report answered; a typed follow-up report after a non-done one goes on it.
  let reportedOrder: string | undefined;
  const borderSpinner = createBorderSpinner();
  let publishedPhase = "";
  // Lets the parent's layout and widget see at a glance which panes need the human or can close.
  // The pane border line takes the state colour too (pane-border-style is per pane since tmux 3.x).
  // A2-22: `@pi-child-unmerged` turns the done border into `✓ DONE · NOT MERGED`, as on the card; the phase stays `done` for the lead.
  const publishPhase = () => {
    const pane = process.env.TMUX_PANE;
    const unmerged = isUnmerged();
    const published = unmerged ? "done:unmerged" : goalState;
    if (!pane || publishedPhase === published) return;
    publishedPhase = published;
    try {
      execFileSync("tmux", ["set-option", "-p", "-t", pane, "@pi-child-phase", goalState, ";", "set-option", "-p", "-t", pane, "pane-border-style", `fg=${PALETTE[goalState].tmux}`, ";", "set-option", "-p", ...(unmerged ? ["-t", pane, "@pi-child-unmerged", "1"] : ["-u", "-t", pane, "@pi-child-unmerged"])], { stdio: "ignore", timeout: TMUX_TIMEOUT.callMs });
    } catch {
      // Best effort: the pane may be gone or tmux unavailable.
    }
    if (goalState === "working" && !reducedMotion()) borderSpinner.start(pane);
    else borderSpinner.stop();
  };
  // Open user-question dialogs, and the phase to go back to when the last one closes.
  // The model error that failed the last turn (`model error: …`), for the failed card.
  let failedText: string | undefined;
  let dialogsOpen = 0;
  /** TG-5: the in-pane questions open now, by id: each closes its dialog with an answer the lead sent (from Telegram, or TG-7's Mini App). */
  const paneQuestions = new Map<string, (text: string, from?: "miniapp") => void>();
  let phaseBeforeDialog: ChildPhase = "working";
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
      execFile("tmux", ["display-message", "-p", "-t", pane, "#{pane_active}#{window_active}"], { timeout: TMUX_TIMEOUT.callMs }, (error, stdout) => {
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
  // A2-21: in a flock worktree, `done` reads `done · not merged` (as in the lead) until the branch is in the main checkout.
  // Same check as the lead's row, at most every 10s, off the render path; false until the first check answers.
  let worktree: { cwd: string; root: string } | undefined;
  let mergeTimer: ReturnType<typeof setInterval> | undefined;
  let merged = false;
  let mergedCheckedAt = 0;
  const checkMerged = () => {
    if (!worktree || goalState !== "done" || Date.now() - mergedCheckedAt < 10_000) return;
    const at = (mergedCheckedAt = Date.now());
    void isWorktreeMerged(worktree.cwd, worktree.root).then((now) => {
      // A turn started since (agent_start reset the check): this answer is stale.
      if (at !== mergedCheckedAt || now === merged) return;
      merged = now;
      publishPhase();
      refreshProgress();
    });
  };
  function isUnmerged() {
    return goalState === "done" && !!worktree && !merged;
  }
  // RG-2: the lead marks this pane with its review state; read off the render path, at most every 2s.
  let reviewMark: { phase: ReviewPhase; text: string } | undefined;
  let reviewMarkKey = "";
  let reviewCheckedAt = 0;
  let stepMark: { step: ReportedStep; text: string } | undefined;
  const checkReviewMark = () => {
    const pane = process.env.TMUX_PANE;
    if (!pane || Date.now() - reviewCheckedAt < 2000) return;
    reviewCheckedAt = Date.now();
    readChildReviewMark(pane, (mark) => {
      const key = mark ? `${mark.phase}\t${mark.text}` : "";
      if (key === reviewMarkKey) return;
      reviewMarkKey = key;
      reviewMark = mark;
      refreshProgress();
    });
    // QO-1: the lead's emoji switch, for this card.
    readLeadEmoji(process.env.PI_SUBAGENT_LEAD_PANE, (on) => {
      if (on === undefined) return;
      // QO-2: and for its border.
      setChildEmojiMark(pane, on);
      if (on === emojiOn()) return;
      setEmoji(on);
      refreshProgress();
    });
    // RX-1: who acts next on this pane's report, marked by the lead.
    readChildStepMark(pane, (mark) => {
      if (mark?.step === stepMark?.step && mark?.text === stepMark?.text) return;
      stepMark = mark;
      refreshProgress();
    });
  };
  // Every child gets the full card in roomy panes and a two-line card in small ones.
  const progressState = (): ProgressState & { phase: ChildPhase } => {
    checkMerged();
    checkReviewMark();
    const unmerged = isUnmerged();
    const card = {
      title: unmerged ? UNMERGED_TITLE : cardTitle(goalState),
      phase: goalState,
      spinning: goalState === "working",
      objective: scopedGoal,
      summary: subagentName || subagentAgent,
      identity: cardIdentity(),
      order: cardOrder,
      location: displayPath(process.cwd()),
      details: [`Checkout: ${process.cwd()}`],
      next: unmerged ? UNMERGED_NEXT_STEP : nextStep(goalState, dialogsOpen > 0, stepMark?.step, goalState === "failed" ? failedText : stepMark?.text),
    };
    // Under review, BLOCK or waiting for a review decision: not ready to close yet.
    const review = goalState === "done" ? reviewCard(reviewMark) : undefined;
    return review ? { ...card, title: review.title, swatch: review.swatch, next: review.next } : card;
  };
  // Pi's footer is replaced; the card's bottom edge shows model, cost and context % (the checkout is on the card already).
  registerFooter(pi);
  const recap = registerRecap(pi);
  const refreshProgress = registerProgress(pi, progressState, { hint: "/flock → Tools list", focused: paneFocused, stats: (ctx) => footerBits(ctx) });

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
        const hint = theme.fg("muted", "  (/flock → Tools list to collapse)");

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
  /** rv-36: per answer message sent to the model (oldest first), the `re` of each answer in it. */
  const sentAnswers: Array<Array<string | undefined>> = [];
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
  // CX-1: a persistent child over the context threshold compacts after its report; the inbox waits until it ends.
  const compactor = !autoExit && process.env.PI_SUBAGENT_SESSION ? createChildCompactor(process.env.PI_SUBAGENT_SESSION) : undefined;

  // Show widget + status bar on session start
  pi.on("session_start", (event, ctx) => {
    recorder.sessionStart();
    // A2-7: `/reload` runs this extension again with launch defaults; take the previous instance's turn state instead.
    const reloaded = (globalThis as any)[RELOAD_STATE] as ReloadState | undefined;
    delete (globalThis as any)[RELOAD_STATE];
    if ((event as any)?.reason === "reload" && reloaded) {
      ({ agentStarted, initialTurnEnded, reportPending, openOrderId, cardOrder, cancelRequested, awaitingAnswer, lastReportStatus, reportedOrder, scopedGoal, goalState, failedText } = reloaded);
      pendingQuestions = new Set(reloaded.pendingQuestions);
      for (const id of reloaded.takenOver) takenOver.add(id);
    }
    const root = flockWorktreeRoot(process.cwd());
    worktree = root ? { cwd: process.cwd(), root } : undefined;
    if (worktree && !mergeTimer) {
      mergeTimer = setInterval(checkMerged, 10_000);
      mergeTimer.unref?.();
    }
    const tools = pi.getAllTools();
    toolNames = tools.map((t) => t.name).sort();

    if (!scopedGoal && !autoExit) {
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
        const previous = readPhase(execFileSync("tmux", ["show-options", "-pqv", "-t", pane, "@pi-child-phase"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: TMUX_TIMEOUT.callMs }).trim());
        if (previous === "done" || previous === "reported") {
          // An old pane's `review` is published again as `reported`.
          goalState = previous;
          if (previous === "done") publishedPhase = previous;
          // The status itself is gone; any non-done status keeps `reported`.
          lastReportStatus = previous === "done" ? "done" : "unknown";
        }
      } catch {
        // Best effort: no tmux, or the option is unset.
      }
    }
    renderWidget(ctx, null);
    publishPhase();

    // Orchestrator messages arrive through a file inbox, not tmux keystrokes,
    // so delivery never depends on what the pane UI is showing.
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    if (sessionFile && !inboxTimer) {
      // Inbox messages that will not run (pre-upgrade, or taken by a run that
      // stopped mid-handoff): the child and the lead each get one note.
      try {
        openInbox(sessionFile, (note) => {
          queueReport(sessionFile, note);
          pi.sendMessage({ customType: "orchestrator_info", content: `[orchestrator info]\n${note.report}`, display: true }, { deliverAs: "nextTurn" });
        });
      } catch {
        // No inbox dir: each send recreates it, and the tick reads what lands there.
      }
      inboxTimer = setInterval(() => {
        inboxTick(sessionFile, ctx);
        checkReviewMark();
      }, 500);
      inboxTimer.unref?.(); // Pi's TUI keeps the process alive; a script or test that never shuts down still exits.
    }
  });

  const closeOrder = (sessionFile: string, re: string, status: NonNullable<OrderReport["status"]>, report: string) =>
    queueReport(sessionFile, { v: 2, re, state: "report", status, report, aborted: false });

  /** Act on the inbox messages pickInbox chose; returns the orders that must wait for a later turn. */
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
    // TG-5: an answer for a question open in this pane's dialog answers that dialog, not the model. rv-36: one marked
    // for the pane (sent from Telegram) never reaches the model: its dialog was settled here first (the user answered in
    // the pane), so it is dropped; the dialog's own `user-answered` note already told the lead who won.
    for (const answer of [...answers]) {
      const close = answer.re ? paneQuestions.get(answer.re) : undefined;
      if (!close && !answer.pane) continue;
      close?.(answer.text, answer.from);
      answers.splice(answers.indexOf(answer), 1);
    }
    // One user message per tick: several sends in one tick race each other.
    if (answers.length) {
      // rv-36: the `re` of what this message answers, for the input handler (never read back from its text).
      sentAnswers.push(answers.map((answer) => answer.re));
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
    retryInbox(sessionFile);
    // CX-1: nothing reaches the model while it compacts (a prompt then throws; a message would start a run beside it);
    // the rest stays queued, untouched. Cancels go on: the compaction follows a report, so no order is open, and a cancel
    // only closes a queued order (or answers `unknown-order`), with no prompt.
    if (compactor?.compacting) {
      drainInbox(sessionFile, (messages) => deliverInbox(sessionFile, messages, ctx, false, false), (messages, complete) => pickInbox(messages, false, complete, openOrderId).filter((message) => message.kind === "cancel" || message.kind === "order"));
      return;
    }
    // Answers and info may arrive mid-run; persistent children start orders only when idle.
    if (!autoExit && !agentStarted) return;
    if (Date.now() - inboxStartingAt < 10_000) return;
    const idle = ctx.isIdle();
    // Pi can run queued follow-ups inside the same agent loop: wait for the
    // previous order's report so each persistent work order gets its own.
    const canStartOrder = autoExit || (initialTurnEnded && idle && !reportPending);
    if (!inboxHasWork(sessionFile, canStartOrder, openOrderId)) return;
    // A scan cut short by a read error may hide an order's cancel, or a cancel's order: see pickInbox.
    drainInbox(sessionFile, (messages) => deliverInbox(sessionFile, messages, ctx, idle, canStartOrder), (messages, complete) => pickInbox(messages, canStartOrder, complete, openOrderId));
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
          lastReportStatus = undefined;
          const goal = workOrderGoal(text.replace(/^\[orchestrator[^\]]*\]\s?/, ""));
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
    // would stay set and agent_settled would park the session as `waiting` even
    // though the answer already arrived and was consumed. (The `input` event
    // fires for mid-run steers because prompt() emits it before queueing.)
    // With several questions pending, answers tagged `re q-N` clear only theirs.
    const answered = fromOrchestrator && text.startsWith("[orchestrator answer") ? sentAnswers.shift() : undefined;
    pendingQuestions = remainingQuestions(answered, fromOrchestrator, pendingQuestions);
    awaitingAnswer = pendingQuestions.size > 0;
  });

  pi.on("before_agent_start", () => {
    recorder.beforeAgentStart();
  });

  pi.on("agent_start", (_event, ctx) => {
    goalState = "working";
    // A new turn may add commits: the next `done` checks the merge again.
    merged = false;
    mergedCheckedAt = 0;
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

  // A2-5: Pi may retry or continue after agent_end (provider error, queued
  // messages, compaction) and emits agent_settled only once the run is over.
  // agent_end collects each attempt's messages; the report, phase and auto-exit
  // follow at agent_settled, from the latest attempt.
  let runMessages: any[] | undefined;
  pi.on("agent_end", (event) => {
    runMessages = [...(runMessages ?? []), ...(((event as any).messages as any[] | undefined) ?? [])];
  });

  pi.on("agent_settled", (event, ctx) => {
    if (!runMessages) return;
    const messages = runMessages;
    runMessages = undefined;
    initialTurnEnded = true;
    agentRunning = false;

    // Report to the orchestrator without exiting. Skip while an ask_question is
    // pending (the question already went up; the reply re-arms the report).
    const reportFile = process.env.PI_SUBAGENT_SESSION;
    // Esc ends the run as aborted even when the last attempt was an error Pi was about to retry.
    const aborted = !!(event as any)?.aborted || !shouldAutoExitOnAgentEnd(messages);
    let reportStatus: ReportStatus | undefined;
    const cancelled = !!cancelRequested && cancelRequested === openOrderId;
    const errorInfo = aborted ? null : findLatestAssistantError(messages);
    if (cancelled) {
      awaitingAnswer = false;
      pendingQuestions = new Set();
    }
    if (((!autoExit && reportPending && !awaitingAnswer) || cancelled) && reportFile) {
      reportPending = false;
      const re = openOrderId;
      openOrderId = cancelRequested = undefined;
      try {
        const text = lastAssistantText(messages) || (errorInfo ? modelErrorText(errorInfo) : "(no assistant text)");
        const fields = parseReportFields(text);
        if (cancelled) fields.status = "cancelled";
        else if (errorInfo && fields.status === "unknown") fields.status = "failed";
        queueReport(reportFile, { v: 2, ...(re ? { re } : {}), state: "report", ...(cancelled ? { status: "cancelled" as const } : {}), report: text, aborted, fields });
        reportStatus = lastReportStatus = fields.status;
        reportedOrder = re;
      } catch {
        // Best effort — the human can still relay the result manually.
      }
      // CX-1: the order is over and Pi is idle: the clean boundary to compact at, before the next order. Not after an
      // Esc (the human is at the pane) or a model error (the summary would call the failing model).
      if (!autoExit && !aborted && !errorInfo && ctx) compactor?.afterReport(ctx, re);
    } else if (!autoExit && !reportPending && !awaitingAnswer && !aborted && !errorInfo && lastReportStatus && lastReportStatus !== "done" && reportFile) {
      // A2-25: a turn typed after a blocked/partial/… report that ends in a Status line goes to the lead on that order.
      const text = lastAssistantText(messages);
      const fields = parseReportFields(text);
      if (fields.status !== "unknown") {
        try {
          queueReport(reportFile, { v: 2, ...(reportedOrder ? { re: reportedOrder } : {}), state: "report", report: text, aborted, fields, followUp: true });
          reportStatus = lastReportStatus = fields.status;
        } catch {}
      }
    }
    failedText = errorInfo ? modelErrorText(errorInfo) : undefined;
    goalState = childPhase({
      running: false,
      awaitingAnswer,
      aborted,
      failed: !!errorInfo,
      reportStatus: reportStatus ?? lastReportStatus,
      inboxPending: !!reportFile && inboxPending(reportFile),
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
      !aborted;

    if (shouldExit) {
      // Surface stopReason: "error" turns (auto-retry exhausted, provider
      // overload, etc.) to the parent via the .exit sidecar so the watcher
      // can report a clear failure with the underlying error message.
      // Without this the parent would only see exit code 0 and a stale
      // assistant message, mistaking the crash for a successful completion.
      // A2-9: this launch's sidecar; a lead older than that reads `${sessionFile}.exit`.
      const sessionFile = process.env.PI_SUBAGENT_SESSION;
      const errorFile = process.env.PI_SUBAGENT_ERROR_FILE || (sessionFile && `${sessionFile}.exit`);
      if (errorInfo && errorFile) {
        try {
          writeFileSync(
            errorFile,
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

  forwardActivityEvents(pi, recorder);
  registerChildShellTimeout(pi);

  // UX2-11: the model reads `[orchestrator info m-N]`; the pane shows a plain heading and the text unchanged.
  pi.registerMessageRenderer("orchestrator_info", (message, options, theme) => {
    const box = new Box(options.outputPad, 1, (text: string) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg("customMessageLabel", theme.bold("Info from the lead")), 0, 0));
    box.addChild(new Spacer(1));
    box.addChild(new Markdown(leadHeadings(infoBody(typeof message.content === "string" ? message.content : "")), 0, 0, getMarkdownTheme(), { color: (text: string) => theme.fg("customMessageText", text) }));
    return box;
  });

  // A2-22: orders and answers arrive as user messages; the pane shows their header as a heading too. Older Pi lacks the hook.
  pi.registerMarkdownTransformer?.(leadHeadings, { messageTypes: ["user"] });

  pi.on("session_shutdown", (event) => {
    if ((event as any)?.reason === "reload") {
      const state: ReloadState = { agentStarted, initialTurnEnded, reportPending, openOrderId, cardOrder, cancelRequested, awaitingAnswer, lastReportStatus, reportedOrder, scopedGoal, goalState, failedText, pendingQuestions: [...pendingQuestions], takenOver: [...takenOver] };
      (globalThis as any)[RELOAD_STATE] = state;
    }
    if (inboxTimer) clearInterval(inboxTimer);
    inboxTimer = null;
    if (mergeTimer) clearInterval(mergeTimer);
    mergeTimer = undefined;
    stopApprovalDialog?.();
    borderSpinner.stop();
    recorder.sessionShutdown((event as any).reason);
  });

  // Toggle expand/collapse: /flock → Tools list, or the shortcut below
  const toggleTools = (ctx: ExtensionContext) => {
    expanded = !expanded;
    renderWidget(ctx, null);
  };
  pi.registerShortcut("ctrl+alt+o", { description: "Toggle subagent tools widget", handler: toggleTools });

  // /flock in a child pane: an `inChild` state makes runFlock use only these host methods.
  const childState = () => ({ inChild: { persistent: !autoExit, toolsShown: expanded }, children: [], flockOn: false, autoSpawn: false });
  const flockHost: Pick<FlockHost, "state" | "progress" | "recap" | "toggleTools" | "backToLead"> = {
    state: childState,
    progress: (ctx) => showProgress(ctx, progressState()),
    recap: (ctx, args) => recap(args, ctx),
    toggleTools,
    backToLead: (ctx) => {
      if (!focusLeadPane()) ctx.ui.notify("No lead pane found in this tmux session.", "warning");
    },
  };
  const openFlock = (args: string, ctx: ExtensionContext) => runFlock(args, ctx, flockHost as FlockHost);
  for (const name of FLOCK_COMMANDS) pi.registerCommand(name, {
    description: name === "flock" ? "Flock menu: back to lead, progress, recap, tools list" : "Alias of /flock",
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
    const note = (payload: Pick<UserQuestionNote, "state" | "id" | "question"> & { status?: "answered" | "cancelled"; options?: string[]; via?: "lead"; from?: "miniapp" }) => {
      try {
        const full = { v: 2, ...(re ? { re } : {}), ...payload } as UserQuestionNote;
        queueReport(sessionFile, { ...full, report: userQuestionLine(full) });
      } catch {} // Notice only: the dialog must still open.
    };
    if (!dialogsOpen++) phaseBeforeDialog = goalState;
    goalState = "question";
    publishPhase();
    refreshProgress();
    ringBell(`${question.name} asks you: ${oneLine(question.question).slice(0, 120)}`);
    // TG-4: the choices' labels go along, so the lead's Telegram topic can offer them as buttons.
    note({ state: "asked-user", id, question: question.question, ...(question.options?.length ? { options: question.options.map((option) => option.label) } : {}) });
    let answer: string | undefined;
    let viaLead = false;
    // TG-5: an answer from the lead for this question (sent from its Telegram topic) closes the dialog and is the answer.
    const fromLead = new AbortController();
    let leadAnswer: string | undefined;
    let fromApp = false;
    paneQuestions.set(id, (text, from) => {
      leadAnswer = text;
      fromApp = from === "miniapp";
      fromLead.abort();
      ui.notify?.(`${id}: answered in ${fromApp ? "the Mini App" : "Telegram"}`, "info");
    });
    try {
      answer = await askInPane(ui, question, signal ? AbortSignal.any([signal, fromLead.signal]) : fromLead.signal);
      if (answer === undefined && leadAnswer !== undefined) {
        answer = leadAnswer;
        viaLead = true;
      }
    } finally {
      paneQuestions.delete(id);
      if (!--dialogsOpen) goalState = phaseBeforeDialog;
      publishPhase();
      refreshProgress();
      // Status only: the answer stays in this child's tool result (A2-2).
      // rv-36: `via: "lead"` when the lead's answer (from Telegram) closed it: the lead learns which side won.
      note({ state: "user-answered", id, question: question.question, status: answer !== undefined ? "answered" : "cancelled", ...(viaLead ? { via: "lead" as const, ...(fromApp ? { from: "miniapp" as const } : {}) } : {}) });
    }
    return {
      content: [{ type: "text" as const, text: answer !== undefined ? `User answered: ${answer}` : "User cancelled the question." }],
      details: { id, ...(re ? { re } : {}), audience: "user" as const, question: question.question, ...(answer !== undefined ? { answer } : { cancelled: true }) },
    };
  }

  // P1-7: this child's own launch approval (index.ts, nested spawn) waits here: same pulse and bell as a question.
  const stopApprovalDialog = pi.events?.on(APPROVAL_DIALOG, (data) => {
    const { open, reason } = data as { open: boolean; reason: string };
    if (open) {
      if (!dialogsOpen++) phaseBeforeDialog = goalState;
      goalState = "approval";
      ringBell(`${subagentName || subagentAgent} needs approval: ${oneLine(reason).slice(0, 120)}`);
    } else if (dialogsOpen && !--dialogsOpen) goalState = phaseBeforeDialog;
    publishPhase();
    refreshProgress();
  });

  pi.registerTool({
    ...askQuestionTool,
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
      const question = buildQuestion(sessionFile, params, openOrderId);
      const { id, re, audience } = question;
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
  });
}
