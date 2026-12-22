import { existsSync, readFileSync, statSync } from "node:fs";
import { approvePane, dialogsSettled, setDialogTap } from "./approval.ts";
import { lastAssistantText } from "./child-report.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";
import { latestRecap, PROGRESS_CHANGED } from "./progress.ts";
import { checkLines, goalChecks, goalNotes, readGoal, registerGoal, runGoal } from "./goal.ts";
import { answeredFrom, answerRemote } from "./remote.ts";
import type { RemoteActions } from "../telegram/consumer.ts";
import { registerLeadRole } from "./lead-role.ts";
import { askUserQuestionTool } from "./lead-question.ts";
import { FLOCK_COMMANDS, FLOCK_SHORTCUT, TOGGLE_SHORTCUTS, flockCompletions, runFlock, toggleFlock, type FlockHost, type FlockToggle } from "./flock-command.ts";
import { autoPruneEvent, autoPruneWorktrees, branchError, createIntentWorktree, flockWorktrees, flockWorktreesAsync, pruneFlockWorktree, worktreeSlug } from "./worktree.ts";
import { checkContextFiles, EMPTY_REPO_ORDER, ensureClone, hasNoCommits, launchPreviewLines, planClone, remoteDefaultBranch, remoteIsEmpty, withReadFirst } from "./checkout.ts";
import { displayPath, humanIds, oneLine } from "./display.ts";
import { MESSAGE_KINDS, type MessageKind } from "./reports.ts";
import { readPhase } from "./child-phase.ts";
import {
  isTmuxAvailable,
  TMUX_SETUP_HINT,
  closeSurface,
  closeSurfaceIf,
  readPanePhase,
  focusSurface,
  markLeadPane,
  unmarkLeadPane,
  setLeadAttention,
  setLeadAutoSpawn,
  setLeadEmoji,
  leadAutoSpawn,
  paneBadge,
  readChildPanes,
  allChildPaneCwds,
  allLeadPaneCwds,
  allChildPaneStates,
  tmuxSocket,
  peekSurface,
  capturePane,
} from "./tmux.ts";

import {
  closedChildren,
  nameRegistryPath,
  readNameRegistry,
  readSubagentLoadout,
  registerNameOrThrow,
  unregisterName,
} from "./session.ts";
import {
  branchPatternProblem,
  createStatusState,
  STATUS_CONFIG_PATH,
} from "./status.ts";
import {
  canonicalDir,
  discoverAgentDefinitions,
  loadAgentDefaults,
  registerToolExtension,
  resolveSubagentPaths,
  SPAWNING_TOOLS,
  SUBAGENT_ALLOWLIST,
  SubagentParams,
} from "./agents.ts";

import {
  appendOwn,
  CLOSE_ON_SHUTDOWN,
  live,
  observeRunningSubagent,
  ownsSession,
  POLL_ABORT_KEY,
  runningSubagents,
  onWidgetRefresh,
  statusConfig,
  type RunningSubagent,
} from "./state.ts";

import {
  firstLineQuoted,
  liveText,
  modeRow,
  registerMessageRenderers,
  reviewChipText,
  toolLine,
} from "./renderers.ts";

import {
  handleOccupiedSpawn,
  handleSubagentSteer,
  messageKindError,
  openOrdersLabel,
  noteUserMessage,
  sendUserMessage,
  askLeadFor,
  setOrderState,
  dropHandoffs,
  reconcileEndedChildren,
  restoreUserQuestions,
  restoreReply,
  settleHandoffs,
  childOrders,
} from "./orders.ts";

import {
  leftBehindOf,
  onChildClosed,
  reportWhenDone,
  startStatusRefresh,
  stopStatusRefresh,
} from "./watch.ts";

import {
  FOCUS_KEYS,
  orderedChildRows,
  childWidgetState,
  childRows,
  WIDGET_PHASE,
  dashboardView,
  panelStateAt,
  setAutoCloser,
  setPanelStateReader,
  SLOW_WIDGET_TICK_MS,
  startWidgetRefresh,
  stopWidgetRefresh,
  telegramCardLines,
  updateWidget,
  WIDGET_STATE_NAMES,
} from "./panel.ts";

import { registerFooter } from "./footer.ts";
import { abortReviews, childReviews, forgetReviewStores, heldReportsOf, leadReview, leadRunSettled, leadToolWanted, parseReviewRounds, reconcileReviews, reviewGate, reviewNow, roundOneSummary, roundsText, savedReviewMode, setGateMode, type ReviewMode, type ReviewRounds } from "./review.ts";
import { registerRecap } from "./recap.ts";
import { setTranscriptMode, TRANSCRIPT_MODES, transcriptMode, type TranscriptMode } from "./transcript.ts";
import { flockEvents, hasUnread, loadEvents, markAllSeen, markSeen, newestEvent, onEventRecorded, recordEvent, toolEvent, unreadChildren } from "./events.ts";
import { runTelegram, startTelegram, stopTelegram, telegramIndicator, telegramOut, type TelegramDeps } from "../telegram/command.ts";
import { childCheckout, eventExtras, eventMessage, leadAnswerText, notePaneAnswer, openUserQuestions, questionRef, settledText, topicStateFor } from "./telegram-bridge.ts";
import { reportDiff } from "./report-diff.ts";
import { onTelegramChange } from "../telegram/health.ts";
import type { TelegramSwitch } from "./palette.ts";
import { savedTopic, TOPIC_ENTRY, topicTitle, type TopicHost } from "../telegram/topic.ts";
import { NOT_OPEN } from "../telegram/publisher.ts";
import { auditEntry, remoteLine } from "../telegram/remote-audit.ts";
import { panePeek } from "./miniapp-pane.ts";
const livePi = () => live.pi;
import { launchBlock, launchDirs, launchMessage, launchProfiles, PendingLaunches, resolveLaunch, type LaunchChoices } from "./miniapp-launch.ts";
/** rv-53: the app's launch requests delivered to the lead, until a launch takes them. */
const pendingLaunches = new PendingLaunches();
import { buildSnapshot, checkSeen, goalRev } from "./miniapp-snapshot.ts";
import { buildArtifact } from "./miniapp-artifacts.ts";
import { conversationItems, MESSAGE_SOURCE_ENTRY, messageDigest, sourceMarker, takeRemote } from "./miniapp-conversation.ts";
import { diffOrderMeta } from "../../miniapp/shared/diff-order.ts";
import { RECENT_MAX, SETTLED_MAX } from "../../miniapp/shared/snapshot.ts";
import { settingAllowed, type PiInfo, type Snapshot } from "../../miniapp/shared/snapshot.ts";
import { BUDGET_ENTRY, BUDGET_MAX, periodStarts, type Budget, type BudgetAlert, type BudgetChange, type SnapshotCost } from "../../miniapp/shared/cost.ts";
import { pruneConfirmed, WorktreeCache, worktreeRows } from "./miniapp-worktrees.ts";
import type { FlockWorktree } from "./worktree.ts";
import { BudgetAlerts, buildCost, LeadCosts, ringBudget, SessionFileCosts, type LeadSession } from "./cost.ts";
import { applyNotify, DEFAULT_NOTIFY, NOTIFY_ENTRY, NOTIFY_VERSION, notifyChangeProblem, notifySame, notifyTarget, parseNotify, type NotifySettings } from "../../miniapp/shared/notify.ts";
import { PACKAGE_VERSION, POLLER_PROTO } from "../telegram/poller.ts";
import { EMOJI_MODES, emojiOn, eventQuip, flair, prefixed, QUACK, QUIPS, setEmoji, type EmojiMode } from "./flair.ts";
import {
  FIRST_ORDER,
  getArtifactDir,
  labelChild,
  launchingDirectories,
  launchingIntents,
  launchModelLine,
  launchModelName,
  launchSubagent,
  notesText,
  reservedNames,
  resolveLaunchModel,
  resumeSubagent,
  takenNameError,
  uniqueRunningName,
} from "./launch.ts";

export { registerToolExtension };

onWidgetRefresh(updateWidget);

/** Before FS-1: custom session entry recording flock mode on/off (`/flock on|off`); still read. */
const ORCHESTRATE_ENTRY = "subagents-orchestrate";
/**
 * Before FS-1: custom session entry recording the review gate mode and round cap: `{ mode, v: 2, rounds }`
 * (savedReviewMode); entries without `rounds` keep the default. Still read, here and by the timeline.
 */
const REVIEW_ENTRY = "flock-review";
/**
 * FS-1: the lead's settings, written whole on every change:
 * `{ v: 1, session, delegate, autospawn, autoclose, review, rounds, recap, transcript, emoji }` (`rounds`: a number or "unlimited";
 * `transcript` (DX-4): "compact" or "full", `emoji` (QO-1): "on" or "off", each absent in entries written before it, which still load;
 * `session`: the id of the session that wrote it). The latest entry of the branch wins over older ones and the two above.
 */
export const SETTINGS_ENTRY = "flock-settings";
/** The lead's review decision in review gate auto; active only in that mode. */
const REVIEW_TOOL = "subagent_review";

// Expose registration on a process-global so project-local extensions loaded
// via jiti (separate module instances) can reach this shared map. Set at module
// load so it's available before any `session_start` listener runs.
(globalThis as any).__pi_interactive_subagents = {
  registerToolExtension,
};

function muxUnavailableResult() {
  return {
    content: [
      {
        type: "text" as const,
        text: `Subagents require tmux. ${TMUX_SETUP_HINT}`,
      },
    ],
    details: { error: "tmux not available" },
  };
}

/** Names in this session's child registry: running and closed children. */
/** A launch result's model notes (A2-22), one warning line each under the started/resumed line. */
function modelNoteLines(details: { modelNotes?: string[] } | undefined, theme: { fg(color: "warning", text: string): string }): string {
  return (details?.modelNotes ?? []).map((note) => "\n" + theme.fg("warning", note)).join("");
}

/** QO-1: a refused or failed tool row, `418 I'm a duck: <the reason, intact>`; display only, the model reads the reason alone. */
const refusalText = (text: string, details: { error?: unknown } | undefined) => (details?.error ? flair(`${QUIPS.teapot} ${text}`, text) : text);

function registryNames(ctx: ExtensionContext): string[] {
  const sessionDir = ctx.sessionManager.getSessionDir?.();
  const sessionId = ctx.sessionManager.getSessionId?.();
  return sessionDir && sessionId ? Object.keys(readNameRegistry(getArtifactDir(sessionDir, sessionId))) : [];
}

/** Directories of running children: this session's, and every flock child pane on the tmux server (any lead, window or session). */
function liveChildCwds(): string[] {
  return [...[...runningSubagents.values()].flatMap((child) => (child.cwd ? [child.cwd] : [])), ...allChildPaneCwds()];
}

/** Entrypoint seam for tests; every other helper is imported from its own module. */
export const __test__ = {
  /** rv-60: the budget's check and its Telegram send. */
  checkBudget: (ctx: ExtensionContext) => checkBudget(ctx), costFor: (ctx: ExtensionContext) => costFor(ctx), childCostsIdle: () => childCosts.idle(), childCosts: () => childCosts,
  setBudgetSend: (send: typeof budgetSend) => { budgetSend = send; },
  /** MA-16: the worktrees the session's list is made of (instead of the scan). */
  setWorktrees: (list: (() => FlockWorktree[] | Promise<FlockWorktree[]>) | undefined) => { worktreesOverride = list; },
  liveChildCwds, telegramRemote: () => telegramRemote, miniAppSnapshot: () => miniAppSnapshot, topicHost };

/** Fallback peek for tmux without display-popup: the captured screen in a pi overlay, any key closes. */
function peekOverlay(ctx: ExtensionContext, name: string, lines: string[]): Promise<void> {
  return ctx.ui.custom<void>((tui, theme, _keys, done) => ({
    invalidate() {},
    render(width: number) {
      const body = lines.slice(-Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 2));
      return [theme.bold(`peek · ${name}`), ...body, theme.fg("dim", "any key closes")].map((line) => truncateToWidth(line, width, "…"));
    },
    handleInput() { done(); },
  }), { overlay: true, overlayOptions: { width: "80%", maxHeight: "80%" } });
}

type SavedSettings = { delegate?: boolean; autospawn?: boolean; autoclose?: boolean; review?: ReviewMode; rounds?: ReviewRounds; recap?: boolean; transcript?: TranscriptMode; emoji?: EmojiMode };
/**
 * The settings saved in a session branch, oldest entry first so the latest wins; fields never saved stay undefined.
 * Autospawn skips the launch preview, so it comes back only from an entry `sessionId` wrote itself: a fork (`/fork`,
 * `--fork`) copies the entries under a new id and starts from the default, also after its own /reload.
 */
export function savedSettings(branch: any[], sessionId: string | undefined): SavedSettings {
  const saved: SavedSettings = {};
  const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
  for (const entry of branch) {
    if (entry?.type !== "custom") continue;
    const data = entry.data ?? {};
    if (entry.customType === ORCHESTRATE_ENTRY) saved.delegate = !!data.on;
    if (entry.customType === REVIEW_ENTRY) {
      saved.review = savedReviewMode(data) ?? saved.review;
      saved.rounds = parseReviewRounds(data.rounds) ?? saved.rounds;
    }
    if (entry.customType === SETTINGS_ENTRY && data.v === 1) {
      saved.delegate = flag(data.delegate) ?? saved.delegate;
      if (sessionId && data.session === sessionId) saved.autospawn = flag(data.autospawn) ?? saved.autospawn;
      saved.autoclose = flag(data.autoclose) ?? saved.autoclose;
      saved.review = savedReviewMode({ mode: data.review, v: 2 }) ?? saved.review;
      saved.rounds = parseReviewRounds(data.rounds) ?? saved.rounds;
      saved.recap = flag(data.recap) ?? saved.recap;
      // DX-4: entries written before it have no transcript; the config default applies.
      saved.transcript = (TRANSCRIPT_MODES as readonly unknown[]).includes(data.transcript) ? data.transcript : saved.transcript;
      // QO-1: likewise emoji.
      saved.emoji = (EMOJI_MODES as readonly unknown[]).includes(data.emoji) ? data.emoji : saved.emoji;
    }
  }
  return saved;
}

/**
 * MA-12: the latest `flock-notify` entry of THIS session (rv-57: `session` saved with it; a fork's copies are another
 * session's), from its whole history (getEntries: a preference, not a branch's state), else the defaults (TG-4's).
 */
export function savedNotify(entries: readonly any[], sessionId: string | undefined): NotifySettings {
  let found: NotifySettings | undefined;
  for (const entry of entries) {
    if (!sessionId || entry?.type !== "custom" || entry.customType !== NOTIFY_ENTRY || entry.data?.session !== sessionId) continue;
    found = parseNotify(entry.data) ?? found;
  }
  return found ?? DEFAULT_NOTIFY;
}
/** rv-57: the session's whole history (every branch), where Pi has it; else the branch. */
const sessionHistory = (ctx: ExtensionContext) => (ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch()) as any[];
/** MA-12: this session's, read from its branch once (a session start forgets it), kept with every change. */
let notifyCache: { session: string; settings: NotifySettings } | undefined;
function notifySettings(ctx: ExtensionContext): NotifySettings {
  const session = ctx.sessionManager.getSessionId?.() ?? "";
  if (notifyCache?.session !== session) notifyCache = { session, settings: savedNotify(sessionHistory(ctx), ctx.sessionManager.getSessionId?.()) };
  return notifyCache.settings;
}

// ── MA-14: cost and usage (cost.ts) ──
/** The session's budget changes (`flock-budget`, its own: `session`), folded over: null is "none", absent "as configured". */
export function savedBudget(entries: readonly any[], sessionId: string | undefined): BudgetChange {
  const change: BudgetChange = {};
  for (const entry of entries) {
    if (!sessionId || entry?.type !== "custom" || entry.customType !== BUDGET_ENTRY || entry.data?.v !== 1 || entry.data.session !== sessionId) continue;
    for (const period of ["daily", "weekly"] as const) {
      const value = entry.data[period];
      if (value === null || (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= BUDGET_MAX)) change[period] = value;
    }
  }
  return change;
}
/** The budget in effect: the session's changes over config.json's `flock.telegram.miniApp.budget`. */
const effectiveBudget = (change: BudgetChange): Budget => {
  const budget: Budget = {};
  for (const period of ["daily", "weekly"] as const) {
    const value = change[period] !== undefined ? change[period] : statusConfig.telegramMiniAppBudget[period];
    if (value) budget[period] = value;
  }
  return budget;
};
const usd = (value: number) => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const budgetText = (budget: Budget) => `daily ${budget.daily ? usd(budget.daily) : "none"}, weekly ${budget.weekly ? usd(budget.weekly) : "none"}`;
let budgetCache: { session: string; change: BudgetChange } | undefined;
const BUDGET_ALERT_ENTRY = "flock-budget-alert";
/** The budget's warnings of this session (what was sent is kept in the session: a reload doesn't ring again). */
let budgetAlerts: { session: string; alerts: BudgetAlerts } | undefined;
const alertText = (alert: BudgetAlert, title: string) => {
  const when = alert.period === "daily" ? "today's" : "this week's";
  return alert.level === 100 ? `🛑 Budget: ${when} ${usd(alert.limit)} is spent (${usd(alert.spent)}) · ${title}` : `💸 Budget: 80 % of ${when} ${usd(alert.limit)} spent (${usd(alert.spent)}) · ${title}`;
};
/** rv-60: how a warning goes to Telegram (a promise of whether it went; undefined while nothing publishes). Tests replace it. */
let budgetSend: (text: string) => Promise<boolean> | undefined = (text) => telegramOut.budget(text);
/** Warnings the TUI was shown in this process (a warning not sent yet is due again: the TUI hears it once). */
const budgetNoticed = new Set<string>();
/**
 * MA-14: crossing 80 % or 100 % of a limit rings once per period (MA-12 kind `budget`, never off); the TUI hears it too.
 * rv-60: checked with the panel's tick, when the lead's turn settles, when the budget changes, when a child's costs come
 * in and when publishing starts; a warning counts as sent only once Telegram took it.
 */
function checkBudget(ctx: ExtensionContext): Promise<void> {
  if (process.env.PI_SUBAGENT_SESSION) return Promise.resolve();
  const budget = effectiveBudget(budgetChange(ctx));
  if (!budget.daily && !budget.weekly) return Promise.resolve();
  const sessionId = ctx.sessionManager.getSessionId?.();
  if (!sessionId) return Promise.resolve();
  if (budgetAlerts?.session !== sessionId) budgetAlerts = {
    session: sessionId,
    alerts: new BudgetAlerts(sessionHistory(ctx).flatMap((entry) => (entry?.type === "custom" && entry.customType === BUDGET_ALERT_ENTRY && entry.data?.session === sessionId && typeof entry.data.key === "string" ? [entry.data.key] : []))),
  };
  const now = Date.now();
  const cost = costFor(ctx, now);
  const title = topicTitle(readGoal(ctx)?.ticket, ctx.cwd ?? process.cwd());
  // rv-69: a receipt confirmed after this session ended (or another started) is dropped.
  const writer = live.pi;
  return ringBudget(budgetAlerts.alerts, cost, periodStarts(now, cost.tz), {
    text: (alert) => alertText(alert, title),
    send: (text) => budgetSend(text),
    persist: (key) => appendOwn(writer, BUDGET_ALERT_ENTRY, { v: 1, session: sessionId, key }),
    notice: (text, key) => {
      if (budgetNoticed.has(`${sessionId}|${key}`)) return;
      budgetNoticed.add(`${sessionId}|${key}`);
      ctx.ui.notify(text, "warning");
    },
  });
}
function budgetChange(ctx: ExtensionContext): BudgetChange {
  const session = ctx.sessionManager.getSessionId?.() ?? "";
  if (budgetCache?.session !== session) budgetCache = { session, change: savedBudget(sessionHistory(ctx), ctx.sessionManager.getSessionId?.()) };
  return budgetCache.change;
}
/**
 * Children's session files, caught up off the caller's path (a closed one's once); new costs in: the budget and the
 * snapshot follow. The lead's ledger, from the entries appended since the last look.
 */
const childCosts = new SessionFileCosts({
  changed: () => {
    if (live.ctx) void checkBudget(live.ctx).catch(() => {});
    telegramOut.snapshot();
  },
});
const leadCosts = new LeadCosts();
/** The zone "today" and "week" are in: MA-12's quiet-hours zone, else the system's. */
const operatorZone = (ctx: ExtensionContext) => notifySettings(ctx).quiet?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
/** rv-60: the registry's children with session files, read again only when the file changed. */
let registryFiles: { path: string; stamp: string; files: Array<[string, string]> } | undefined;
function closedChildFiles(sessionDir: string, sessionId: string): Array<[string, string]> {
  const dir = getArtifactDir(sessionDir, sessionId);
  const path = nameRegistryPath(dir);
  let stamp = "none";
  try {
    const stat = statSync(path);
    stamp = `${stat.mtimeMs}|${stat.size}`;
  } catch {}
  if (registryFiles?.path === path && registryFiles.stamp === stamp) return registryFiles.files;
  const files = Object.entries(readNameRegistry(dir)).flatMap(([name, entry]) => (typeof entry.sessionFile === "string" ? [[name, entry.sessionFile] as [string, string]] : []));
  registryFiles = { path, stamp, files };
  return files;
}
/** rv-60: the lead's context %, asked again only when its session moved on (Pi's count of entries). */
let contextCache: { key: string; pct?: number } | undefined;
function costFor(ctx: ExtensionContext, now = Date.now()): SnapshotCost {
  const session = ctx.sessionManager;
  const lead = leadCosts.update(session as LeadSession);
  const contextKey = `${session.getSessionId?.()}|${(session as LeadSession).getEntryCount?.() ?? Math.random()}`;
  if (contextCache?.key !== contextKey) contextCache = { key: contextKey, pct: piInfo(ctx).contextPct };
  // Running children (gate reviewers too: they cost), then the closed ones whose session files are still there.
  const children = new Map<string, { file: string; running: boolean }>();
  for (const child of runningSubagents.values()) if (child.sessionFile && !children.has(child.name)) children.set(child.name, { file: child.sessionFile, running: true });
  const sessionDir = session.getSessionDir?.();
  const sessionId = session.getSessionId?.();
  if (sessionDir && sessionId) for (const [name, file] of closedChildFiles(sessionDir, sessionId)) if (!children.has(name)) children.set(name, { file, running: false });
  const contextPct = contextCache.pct;
  return buildCost({
    lead, now, tz: operatorZone(ctx), budget: effectiveBudget(budgetChange(ctx)), ...(contextPct !== undefined ? { contextPct } : {}),
    children: [...children].map(([name, { file, running }]) => ({ name, ledger: childCosts.ledger(file, running) })),
  });
}

/** MA-16: tests replace git's list. */
let worktreesOverride: (() => FlockWorktree[] | Promise<FlockWorktree[]>) | undefined;
/** MA-16 rv-62: the receipts of the app's last prunes (at most 5), for the snapshot. */
let pruneReceipts: import("../../miniapp/shared/snapshot.ts").PruneReceipt[] = [];

/** TG-1/TG-2: what `/fl telegram` and the shared poller need from this session. */
const telegramDeps = (ctx: ExtensionContext): TelegramDeps => ({
  baseUrl: statusConfig.telegramBaseUrl,
  // MA-18: setup names a missing config.json (the example is read instead: no Mini App URL).
  configPath: STATUS_CONFIG_PATH, configFound: existsSync(STATUS_CONFIG_PATH),
  sessionId: ctx.sessionManager.getSessionId?.(),
  ...(process.env.PI_SUBAGENT_SESSION ? {} : { topic: topicHost(ctx), ...(telegramRemote ? { remote: telegramRemote(ctx) } : {}) }),
  // TG-7: the Mini App relay, when configured.
  ...(statusConfig.telegramMiniAppUrl ? { miniApp: { url: statusConfig.telegramMiniAppUrl } } : {}),
});
/** TG-5: set by the extension (it needs its dashboard host): what the topic's input may do. */
let telegramRemote: ((ctx: ExtensionContext) => RemoteActions) | undefined;
/**
 * SC-2: what the topic's input may do, only while `writer`'s session is the current one: an action from an ended
 * session's poller is refused at its entry (its ctx and UI are never read, nothing is written), as an error. `audit`
 * reads no ctx and drops its own late event (recordEvent's writer), so the refusal's audit never throws.
 */
const ownedRemote = (writer: ExtensionAPI, actions: RemoteActions): RemoteActions => Object.fromEntries(Object.entries(actions).map(([name, action]) => [name, name === "audit" ? action : (...args: unknown[]) => {
  if (!ownsSession(writer, `remote ${name}`)) throw new Error("its lead session ended");
  return (action as (...args: unknown[]) => unknown)(...args);
}])) as RemoteActions;
/** TG-7: set by the extension (it holds the lead's switches): this session's Mini App snapshot. */
/** rv-49: the app's close found the pane moved on since its check (tmux's own condition refused the kill). */
const MOVED = "moved";
/**
 * MA-8: what the app may ask for: the allowlisted profiles, and the session's recent dirs (the lead's, its children's
 * source checkouts, the closed ones' from the registry), keyed.
 */
function launchChoices(ctx: ExtensionContext): LaunchChoices {
  const sessionDir = ctx.sessionManager.getSessionDir?.();
  const sessionId = ctx.sessionManager.getSessionId?.();
  const registry = sessionDir && sessionId ? readNameRegistry(getArtifactDir(sessionDir, sessionId)) : {};
  const closed = Object.values(registry).slice(-20).map((entry) => {
    const loadout = typeof entry.sessionFile === "string" ? readSubagentLoadout(entry.sessionFile) : null;
    return loadout?.sourceCwd ?? loadout?.cwd;
  });
  return {
    profiles: launchProfiles(discoverAgentDefinitions(), statusConfig.telegramMiniAppLaunchProfiles),
    // rv-53: keyed by this session too (the snapshot's sessionId): another session's key is none here.
    dirs: launchDirs([ctx.cwd ?? process.cwd(), ...[...runningSubagents.values()].filter((child) => !child.review).map((child) => child.sourceCwd ?? child.cwd), ...closed.reverse()], undefined, ctx.sessionManager.getSessionId?.() ?? `pid-${process.pid}`),
  };
}
/** MA-7: this Pi for the app's Health: pi-flock's version and proto, the lead's model and context use (unknown: left out). */
function piInfo(ctx: ExtensionContext): PiInfo {
  const info: PiInfo = { version: PACKAGE_VERSION, proto: POLLER_PROTO };
  try {
    if (ctx.model?.id) info.model = ctx.model.id;
    // Unknown right after a compaction (no tokens yet): no percentage rather than a wrong one.
    const usage = ctx.getContextUsage?.();
    if (usage && usage.tokens != null && typeof usage.percent === "number") info.contextPct = usage.percent;
  } catch {} // a ctx from before /reload throws on every read
  return info;
}
let miniAppSnapshot: ((ctx: ExtensionContext, secrets?: readonly string[]) => Snapshot) | undefined;
/** MA-16: the session's worktrees for the snapshot (set by the extension: its cache). */
let miniAppWorktrees: ((ctx: ExtensionContext) => import("../../miniapp/shared/snapshot.ts").WorktreeRow[]) | undefined;
/** TG-7 M2: set by the extension (it holds what waits on you): an open item's choices, and how a settled one ended. */
let miniAppItems: { choices(ref: string): string[] | undefined; settled(ref: string): string | undefined } | undefined;

/** TG-3: a lead session's side of its Telegram topic: name, card, end summary, and its state in `flock-telegram` entries. */
function topicHost(ctx: ExtensionContext): TopicHost {
  const sessionId = ctx.sessionManager.getSessionId?.() ?? `pid-${process.pid}`;
  // rv-69: the topic's state is this session's: a save after it ended (a late card or pin) is dropped.
  const writer = live.pi;
  return {
    sessionId,
    cwd: ctx.cwd ?? process.cwd(),
    ticket: () => readGoal(ctx)?.ticket,
    card: () => telegramCardLines(),
    summary: () => {
      const open = runningSubagents.size;
      const goal = readGoal(ctx);
      return `🏁 ${Math.max(0, registryNames(ctx).length - open)} children closed · ${open} open · ${unreadChildren().length} unread · ${goal ? `goal ${goal.status}` : "no goal"}`;
    },
    saved: () => savedTopic(ctx.sessionManager.getBranch() as any[], sessionId),
    save: (state) => appendOwn(writer, TOPIC_ENTRY, { v: 1, session: sessionId, ...state }),
    snapshot: (secrets) => miniAppSnapshot?.(ctx, secrets),
    notify: () => notifySettings(ctx),
    // TG-7 M3: a diff, report or timeline for the Mini App, from this session's own records only.
    artifact: (spec, signal, secrets) => {
      const sessionDir = ctx.sessionManager.getSessionDir?.();
      const registryDir = sessionDir ? getArtifactDir(sessionDir, sessionId) : undefined;
      const running = (child: string) => [...runningSubagents.values()].find((item) => item.name === child && !item.review);
      return buildArtifact(spec, {
        events: flockEvents(),
        branch: () => ctx.sessionManager.getBranch() as any,
        known: (child) => !!running(child) || registryNames(ctx).includes(child),
        // TG-6/rv-38: its own checkout (a closed one's from its loadout); the lead's repo only for a child with no record.
        checkout: (child) => childCheckout(child, registryDir) ?? ctx.cwd ?? process.cwd(),
        reviews: (child) => childReviews(registryDir, child),
        // rv-44: what the gate holds is read from its report file, never delivered to the lead early.
        held: (child) => heldReportsOf(child).flatMap((item) => {
          try {
            const text = (JSON.parse(readFileSync(item.file, "utf8")) as { report?: unknown }).report;
            return typeof text === "string" ? [{ ...item, text }] : [];
          } catch {
            return [];
          }
        }),
        // MA-11: Peek at a running child's pane: only while flock is on, publishing, and Peek isn't switched off.
        pane: (child, doorSecrets) => {
          // A gate reviewer's pane too: a read, and its work is the child's.
          const live = [...runningSubagents.values()].find((item) => item.name === child);
          return panePeek({
            peek: statusConfig.telegramMiniAppPeek, flockOn: !!livePi()?.getActiveTools().includes("subagent"), publishing: telegramIndicator() !== "off",
            child, ...(live ? { running: { surface: live.surface ?? "" } } : {}), secrets: doorSecrets,
          });
        },
        orders: (child) => {
          const live = running(child);
          const sessionFile = live?.sessionFile ?? (registryDir ? readNameRegistry(registryDir)[child]?.sessionFile : undefined);
          return live ? childOrders(live) : typeof sessionFile === "string" ? childOrders({ sessionFile }) : undefined;
        },
      }, { signal, secrets });
    },
    choices: (ref) => miniAppItems?.choices(ref),
    settled: (ref) => miniAppItems?.settled(ref),
  };
}

export default function subagentsExtension(pi: ExtensionAPI) {
  live.pi = pi;
  /** A launched child (a spawn, or the review gate's reviewer): its first order, the panel and status ticks, and its watcher. */
  const watchLaunched = (running: RunningSubagent, registryDir: string) => {
    running.registryDir = registryDir;
    setOrderState(running, FIRST_ORDER, "queued", running.task);
    // Start widget refresh and status supervision when the first agent launches
    startWidgetRefresh();
    startStatusRefresh(pi);
    // Fire-and-forget: its own AbortController, since the tool's signal completes when we return.
    reportWhenDone(running, pi);
  };

  /** `/flock autospawn` and the rest: the lead's settings, saved in the session (SETTINGS_ENTRY), defaults from config.json `flock.defaults`. */
  let autoSpawn = false;
  /** `/flock autoclose`: close finished persistent children. */
  let autoClose = false;
  /** `/flock review`: the user's review gate mode; in effect only while flock mode is on. */
  let reviewMode: ReviewMode = "ask";
  /** `/flock review rounds`: reviews per fix loop; default config.json `flock.defaults.rounds` (or `review.maxRounds`). */
  let reviewRounds: ReviewRounds = statusConfig.reviewMaxRounds;
  // Children read the lead's mode from its pane when they launch children of their own (P1-7).
  const applyAutoSpawn = (on: boolean) => {
    autoSpawn = on;
    setLeadAutoSpawn(on);
  };
  const isOrchestrating = () => pi.getActiveTools().includes("subagent");
  // The gate is the top lead's: a child running helpers of its own never reviews them.
  // subagent_review (and its guidelines) is active while the gate is on, or while a report the user handed to the lead (`l`) waits.
  const syncReviewTool = () => {
    if (process.env.PI_SUBAGENT_SESSION) return;
    const want = leadToolWanted();
    const active = pi.getActiveTools();
    if (want !== active.includes(REVIEW_TOOL)) pi.setActiveTools(want ? [...active, REVIEW_TOOL] : active.filter((tool) => tool !== REVIEW_TOOL));
  };
  reviewGate.leadTool = syncReviewTool;
  // setGateMode syncs the tool (reviewGate.leadTool) and drops auto's pending decisions when leaving auto.
  const applyReviewMode = () => {
    reviewGate.maxRounds = reviewRounds;
    setGateMode(!process.env.PI_SUBAGENT_SESSION && isOrchestrating() ? reviewMode : "off");
  };
  /** Launches and reopens skip the preview: the lead's own switch, or in a child the lead's current mode (P1-7). */
  const launchAutoSpawn = () => (process.env.PI_SUBAGENT_SESSION ? leadAutoSpawn() : autoSpawn && isOrchestrating());
  /** TG-6: launch approvals, review decisions and the lead's own questions waiting for you now, by ref (TG-7: and what they ask). */
  const waitingOnYou = new Map<string, { kind: "approval" | "gate" | "lead"; text: string; since: number; options?: string[]; child?: string; commit?: string }>();
  /** TG-7 M2: how the last dialogs and lead questions ended, by ref (the app's `already answered: …`); the newest 200. */
  const settledRefs = new Map<string, string>();
  const noteSettled = (ref: string, text: string) => {
    settledRefs.delete(ref);
    settledRefs.set(ref, text);
    if (settledRefs.size > 200) settledRefs.delete(settledRefs.keys().next().value!);
  };
  /**
   * rv-47: every settlement goes through here (a child's question, the lead's, an approval, a gate; from the TUI,
   * Telegram or the app): kept for the app's `already answered: …` (whole: the snapshot redacts, then cuts), then its
   * Telegram message is edited. A child question not answered yet (`✓ no longer open`) is the message's, not news.
   */
  const settle = (ref: string, text: string) => {
    if (text !== NOT_OPEN) noteSettled(ref, text);
    telegramOut.done(ref, text);
  };
  /** A child question's settlement, from its answer event (TG-4's reconcile asks it too). */
  const questionSettled = (ref: string) => {
    const how = settledText(ref);
    if (how !== NOT_OPEN) noteSettled(ref, how);
    return how;
  };
  /**
   * TG-6: the session's state in the topic's name, from the panel's sources (no polling of its own): with the panel's
   * refresh, and (rv-38) at once when something starts or stops waiting on you, as a solo lead has no panel tick.
   */
  const pushTopicState = (childQuestions = openUserQuestions().length) => {
    const now = Date.now();
    telegramOut.topicState(topicStateFor({ needsYou: childQuestions > 0 || waitingOnYou.size > 0, phases: [...runningSubagents.values()].map((child) => WIDGET_PHASE[childWidgetState(child, now)]) }));
    // TG-7: from the same sources, the Mini App's snapshot (pushed only on change, throttled).
    telegramOut.snapshot();
  };
  /** TG-3b: the `telegram` switch, read with the panel state (once per slow tick and on changes), never per frame. */
  let telegramState: TelegramSwitch | undefined;
  const refreshTelegramSwitch = () => {
    // TG-4: with the panel's state, the child questions to you reach the topic (new ones ring, settled ones are edited).
    const questions = openUserQuestions();
    telegramOut.questions(questions, questionSettled);
    pushTopicState(questions.length);
    // MA-14: the budget, with the panel's tick (a child's turn costs too).
    if (live.ctx) {
      try {
        void checkBudget(live.ctx).catch(() => {});
      } catch {} // a ctx from before /reload throws: the next tick has the new one
    }
    return (telegramState = telegramIndicator());
  };
  onTelegramChange(() => {
    updateWidget();
    // rv-60: publishing (again): a warning not sent before goes now.
    if (live.ctx) void checkBudget(live.ctx).catch(() => {});
  });
  // TG-4: the lead's flock events, launch approvals, review decisions and turn-end replies go to its topic while it
  // publishes (telegramOut does nothing otherwise, and nothing in a child pane).
  /**
   * TG-10: what Telegram and the app sent the lead (texts, steers, launch requests), by digest, until a run takes it in.
   * In memory only: after a reload a turn's origin is unknown, and its reply isn't sent.
   */
  const remoteAsks: string[] = [];
  const askedRemotely = (text: string) => {
    remoteAsks.push(messageDigest(text));
    // shortcut: a message no run ever took in (cleared from the queue) stays until 20 newer ones push it out.
    if (remoteAsks.length > 20) remoteAsks.shift();
  };
  if (!process.env.PI_SUBAGENT_SESSION) {
    onEventRecorded((event) => {
      const text = eventMessage(event);
      if (text) telegramOut.event(text, event.child, eventExtras(event));
      // rv-29: an answer is recorded after its question left the panel: its message gets the real answer now. rv-47:
      // and the app's `settled` has it, before the snapshot goes.
      if (event.kind === "answer" && event.child && event.re) {
        const ref = questionRef(event.child, event.re);
        settle(ref, questionSettled(ref));
      }
      telegramOut.snapshot();
    });
    setDialogTap({
      open: (kind, ref, text, about) => {
        waitingOnYou.set(ref, { kind, text, since: Date.now(), ...about });
        // MA-3: a gate's held report, so its `📲 Open in app` opens that report (its buttons decide the review).
        const held = kind === "gate" && about?.child && about.commit ? heldReportsOf(about.child).find((item) => item.sha.startsWith(about.commit!) || about.commit!.startsWith(item.sha)) : undefined;
        telegramOut.ask(kind, ref, text, held ? { child: about!.child, reportAt: held.at, commit: held.sha } : undefined);
        pushTopicState();
        updateWidget();
      },
      done: (ref, text) => { waitingOnYou.delete(ref); settle(ref, text); pushTopicState(); updateWidget(); },
    });
    // agent_end can come again (a retry, queued messages): the reply goes once the run has settled. TG-10: `asked` when
    // one of its runs took in a message Telegram or the app sent (by its digest: a run that starts later isn't asked).
    let reply: string | undefined;
    let asked = false;
    pi.on("agent_end", (event) => {
      const messages = (event as { messages?: any[] }).messages;
      reply = lastAssistantText(messages) || undefined;
      if (takeRemote(messages, remoteAsks)) asked = true;
    });
    pi.on("agent_settled", () => {
      if (reply) telegramOut.reply(reply, asked);
      // rv-60: a solo lead has no panel tick: its turn's cost is checked as it settles.
      if (live.ctx) void checkBudget(live.ctx).catch(() => {});
      reply = undefined;
      asked = false;
      // MA-1: the reply reaches the Mini App's Lead segment now, not at the next keepalive.
      telegramOut.snapshot();
    });
    // rv-45 1: what the operator types in the TUI, as typed (before skill and template expansion): only a stored user
    // message with this digest goes to the Mini App. An extension's messages (flock's own prompts) get none; Telegram's
    // and the app's steers leave theirs in `steer`.
    pi.on("input", (event) => {
      if (event.source === "interactive" && event.text.trim()) pi.appendEntry(MESSAGE_SOURCE_ENTRY, sourceMarker(event.text, "tui"));
    });
  }
  registerGoal(pi, isOrchestrating);
  const leadRole = registerLeadRole(pi, isOrchestrating);
  // TG-7: the Mini App's view of this lead, from the panel's own sources (never through the panel reader, which pushes).
  miniAppItems = {
    choices: (ref) => {
      if (waitingOnYou.has(ref)) return waitingOnYou.get(ref)!.options ?? [];
      const cut = ref.lastIndexOf("/");
      const question = [...runningSubagents.values()].find((child) => child.name === ref.slice(0, cut))?.questions?.get(ref.slice(cut + 1));
      return question ? question.options ?? [] : undefined;
    },
    settled: (ref) => {
      if (settledRefs.has(ref)) return settledRefs.get(ref);
      if (ref.startsWith("lead/") || /^(launch|review)-/.test(ref)) return undefined;
      const how = settledText(ref);
      return how === NOT_OPEN ? undefined : how;
    },
  };
  miniAppSnapshot = (ctx, doorSecrets = []) => {
    const cwd = ctx.cwd ?? process.cwd();
    const goal = readGoal(ctx);
    return buildSnapshot({
      sessionId: ctx.sessionManager.getSessionId?.() ?? `pid-${process.pid}`, title: topicTitle(goal?.ticket, cwd), cwd, now: Date.now(),
      // MA-9: rounds and emoji too: the app shows what is, never what it asked for.
      panel: { flockOn: isOrchestrating(), autoSpawn, autoClose, reviewMode: reviewGate.mode, telegram: telegramState, goal, rounds: roundsText(reviewGate.maxRounds), emoji: emojiOn() },
      agents: [...runningSubagents.values()], phases: live.childPhases, events: flockEvents(), unread: unreadChildren().length, unreadAt: Object.fromEntries(unreadChildren().map((child) => [child, newestEvent(child) ?? 0])),
      waiting: [...waitingOnYou].map(([ref, item]) => ({ ref, ...item })), busy: !ctx.isIdle(), actions: !!telegramRemote,
      conversation: conversationItems(ctx.sessionManager.getBranch() as any).slice(-RECENT_MAX),
      // MA-3: how recent items settled, for the app's "already answered" when a message's Open in app comes late.
      settled: [...settledRefs].slice(-SETTLED_MAX),
      held: [...new Set([...waitingOnYou.values()].flatMap((item) => (item.kind === "gate" && item.child ? [item.child] : [])))].flatMap((child) => heldReportsOf(child).map((item) => ({ child, sha: item.sha, at: item.at }))),
      pi: piInfo(ctx),
      peek: isOrchestrating() && statusConfig.telegramMiniAppPeek,
      notify: notifySettings(ctx),
      // MA-14: what it cost, today and this week.
      cost: costFor(ctx),
      // MA-16: the cached list (never git on this path).
      worktrees: miniAppWorktrees?.(ctx) ?? [],
      prunes: pruneReceipts,
      // rv-53: only where the lead can launch (flock on).
      ...(telegramRemote && isOrchestrating() ? { launch: launchBlock(launchChoices(ctx)) } : {}),
      // rv-47: the door's own (the relay secret, the bot token, from wherever they were read), before any cut.
      secrets: [process.env.PI_FLOCK_TELEGRAM_TOKEN, process.env.PI_FLOCK_RELAY_SECRET, ...doorSecrets].filter((secret): secret is string => !!secret),
    });
  };
  setPanelStateReader(() => {
    const ctx = live.ctx;
    return {
      goal: ctx ? readGoal(ctx) : undefined,
      recap: ctx ? latestRecap(ctx) : undefined,
      flockOn: isOrchestrating(),
      autoSpawn,
      autoClose,
      reviewMode: reviewGate.mode,
      reviewRounds: reviewGate.maxRounds,
      leadEdits: leadRole.editsLabel(),
      ...(refreshTelegramSwitch() ? { telegram: telegramState } : {}),
    };
  });
  // Goal changes and session tree moves refresh the panel; mode switches call updateWidget directly.
  const stopPanelRefresh = pi.events?.on(PROGRESS_CHANGED, () => updateWidget());
  pi.on("session_tree", (_event, ctx) => {
    loadEvents(ctx.sessionManager.getBranch());
    updateWidget();
  });
  const setOrchestrating = (on: boolean, refresh?: boolean) => {
    const active = new Set(pi.getActiveTools());
    for (const tool of SPAWNING_TOOLS) on ? active.add(tool) : active.delete(tool);
    pi.setActiveTools([...active]);
    if (!on && autoSpawn) applyAutoSpawn(false);
    applyReviewMode();
    if (refresh) updateWidget();
  };

  // WT-1 (flock.worktrees.autoPrune): merged, clean, idle flock worktrees go through flock's checked prune, in the
  // background: the lead's repo once at session_start, and a closed child's own worktree. Shutdown aborts it.
  let autoPruneAbort: AbortController | undefined;
  const autoPrune = (cwds: string[], within?: string) => {
    const signal = autoPruneAbort?.signal;
    // No session (shut down, or not started): nothing runs.
    if (!signal || signal.aborted) return;
    void autoPruneWorktrees(cwds, { live: liveChildCwds, within, signal, prune: (worktree, opts) => flockHost.pruneWorktree(live.ctx!, worktree, opts) }).then((receipt) => {
      // One Feed line per sweep, none when nothing went; a sweep shutdown stopped says nothing.
      if (signal.aborted || !receipt.removed.length) return;
      recordEvent(autoPruneEvent(receipt));
      telegramOut.snapshot();
    }).catch(() => {}); // The prunes are done; a failed Feed or push loses only the note.
  };
  const autoPruneClosed = (running: RunningSubagent) => {
    if (!statusConfig.worktreesAutoPrune || !running.cwd || !running.registryDir) return;
    // RG-1c, as leftBehindOf: only the child that created the worktree (its registry entry has the base).
    if (!readNameRegistry(running.registryDir)[running.name]?.base) return;
    autoPrune([running.cwd], running.cwd);
  };

  // Capture the UI context for widget updates
  pi.on("session_start", (event, ctx) => {
    live.ctx = ctx;
    // MA-12: read again from this session's branch.
    notifyCache = undefined;
    // MA-14: likewise the budget, its alerts, and the lead's costs.
    budgetCache = undefined;
    budgetAlerts = undefined;
    // DX-1: the feed's events and the seen marks, from this branch, before reconnects send anything.
    loadEvents(ctx.sessionManager.getBranch());
    // Handoffs belong to the session that sent them; their files are read again for this one.
    dropHandoffs();
    // Review decisions and verdicts are read again from this session's reviews.json.
    forgetReviewStores();
    // Restore the settings saved in this session branch (/reload, resume); a new session gets config.json flock.defaults.
    // rv-57: from the session's whole history: a reload on an older branch keeps the latest (as the running session did).
    const saved = savedSettings(sessionHistory(ctx), ctx.sessionManager.getSessionId?.());
    const defaults = statusConfig.flockDefaults;
    autoClose = saved.autoclose ?? defaults.autoclose;
    reviewMode = saved.review ?? defaults.review;
    reviewRounds = saved.rounds ?? statusConfig.reviewMaxRounds;
    if (saved.recap !== undefined) recap?.restore(saved.recap);
    setTranscriptMode(saved.transcript ?? defaults.transcript);
    applyEmoji((saved.emoji ?? defaults.emoji) === "on");
    // Subagents (PI_SUBAGENT_SESSION) keep whatever their --tools allowlist grants and show no flock panel; autospawn and autoclose stay off.
    if (!process.env.PI_SUBAGENT_SESSION) {
      const delegate = saved.delegate ?? defaults.delegate;
      // Autospawn skips the launch preview: savedSettings restores it only in the session that saved it.
      applyAutoSpawn(delegate && (saved.autospawn ?? defaults.autospawn));
      setOrchestrating(delegate, true);
    } else {
      autoSpawn = false;
      autoClose = false;
    }
    // TG-2: a lead session joins the shared Telegram poller when paired (or a pair is pending); nothing runs otherwise.
    if (!process.env.PI_SUBAGENT_SESSION) void startTelegram(telegramDeps(ctx), ctx.ui).catch((error) => ctx.ui.notify(`Telegram poller not started: ${(error as Error).message}`, "warning"));
    const patternProblem = branchPatternProblem(statusConfig);
    if (patternProblem && !process.env.PI_SUBAGENT_SESSION) ctx.ui.notify(`pi-flock config: ${patternProblem}. Named-branch worktree launches are refused until then.`, "warning");
    if (!process.env.PI_SUBAGENT_SESSION) {
      autoPruneAbort?.abort();
      autoPruneAbort = new AbortController();
      onChildClosed(autoPruneClosed);
      // Never on session_start's path: the sweep's first step (the live children) runs on a later turn.
      const cwd = ctx.cwd ?? process.cwd();
      if (statusConfig.worktreesAutoPrune) setImmediate(() => autoPrune([cwd]));
    }
    if (!process.env.PI_SUBAGENT_SESSION && process.env.TMUX_PANE) markLeadPane(process.env.TMUX_PANE, pi.getSessionName?.() || basename(ctx.cwd ?? process.cwd()));
    else if (saved.delegate !== undefined) setOrchestrating(saved.delegate);
    applyReviewMode();
    // pi runs multiple sessions in one process. A prior session's shutdown
    // aborts the shared module poll-abort controller; install a fresh one so
    // subagents spawned in this session aren't watched against a dead signal.
    // See https://github.com/HazAT/pi-interactive-subagents/issues/5
    const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    if (!prevAbort || prevAbort.signal.aborted) {
      (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
    }
    const owner = ctx.sessionManager.getSessionId?.();
    if (!owner) return;
    const sessionDir = ctx.sessionManager.getSessionDir?.();
    const registryDir = sessionDir ? getArtifactDir(sessionDir, owner) : undefined;
    try {
      const branch = ctx.sessionManager.getBranch();
      for (const { surface, metadata } of readChildPanes()) {
        const state = JSON.parse(metadata);
        if (state.owner !== owner || runningSubagents.has(state.id)) continue;
        const running: RunningSubagent = {
          ...state, task: "", surface, persistent: state.persistent ?? true, interactive: state.interactive ?? true,
          registryDir,
          statusState: createStatusState({ startTimeMs: state.startTime }),
        };
        restoreUserQuestions(running, branch);
        restoreReply(running, branch);
        runningSubagents.set(running.id, running);
        labelChild(running, owner);
        reportWhenDone(running, pi);
      }
      if (runningSubagents.size) {
        startWidgetRefresh();
        startStatusRefresh(pi);
      }
    } catch {
      ctx.ui.notify("Could not reconnect to all tmux child panes", "warning");
    }
    // A2-6: children that ended while this lead was away: what they queued, and their open work.
    if (!registryDir) return;
    // A reviewer that ended while the lead was away never reports its verdict: its review is lost, not running.
    reconcileReviews(registryDir, new Set([...runningSubagents.values()].map((child) => child.name)));
    try {
      reconcileEndedChildren(registryDir, owner, allChildPaneStates, new Set([...runningSubagents.values()].map((child) => child.name)));
    } catch {
      ctx.ui.notify("Could not check closed children for queued reports", "warning");
    }
  });

  // A2-4: child output a busy lead dropped (Esc, dequeue) is sent again once its run settles.
  // Auto: a delivered report the settled run didn't decide is recorded as `lead: no review` first, so a report sent now waits for the next run.
  // Reports already in the session are confirmed first, so the run that saw them decides them.
  pi.on("agent_settled", () => settleHandoffs(leadRunSettled));

  // Clean up on session shutdown
  pi.on("session_shutdown", async (event, _ctx) => {
    // WT-1 rv-71: the sweep stops first, before any wait below.
    autoPruneAbort?.abort();
    autoPruneAbort = undefined;
    try {
      stopWidgetRefresh();
      stopStatusRefresh();
      // TG-2: the pair attempt and this session's Telegram poller; the lock goes, another lead takes over.
      // TG-3: a quit also closes this session's topic (its summary and card are read now, before the state below goes).
      const telegram = stopTelegram(event.reason);
      const moduleAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
      const reason = event.reason === "reload" ? undefined : CLOSE_ON_SHUTDOWN;
      if (reason && !process.env.PI_SUBAGENT_SESSION && process.env.TMUX_PANE) unmarkLeadPane(process.env.TMUX_PANE);
      moduleAbort?.abort(reason);
      for (const [_id, agent] of runningSubagents) {
        agent.abortController?.abort(reason);
      }
      runningSubagents.clear();
      dropHandoffs();
      // Open and pending review dialogs close undecided; their held reports stay on disk for the next session.
      abortReviews();
      // A quit waits for the topic to close, but never long: Telegram must not hold up the exit.
      if (event.reason === "quit") await Promise.race([telegram, new Promise((resolve) => setTimeout(resolve, 8_000).unref())]);
    } finally {
      // SC-1: Pi keeps this module for the next session (/new, /fork, /resume): its handlers must never reach this
      // session's ctx or pi. rv-69: only after the quit's wait, so receipts Telegram confirms meanwhile are still written.
      stopPanelRefresh?.();
      onChildClosed(undefined);
      live.ctx = null;
      live.pi = null;
    }
  });

  // The lead asks the user in flock's question dialog, flock mode on or off; children have ask_question.
  if (!process.env.PI_SUBAGENT_SESSION) pi.registerTool(askUserQuestionTool);
  // The panel shows what Pi's footer did; a child's card does (subagent-done.ts registers its footer).
  if (!process.env.PI_SUBAGENT_SESSION) registerFooter(pi);
  // A child registers its recap in subagent-done.ts, which every child loads.
  const recap = process.env.PI_SUBAGENT_SESSION ? undefined : registerRecap(pi);

  // UX-1: the lead model asking the user (ask_user_question dialog) marks the lead pane like an approval does.
  const askingUser = new Set<string>();
  pi.on("tool_execution_start", (event) => {
    if (event.toolName !== "ask_user_question" || askingUser.has(event.toolCallId)) return;
    askingUser.add(event.toolCallId);
    // rv-29: it rings in the session's Telegram topic too (TG-7 M2: and waits in the app, with the same choices).
    const args = event.args ?? {};
    const options = Array.isArray(args.options) ? args.options.map((option: any) => String(option?.label ?? "").trim()).filter(Boolean) : [];
    waitingOnYou.set(`lead/${event.toolCallId}`, { kind: "lead", text: String(event.args?.question ?? "question").split("\n")[0], since: Date.now(), options });
    pushTopicState();
    setLeadAttention(true, String(event.args?.question ?? "question").split("\n")[0].slice(0, 120));
    telegramOut.lead(`lead/${event.toolCallId}`, { question: String(args.question ?? "question"), ...(typeof args.details === "string" ? { details: args.details } : {}), options });
  });
  pi.on("tool_execution_end", (event) => {
    if (!askingUser.delete(event.toolCallId)) return;
    waitingOnYou.delete(`lead/${event.toolCallId}`);
    pushTopicState();
    setLeadAttention(false, "");
    settle(`lead/${event.toolCallId}`, leadAnswerText(event.result, event.isError));
  });

  // The spawning tools are always registered here. Whether a child process can
  // actually see/use them is governed by the parent's `--tools` allowlist and
  // by which extensions are loaded into the child (default-deny --no-extensions
  // + explicit -e). See launchSubagent().

  /** DX-1: the lead's sends through a tool (spawn, subagent_message, subagent_review) are feed events. */
  const recorded = <T extends { name: string; execute: (...args: any[]) => Promise<any> }>(tool: T): T => ({
    ...tool,
    execute: async (...args: any[]) => {
      const result = await tool.execute(...args);
      const event = toolEvent(tool.name, args[1], result?.details);
      // SC-2: this session's tool; one that ends after a switch (a launch approval, a reopen) records nothing in the next.
      if (event) recordEvent(event, pi);
      return result;
    },
  });

  // ── subagent tool ──
  pi.registerTool(recorded({
      name: "subagent",
      label: "Subagent",
      defaultActive: false,
      description:
        "Spawn a sub-agent in a dedicated tmux pane. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet: "Spawn a sub-agent in a tmux pane; its result arrives automatically as a steer message.",
      parameters: SubagentParams,
      promptGuidelines: [
        "If your plan has a step that writes files in a repository, delegate it: propose the children (name, profile, cwd, scope) in the same reply as the plan. The launch tool asks for confirmation; if declined, do not retry without the user asking.",
        "Use a `repo` agent with an absolute cwd. For independent tasks in the same repo, give each a distinct intent and name; the orchestrator isolates conflicting checkouts in a worktree. Use subagent_message for follow-ups.",
        "If work must happen in a separate checkout, pass worktree: true before launching, or use the existing worktree as cwd. Do not ask a child to create or switch to a different worktree from inside Pi; git and diff commands use the session directory.",
        "Send each `repo` child a work order with sections: Goal, Context (why + which other services are involved), Contract (exact API/schema/event shapes shared with other repos), Failure semantics (what is authoritative, what happens on failure, timeout and partial success, what may run concurrently; optional for pure docs or UI work), Scope (files/areas to change), Out of scope, Acceptance (how to verify, which tests to run).",
        "Order work by dependency: change the provider side of a contract first, then pass its reported contract changes verbatim into the consumers' work orders.",
        "`repo` children stay open after reporting; the user checks and steers them directly. Send follow-up work with subagent_message to the same name. Never ask a child to exit.",
        "With the review gate on, a child's done report can end with `Review rv-N started (<reviewer>)`: the harness launched that reviewer itself; do not spawn another. Wait for its result, tagged `Review rv-N of <child> <order> @<sha>: <VERDICT> · n P0 · n P1`, before merging. On BLOCK or any P0/P1, send the findings to the same child as a new order with subagent_message and do not merge. Merge only after OK (or OK with notes and no P0/P1). When the child's fix report ends with `Review cap reached (…)`, run the tests and merge if they are green; do not ask for another review.",
        "Use `repo` for persistent per-repo work the user checks in its pane, or `ops` for persistent infra, deploy-repo or secrets work (it never prints secrets, asks before MFA/SSO prompts and changes only through Draft MRs). For one-shot help pick an auto-exit profile: `scout` (code recon), `researcher` (web brief), `reviewer` (diff/plan review), `oracle` (check a plan against decisions you pass in the task), `worker` (implement a scoped task).",
      ],

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. a scout spawning another scout)
        const currentAgent = process.env.PI_SUBAGENT_AGENT;
        if (params.agent && currentAgent && params.agent === currentAgent) {
          return {
            content: [
              {
                type: "text",
                text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
              },
            ],
            details: { error: "self-spawn blocked" },
          };
        }

        // Strict whitelist at every depth. The caller's permitted set is:
        //   • a restricted subagent (PI_SUBAGENT_ALLOWED) → only its pinned agents;
        //   • a top-level session → every discoverable agent, i.e. exactly what
        //     `subagents_list` shows.
        // Every spawn must name an agent in that set. Without this guard a missing
        // or unknown `agent` silently launches an unrestricted, full-toolset child.
        const permittedAgents = SUBAGENT_ALLOWLIST
          ? [...SUBAGENT_ALLOWLIST]
          : discoverAgentDefinitions().map((a) => a.name);
        const permittedSet = new Set(permittedAgents);
        const permittedList = permittedAgents.join(", ") || "(none)";

        if (!params.agent) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You must specify which agent to spawn via the "agent" field. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: { error: "agent required" },
          };
        } else if (!permittedSet.has(params.agent)) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You may not spawn the "${params.agent}" agent — it is not ` +
                  `${SUBAGENT_ALLOWLIST ? "in your allowlist" : "a known agent"}. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: {
              error: SUBAGENT_ALLOWLIST ? "agent not in allowlist" : "unknown agent",
            },
          };
        }

        const fail = (text: string, error: string) => ({ content: [{ type: "text" as const, text }], details: { error } });
        // LD-4: `repo` picks (and after approval clones or fetches) the checkout; LD-5: context files and lead notes.
        let clone: ReturnType<typeof planClone> | undefined;
        if (params.repo) {
          try { clone = planClone(params.repo.trim(), params.cwd); }
          catch (error) { return fail((error as Error).message, "invalid repo"); }
          params.cwd = clone.cwd;
        }
        const contextFiles = checkContextFiles(params.context_files ?? []);
        if (contextFiles.error) return fail(contextFiles.error, "invalid context_files");
        params.context_files = contextFiles.files;
        const readFirst = [...contextFiles.files, ...goalNotes(ctx)];

        const spawnDefs = loadAgentDefaults(params.agent);
        const cwd = spawnDefs && !spawnDefs.autoExit
          ? canonicalDir(resolveSubagentPaths(params, spawnDefs).effectiveCwd ?? ctx.cwd) : undefined;
        params.intent = params.intent?.trim();
        // `cwd` is set only for persistent (non-auto-exit) profiles.
        if ((params.intent || params.worktree) && !cwd) {
          return { content: [{ type: "text", text: "Intent and worktree options require a persistent profile (e.g. repo, ops)." }], details: { error: "invalid intent profile" } };
        }
        // An empty repo has no commit to branch a worktree from: the child works in the checkout itself.
        const empty = !!cwd && (clone && !clone.exists ? await remoteIsEmpty(params.repo!.trim()) : hasNoCommits(cwd));
        params.task = withReadFirst(empty ? `${params.task.trimEnd()}\n\n${EMPTY_REPO_ORDER}` : params.task, readFirst);
        const children = [...runningSubagents.values()].filter((r) => r.persistent);
        const occupied = cwd && children.find((r) => r.cwd && canonicalDir(r.cwd) === cwd);
        const existing = params.intent && cwd
          ? children.find((r) => r.intent === params.intent && (r.sourceCwd === cwd || (r.cwd && canonicalDir(r.cwd) === cwd)))
          : occupied;
        // rv-16: `branch` is decided before any route: a launch that can't honour it is refused, never sent to a running child.
        if (params.branch !== undefined) {
          const problem = branchPatternProblem(statusConfig);
          if (problem) return fail(`Named-branch launches are off: ${problem}. No pane or worktree created.`, "invalid branch");
          const reused = empty && (existing || occupied) ? (existing || occupied) : existing && !params.worktree ? existing : undefined;
          if (reused) {
            return fail(`branch ${params.branch} can't be honoured: this launch would go to the running child "${reused.name}" in ${cwd} instead of a new worktree. Pass worktree: true (with a new intent, if any), or drop branch. Nothing sent; no pane or worktree created.`, "invalid branch");
          }
          const isolates = !empty && Boolean(params.worktree || (cwd && params.intent && (occupied || launchingDirectories.has(cwd))));
          if (!isolates) {
            return fail(`branch names a new worktree's branch, but this launch creates no worktree${empty ? " (the repository has no commits yet)" : ""}. Pass worktree: true, or drop branch. No pane or worktree created.`, "invalid branch");
          }
          // A clone that doesn't exist yet: its name and the pattern now, and the remote's default branch, which the clone creates.
          const fresh = clone && !clone.exists;
          const invalid = branchError(params.branch, fresh ? undefined : cwd, statusConfig.branchPattern)
            ?? (fresh && (await remoteDefaultBranch(params.repo!.trim())) === params.branch ? `Branch ${params.branch} is the default branch of ${params.repo!.trim()}: the clone creates it locally.` : undefined);
          if (invalid) return fail(`${invalid} No pane or worktree created.`, "invalid branch");
        }
        if (empty && (existing || occupied)) return handleOccupiedSpawn(params, (existing || occupied)!, cwd!);
        if (existing && !params.worktree) return handleOccupiedSpawn(params, existing, cwd!);
        if (existing && params.intent) {
          return { content: [{ type: "text", text: `Intent already runs as ${existing.name}. Use a distinct intent for a new worktree or message the existing child.` }], details: { error: "intent already running" } };
        }
        const intentKey = cwd && params.intent ? JSON.stringify([cwd, params.intent]) : undefined;
        if ((intentKey && launchingIntents.has(intentKey)) || (cwd && (empty || (!params.intent && !params.worktree)) && launchingDirectories.has(cwd))) {
          return { content: [{ type: "text", text: `A matching child is already launching in ${cwd}. Send a follow-up after launch.` }], details: { error: "directory launch in progress" } };
        }
        let isolate = !empty && Boolean(params.worktree || (cwd && params.intent && (occupied || launchingDirectories.has(cwd))));
        const launchModel = resolveLaunchModel(ctx, { model: params.model ?? spawnDefs?.model ?? null, thinking: spawnDefs?.thinking ?? null, explicit: !!params.model });
        if ("error" in launchModel) return fail(launchModel.error, "model unavailable");

        // Validate prerequisites (need mux + a session file to derive the
        // artifact dir that hosts this session's name registry).
        if (!isTmuxAvailable()) {
          return muxUnavailableResult();
        }

        if (!ctx.sessionManager.getSessionFile()) {
          return {
            content: [
              {
                type: "text",
                text: "Error: no session file. Start pi with a persistent session to use subagents.",
              },
            ],
            details: { error: "no session file" },
          };
        }

        // This spawner session's artifact dir hosts its persistent name
        // registry (artifacts/<parentSessionId>/subagent-registry.json).
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );

        // Default the cosmetic pane label to the agent name when omitted,
        // disambiguating against running subagents, in-flight reservations, and
        // every name already in the registry — so names stay unique across the
        // whole session, running or finished. Reserve the chosen name
        // synchronously (before any await) so parallel spawns don't collide.
        let reservedName: string | null = null;
        if (!params.name?.trim()) {
          const registryNames = new Set(Object.keys(readNameRegistry(parentArtifactDir)));
          params.name = uniqueRunningName(params.agent, registryNames);
          reservedName = params.name;
          reservedNames.add(reservedName);
        } else {
          // Reserve explicit names too: a subagent_message in the same parallel
          // batch waits on the reservation instead of failing during launch.
          reservedName = params.name.trim();
          const taken = takenNameError(reservedName, Object.keys(readNameRegistry(parentArtifactDir)));
          if (taken) return { content: [{ type: "text", text: taken }], details: { error: "child name in use" } };
          params.name = reservedName;
          reservedNames.add(reservedName);
        }

        // Launch the subagent (creates pane, sends command). Release the name
        // reservation once it registers in runningSubagents (or launch fails) —
        // from then on uniqueRunningName tracks it via the running map.
        let launchCwd = cwd;
        if (intentKey) launchingIntents.add(intentKey);
        if (cwd && !isolate) launchingDirectories.add(cwd);
        let running;
        let worktree: ReturnType<typeof createIntentWorktree> | undefined;
        try {
          const approvedTask = await approvePane(ctx, _signal, `Launch ${params.name}`, launchPreviewLines({
            agent: params.agent,
            directory: cwd ?? resolveSubagentPaths(params, spawnDefs).effectiveCwd ?? ctx.cwd,
            intent: params.intent, clone: params.repo?.trim(), clonePath: clone?.path, empty, isolate, readFirst,
            branch: params.branch ?? `pi-intent/${worktreeSlug(params.name)}-<id>`,
            model: launchModelLine(launchModel, ctx.model), modelNotes: launchModel.notes,
          }), params.task, launchAutoSpawn() && !pendingLaunches.waiting(), pi.events);
          // rv-53: the launch that answers an app request takes it (approved or not); while one waits, autospawn never skips the approval.
          const asked = params as Parameters<typeof resolveSubagentPaths>[0] & { agent: string; name?: string };
          pendingLaunches.take({ profile: asked.agent, dir: cwd ?? canonicalDir(resolveSubagentPaths(asked, spawnDefs).effectiveCwd ?? ctx.cwd), name: asked.name });
          if (approvedTask === undefined) {
            return { content: [{ type: "text", text: "Child launch not approved. No pane or worktree created." }], details: { error: "approval required" } };
          }
          params.task = approvedTask;
          if (clone) {
            try { await ensureClone(params.repo!.trim(), clone.path); }
            catch (error) { return fail(`${(error as Error).message}\nNo pane created.`, "clone failed"); }
            // The clone is the truth: an empty remote we couldn't see before approval still gets no worktree.
            if (isolate && hasNoCommits(clone.path)) isolate = false;
          }
          if (isolate && cwd) {
            worktree = createIntentWorktree(cwd, params.name, { branch: params.branch, pattern: statusConfig.branchPattern });
            params.cwd = worktree.cwd;
            launchCwd = canonicalDir(worktree.cwd);
          }
          if (launchCwd) launchingDirectories.add(launchCwd);
          // Persist name → session so subagent_message({ name }) can resume this subagent after it finishes
          // (and after a pi restart): before its pane opens, and a spawn whose entry can't be saved doesn't run (A2-8).
          let unregistered: string | undefined;
          const register = (sessionFile: string) => {
            try {
              registerNameOrThrow(parentArtifactDir, params.name!, { sessionFile, sessionId: null, lastOrder: 1, tmuxSocket: tmuxSocket(), ...(worktree ? { base: worktree.base } : {}) });
            } catch (error: any) {
              unregistered = `Cannot launch "${params.name}": could not update the name registry in ${parentArtifactDir} (${error?.code ?? error?.message ?? error}). No pane created.`;
              throw error;
            }
          };
          try {
            running = await launchSubagent(params, ctx, { sourceCwd: cwd, register, model: launchModel });
          } catch (error) {
            if (unregistered) return fail(unregistered, "registry");
            unregisterName(parentArtifactDir, params.name!); // a failed launch leaves no name behind
            throw error;
          }
          labelChild(running, ctx.sessionManager.getSessionId());
        } finally {
          if (launchCwd && (!isolate || worktree)) launchingDirectories.delete(launchCwd);
          if (intentKey) launchingIntents.delete(intentKey);
          if (reservedName) reservedNames.delete(reservedName);
        }

        watchLaunched(running, parentArtifactDir);

        // Return immediately
        return {
          content: [
            {
              type: "text",
              text:
                `Sub-agent "${params.name}" launched with order ${FIRST_ORDER} and is now running in the background. ` +
                (worktree ? `Isolated worktree: ${worktree.path}; branch: ${worktree.branch} (committed HEAD only). ` : "") +
                `Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
                `The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
                `Until then, move on to other work or tell the user you're waiting.` +
                notesText(launchModel.notes),
            },
          ],
          details: {
            id: running.id,
            name: params.name,
            task: params.task,
            agent: params.agent,
            sessionFile: running.sessionFile,
            launchScriptFile: running.launchScriptFile,
            status: "started",
            messageId: FIRST_ORDER,
            ...(launchModel.notes.length ? { modelNotes: launchModel.notes } : {}),
            // DX-6: the compact row names the branch and worktree; details are display-only, the model reads the text above.
            ...(worktree ? { worktree: { path: worktree.path, branch: worktree.branch } } : {}),
          },
        };
      },

      renderCall(args, theme, context) {
        const partialArgs = args as Record<string, unknown>;
        const agentName =
          typeof partialArgs.agent === "string" && partialArgs.agent ? partialArgs.agent : "";
        const name =
          typeof partialArgs.name === "string" && partialArgs.name
            ? partialArgs.name
            : agentName || "(unnamed)";
        const task = typeof partialArgs.task === "string" ? partialArgs.task : "";
        // Only show the agent tag separately when a distinct cosmetic name was given.
        const agent =
          agentName && name !== agentName ? theme.fg("dim", ` (${agentName})`) : "";
        const cwdHint = typeof partialArgs.cwd === "string" && partialArgs.cwd
          ? theme.fg("dim", ` in ${displayPath(partialArgs.cwd)}`)
          : "";
        // DX-6 compact: one line while it launches; the result row replaces it once launched.
        const preview = firstLineQuoted(task);
        const launching = () => (emojiOn() ? `${QUACK.incubating} incubating ${theme.fg("toolTitle", theme.bold(name))}…` : `${theme.fg("accent", "⊕")} launching ${theme.fg("toolTitle", theme.bold(name))}`);
        const compact = toolLine(() => `${launching()}${agent}${cwdHint}${preview ? theme.fg("dim", ` · ${preview}`) : ""}`, () => !!context?.state?.launched);
        let text =
          "○ " +
          theme.fg("toolTitle", theme.bold(name)) +
          agent +
          cwdHint;

        // Show a one-line task preview. renderCall is called repeatedly as the
        // LLM generates tool arguments, so args.task grows token by token.
        // We keep it compact here — Ctrl+O on renderResult expands the full content.
        if (task) {
          const firstLine = task.split("\n").find((l: string) => l.trim()) ?? "";
          const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
          if (preview) {
            text += "\n" + theme.fg("toolOutput", preview);
          }
          const totalLines = task.split("\n").length;
          if (totalLines > 1) {
            text += theme.fg("muted", ` (${totalLines} lines)`);
          }
        }

        return modeRow(context?.expanded, compact, new Text(text, 0, 0));
      },

      renderResult(result, opts, theme, context) {
        const details = result.details as any;
        const name = details?.name ?? "(unnamed)";
        if (context?.state) context.state.launched = details?.status === "started";
        return modeRow(opts.expanded, launchedRow(), fullRow());

        // DX-6 compact: `⊕ launched api (repo) on feat/x · worktree …/api-1a2b`; refusals and errors stay whole (the full row).
        function launchedRow() {
          if (details?.status !== "started") return undefined;
          const args = (context?.args ?? {}) as Record<string, unknown>;
          const agent = details.agent && details.agent !== name ? theme.fg("dim", ` (${details.agent})`) : "";
          const where = () => details.worktree
            ? theme.fg("dim", ` on ${details.worktree.branch} · ${flair(`${QUACK.nest} nest`, "worktree")} …/${basename(details.worktree.path)}`)
            : typeof args.cwd === "string" && args.cwd ? theme.fg("dim", ` in ${displayPath(args.cwd)}`) : "";
          const title = theme.fg("toolTitle", theme.bold(name));
          const line = () => (emojiOn() ? `${QUACK.hatched} ${title} hatched${agent}${where()}` : `${theme.fg("accent", "⊕")} launched ${title}${agent}${where()}`);
          return details.modelNotes?.length ? liveText(() => line() + modelNoteLines(details, theme)) : toolLine(line);
        }

        function fullRow() {
          // "Started" result — tool returned immediately
          if (details?.status === "started") {
            return new Text(
              theme.fg("accent", "⟳") +
                " " +
                theme.fg("toolTitle", theme.bold(name)) +
                theme.fg("dim", " — started") +
                modelNoteLines(details, theme),
              0,
              0,
            );
          }

          // Fallback: a refusal or an error, whole.
          const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
          return liveText(() => theme.fg("dim", refusalText(text, details)));
        }
      },
    }));

  // ── subagents_list tool ──
  pi.registerTool({
      name: "subagents_list",
      defaultActive: false,
      label: "List Subagents",
      description:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      promptSnippet: "List available subagent definitions.",
      parameters: Type.Object({}),

      async execute() {
        const list = discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation);

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: "No subagent definitions found." }],
            details: { agents: [] },
          };
        }

        const lines = list.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const model = a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { agents: list },
        };
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const agents = details?.agents ?? [];
        if (agents.length === 0) {
          return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
        }
        const lines = agents.map((a: any) => {
          const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
          const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
          const model = a.model ? theme.fg("dim", ` [${a.model}]`) : "";
          return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${model}${desc}`;
        });
        return new Text(lines.join("\n"), 0, 0);
      },
    });

  /** LD-5: an order to a live child lists the goal's lead notes under "Read these first:"; info, answers and cancels go as written. Shared by subagent_message and dashboard `m`. */
  const liveMessage = (ctx: ExtensionContext, kind: MessageKind | undefined, message: string) =>
    (kind ?? "order") === "order" && message?.trim() ? withReadFirst(message, goalNotes(ctx)) : message;

  /** subagent_message: steer a running child by name, or reopen a closed one; the /flock dashboard reopens through it too. */
  async function messageChild(ctx: ExtensionContext, params: { name: string; message: string; kind?: MessageKind; re?: string }, _signal: AbortSignal | undefined) {
    const requestedName = params.name?.trim();
    if (!requestedName) {
      const err = "Provide the subagent's `name` to steer (if running) or resume (if finished).";
      return { content: [{ type: "text" as const, text: err }], details: { error: err } };
    }

    if (!isTmuxAvailable()) {
      return muxUnavailableResult();
    }

    // A spawn of this name may still be launching (parallel tool batch):
    // wait until it registers instead of reporting an unknown name.
    for (let waited = 0; reservedNames.has(requestedName) && waited < 15_000; waited += 100) {
      await new Promise((r) => setTimeout(r, 100));
    }

    // ── Steer a running subagent ──
    // A name that matches a currently-running subagent always steers it.
    const runningMatch = Array.from(runningSubagents.values()).find((r) => r.name === requestedName);
    if (runningMatch) return handleSubagentSteer({ name: requestedName, message: liveMessage(ctx, params.kind, params.message), kind: params.kind, re: params.re });
    const kind = params.kind ?? "order";
    const invalidKind = messageKindError(kind, params.re?.trim() || undefined, params.message?.trim() ?? "");
    if (invalidKind) return { content: [{ type: "text" as const, text: invalidKind }], details: { error: invalidKind } };
    if (kind === "info" || kind === "cancel") {
      const err = `"${requestedName}" is not running, so the ${kind} was not delivered. Send an order to reopen it.`;
      return { content: [{ type: "text" as const, text: err }], details: { error: err } };
    }

    return resumeSubagent(pi, ctx, requestedName, { message: params.message, readFirst: goalNotes(ctx), autoSpawn: launchAutoSpawn() && !pendingLaunches.waiting() }, _signal);
  }

  // ── subagent_message tool ──
  pi.registerTool(recorded({
      name: "subagent_message",
      defaultActive: false,
      label: "Message Subagent",
      description:
        "Send a message to a subagent by name. Names are unique within your session and persist after a subagent finishes, " +
        "so the SAME name works whether the subagent is running or finished: if it is still running, your message steers its live session; " +
        "if it has finished, your message resumes that session and continues it. " +
        "`name` is required; `message` is required except for `kind: cancel`. " +
        "Every message has a `kind`: `order` (default) is a work order — the child runs orders one at a time and sends exactly one report per order, tagged with its id (`wo-N`); " +
        "`answer` replies to the child's ask_question and continues its current order (no new report); " +
        "`info` is a heads-up the child sees on its next turn (no turn, no report); " +
        "`cancel` with `re: \"wo-N\"` stops that order (one report with status cancelled). " +
        "The result states the id assigned (e.g. `Order wo-7 queued`). " +
        "Messaging a running subagent returns immediately with that acknowledgement and does NOT, by itself, emit a new result. " +
        "Resuming is a fire-and-forget async call: when the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up. " +
        "DO NOT poll, sleep, tail logs, or read session files to detect completion — the harness handles delivery. " +
        "DO NOT fabricate or assume results. After calling, either end your turn or work on other independent tasks.",
      promptSnippet:
        "Message a subagent by name: steers it if running, resumes it if finished (same name either way). " +
        "`name` is required; `message` too except for cancel. `kind`: order (default, one report per order), answer (reply to ask_question), info (no turn, no report), cancel (with `re` = order id). " +
        "Do not poll or fabricate results.",
      promptGuidelines: [
        "Use subagent_message kind `info` for heads-ups and context the child does not have to act on: it costs no child turn and produces no report.",
        "Reply to a child's ask_question with kind `answer` and `re` = the question id (e.g. q-3), not a new order. A question marked for the USER must go to the user (ask_user_question); relay their answer.",
        "Stop an order with kind `cancel` and `re` = its id (e.g. wo-7); a closed child cannot be cancelled.",
        "Expect exactly one report per order, tagged with its id (`reports on wo-7`). Don't resend an order that is queued or accepted; wait for its report.",
        "After a child's report that is not `Status: done`, give it its next step in the same turn: an order or an answer with subagent_message, or close it (ask the user to, with /flock → c). Don't end the turn leaving a reported child without a next step unless you asked the user something about it.",
      ],
      parameters: Type.Object({
        name: Type.String({
          description:
            "Exact display name of the subagent. Steers it if it is still running; resumes its session if it has finished.",
        }),
        message: Type.String({
          description:
            "The message to deliver: a follow-up instruction for a running subagent, or the next task for a resumed session.",
        }),
        kind: Type.Optional(Type.Union(MESSAGE_KINDS.map((kind) => Type.Literal(kind)), {
          description:
            "order (default): work order, one report. answer: reply to ask_question, continues the current order. " +
            "info: heads-up, no turn, no report. cancel: stop the order named in `re`.",
        })),
        re: Type.Optional(Type.String({
          description: "Id this message refers to: the order for cancel (required, e.g. wo-7); the question for answer (e.g. q-3).",
        })),
      }),

      renderCall(args, theme, context) {
        const target = args.name ?? "(unknown)";
        const preview = firstLineQuoted(args.message);
        return modeRow(
          context?.expanded,
          toolLine(`${theme.fg("accent", "→")} ${theme.fg("toolTitle", theme.bold(target))} ${args.kind ?? "order"}${preview ? theme.fg("dim", ` · ${preview}`) : ""}`, () => !!context?.state?.sent),
          new Text("○ " + theme.fg("toolTitle", theme.bold(target)) + theme.fg("dim", " — message"), 0, 0),
        );
      },

      renderResult(result, opts, theme, context) {
        const details = result.details as any;
        const sent = details?.status === "steered" || details?.status === "started";
        if (context?.state) context.state.sent = sent;
        return modeRow(opts.expanded, sentRow(), fullRow());

        // DX-6 compact: `→ api order 4 queued · "Fix rv-1 findings"`, `⊕ reopened api · order 2 queued`; errors stay whole (the full row).
        function sentRow() {
          if (!sent) return undefined;
          const args = (context?.args ?? {}) as Record<string, unknown>;
          const name = theme.fg("toolTitle", theme.bold(details.name ?? args.name ?? "subagent"));
          const preview = firstLineQuoted(args.message);
          const tail = preview ? theme.fg("dim", ` · ${preview}`) : "";
          const re = typeof details.re === "string" ? humanIds(details.re) : "";
          const what = details.kind === "answer" ? `answer${re ? ` to ${re}` : ""}` : details.kind === "cancel" ? `cancel of ${re}` : details.kind === "info" ? "info" : humanIds(details.messageId ?? "order");
          // QO-1: an order that sends a BLOCK's findings back reads `· 🩹 patching` (its recorded event says so).
          // shortcut: looks the order's event up on every render of the row (one findLast); cache it once found if long logs show it.
          const line = () => {
            const event = details.messageId && emojiOn() ? flockEvents().findLast((item) => item.kind === "order" && item.child === (details.name ?? args.name) && item.re === details.messageId) : undefined;
            const said = event ? eventQuip(event, flockEvents()) : "";
            const quip = said && theme.fg("dim", said);
            return details.status === "started"
              ? `${emojiOn() ? QUACK.hatched : theme.fg("accent", "⊕")} reopened ${name}${theme.fg("dim", ` · ${humanIds(details.messageId ?? "order")} queued`)}${tail}`
              : `${theme.fg("accent", "→")} ${name} ${what} queued${tail}${quip}`;
          };
          return details.modelNotes?.length ? liveText(() => line() + modelNoteLines(details, theme)) : toolLine(line);
        }

        function fullRow() {
          if (details?.status === "steered") {
            return new Text(
              theme.fg("success", "✓") +
                " " +
                theme.fg("toolTitle", theme.bold(details.name ?? "subagent")) +
                theme.fg("dim", " — message delivered"),
              0,
              0,
            );
          }

          if (details?.status === "started") {
            return new Text(
              theme.fg("accent", "⟳") +
                " " +
                theme.fg("toolTitle", theme.bold(details.name ?? "Resume")) +
                theme.fg("dim", " — resumed") +
                modelNoteLines(details, theme),
              0,
              0,
            );
          }

          // Fallback / error
          const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
          return liveText(() => theme.fg("dim", refusalText(text, details)));
        }
      },

      execute: (_toolCallId, params, signal, _onUpdate, ctx) => messageChild(ctx, params, signal),
    }));

  // ── subagent_review tool (review gate auto: the lead decides each review) ──
  if (!process.env.PI_SUBAGENT_SESSION) pi.registerTool(recorded({
    name: REVIEW_TOOL,
    defaultActive: false,
    label: "Review Subagent Work",
    description:
      "Decide whether a child's reported work gets a review, for a report waiting for YOUR decision: one that ends with " +
      "`Review gate auto: … call subagent_review(…)` (review gate auto, or a report the user handed you with the review dialog's `l`). " +
      "`subagent_review({name})` starts the harness's reviewer on that report's commit (one review per commit; its verdict arrives " +
      "as a steer tagged `Review rv-N of <child> …`); `subagent_review({name, skip: true, reason})` records that it needs no review. " +
      "With several such reports of one child on different commits, pass `sha`. It decides nothing else: with no report waiting for " +
      "your decision (none, still on its way to you, held for the user's own decision, or already decided) it refuses and launches " +
      "nothing; only the user can review then, with /flock review <child>. In any mode, `subagent_review({name, record: {sha, verdict, …}})` " +
      "records a review you ran yourself, so its fix counts as the next review round.",
    promptSnippet: "Decide a waiting `Review gate auto` report: start the harness reviewer, or skip with a reason.",
    promptGuidelines: [
      "When a child's report ends with `Review gate auto: …`, decide in the same turn with subagent_review: call subagent_review({name}) when the change touches code logic, contracts, auth/secrets, data or infra effects, or is non-trivial in size; call subagent_review({name, skip: true, reason}) for docs, typos or formatting only.",
      "subagent_review only decides a report that ends with `Review gate auto: …`; it cannot review anything else. To have other work reviewed, ask the user to run /flock review <child>. Never spawn a raw `subagent` reviewer for a child's work while subagent_review is available; only if the gate's reviewer can't run, run your own reviewer and record its verdict with subagent_review({name, record}).",
      "After subagent_review starts a review, wait for its verdict before merging. On BLOCK or any P0/P1, send the findings to the same child as a new order with subagent_message, naming the review (`rv-N`) in its Goal, and do not merge.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "The child whose work to review (its display name)." }),
      note: Type.Optional(Type.String({ description: "Focus for the reviewer, e.g. the risky part of the change." })),
      skip: Type.Optional(Type.Boolean({ description: "true: no review for the waiting report; give `reason`." })),
      sha: Type.Optional(Type.String({ description: "The commit (as in the report's `@<sha>`) when several reports of the child wait for your decision." })),
      reason: Type.Optional(Type.String({ description: "Why no review is needed (required with skip)." })),
      record: Type.Optional(Type.Object({
        sha: Type.String({ description: "The reviewed commit." }),
        verdict: Type.String({ description: "OK, OK with notes or BLOCK." }),
        p0: Type.Optional(Type.Number()),
        p1: Type.Optional(Type.Number()),
        p2: Type.Optional(Type.Number()),
        reviewer: Type.Optional(Type.String({ description: "Who reviewed (child name or model)." })),
        text: Type.Optional(Type.String({ description: "The reviewer's output; counts not given are read from it." })),
      }, { description: "Record a review you ran yourself (outside the gate) instead of deciding one." })),
    }),
    renderCall(args, theme, context) {
      const text = `◇ ${theme.fg("toolTitle", theme.bold(args.name ?? "(unknown)"))}${theme.fg("dim", args.record ? " — record review" : args.skip ? " — skip review" : " — review")}`;
      // DX-6 compact: the result row (`◉ rv-3 started for api`) replaces it once decided.
      return modeRow(context?.expanded, toolLine(text, () => !!context?.state?.decided), new Text(text, 0, 0));
    },
    // `◉ rv-2 started` / `– review skipped: <reason>` chips; a refusal stays dim text.
    renderResult(result, opts, theme, context) {
      const details = (result.details ?? {}) as { id?: string; skipped?: boolean; reason?: string; state?: string; error?: string };
      const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
      const decided = !!details.skipped || (!!details.id && !details.error);
      if (context?.state) context.state.decided = decided;
      const name = (context?.args as { name?: string } | undefined)?.name ?? "?";
      // RB-2: a review the lead recorded is done already.
      const word = details.state === "starting" ? "starting" : details.state === "done" ? "recorded" : "started";
      const compact = decided ? toolLine(details.skipped
        ? reviewChipText({ phase: "skipped", text: `review of ${name} skipped: ${oneLine(details.reason ?? "")}` })
        : () => `${reviewChipText({ phase: "reviewing", text: `${details.id} ${word}` })} for ${theme.fg("toolTitle", theme.bold(name))}${emojiOn() ? theme.fg("dim", ` · ${QUIPS.reading}`) : ""}`) : undefined;
      const full = details.skipped ? new Text(reviewChipText({ phase: "skipped", text: `review skipped: ${details.reason ?? ""}` }), 0, 0)
        : details.id && !details.error ? new Text(reviewChipText({ phase: "reviewing", text: `${details.id} ${word}` }), 0, 0)
        : liveText(() => theme.fg("dim", refusalText(text, details)));
      return modeRow(opts.expanded, compact, full);
    },
    async execute(_toolCallId, params) {
      const child = [...runningSubagents.values()].find((item) => item.name === params.name);
      const result = child
        ? await leadReview(child, params)
        : { ok: false, text: `"${params.name}" is not running; subagent_review needs a live child.`, details: { name: params.name, error: "not running" } };
      return { content: [{ type: "text" as const, text: result.text }], details: result.details };
    },
  }));

  // /flock — the single user command (menu, direct form, completions); children register their own.
  const findChild = (ctx: ExtensionContext, name: string) => {
    const child = [...runningSubagents.values()].find((item) => item.name === name);
    if (!child) ctx.ui.notify(prefixed(QUACK.search, `No open child named ${name}`), "warning");
    return child;
  };
  /** Directories this session's children used: running ones and every registered child's saved loadout. */
  const childCwds = (ctx: ExtensionContext) => {
    const registry = readNameRegistry(getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId()));
    return new Set([
      ...[...runningSubagents.values()].flatMap((child) => [child.cwd, child.sourceCwd].filter((cwd): cwd is string => !!cwd)),
      ...Object.values(registry).flatMap((entry) => {
        const cwd = typeof entry?.sessionFile === "string" ? readSubagentLoadout(entry.sessionFile)?.cwd : undefined;
        return cwd ? [cwd] : [];
      }),
    ]);
  };
  /** RQ-1: the Settings tab's round-1 summary from this session's reviews.json; nothing without one. */
  const reviewStatsOf = (ctx: ExtensionContext) => {
    const sessionDir = ctx.sessionManager.getSessionDir?.();
    const sessionId = ctx.sessionManager.getSessionId?.();
    const reviewStats = sessionDir && sessionId ? roundOneSummary(getArtifactDir(sessionDir, sessionId)) : undefined;
    return reviewStats ? { reviewStats } : {};
  };
  /** MA-16: who works in which dir (running children, then closed ones' loadouts): a worktree's owning child. */
  const childOwners = (ctx: ExtensionContext) => {
    const sessionDir = ctx.sessionManager.getSessionDir?.();
    const sessionId = ctx.sessionManager.getSessionId?.();
    const registry = sessionDir && sessionId ? readNameRegistry(getArtifactDir(sessionDir, sessionId)) : {};
    return [
      ...[...runningSubagents.values()].flatMap((child) => (child.cwd ? [{ name: child.name, cwd: child.cwd }] : [])),
      ...Object.entries(registry).flatMap(([name, entry]) => {
        const cwd = typeof entry?.sessionFile === "string" ? readSubagentLoadout(entry.sessionFile)?.cwd : undefined;
        return cwd ? [{ name, cwd }] : [];
      }),
    ];
  };
  /**
   * MA-16: the Mini App's worktrees, from the TUI tab's own source, cached off the snapshot's push: git runs when the
   * list is older than WORKTREES_TTL_MS or was invalidated (a prune, a close), in the background, then a push.
   */
  let worktreeOwners: Array<{ name: string; cwd: string }> = [];
  const worktreeCache = new WorktreeCache({
    // rv-62: async (git never blocks the event loop) and strict (a repo git can't read, or a failed pane check, fails
    // the scan: a prune is never checked against less than everything).
    compute: async () => {
      const ctx = live.ctx;
      if (worktreesOverride) return worktreesOverride();
      if (!ctx) return [];
      worktreeOwners = childOwners(ctx);
      return flockWorktreesAsync(childCwds(ctx), liveChildCwds(), { strict: true });
    },
    changed: () => telegramOut.snapshot(),
  });
  miniAppWorktrees = (ctx) => worktreeRows(worktreeCache.list(), ctx.sessionManager.getSessionId?.() ?? "", worktreeOwners);
  const flockHost: FlockHost = {
    state: (ctx) => {
      const now = Date.now();
      return {
        children: [...runningSubagents.values()].map((child) => {
          const state = childWidgetState(child, now);
          const orders = humanIds(openOrdersLabel(child));
          return { name: child.name, label: [`${paneBadge(child.surface)?.label ?? "◆"} ${child.name}`, WIDGET_STATE_NAMES[state], orders].filter(Boolean).join(" · ") };
        }),
        goal: readGoal(ctx),
        flockOn: isOrchestrating(),
        autoSpawn,
        autoClose,
        reviewMode: reviewGate.mode,
        reviewRounds: reviewGate.maxRounds,
        ...reviewStatsOf(ctx),
        ...(telegramState ? { telegram: telegramState } : {}),
        recap: recap?.settings(),
        transcript: transcriptMode(),
        emoji: emojiOn(),
      };
    },
    profiles: () => discoverAgentDefinitions().map(({ name, description }) => ({ name, description })),
    recap: async (ctx, args) => {
      await recap?.(args, ctx);
      if (/^\s*(on|off)\s*$/i.test(args)) saveSettings();
    },
    telegram: async (ctx, args) => {
      await runTelegram(args, ctx.ui, telegramDeps(ctx));
      updateWidget();
    },
    focus: (ctx, name) => {
      const child = findChild(ctx, name);
      if (!child) return;
      try { focusSurface(child.surface); } catch { ctx.ui.notify(prefixed(QUACK.ghost, `Pane ${child.surface} is no longer available`), "warning"); }
    },
    peek: async (ctx, name) => {
      const child = findChild(ctx, name);
      if (!child) return;
      try {
        if (!peekSurface(child.surface, `${paneBadge(child.surface)?.label ?? "◆"} ${child.name}`)) await peekOverlay(ctx, child.name, capturePane(child.surface));
      } catch { ctx.ui.notify(prefixed(QUACK.ghost, `Pane ${child.surface} is no longer available`), "warning"); }
    },
    askLead: (ctx, name) => {
      const child = findChild(ctx, name);
      if (!child) return;
      if (askLeadFor(child, live.childPhases.get(child.surface))) ctx.ui.notify(`Asked the lead for ${name}'s next step.`, "info");
      else ctx.ui.notify(`${name} isn't waiting for the lead's next step.`, "info");
    },
    // The pane watcher sees the pane vanish and reports the close as usual.
    // rv-49 `onlyIfPhase`: the app's close kills the pane only while its phase is still the one it checked.
    close: (ctx, name, onlyIfPhase) => {
      const child = findChild(ctx, name);
      if (!child) return `${name} isn't running`;
      // MA-16: its worktree may be prunable now.
      worktreeCache.invalidate();
      try {
        if (onlyIfPhase === undefined) closeSurface(child.surface);
        else if (!closeSurfaceIf(child.surface, onlyIfPhase)) return MOVED;
        return undefined;
      } catch {
        const text = `Pane ${child.surface} is no longer available`;
        ctx.ui.notify(prefixed(QUACK.ghost, text), "warning");
        return text;
      }
    },
    leftBehind: (name) => {
      const child = [...runningSubagents.values()].find((item) => item.name === name);
      return child ? leftBehindOf(child) : [];
    },
    worktrees: (ctx) => {
      try { return flockWorktrees(childCwds(ctx), liveChildCwds()); }
      catch (error) {
        ctx.ui.notify(`Could not list flock worktrees: ${(error as Error).message}`, "warning");
        return [];
      }
    },
    pruneWorktree: (_ctx, worktree, opts) => {
      worktreeCache.invalidate();
      // rv-71: no lead's checkout goes either: this lead's (its session dir and the process's) and every lead pane's.
      let leads: string[];
      try {
        let own: string | undefined;
        try { own = live.ctx?.cwd; } catch {} // A replaced session's ctx: the process's dir still counts.
        leads = [...(own ? [own] : []), process.cwd(), ...allLeadPaneCwds()];
      } catch { return "could not check the running leads"; }
      try { return pruneFlockWorktree(worktree, liveChildCwds(), { ...opts, leads }); }
      catch (error) { return `could not check running children: ${(error as Error).message}`; }
    },
    goal: (ctx, command, text) => runGoal(pi, ctx, command, text),
    reviewDialogs: dialogsSettled,
    dashboard: (ctx) => {
      if (Date.now() - panelStateAt() >= SLOW_WIDGET_TICK_MS) updateWidget();
      // shortcut: reads the registry and loadouts on every dashboard frame; cache per slow tick if it ever shows in a profile.
      const sessionDir = ctx.sessionManager.getSessionDir?.();
      const sessionId = ctx.sessionManager.getSessionId?.();
      const open = new Set([...runningSubagents.values()].map((child) => child.name));
      return dashboardView(undefined, undefined, undefined, sessionDir && sessionId ? closedChildren(getArtifactDir(sessionDir, sessionId), open) : []);
    },
    message: (ctx, name, kind, text, re, meta) => {
      const result = sendUserMessage({ name, kind, message: liveMessage(ctx, kind, text), re, ...(meta ? { meta } : {}) }, pi);
      if (!("error" in result.details)) return undefined;
      ctx.ui.notify(refusalText(result.content[0].text, result.details), "warning");
      // rv-46: not delivered (an inbox write failed): the caller says so (a remote action is an `error`, not `done`).
      return result.content[0].text;
    },
    // The subagent_message path: same approval, ids and report tracking as the lead's own reopen.
    reopen: async (ctx, name, order) => {
      const result = await messageChild(ctx, { name, message: order }, undefined);
      const details = result.details as { error?: string; messageId?: string; status?: string };
      if (details.error) return ctx.ui.notify(refusalText(result.content[0].text, details), "warning");
      // Reopened since the dashboard opened: the order was steered to the live child instead.
      noteUserMessage({ name, kind: "order", id: details.messageId!, text: order, reopened: details.status === "started" }, pi);
    },
    defaultName: (ctx, profile) => uniqueRunningName(profile, new Set(registryNames(ctx))),
    nameTaken: (ctx, name) => takenNameError(name, registryNames(ctx)),
    spawn: (ctx, agentName, task, name) => {
      if (!loadAgentDefaults(agentName)) {
        ctx.ui.notify(`Agent "${agentName}" not found in ~/.pi/agent/agents/ or .pi/agents/`, "error");
        return;
      }
      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const childName = name || uniqueRunningName(agentName, new Set(registryNames(ctx)));
      pi.sendUserMessage(`Use subagent with agent: "${agentName}", name: "${childName}", task: ${JSON.stringify(taskText)}`);
    },
    setFlock: (ctx, on) => {
      setOrchestrating(on, true);
      saveSettings();
      ctx.ui.notify(prefixed(on ? QUACK.duck : QUACK.quiet, `Flock mode ${on ? "on" : "off"}`), "info");
    },
    setAutoSpawn: (ctx, on) => {
      if (!ctx.hasUI || !isOrchestrating()) {
        ctx.ui.notify("Autospawn requires flock mode in the parent pane.", "warning");
        return;
      }
      applyAutoSpawn(on);
      saveSettings();
      updateWidget();
      ctx.ui.notify(autoSpawn ? "Autospawn on: new children and worktrees can launch without asking." : "Autospawn off: new launches require approval.", "info");
    },
    setAutoClose: (ctx, on) => {
      autoClose = on;
      saveSettings();
      updateWidget();
      ctx.ui.notify(on ? "Autoclose on: a child closes once it reports done." : "Autoclose off: finished children stay open until you close them.", "info");
    },
    setReview: (ctx, mode) => setReviewMode(ctx, mode),
    setTranscript: (ctx, mode) => {
      setTranscriptMode(mode);
      saveSettings();
      ctx.ui.notify(mode === "compact"
        ? "Transcript compact: flock messages and tool rows show as one line here; the whole of them in /fl (or the expand key)."
        : "Transcript full: flock messages and tool rows show as boxes.", "info");
    },
    setEmoji: (ctx, on) => {
      applyEmoji(on);
      saveSettings();
      updateWidget();
      ctx.ui.notify(on
        ? `${QUACK.duck} Quack Ops on: emoji and the odd pun in the panel, dashboard, chips and cards.`
        : "Emoji off: plain text in the panel, dashboard, chips and cards. The duck in the title stays; it has tenure.", "info");
    },
    setReviewRounds: (ctx, rounds) => {
      if (!isOrchestrating()) return ctx.ui.notify("The review gate requires flock mode in the parent pane.", "warning");
      reviewRounds = rounds;
      applyReviewMode();
      saveSettings();
      updateWidget();
      ctx.ui.notify(rounds === Infinity
        ? "Review rounds unlimited: every fix report of a child goes through the review gate."
        : `Review rounds ${rounds}: after ${rounds} review${rounds === 1 ? "" : "s"} in a child's fix loop, its next done report goes to the lead unreviewed (merge on green tests).`, "info");
    },
    reviewChild: async (ctx, name) => {
      const child = findChild(ctx, name);
      if (!child) return;
      const { ok, text } = await reviewNow(child);
      ctx.ui.notify(text, ok ? "info" : "warning");
    },
  };
  const REVIEW_NOTES: Record<ReviewMode, string> = {
    off: "Review gate off: done reports go straight to the lead.",
    ask: "Review gate ask: a child's done work with new commits waits for your review decision.",
    auto: "Review gate auto: the lead decides whether a child's done work with new commits is reviewed.",
    always: "Review gate always: a reviewer checks a child's done work with new commits before the lead sees it.",
  };
  function setReviewMode(ctx: Pick<ExtensionContext, "ui">, mode: ReviewMode) {
    if (!isOrchestrating()) {
      ctx.ui.notify("The review gate requires flock mode in the parent pane.", "warning");
      return;
    }
    reviewMode = mode;
    applyReviewMode();
    saveSettings();
    updateWidget();
    ctx.ui.notify(REVIEW_NOTES[mode], "info");
  }
  /** QO-1: the emoji switch, here and, through the lead's pane, on its children's cards. */
  function applyEmoji(on: boolean) {
    setEmoji(on);
    setLeadEmoji(on);
  }
  /** One SETTINGS_ENTRY with all nine settings; savedSettings reads it back. */
  function saveSettings() {
    pi.appendEntry(SETTINGS_ENTRY, {
      v: 1, session: live.ctx?.sessionManager.getSessionId?.(), delegate: isOrchestrating(), autospawn: autoSpawn, autoclose: autoClose, review: reviewMode,
      rounds: reviewRounds === Infinity ? roundsText(reviewRounds) : reviewRounds, recap: recap?.settings().on ?? true,
      transcript: transcriptMode(),
      emoji: emojiOn() ? "on" : "off",
    });
  }
  // The review dialog's `a` always.
  reviewGate.always = () => { if (live.ctx) setReviewMode(live.ctx, "always"); };
  /**
   * The gate's reviewer: launched by the extension, not the lead's model, and without the launch preview (the review
   * decision or auto mode approved it). The `reviewer` profile's model, in the child's checkout; registered and watched
   * like any spawn, so its result reaches the lead as a steer.
   */
  reviewGate.launch = async ({ name: base, cwd, task, review, signal }) => {
    signal?.throwIfAborted();
    const ctx = live.ctx;
    if (!ctx?.sessionManager.getSessionFile()) throw new Error("no lead session file");
    if (!isTmuxAvailable()) throw new Error(`tmux not available. ${TMUX_SETUP_HINT}`);
    const defs = loadAgentDefaults("reviewer");
    if (!defs) throw new Error('no "reviewer" agent profile');
    // An overridden profile must still be a one-shot read-only reviewer: no writes, no plain bash, no spawning.
    const tools = (defs.tools ?? "").split(",").map((tool) => tool.trim()).filter(Boolean);
    const writes = tools.filter((tool) => ["edit", "write", "bash"].includes(tool));
    if (!defs.autoExit || !tools.length || writes.length || defs.subagentAgents?.length) {
      throw new Error(`the "reviewer" profile must be auto-exit and read-only (a tools list without edit, write or bash, no subagent_agents)${writes.length ? `; it has ${writes.join(", ")}` : !tools.length ? "; it has no tools list" : !defs.autoExit ? "; it is not auto-exit" : "; it can spawn agents"}`);
    }
    const model = resolveLaunchModel(ctx, { model: defs.model ?? null, thinking: defs.thinking ?? null, explicit: false });
    if ("error" in model) throw new Error(model.error);
    const registryDir = getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
    const name = uniqueRunningName(base, new Set(Object.keys(readNameRegistry(registryDir))));
    reservedNames.add(name);
    try {
      const running = await launchSubagent({ agent: "reviewer", name, task, cwd }, ctx, {
        model,
        signal,
        review,
        register: (sessionFile) => registerNameOrThrow(registryDir, name, { sessionFile, sessionId: null, lastOrder: 1, tmuxSocket: tmuxSocket() }),
      }).catch((error) => {
        unregisterName(registryDir, name);
        throw error;
      });
      running.review = review;
      labelChild(running, ctx.sessionManager.getSessionId());
      watchLaunched(running, registryDir);
      return { name, model: launchModelName(model, ctx.model) };
    } finally {
      reservedNames.delete(name);
    }
  };
  // Autoclose goes through dashboard `c`'s close, so the close note is the same.
  setAutoCloser((agent) => { if (live.ctx) flockHost.close(live.ctx, agent.name); });
  // TG-5: what the session's Telegram topic can do: the same paths as the TUI (dashboard sends, dialogs, Esc).
  telegramRemote = (ctx) => ownedRemote(pi, {
    // A user message like one typed in the TUI: a turn when idle, a steer while the lead works (no prefix: the channel
    // doesn't change what the user means, and the lead's reply reaches the phone anyway).
    steer: (text, via) => {
      // MA-1: where it came from, for the Mini App's Lead segment (a digest; the message itself is the user's).
      pi.appendEntry(MESSAGE_SOURCE_ENTRY, sourceMarker(text, via === "Mini App" ? "miniapp" : "telegram"));
      askedRemotely(text);
      pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: "steer" });
    },
    order: (child, text, via) => {
      if (![...runningSubagents.values()].some((item) => item.name === child)) return `${child} isn't running: nothing sent.`;
      // MA-2: diff comments from the app: the order's event says so (from diff, N comments).
      const meta = via === "Mini App" ? diffOrderMeta(text) : undefined;
      // rv-46: not delivered: an error for the action (the app keeps its drafts), never "sent".
      const failed = flockHost.message(ctx, child, "order", text, undefined, meta);
      if (failed) throw new Error(failed);
      ctx.ui.notify(`↪ from ${answeredFrom(via)} → ${child}: ${meta ? `${meta.comments} diff comment${meta.comments === 1 ? "" : "s"}` : oneLine(text).slice(0, 100)}`, "info");
      return undefined;
    },
    // MA-5: the app's close, the TUI's own (dashboard `c`): refused while the child works, asks, waits for a launch
    // approval, or has a review running. Its close note and Feed line say it came from the Mini App.
    close: (name) => {
      const child = [...runningSubagents.values()].find((item) => item.name === name && !item.review);
      if (!child) return `${name} isn't running: nothing to close.`;
      // rv-49: decided on what the child shows now, not on the slow tick's copy: its pane's phase read from tmux, its
      // activity re-read from its file. Unknown: refused. The kill then runs only while that phase still holds (tmux
      // checks it in the same command). Left open: activity resuming in a stalled turn between the read and the kill.
      const published = readPanePhase(child.surface);
      if (!published) return `can't tell what ${name} is doing now: try again`;
      const phase = readPhase(published);
      observeRunningSubagent(child);
      const [row] = childRows([child], new Map([[child.surface, phase]]), Date.now());
      // In a turn (unless it stalled: the lead's call, a stuck child is what you close), asking, a launch approval: busy.
      // An open question in the lead's own record counts too, whatever the pane says.
      if (["starting", "active", "working", "asking", "approval"].includes(row.state) || (phase === "working" && row.state !== "stalled") || child.questions?.size) return "busy: ask the lead or stop it first";
      if (row.review && (row.review.phase === "reviewing" || row.review.phase === "fixing")) return "a review is running";
      child.closedFrom = "the Mini App";
      const failed = flockHost.close(ctx, name, published);
      if (failed) {
        delete child.closedFrom;
        if (failed === MOVED) return `${name} changed just now: try again`;
        throw new Error(failed);
      }
      ctx.ui.notify(`↪ from the Mini App → ${name}: closing`, "info");
      return undefined;
    },
    answer: (ref, value) => {
      if (value.kind !== "question") return answerRemote(ref, value);
      // A child's question: its open entry in the lead is the lock (an answer from anywhere takes it out at once).
      const cut = ref.lastIndexOf("/");
      const child = [...runningSubagents.values()].find((item) => item.name === ref.slice(0, cut));
      if (!child) return "unknown";
      const id = ref.slice(cut + 1);
      const question = child.questions?.get(id);
      if (!question) return "already";
      ctx.ui.notify(`↪ from ${answeredFrom(value.via)} → ${child.name}: answered ${humanIds(id)}`, "info");
      if (!question.inPane) {
        const failed = flockHost.message(ctx, child.name, "answer", value.text, id);
        if (failed) throw new Error(failed);
        return "done";
      }
      // rv-36: asked in its pane: the child decides there (its dialog may have been answered first) and its note says
      // who won; marked `pane`, the answer never reaches its model.
      notePaneAnswer(ref, value.text);
      const result = sendUserMessage({ name: child.name, kind: "answer", message: value.text, re: id, pane: true, ...(value.via === "Mini App" ? { from: "miniapp" as const } : {}) }, pi);
      if ("error" in result.details) {
        ctx.ui.notify(refusalText(result.content[0].text, result.details), "warning");
        throw new Error(result.content[0].text);
      }
      return "sent";
    },
    // MA-8: the app asks the lead to launch a child: checked against this session's own lists, then the operator's
    // message to the lead (marked as from the app, as a steer); the lead decides and calls `subagent` itself.
    // MA-16 rv-62: the operator's confirmed worktrees, pruned by Pi through the TUI's own checked prune (flockHost.
    // pruneWorktree: merged, clean, ignored files, a child in it, its branch, all again at removal; never forced), each
    // found by its key (session, real path, branch) in a fresh, complete scan; a failed scan prunes nothing. No lead.
    prune: async (keys, actionId) => {
      const scope = ctx.sessionManager.getSessionId?.() ?? "";
      const result = await pruneConfirmed(keys, () => worktreeCache.fresh(), scope, (worktree, steps) => flockHost.pruneWorktree(ctx, worktree, { steps }));
      worktreeCache.invalidate();
      if ("error" in result) return { error: result.error };
      const { removed, skipped } = result.receipt;
      pruneReceipts = [...pruneReceipts, { id: actionId, at: Date.now(), removed, skipped }].slice(-5);
      ctx.ui.notify(`↪ from the Mini App: pruned ${removed.length} worktree${removed.length === 1 ? "" : "s"}${removed.length ? ` (${removed.map((item) => item.name).join(", ")})` : ""}${skipped.length ? `, skipped ${skipped.length}` : ""}`, "info");
      telegramOut.snapshot();
      return { receipt: result.receipt };
    },
    launchRequest: (request) => {
      // rv-53: only a lead that can launch (flock on: its subagent tool).
      if (!isOrchestrating()) return { error: "flock is off in this session: the lead can't launch children (/fl on first)" };
      const resolved = resolveLaunch(request, launchChoices(ctx));
      if ("error" in resolved) return { error: resolved.error };
      if (request.name) {
        const taken = takenNameError(request.name, registryNames(ctx));
        if (taken) return { error: taken };
      }
      const { text, display } = launchMessage(request, resolved);
      // rv-53: the app shows the request with the dir's label (its path stays here); the launch that answers it asks for approval.
      pi.appendEntry(MESSAGE_SOURCE_ENTRY, { ...sourceMarker(text, "miniapp"), display });
      pendingLaunches.add({ profile: resolved.profile, dir: resolved.dir.dir, ...(request.name ? { name: request.name } : {}) });
      askedRemotely(text);
      pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: "steer" });
      ctx.ui.notify(`↪ from the Mini App → lead: launch request (${request.profile} in ${resolved.dir.path})`, "info");
      return { label: resolved.dir.path };
    },
    // MA-10: the goal from the app, through `/fl goal`'s own handler (runGoal: its entry, its notice), checked against the
    // goal as it is: `already` when it is so, `rejected` with why. The phone's confirm is the confirmation: the TUI's own
    // dialog (complete) isn't raised in the lead's pane. Completing with checks unaccepted is allowed, as in the TUI.
    goalAction: async ({ op, rev, check, checkText }) => {
      const goal = readGoal(ctx);
      if (!goal) return { status: "rejected", message: "no goal" };
      // rv-55: what the operator saw: the goal's revision, and the check's text at that index; else nothing is done.
      const changed = { status: "rejected" as const, message: "the goal changed since you looked: reopen it" };
      if (goalRev(goal) !== rev) return changed;
      if ((op === "accept" || op === "reject") && check !== undefined && goal.criteria[check] !== undefined && checkSeen(goal.criteria[check]) !== (checkText ?? "").slice(0, 80)) return changed;
      if (goal.status === "complete") return op === "complete" ? { status: "already", message: "the goal is already complete" } : { status: "rejected", message: "the goal is complete" };
      let command: "check" | "uncheck" | "pause" | "resume" | "complete";
      let text = "";
      if (op === "accept" || op === "reject") {
        const total = goal.criteria.length;
        if (check === undefined || check < 0 || check >= total) return { status: "rejected", message: `check ${(check ?? 0) + 1} doesn't exist: the goal has ${total} check${total === 1 ? "" : "s"}` };
        const accepted = Boolean(goal.accepted?.[check]);
        if (op === "accept" && accepted) return { status: "already", message: `check ${check + 1} is already accepted` };
        if (op === "reject" && !accepted) return { status: "already", message: `check ${check + 1} isn't accepted` };
        command = op === "accept" ? "check" : "uncheck";
        text = String(check + 1);
      } else if (op === "pause") {
        if (goal.status === "paused") return { status: "already", message: "the goal is already paused" };
        command = "pause";
      } else if (op === "resume") {
        if (goal.status === "active") return { status: "already", message: "the goal is already active" };
        command = "resume";
      } else command = "complete";
      const confirmed = Object.create(ctx, { ui: { value: Object.create(ctx.ui, { confirm: { value: async () => true } }) } }) as ExtensionContext;
      ctx.ui.notify(`↪ from the Mini App: goal ${op}${check !== undefined ? ` ${check + 1}` : ""}`, "info");
      await flockHost.goal(confirmed, command, text);
      const after = readGoal(ctx);
      const held = op === "accept" ? !!after?.accepted?.[check!] : op === "reject" ? !after?.accepted?.[check!]
        : after?.status === (op === "pause" ? "paused" : op === "resume" ? "active" : "complete");
      if (!held) return { status: "rejected", message: "the goal didn't change: see the lead's pane" };
      return { status: "done", message: op === "accept" ? `✓ check ${check! + 1} accepted` : op === "reject" ? `✓ check ${check! + 1} rejected` : op === "pause" ? "✓ goal paused" : op === "resume" ? "✓ goal resumed" : "✓ goal complete" };
    },
    // MA-9: one switch from the app, through `/fl`'s own setter (its notice in the TUI, its saved settings), then read back:
    // done only when it holds; refused with the setter's own reason. Telegram off waits for the result to be posted.
    setting: (name, value) => {
      if (!settingAllowed(name, value)) return { status: "rejected", message: `${name}=${value} isn't a setting the app may change` };
      const onOff = (on: boolean) => (on ? "on" : "off");
      const current = () => name === "autospawn" ? onOff(autoSpawn) : name === "autoclose" ? onOff(autoClose) : name === "review" ? reviewGate.mode
        : name === "rounds" ? roundsText(reviewGate.maxRounds) : name === "emoji" ? onOff(emojiOn()) : onOff(telegramIndicator() !== "off");
      if (current() === value) return { status: "already", message: `${name} is already ${value}` };
      if (name === "telegram") {
        // rv-54: on is the TUI's (no publisher serves the app while it's off). Off: the last snapshot says off and takes no actions.
        if (value === "on") return { status: "rejected", message: "Publishing is turned on in the TUI: /fl telegram on" };
        return {
          status: "done", message: "✓ telegram off: this session stops publishing (its live updates and actions stop)",
          final: (snapshot) => ({ ...snapshot, switches: { ...snapshot.switches, telegram: "off" }, accepting: false }),
          after: () => void flockHost.telegram(ctx, "off"),
        };
      }
      // The setter's own words are the reason when it refuses (flock mode off, …).
      const said: string[] = [];
      const watched = Object.create(ctx, { ui: { value: Object.create(ctx.ui, { notify: { value: (text: string, type?: "info" | "warning" | "error") => (said.push(text), ctx.ui.notify(text, type)) } }) } }) as ExtensionContext;
      ctx.ui.notify(`↪ from the Mini App: ${name} ${value}`, "info");
      if (name === "autospawn") flockHost.setAutoSpawn(watched, value === "on");
      else if (name === "autoclose") flockHost.setAutoClose(watched, value === "on");
      else if (name === "review") flockHost.setReview(watched, value as ReviewMode);
      else if (name === "rounds") flockHost.setReviewRounds(watched, parseReviewRounds(value)!);
      else flockHost.setEmoji(watched, value === "on");
      return current() === value ? { status: "done", message: `✓ ${name} ${value}` } : { status: "rejected", message: said.at(-1) ?? `${name} stayed ${current()}` };
    },
    // MA-13: seen as the TUI marks it: a child as the dashboard's focus does (DX-3), all as its `M` (HL-1); the panel
    // redraws, the snapshot follows (pushed with the result).
    seen: (target) => {
      if ("all" in target) {
        const marked = markAllSeen(undefined, pi);
        if (!marked) return { status: "already", message: "nothing unread" };
        updateWidget();
        return { status: "done", message: `✓ ${marked} marked seen` };
      }
      const { child } = target;
      if (!hasUnread(child)) {
        const known = [...runningSubagents.values()].some((item) => item.name === child) || registryNames(ctx).includes(child) || flockEvents().some((event) => event.child === child);
        return known ? { status: "already", message: `${child} has nothing unread` } : { status: "rejected", message: `unknown child: ${child.slice(0, 80)}` };
      }
      markSeen(child, undefined, pi);
      updateWidget();
      return { status: "done", message: `✓ ${child} seen` };
    },
    // MA-14: the session's budget: saved over the config; the alerts follow the new limits.
    budget: (change) => {
      for (const period of ["daily", "weekly"] as const) {
        const value = change[period];
        if (value !== undefined && value !== null && !(typeof value === "number" && Number.isFinite(value) && value > 0 && value <= BUDGET_MAX)) return { status: "rejected", message: `the ${period} budget must be a positive number of dollars (at most ${BUDGET_MAX}) or none` };
      }
      const before = effectiveBudget(budgetChange(ctx));
      const next = { ...budgetChange(ctx), ...change };
      const after = effectiveBudget(next);
      if (before.daily === after.daily && before.weekly === after.weekly) return { status: "already", message: `the budget is already ${budgetText(after)}` };
      pi.appendEntry(BUDGET_ENTRY, { v: 1, session: ctx.sessionManager.getSessionId?.(), ...change });
      budgetCache = { session: ctx.sessionManager.getSessionId?.() ?? "", change: next };
      ctx.ui.notify(`↪ from the Mini App: budget ${budgetText(after)}`, "info");
      // rv-60: a limit set below what is spent warns now.
      void checkBudget(ctx).catch(() => {});
      return { status: "done", message: `✓ budget: ${budgetText(after)}` };
    },
    // MA-12: what rings on Telegram: checked (never trust the relay), saved in the session, applied at the next send.
    notify: (change) => {
      const problem = notifyChangeProblem(change);
      if (problem) return { status: "rejected", message: problem };
      const now = notifySettings(ctx);
      const what = "quiet" in change ? "quiet hours" : change.type;
      if (notifySame(now, change)) return { status: "already", message: "quiet" in change ? `quiet hours are already ${change.quiet ? "so" : "off"}` : `${what} is already ${change.mode}` };
      const next = applyNotify(now, change);
      pi.appendEntry(NOTIFY_ENTRY, { v: NOTIFY_VERSION, session: ctx.sessionManager.getSessionId?.(), kinds: next.kinds, quiet: next.quiet });
      notifyCache = { session: ctx.sessionManager.getSessionId?.() ?? "", settings: next };
      ctx.ui.notify(`↪ from the Mini App: ${notifyTarget(change)}`, "info");
      return { status: "done", message: "quiet" in change ? `✓ quiet hours ${change.quiet ? `${change.quiet.start}–${change.quiet.end} ${change.quiet.tz}` : "off"}` : `✓ ${change.type} ${change.mode}` };
    },
    // MA-6: the audit trail: a TUI-only `remote` event (never sent to the model), its line in the Feed.
    audit: (input) => {
      const entry = auditEntry(input);
      recordEvent({ kind: "remote", level: entry.result === "error" ? "error" : entry.result === "done" || entry.result === "already" ? "info" : "warn", text: remoteLine(entry), remote: entry, ts: entry.at }, pi);
    },
    stop: () => {
      if (ctx.isIdle()) return { status: "already", message: "The lead is idle: nothing to stop." };
      ctx.abort();
      return { status: "done", message: "🛑 Stopped the lead's turn." };
    },
    status: () => {
      const state = flockHost.state(ctx);
      const goal = state.goal ? `goal ${state.goal.status} · ${goalChecks(state.goal)}` : "no goal";
      return [`🦆 ${state.flockOn ? "flock on" : "flock off"} · ${state.children.length} open · ${unreadChildren().length} unread · ${goal}`, `lead ${ctx.isIdle() ? "idle" : "working"}`].join("\n");
    },
    children: () => {
      const children = flockHost.state(ctx).children;
      return children.length ? children.map((child) => child.label).join("\n") : "No children.";
    },
    goal: () => {
      const goal = readGoal(ctx);
      return goal ? [`${goal.status}: ${goal.objective}`, ...checkLines(goal)].join("\n") : "No goal.";
    },
    // TG-6: an event line's full text, from the event log; a report's diff, from its child's checkout (else the repo's).
    detail: (child, ts) => flockEvents().find((event) => event.child === child && event.ts === ts)?.detail?.trim() || undefined,
    // rv-38: a closed child's checkout from its saved loadout; one that is gone gets the alert, never the lead's repo instead.
    diff: (child, sha, signal) => reportDiff(childCheckout(child, getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId())) ?? ctx.cwd, sha, { signal }),
  });
  if (!process.env.PI_SUBAGENT_SESSION) {
    for (const name of FLOCK_COMMANDS) pi.registerCommand(name, {
      description: name === "flock" ? "Flock dashboard: children, messages, goal, spawn, settings" : "Alias of /flock",
      getArgumentCompletions: (prefix) => live.ctx ? flockCompletions(prefix, flockHost.state(live.ctx), flockHost.profiles) : null,
      handler: (args, ctx) => runFlock(args, ctx, flockHost),
    });
    pi.registerShortcut(FLOCK_SHORTCUT, { description: "Open the flock dashboard", handler: (ctx) => runFlock("", ctx, flockHost) });
    for (const [toggle, { key, description }] of Object.entries(TOGGLE_SHORTCUTS)) {
      pi.registerShortcut(key, { description, handler: (ctx) => toggleFlock(ctx, flockHost, toggle as FlockToggle) });
    }
    // Item 15: Alt+N focuses the pane of the child numbered N in the panel and dashboard; nothing past the last child.
    for (let n = 1; n <= FOCUS_KEYS; n++) {
      pi.registerShortcut(`alt+${n}`, {
        description: `Focus flock child ${n} (its number in the panel)`,
        handler: (ctx) => {
          const row = orderedChildRows([...runningSubagents.values()], live.childPhases, Date.now()).rows.find((item) => item.key === n);
          if (row) flockHost.focus(ctx, row.agent.name);
        },
      });
    }
  }

  registerMessageRenderers(pi);

}
