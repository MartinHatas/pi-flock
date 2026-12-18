import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { OrderMeta } from "../../miniapp/shared/snapshot.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GOAL_COMMANDS, type Goal, type GoalCommand } from "./goal.ts";
import { answerable, cancelTargets, dashboardPlace, HOME, orderLine, showDashboard, type DashboardDeps, type DashboardPick, type DashboardPlace, type DashboardQuestion, type DashboardTab, type DashboardView } from "./flock-dashboard.ts";
import { canPrune, worktreeState, type FlockWorktree } from "./worktree.ts";
import { displayPath, humanIds } from "./display.ts";
import { parseReportFields } from "./child-report.ts";
import { contractConsumers, isInternalContract } from "./reports.ts";
import { nextReviewMode, parseReviewRounds, REVIEW_MODES, roundsText, type ReviewMode, type ReviewRounds } from "./review.ts";
import { TRANSCRIPT_MODES, type TranscriptMode } from "./transcript.ts";
import { flair, QUACK } from "./flair.ts";
import { stepReviewMode, stepRounds, type SettingsChange } from "./flock-settings.ts";
import type { TelegramSwitch } from "./palette.ts";
import { TELEGRAM_SUBCOMMANDS } from "../telegram/command.ts";

/** The single `/flock` command (also `/fl`): the dashboard in the lead, a child menu in child panes, a direct form and Tab completions. */

export const FLOCK_SHORTCUT = "ctrl+alt+f";
/** FS-1: `/fl` is `/flock`, same handler and completions, lead and child. */
export const FLOCK_COMMANDS = ["flock", "fl"] as const;
/** Lead-only one-key toggles; each runs the same path as its dashboard key (o, u, d). */
export const TOGGLE_SHORTCUTS = {
  flock: { key: "ctrl+alt+d", description: "Toggle delegate (flock mode)" },
  autospawn: { key: "ctrl+alt+s", description: "Toggle autospawn" },
  autoclose: { key: "ctrl+alt+c", description: "Toggle autoclose" },
  review: { key: "ctrl+alt+r", description: "Cycle the review gate: off → ask → auto → always" },
} as const;
export type FlockToggle = keyof typeof TOGGLE_SHORTCUTS;

export type FlockChild = { name: string; label: string };
export type FlockProfile = { name: string; description?: string };
export type FlockState = {
  /** Set inside a child pane: only child items are offered. */
  inChild?: { persistent: boolean; toolsShown: boolean };
  children: FlockChild[];
  goal?: Pick<Goal, "status" | "criteria" | "leadMay" | "accepted" | "ticket">;
  flockOn: boolean;
  autoSpawn: boolean;
  autoClose?: boolean;
  /** Review gate mode in effect (off while flock mode is off). */
  reviewMode?: ReviewMode;
  /** Reviews per fix loop (Infinity: unlimited). */
  reviewRounds?: ReviewRounds;
  /** RQ-1: the round-1 review summary line beside the rounds setting. */
  reviewStats?: string;
  /** Automatic recaps and their idle delay (the settings panel). */
  recap?: { on: boolean; delaySeconds: number };
  /** DX-4: flock messages in the lead's transcript as one line (compact) or as boxes (full). */
  transcript?: TranscriptMode;
  /** QO-1: emoji and jokes in the UI. */
  emoji?: boolean;
  /** TG-3b: this session's Telegram switch; absent without Telegram. */
  telegram?: TelegramSwitch;
};
/** What the user can send a child from the dashboard; the same kinds as subagent_message. */
export type UserMessageKind = "order" | "info" | "answer" | "cancel";
export type FlockHost = {
  state(ctx: ExtensionContext): FlockState;
  /** Live dashboard data; called on every dashboard render. */
  dashboard(ctx: ExtensionContext): DashboardView;
  /** Send through the subagent_message path and leave the lead a note. */
  /** `meta` (MA-2): an order made of diff comments in the Mini App. */
  /** The delivery error's text when it wasn't delivered (rv-46), else undefined. */
  message(ctx: ExtensionContext, name: string, kind: UserMessageKind, text: string, re?: string, meta?: OrderMeta): string | undefined;
  /** Reopen a closed child with `order` as its next order, through the subagent_message reopen path. */
  reopen(ctx: ExtensionContext, name: string, order: string): Promise<void>;
  profiles(): FlockProfile[];
  /** Child panes: the child's own progress view (the lead's `/flock progress` is the dashboard's Home). */
  progress?(ctx: ExtensionContext): Promise<void>;
  focus(ctx: ExtensionContext, name: string): void;
  peek(ctx: ExtensionContext, name: string): Promise<void>;
  /** The pane's close; why it failed, if it did (MA-5: the app's close says so). */
  close(ctx: ExtensionContext, name: string, onlyIfPhase?: string): string | undefined;
  /** RX-1: ask the lead for the next step of a child waiting for one; once per lead run. */
  askLead(ctx: ExtensionContext, name: string): void;
  /** What closing the child leaves behind: its flock-made worktree, branch and state, and how to clean up (UX-9). */
  leftBehind(name: string): string[];
  /** Flock-made worktrees of the repos this session's children used. */
  worktrees(ctx: ExtensionContext): FlockWorktree[];
  /** Remove one merged, clean worktree of a closed child; returns why it was kept, or undefined once removed. */
  /** Flock's checked prune (worktree.ts pruneFlockWorktree): why it was kept, or undefined once removed; `opts.steps` gets its receipt lines. */
  pruneWorktree(ctx: ExtensionContext, worktree: FlockWorktree, opts?: { auto?: boolean; steps?: string[] }): string | undefined;
  goal(ctx: ExtensionContext, command: GoalCommand, text?: string): Promise<void>;
  /** DX-9: settles once the open launch and review dialogs are closed, so the dashboard reopens after a review decision. */
  reviewDialogs(): Promise<void>;
  /** Unique default name for a new child of `profile` (the profile name, `-2`, `-3`, … when taken). */
  defaultName(ctx: ExtensionContext, profile: string): string;
  /** Why no new child can be called `name` (a live or closed child has it, ignoring case), or undefined. */
  nameTaken(ctx: ExtensionContext, name: string): string | undefined;
  /** Spawn `profile`; `name` defaults to `defaultName`. */
  spawn(ctx: ExtensionContext, profile: string, task: string, name?: string): void;
  setFlock(ctx: ExtensionContext, on: boolean): void;
  setAutoSpawn(ctx: ExtensionContext, on: boolean): void;
  /** Close finished children (last report done, nothing open) by themselves. */
  setAutoClose(ctx: ExtensionContext, on: boolean): void;
  /** Review gate mode: whether a reviewer checks a child's done work with new commits before the lead sees it. */
  setReview(ctx: ExtensionContext, mode: ReviewMode): void;
  /** Reviews per fix loop; past it a child's done report goes to the lead unreviewed. */
  setReviewRounds(ctx: ExtensionContext, rounds: ReviewRounds): void;
  /** Review the commit of the child's last report now, in any mode. */
  reviewChild(ctx: ExtensionContext, name: string): Promise<void>;
  /** DX-4: `/flock transcript [compact|full]`: flock messages and tool rows in the lead's transcript as one line or as boxes. */
  setTranscript(ctx: ExtensionContext, mode: TranscriptMode): void;
  /** QO-1: `/flock emoji [on|off]`: emoji and jokes in the panel, dashboard, chips, cards and notices, or plain text. */
  setEmoji(ctx: ExtensionContext, on: boolean): void;
  /** TG-1: `/flock telegram [status|pair|revoke]`: the Telegram bot (docs/telegram.md). */
  telegram(ctx: ExtensionContext, args: string): Promise<void>;
  /** `/flock recap [on|off|status|delay <seconds>]`: write a recap now, or set automatic recaps. */
  recap(ctx: ExtensionContext, args: string): Promise<void>;
  toggleTools?(ctx: ExtensionContext): void;
  /** Child panes: focus the lead's pane. */
  backToLead?(ctx: ExtensionContext): void;
};

type ChildVerb = "focus" | "peek" | "close";
type MenuAction = "lead" | "progress" | "tools";
export type MenuItem = { action: MenuAction; label: string };

const ACTIONS: Array<{ name: string; description: string; args?: boolean }> = [
  { name: "progress", description: "Dashboard Home: goal, what needs you, counts and the latest events" },
  { name: "recap", description: "Write a recap now; on|off|status|delay <seconds> for automatic ones", args: true },
  { name: "legend", description: "Dashboard Legend tab: what each colour and mark means" },
  { name: "feed", description: "Dashboard Feed tab: every flock event, newest at the bottom" },
  { name: "focus", description: "Jump to a child pane", args: true },
  { name: "peek", description: "Show a child pane without moving", args: true },
  { name: "close", description: "Kill a child pane (asks first)", args: true },
  { name: "worktrees", description: "Dashboard Worktrees tab: prune merged, clean ones (asks first)" },
  { name: "goal", description: "Set, check, pause or complete the goal; alone or show: the dashboard Goal tab", args: true },
  { name: "spawn", description: "Start an agent profile with a task", args: true },
];
/** `ctrl+alt+d` → `Ctrl+Alt+D`. */
export const shortcutLabel = (key: string) => key.replace(/\b\w/g, (c) => c.toUpperCase());
const shortcut = (toggle: FlockToggle) => shortcutLabel(TOGGLE_SHORTCUTS[toggle].key);
const onOff = (on: boolean | undefined) => (on ? "● on" : "○ off");
/** FS-1: short aliases of the setting actions; `rr <n>` is `review rounds <n>`. */
const ALIASES: Record<string, string> = { as: "autospawn", ac: "autoclose", rv: "review", rr: "rounds" };

/** The setting actions and their aliases, each description led by the current value. */
function settingActions(state: FlockState): typeof ACTIONS {
  const review = `currently ${state.reviewMode ?? "off"}`;
  const rounds = `currently ${roundsText(state.reviewRounds ?? 1)}`;
  return [
    { name: "on", description: `Delegate (flock mode) on: spawning tools — currently ${onOff(state.flockOn)} · ${shortcut("flock")} toggles` },
    { name: "off", description: `Delegate (flock mode) off — currently ${onOff(state.flockOn)} · ${shortcut("flock")} toggles` },
    { name: "autospawn", description: `currently ${onOff(state.autoSpawn)} · toggle, or on|off: launches skip the approval preview · ${shortcut("autospawn")}`, args: true },
    { name: "autoclose", description: `currently ${onOff(state.autoClose)} · toggle, or on|off: close finished children · ${shortcut("autoclose")}`, args: true },
    { name: "review", description: `${review} · cycle off → ask → auto → always, or a mode, rounds <n|unlimited>, <child> to review now · ${shortcut("review")}`, args: true },
    { name: "transcript", description: `currently ${state.transcript ?? "compact"} · toggle, or compact|full: flock messages in this pane as one line (the rest in /fl) or as boxes`, args: true },
    { name: "emoji", description: `currently ${onOff(state.emoji ?? true)} · toggle, or on|off: emoji and duck puns in the panel, dashboard, chips and cards, or plain text`, args: true },
    { name: "telegram", description: "Telegram: status, pair (one-time code), revoke, on|off (this session's topic)", args: true },
    { name: "settings", description: `Dashboard Settings tab: delegate, autospawn, autoclose, review, rounds, recap, transcript, emoji · ${SETTING_SHORTCUTS} toggle without it` },
    { name: "as", description: `autospawn — currently ${onOff(state.autoSpawn)} · ${shortcut("autospawn")}` },
    { name: "ac", description: `autoclose — currently ${onOff(state.autoClose)} · ${shortcut("autoclose")}` },
    { name: "rv", description: `review — ${review} · cycle, or off|ask|auto|always · ${shortcut("review")}`, args: true },
    { name: "rr", description: `rounds — ${rounds} · <n|unlimited>: reviews per fix loop`, args: true },
  ];
}
const SETTING_SHORTCUTS = "Ctrl+Alt+D/S/C/R";
const GOAL_DESCRIPTIONS: Record<GoalCommand, string> = {
  set: "Set a new objective", check: "Add an acceptance check, or accept check <n>", uncheck: "Uncheck check <n>", "lead-may": "What the lead may also do itself (comma list, or none)", notes: "Lead notes file for every work order", ticket: "Ticket key (e.g. ABC-1234) for work orders and worktree branches, or none", show: "Show the goal",
  pause: "Pause the goal", resume: "Resume a paused goal", complete: "Mark done (asks first)", clear: "Remove the goal (asks first)",
};
const VERB_TITLES: Record<ChildVerb, string> = { focus: "Focus child", peek: "Peek child", close: "Close child" };

/** `/flock` actions inside a child pane; progress only in persistent children. */
const CHILD_ACTIONS = [{ name: "lead", description: "Back to the lead's pane" }, ACTIONS[1], { name: "progress", description: "Goal, status and recap of this child" }];
const RECAP_SETTINGS = [
  { name: "on", description: "Recap after the idle delay" },
  { name: "off", description: "Recap only on /flock recap" },
  { name: "status", description: "Automatic recaps, idle delay and model" },
  { name: "delay", description: "Idle seconds before a recap (1–86400)" },
];

/** The `/flock` menu inside a child pane; Back to lead comes first, so Enter takes it. */
export function childMenuItems(inChild: NonNullable<FlockState["inChild"]>): MenuItem[] {
  return [
    { action: "lead", label: "Back to lead" },
    ...(inChild.persistent ? [{ action: "progress" as const, label: "Progress" }] : []),
    { action: "tools", label: `Tools list: ${inChild.toolsShown ? "shown → hide" : "hidden → show"}` },
  ];
}

/** Tab completions; each value is the full argument text, since pi replaces the whole argument prefix. */
export function flockCompletions(prefix: string, state: FlockState, profiles: () => FlockProfile[]): AutocompleteItem[] | null {
  const match = prefix.match(/^(\S*)(\s+)?(.*)$/s);
  const [, action = "", space, rest = ""] = match ?? [];
  const pick = (items: AutocompleteItem[], typed: string) => {
    const hits = items.filter((item) => item.label.startsWith(typed));
    return hits.length ? hits : null;
  };
  if (!space) {
    const actions = state.inChild ? CHILD_ACTIONS.slice(0, state.inChild.persistent ? 3 : 2) : [...ACTIONS, ...settingActions(state)];
    return pick(actions.map((item) => ({ value: item.args ? `${item.name} ` : item.name, label: item.name, description: item.description })), action);
  }
  const kind = state.inChild ? action : ALIASES[action] ?? action;
  if (kind === "rounds" && !rest.includes(" ")) {
    return pick(REVIEW_ROUNDS.map(({ name, description }) => ({ value: `${action} ${name}`, label: name, description })), rest);
  }
  const rounds = kind === "review" && rest.match(/^rounds\s+(\S*)$/)?.[1];
  if (typeof rounds === "string") {
    return pick(REVIEW_ROUNDS.map(({ name, description }) => ({ value: `${action} rounds ${name}`, label: name, description })), rounds);
  }
  const ticket = action === "goal" && rest.match(/^ticket\s+(\S*)$/)?.[1];
  if (typeof ticket === "string") {
    return pick([{ value: `${action} ticket none`, label: "none", description: state.goal?.ticket ? `Clear ${state.goal.ticket}` : "No ticket" }], ticket);
  }
  if (rest.includes(" ")) return null;
  const sub = (names: Array<{ name: string; description?: string }>) =>
    pick(names.map(({ name, description }) => ({ value: `${action} ${name}`, label: name, ...(description ? { description } : {}) })), rest);
  if (action === "recap") return sub(RECAP_SETTINGS);
  if (state.inChild) return null;
  if (action === "telegram") return sub([...TELEGRAM_SUBCOMMANDS]);
  if (action === "focus" || action === "peek" || action === "close") return sub(state.children.map(({ name, label }) => ({ name, description: label })));
  if (action === "goal") return sub(GOAL_COMMANDS.map((name) => ({ name, description: GOAL_DESCRIPTIONS[name] })));
  if (action === "spawn") return sub(profiles().map(({ name, description }) => ({ name, description: description ?? "Agent profile" })));
  if (kind === "autospawn") return sub([{ name: "on", description: "Launch without asking" }, { name: "off", description: "Ask before each launch" }]);
  if (kind === "autoclose") return sub([{ name: "on", description: "Close a child once it reports done" }, { name: "off", description: "Finished children stay open" }]);
  if (kind === "emoji") return sub([{ name: "on", description: "Emoji and duck puns (Quack Ops)" }, { name: "off", description: "Plain text" }]);
  if (kind === "transcript") {
    const current = state.transcript ?? "compact";
    return sub(TRANSCRIPT_MODES.map((name) => ({ name, description: `${TRANSCRIPT_MODE_TEXT[name]}${name === current ? " · current" : ""}` })));
  }
  if (kind === "review") return sub([...REVIEW_MODES.map((name) => ({ name, description: REVIEW_MODE_TEXT[name] })), { name: "rounds", description: `Reviews per fix loop, now ${roundsText(state.reviewRounds ?? 1)}` }, ...state.children.map(({ name, label }) => ({ name, description: `review now · ${label}` }))]);
  return null;
}

const REVIEW_MODE_TEXT: Record<ReviewMode, string> = {
  off: "Done reports go straight to the lead; /flock review <child> still reviews",
  ask: "Ask you before reviewing a child's done work with new commits",
  auto: "The lead decides with subagent_review whether a child's done work is reviewed",
  always: "Review a child's done work with new commits without asking",
};

const TRANSCRIPT_MODE_TEXT: Record<TranscriptMode, string> = {
  compact: "One line per flock message and tool row; the whole of it in /fl, or the expand key",
  full: "Flock messages and tool rows as boxes",
};

const REVIEW_ROUNDS = [
  { name: "1", description: "One review, then fixes go to the lead unreviewed (merge on green tests)" },
  { name: "2", description: "Review the first fix round too" },
  { name: "3", description: "Up to three reviews per fix loop" },
  { name: "unlimited", description: "Review every fix report" },
];

/** Runs `/flock [args]`: a direct action when the args name one, else the matching dialog or the dashboard. */
export async function runFlock(args: string, ctx: ExtensionContext, host: FlockHost): Promise<void> {
  const [, word = "", typedArg = ""] = args.trim().match(/^(\S*)\s*([\s\S]*)$/) ?? [];
  // TG-3b: `/fl status.` is `/fl status`: the action word drops a trailing . , or ! (arguments are left as typed).
  const typed = word.replace(/[.,!]+$/, "");
  const state = host.state(ctx);
  // Lead-only aliases: `rr <n>` is `review rounds <n>`.
  const alias = state.inChild ? undefined : ALIASES[typed];
  const action = alias === "rounds" ? "review" : alias ?? typed;
  const arg = alias === "rounds" ? `rounds ${typedArg}`.trim() : typedArg;
  if (state.inChild) {
    if (action === "lead") return host.backToLead?.(ctx);
    if (action === "progress" && state.inChild.persistent) return host.progress?.(ctx);
    if (action === "recap") return host.recap(ctx, arg);
    return childMenu(ctx, host, state.inChild);
  }
  switch (action) {
    // DX-7: these open the dashboard on their tab; progress on Home.
    case "progress": return dashboard(ctx, host, dashboardPlace({ selected: HOME }));
    case "feed": case "legend": case "worktrees": case "settings": return dashboard(ctx, host, dashboardPlace({ tab: action as DashboardTab }));
    case "recap": return host.recap(ctx, arg);
    case "telegram": return host.telegram(ctx, arg);
    case "focus": case "peek": case "close": {
      const name = state.children.some((child) => child.name === arg) ? arg : await pickChild(ctx, host, action);
      if (name) await childAction(ctx, host, action, name);
      return;
    }
    case "goal": {
      const [, command = "", text = ""] = arg.match(/^(\S*)\s*([\s\S]*)$/) ?? [];
      if (command === "show" || !GOAL_COMMANDS.includes(command as GoalCommand)) return dashboard(ctx, host, dashboardPlace({ tab: "goal" }));
      if ((command === "set" || command === "check" || command === "lead-may") && !text) return void (await goalPrompt(ctx, host, command));
      return host.goal(ctx, command as GoalCommand, text);
    }
    case "spawn": {
      // Off, the lead has no subagent tool: a spawn would only start a turn asking for it.
      if (!state.flockOn) return ctx.ui.notify("Flock mode is off: /flock on to spawn children.", "warning");
      const [, profile = "", task = ""] = arg.match(/^(\S*)\s*([\s\S]*)$/) ?? [];
      const known = host.profiles().some((item) => item.name === profile);
      if (known && task) return host.spawn(ctx, profile, task);
      return void (await spawnFlow(ctx, host, known ? profile : undefined));
    }
    case "on": return host.setFlock(ctx, true);
    // Same guard as o, the panel and Ctrl+Alt+D: off asks first while children are open or autospawn is on.
    case "off":
      if (!state.flockOn) return ctx.ui.notify("Flock mode is already off.", "info");
      return toggleFlock(ctx, host, "flock");
    case "autospawn":
      if (!arg) return host.setAutoSpawn(ctx, !state.autoSpawn);
      if (arg === "on" || arg === "off") return host.setAutoSpawn(ctx, arg === "on");
      break;
    case "autoclose":
      if (!arg) return host.setAutoClose(ctx, !state.autoClose);
      if (arg === "on" || arg === "off") return host.setAutoClose(ctx, arg === "on");
      break;
    case "transcript":
      if (!arg) return host.setTranscript(ctx, state.transcript === "full" ? "compact" : "full");
      if ((TRANSCRIPT_MODES as readonly string[]).includes(arg)) return host.setTranscript(ctx, arg as TranscriptMode);
      break;
    case "emoji":
      if (!arg) return host.setEmoji(ctx, !(state.emoji ?? true));
      if (arg === "on" || arg === "off") return host.setEmoji(ctx, arg === "on");
      break;
    case "review":
      if (!arg) return host.setReview(ctx, nextReviewMode(state.reviewMode ?? "off"));
      if ((REVIEW_MODES as readonly string[]).includes(arg)) return host.setReview(ctx, arg as ReviewMode);
      if (/^rounds\b/.test(arg)) {
        const rounds = parseReviewRounds(arg.slice(6).trim());
        if (rounds !== undefined) return host.setReviewRounds(ctx, rounds);
        return ctx.ui.notify(`Review rounds: ${roundsText(state.reviewRounds ?? 1)}. /flock review rounds <n|unlimited>: reviews per fix loop, n ≥ 1.`, arg.slice(6).trim() ? "warning" : "info");
      }
      return host.reviewChild(ctx, arg);
  }
  return dashboard(ctx, host);
}

async function childMenu(ctx: ExtensionContext, host: FlockHost, inChild: NonNullable<FlockState["inChild"]>): Promise<void> {
  const items = childMenuItems(inChild);
  const choice = await ctx.ui.select("🦆 Flock", items.map((entry) => entry.label));
  const item = items.find((entry) => entry.label === choice);
  if (item?.action === "lead") host.backToLead?.(ctx);
  else if (item?.action === "progress") await host.progress?.(ctx);
  else if (item?.action === "tools") host.toggleTools?.(ctx);
}

/**
 * The dashboard loop: each picked action runs its dialogs, then the dashboard reopens at the same place (DX-9: tab,
 * row, focus, scroll); Esc closes it and the place is gone, so the next `/flock` opens fresh.
 */
async function dashboard(ctx: ExtensionContext, host: FlockHost, place = dashboardPlace()): Promise<void> {
  const deps: DashboardDeps = {
    toggle: (toggle) => toggleNow(ctx, host, toggle),
    settings: { view: () => host.state(ctx), change: (change) => changeSetting(ctx, host, change) },
    worktrees: () => host.worktrees(ctx),
  };
  for (;;) {
    const pick = await showDashboard(ctx, () => host.dashboard(ctx), place, deps);
    if (!pick) return;
    // Focus leaves the lead, so the dashboard stays closed.
    if (pick.action === "focus") return host.focus(ctx, pick.name!);
    // The review decision dialog waits under the dashboard: closing it shows the dialog; the dashboard comes back after it.
    if (pick.action === "decide") await host.reviewDialogs();
    else await dashboardAction(ctx, host, pick, place);
  }
}

async function dashboardAction(ctx: ExtensionContext, host: FlockHost, pick: DashboardPick, place: DashboardPlace): Promise<void> {
  const { action, name = "" } = pick;
  const children = host.dashboard(ctx).children;
  const child = children.find((item) => item.name === name);
  switch (action) {
    case "peek": return host.peek(ctx, name);
    case "close": return void (await childAction(ctx, host, "close", name));
    case "askLead": return host.askLead(ctx, name);
    case "spawn": return void (await spawnFlow(ctx, host));
    case "flock": case "autospawn": case "autoclose": case "review": return toggleFlock(ctx, host, action);
    case "reviewNow": return host.reviewChild(ctx, name);
    case "prune": case "pruneAll": {
      const shown = place.worktrees ?? host.worktrees(ctx);
      // Read again on reopen: the pruned ones are gone.
      place.worktrees = undefined;
      const one = shown.filter((worktree) => worktree.path === pick.path);
      return pruneWorktrees(ctx, host, action === "prune" ? one : shown);
    }
    case "goalCheck": return void (await goalPrompt(ctx, host, "check"));
    case "goalSet": {
      // A new objective starts the checks over (goal.ts set): ask first when there are some.
      const checks = host.state(ctx).goal?.criteria.length ?? 0;
      if (checks && !(await ctx.ui.confirm("Replace the objective?", `Its ${checks} check${checks === 1 ? "" : "s"} start${checks === 1 ? "s" : ""} over.`))) return;
      return void (await goalPrompt(ctx, host, "set"));
    }
    case "goalTicket": {
      const ticket = host.state(ctx).goal?.ticket;
      const text = await ctx.ui.input(`Ticket key, or none${ticket ? ` (now ${ticket})` : ""}`, "e.g. ABC-1234");
      if (text?.trim()) await host.goal(ctx, "ticket", text.trim());
      return;
    }
    case "goalToggle": {
      const goal = host.state(ctx).goal;
      const check = pick.check ?? -1;
      if (goal?.criteria[check] !== undefined) await host.goal(ctx, goal.accepted?.[check] ? "uncheck" : "check", String(check + 1));
      return;
    }
    case "goalPause": return host.goal(ctx, host.state(ctx).goal?.status === "paused" ? "resume" : "pause");
    case "goalComplete": return host.goal(ctx, "complete");
    case "goalClear": return host.goal(ctx, "clear");
    case "message": {
      // Relays: a new order pre-filled with another child's latest contract changes, verbatim.
      const relays = child ? contractRelays(children, child) : [];
      const relayKinds = relays.map((relay) => `Relay contract from ${relay.from}${relay.re ? ` (${humanIds(relay.re)})` : ""} — new order with its contract changes verbatim`);
      if (child?.closed) {
        const kinds = [`New order — reopens ${name} in a new pane`, ...relayKinds];
        const index = relays.length ? kinds.indexOf((await ctx.ui.select(`Message ${name}`, kinds)) ?? "") : 0;
        if (index < 0) return;
        const text = await ctx.ui.editor(`Order for ${name} (reopens its session in a new pane)`, index ? relayOrder(relays[index - 1]) : "");
        if (text?.trim()) await host.reopen(ctx, name, text.trim());
        return;
      }
      // An open question comes first, so a reply is not sent as a new order by mistake. Pane dialogs are answered there.
      const questions = answerable(child?.questions ?? []);
      const answers = questions.map((q) => `Answer ${humanIds(q.id)}${q.question ? `: "${shorten(q.question, 60)}"` : ""} — reply to its question; it continues the current order`);
      const kinds = [...answers, `New order — new work for ${name}, one report`, ...relayKinds, "Info — context only, no turn, no report"];
      const index = kinds.indexOf((await ctx.ui.select(`Message ${name}`, kinds)) ?? "");
      if (index < 0) return;
      if (index < answers.length) return answerQuestion(ctx, host, name, questions[index]);
      const relay = relays[index - answers.length - 1];
      const order = index <= answers.length + relays.length;
      const text = await ctx.ui.editor(order ? `Order for ${name}` : `Info for ${name}`, relay ? relayOrder(relay) : "");
      if (text?.trim()) host.message(ctx, name, order ? "order" : "info", text.trim());
      return;
    }
    case "answer": {
      const questions = answerable(child?.questions ?? []);
      // The oldest open question comes first, so Enter answers it.
      const labels = questions.map((q) => `${humanIds(q.id)}${q.audience === "user" ? " → YOU" : ""}${q.question ? ` · ${shorten(q.question, 80)}` : ""}`);
      const index = questions.length === 1 ? 0 : labels.indexOf((await ctx.ui.select(`Answer ${name}`, labels)) ?? "");
      if (questions[index]) await answerQuestion(ctx, host, name, questions[index]);
      return;
    }
    case "cancel": {
      // Several open orders: pick one; the running one is listed first, so Enter takes it.
      const orders = cancelTargets(child);
      const labels = orders.map((id) => orderLine(child!, id));
      const order = orders[orders.length === 1 ? 0 : labels.indexOf((await ctx.ui.select(`Cancel which order of ${name}?`, labels)) ?? "")];
      if (!order) return;
      const text = child?.orderTexts?.[order];
      if (await ctx.ui.confirm(`Cancel ${humanIds(order)} for ${name}?${text ? ` — ${text}` : ""}`, "The child stops the order and reports it as cancelled.")) host.message(ctx, name, "cancel", "", order);
      return;
    }
  }
}

/** Dashboard o/u/d/v and their shortcuts: flip one switch (cycle the review gate); delegate off asks first like `o`. */
export async function toggleFlock(ctx: ExtensionContext, host: FlockHost, toggle: FlockToggle): Promise<void> {
  if (toggleNow(ctx, host, toggle)) return;
  if (await confirmFlockOff(ctx, host.state(ctx))) host.setFlock(ctx, false);
}

/** Flip one switch now; false (nothing done) for delegate off that must ask first, which an open overlay would hide. */
function toggleNow(ctx: ExtensionContext, host: FlockHost, toggle: FlockToggle): boolean {
  const state = host.state(ctx);
  if (toggle === "autospawn") host.setAutoSpawn(ctx, !state.autoSpawn);
  else if (toggle === "autoclose") host.setAutoClose(ctx, !state.autoClose);
  else if (toggle === "review") host.setReview(ctx, nextReviewMode(state.reviewMode ?? "off"));
  else if (state.flockOn && offAsks(state)) return false;
  else host.setFlock(ctx, !state.flockOn);
  return true;
}

/** Delegate off asks first while children are open or autospawn is on. */
const offAsks = ({ children, autoSpawn }: FlockState) => children.length > 0 || autoSpawn;

/** One Settings tab change, in place; false for delegate off that must ask first (toggleFlock asks, after the dashboard closes). */
function changeSetting(ctx: ExtensionContext, host: FlockHost, { row, step }: SettingsChange): boolean {
  const state = host.state(ctx);
  if (row === "delegate") return toggleNow(ctx, host, "flock");
  if (row === "autospawn" || row === "autoclose") return toggleNow(ctx, host, row);
  if (row === "review") host.setReview(ctx, stepReviewMode(state.reviewMode ?? "off", step));
  else if (row === "rounds") host.setReviewRounds(ctx, stepRounds(state.reviewRounds ?? 1, step));
  else if (row === "transcript") host.setTranscript(ctx, state.transcript === "full" ? "compact" : "full");
  else if (row === "emoji") host.setEmoji(ctx, !(state.emoji ?? true));
  // TG-3b: the same path as /fl telegram on|off (unpaired, `on` says to pair first); its result comes as a notice.
  else if (row === "telegram") void host.telegram(ctx, state.telegram === "off" ? "on" : "off");
  else void host.recap(ctx, state.recap?.on ? "off" : "on");
  return true;
}

/** `o` turning flock off: asks first when children are open or autospawn is on, and says what keeps running. */
async function confirmFlockOff(ctx: ExtensionContext, state: FlockState): Promise<boolean> {
  if (!offAsks(state)) return true;
  const { children, autoSpawn } = state;
  const open = children.length === 1 ? "1 child stays open in its pane, keeps working and can still report." : `${children.length} children stay open in their panes, keep working and can still report.`;
  return ctx.ui.confirm("Turn flock mode off?", [
    ...(children.length ? [open] : []),
    ...(autoSpawn ? ["Autospawn turns off."] : []),
    "The lead loses its spawning and messaging tools until flock is back on (o or /flock on); the goal stays saved.",
  ].join("\n"));
}

export type ContractRelay = { from: string; re?: string; text: string };

/** Latest contract changes of the live children in other repos than `target` that cross repos (RL-1): what `m` can relay to it. */
export function contractRelays(children: DashboardView["children"], target: { name: string; cwd?: string }): ContractRelay[] {
  return children.flatMap((child) => {
    const text = child.report?.text ? parseReportFields(child.report.text).contractChanges : undefined;
    return text && !isInternalContract(text) && contractConsumers(child, [target]).length ? [{ from: child.name, re: child.report!.re, text }] : [];
  });
}

/** The relay order's starting text; the user completes it before it is sent. */
export const relayOrder = ({ from, re, text }: ContractRelay) =>
  `Goal: adopt the contract change reported by ${from}.\n\nContract (verbatim from ${from}'s report${re ? ` on ${humanIds(re)}` : ""}):\n${text}\n`;

/** Question text on one line, cut to `max` characters. */
const shorten = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** The answer editor names the question, so the user sees what they are answering. */
async function answerQuestion(ctx: ExtensionContext, host: FlockHost, name: string, question: DashboardQuestion): Promise<void> {
  const title = `Answer ${humanIds(question.id)} from ${name}${question.question ? `: "${shorten(question.question, 120)}"` : ""}`;
  const text = await ctx.ui.editor(title, "");
  if (text?.trim()) host.message(ctx, name, "answer", text.trim(), question.id);
}

async function pickChild(ctx: ExtensionContext, host: FlockHost, verb: ChildVerb): Promise<string | undefined> {
  const children = host.state(ctx).children;
  if (!children.length) {
    ctx.ui.notify("No open children.", "info");
    return;
  }
  const choice = await ctx.ui.select(VERB_TITLES[verb], children.map((child) => child.label));
  return children.find((child) => child.label === choice)?.name;
}

async function childAction(ctx: ExtensionContext, host: FlockHost, verb: ChildVerb, name: string): Promise<boolean> {
  if (verb === "focus") host.focus(ctx, name);
  else if (verb === "peek") await host.peek(ctx, name);
  else if (await ctx.ui.confirm(`Close ${name}?`, ["Kills the pane; the close is reported like any other.", ...host.leftBehind(name)].join("\n"))) host.close(ctx, name);
  else return false;
  return true;
}

async function goalPrompt(ctx: ExtensionContext, host: FlockHost, command: "set" | "check" | "lead-may"): Promise<boolean> {
  const text = command === "set"
    ? await ctx.ui.editor("Goal objective (max 2000 chars)", "")
    : command === "check"
      ? await ctx.ui.input("Acceptance check (max 500 chars)", "e.g. provider and consumer tests pass")
      : await ctx.ui.input("Lead may also (comma list, or none)", host.state(ctx).goal?.leadMay?.join(", ") || "e.g. push, deploy-repo");
  if (!text?.trim()) return false;
  await host.goal(ctx, command, text.trim());
  return true;
}

/** The new child's name: empty takes the unique default; a name a live or closed child has is refused and asked again. */
async function askName(ctx: ExtensionContext, host: FlockHost, profile: string): Promise<string | undefined> {
  const suggested = host.defaultName(ctx, profile);
  for (;;) {
    const typed = await ctx.ui.input(`Name for the ${profile} child (lowercase; empty: ${suggested})`, suggested);
    if (typed === undefined) return undefined;
    const name = typed.trim() || suggested;
    const taken = host.nameTaken(ctx, name);
    if (!taken) return name;
    ctx.ui.notify(taken, "warning");
  }
}

async function spawnFlow(ctx: ExtensionContext, host: FlockHost, preset?: string): Promise<boolean> {
  for (let profile = preset; ;) {
    if (!profile) {
      const profiles = host.profiles();
      const labels = profiles.map((item) => (item.description ? `${item.name} — ${item.description}` : item.name));
      const index = labels.indexOf((await ctx.ui.select("Spawn agent", labels)) ?? "");
      if (index < 0) return false;
      profile = profiles[index].name;
    }
    const name = await askName(ctx, host, profile);
    const task = name === undefined ? undefined : await ctx.ui.editor(`Task for ${profile} (empty: wait for instructions)`, "");
    if (task !== undefined) {
      host.spawn(ctx, profile, task.trim(), name);
      return true;
    }
    profile = undefined;
  }
}

/** `Pruned 3 worktrees and their branches.`; QO-1: `🧹 Swept 3 empty nests: pruned 3 worktrees and their branches.` */
const sweptNote = (pruned: number) => {
  const text = pruned === 1 ? "pruned 1 worktree and its branch." : `pruned ${pruned} worktrees and their branches.`;
  return flair(`${QUACK.swept} Swept ${pruned} empty nest${pruned === 1 ? "" : "s"}: ${text}`, `P${text.slice(1)}`);
};

/** One worktree line: what a prune does with it, then path, branch and state. */
export function worktreeLine(worktree: FlockWorktree): string {
  return `${canPrune(worktree) ? "✓ prune" : "• keep "}  ${displayPath(worktree.path)} · ${worktree.branch} · ${worktreeState(worktree)} · ${worktree.live ? "child running" : "no child running"}`;
}

/**
 * Item 19, DX-7: prune the merged, clean worktrees of closed children among `worktrees` (Enter on one in the Worktrees
 * tab, or `p` for all) after one confirmation that lists them.
 */
async function pruneWorktrees(ctx: ExtensionContext, host: FlockHost, worktrees: FlockWorktree[]): Promise<void> {
  const prunable = worktrees.filter(canPrune);
  if (!prunable.length) return;
  const title = `Prune ${prunable.length} merged, clean worktree${prunable.length === 1 ? "" : "s"}?`;
  const how = "Prune removes each one's node_modules link, then runs git worktree remove and git branch -d (a squash or MR merge: git update-ref -d at the tip it was confirmed for). Unmerged, dirty and running ones are kept.";
  if (!(await ctx.ui.confirm(title, [...worktrees.map(worktreeLine), "", how].join("\n")))) return;
  // rv-71: a checkout removed whose ref or config stayed is said, never dropped.
  const partial: string[] = [];
  const kept = prunable.flatMap((worktree) => {
    const steps: string[] = [];
    const reason = host.pruneWorktree(ctx, worktree, { steps });
    const left = steps.filter((step) => /^(ref kept|config kept|config cleanup failed)/.test(step));
    if (!reason && left.length) partial.push(`${worktree.branch}: ${left.join(", ")}`);
    return reason ? [`${worktree.branch}: ${reason}`] : [];
  });
  const pruned = prunable.length - kept.length;
  const head = kept.length ? [`Pruned ${pruned} of ${prunable.length} worktrees. Kept:`, ...kept] : partial.length ? [`Pruned ${pruned} worktree${pruned === 1 ? "" : "s"}.`] : [sweptNote(pruned)];
  const lines = [...head, ...(partial.length ? ["Removed, but left behind:", ...partial] : [])];
  ctx.ui.notify(lines.join("\n"), kept.length || partial.length ? "warning" : "info");
}
