import type { AutocompleteItem } from "@mariozechner/pi-tui";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { GOAL_COMMANDS, type Goal, type GoalCommand } from "./goal.ts";

/** The single `/flock` command: a state-driven menu, a direct form and Tab completions. */

export const FLOCK_SHORTCUT = "ctrl+alt+f";

export type FlockChild = { name: string; label: string };
export type FlockProfile = { name: string; description?: string };
export type FlockState = {
  /** Set inside a child pane: only child items are offered. */
  inChild?: { repo: boolean; toolsShown: boolean };
  children: FlockChild[];
  goal?: Pick<Goal, "status" | "criteria">;
  flockOn: boolean;
  autoApprove: boolean;
};
export type FlockHost = {
  state(ctx: ExtensionContext): FlockState;
  profiles(): FlockProfile[];
  progress(ctx: ExtensionContext): Promise<void>;
  legend(ctx: ExtensionContext): Promise<void>;
  focus(ctx: ExtensionContext, name: string): void;
  peek(ctx: ExtensionContext, name: string): Promise<void>;
  close(ctx: ExtensionContext, name: string): void;
  goal(ctx: ExtensionContext, command: GoalCommand, text?: string): Promise<void>;
  spawn(ctx: ExtensionContext, profile: string, task: string): void;
  setFlock(ctx: ExtensionContext, on: boolean): void;
  setAuto(ctx: ExtensionContext, on: boolean): void;
  toggleTools?(ctx: ExtensionContext): void;
};

type ChildVerb = "focus" | "peek" | "close";
type MenuAction = "progress" | "legend" | ChildVerb | "goal" | "spawn" | "flock" | "auto" | "tools";
export type MenuItem = { action: MenuAction; label: string };
type GoalItem = { command: GoalCommand; label: string };

const ACTIONS: Array<{ name: string; description: string; args?: boolean }> = [
  { name: "progress", description: "Goal, children and recap" },
  { name: "legend", description: "What each colour and mark means" },
  { name: "focus", description: "Jump to a child pane", args: true },
  { name: "peek", description: "Show a child pane without moving", args: true },
  { name: "close", description: "Kill a child pane (asks first)", args: true },
  { name: "goal", description: "Set, check, pause or complete the goal", args: true },
  { name: "spawn", description: "Start an agent profile with a task", args: true },
  { name: "on", description: "Flock mode on (spawning tools)" },
  { name: "off", description: "Flock mode off" },
  { name: "auto", description: "Auto-approve launches on|off", args: true },
];
const GOAL_DESCRIPTIONS: Record<GoalCommand, string> = {
  set: "Set a new objective", check: "Add an acceptance check", show: "Show the goal",
  pause: "Pause the goal", resume: "Resume a paused goal", complete: "Mark done (asks first)", clear: "Remove the goal (asks first)",
};
const VERB_TITLES: Record<ChildVerb, string> = { focus: "Focus child", peek: "Peek child", close: "Close child" };
const onOff = (on: boolean) => (on ? "on → turn off" : "off → turn on");

export function flockMenuItems(state: FlockState): MenuItem[] {
  if (state.inChild) {
    return [
      ...(state.inChild.repo ? [{ action: "progress" as const, label: "Progress" }] : []),
      { action: "tools", label: `Tools list: ${state.inChild.toolsShown ? "shown → hide" : "hidden → show"}` },
    ];
  }
  const n = state.children.length;
  const goal = state.goal ? (state.goal.status === "complete" ? "done" : state.goal.status) : "none";
  return [
    { action: "progress", label: "Progress" },
    { action: "legend", label: "Legend" },
    ...(n ? (["focus", "peek", "close"] as const).map((action) => ({ action, label: `${VERB_TITLES[action]} (${n}) ▸` })) : []),
    { action: "goal", label: `Goal: ${goal} ▸` },
    ...(state.flockOn ? [{ action: "spawn" as const, label: "Spawn agent ▸" }] : []),
    { action: "flock", label: `Flock mode: ${onOff(state.flockOn)}` },
    ...(state.flockOn ? [{ action: "auto" as const, label: `Auto-approve: ${onOff(state.autoApprove)}` }] : []),
  ];
}

export function goalMenuItems(goal: FlockState["goal"]): GoalItem[] {
  if (!goal) return [{ command: "set", label: "Set goal…" }];
  if (goal.status === "active") {
    return [
      { command: "check", label: `Add acceptance check… (${goal.criteria.length}/12)` },
      { command: "show", label: "Show" },
      { command: "pause", label: "Pause" },
      { command: "complete", label: "Complete…" },
      { command: "clear", label: "Clear…" },
    ];
  }
  if (goal.status === "paused") return [{ command: "resume", label: "Resume…" }, { command: "show", label: "Show" }, { command: "clear", label: "Clear…" }];
  return [{ command: "set", label: "Set new goal…" }, { command: "show", label: "Show" }, { command: "clear", label: "Clear…" }];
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
    const actions = state.inChild ? (state.inChild.repo ? ACTIONS.slice(0, 1) : []) : ACTIONS;
    return pick(actions.map((item) => ({ value: item.args ? `${item.name} ` : item.name, label: item.name, description: item.description })), action);
  }
  if (state.inChild || rest.includes(" ")) return null;
  const sub = (names: Array<{ name: string; description?: string }>) =>
    pick(names.map(({ name, description }) => ({ value: `${action} ${name}`, label: name, ...(description ? { description } : {}) })), rest);
  if (action === "focus" || action === "peek" || action === "close") return sub(state.children.map(({ name, label }) => ({ name, description: label })));
  if (action === "goal") return sub(GOAL_COMMANDS.map((name) => ({ name, description: GOAL_DESCRIPTIONS[name] })));
  if (action === "spawn") return sub(profiles().map(({ name, description }) => ({ name, description: description ?? "Agent profile" })));
  if (action === "auto") return sub([{ name: "on", description: "Launch without asking" }, { name: "off", description: "Ask before each launch" }]);
  return null;
}

/** Runs `/flock [args]`: a direct action when the args name one, else the matching menu step. */
export async function runFlock(args: string, ctx: ExtensionContext, host: FlockHost): Promise<void> {
  const [, action = "", arg = ""] = args.trim().match(/^(\S*)\s*([\s\S]*)$/) ?? [];
  const state = host.state(ctx);
  if (state.inChild) {
    if (action === "progress" && state.inChild.repo) return host.progress(ctx);
    return mainMenu(ctx, host);
  }
  switch (action) {
    case "progress": return host.progress(ctx);
    case "legend": return host.legend(ctx);
    case "focus": case "peek": case "close": {
      const name = state.children.some((child) => child.name === arg) ? arg : await pickChild(ctx, host, action);
      if (name) await childAction(ctx, host, action, name);
      return;
    }
    case "goal": {
      const [, command = "", text = ""] = arg.match(/^(\S*)\s*([\s\S]*)$/) ?? [];
      if (!GOAL_COMMANDS.includes(command as GoalCommand)) return void (await goalMenu(ctx, host));
      if ((command === "set" || command === "check") && !text) return void (await goalPrompt(ctx, host, command));
      return host.goal(ctx, command as GoalCommand, text);
    }
    case "spawn": {
      const [, profile = "", task = ""] = arg.match(/^(\S*)\s*([\s\S]*)$/) ?? [];
      const known = host.profiles().some((item) => item.name === profile);
      if (known && task) return host.spawn(ctx, profile, task);
      return void (await spawnFlow(ctx, host, known ? profile : undefined));
    }
    case "on": case "off": return host.setFlock(ctx, action === "on");
    case "auto":
      if (arg === "on" || arg === "off") return host.setAuto(ctx, arg === "on");
      return void (await runItem(ctx, host, "auto"));
  }
  return mainMenu(ctx, host);
}

async function mainMenu(ctx: ExtensionContext, host: FlockHost): Promise<void> {
  for (;;) {
    const items = flockMenuItems(host.state(ctx));
    const choice = await ctx.ui.select("🦆 Flock", items.map((item) => item.label));
    const item = items.find((entry) => entry.label === choice);
    if (!item) return;
    if (await runItem(ctx, host, item.action)) return;
  }
}

/** Runs one menu item; false means the user backed out and the main menu shows again. */
async function runItem(ctx: ExtensionContext, host: FlockHost, action: MenuAction): Promise<boolean> {
  const state = host.state(ctx);
  switch (action) {
    case "progress": await host.progress(ctx); return true;
    case "legend": await host.legend(ctx); return true;
    case "tools": host.toggleTools?.(ctx); return true;
    case "flock": host.setFlock(ctx, !state.flockOn); return true;
    case "auto": {
      const label = `Auto-approve: ${onOff(state.autoApprove)}`;
      if ((await ctx.ui.select("Auto-approve", [label])) !== label) return false;
      host.setAuto(ctx, !state.autoApprove);
      return true;
    }
    case "goal": return goalMenu(ctx, host);
    case "spawn": return spawnFlow(ctx, host);
    default: {
      const name = await pickChild(ctx, host, action);
      return name ? childAction(ctx, host, action, name) : false;
    }
  }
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
  else if (await ctx.ui.confirm(`Close ${name}?`, "Kills the pane; the close is reported like any other.")) host.close(ctx, name);
  else return false;
  return true;
}

async function goalMenu(ctx: ExtensionContext, host: FlockHost): Promise<boolean> {
  for (;;) {
    const items = goalMenuItems(host.state(ctx).goal);
    const choice = await ctx.ui.select("Goal", items.map((item) => item.label));
    const item = items.find((entry) => entry.label === choice);
    if (!item) return false;
    if (item.command !== "set" && item.command !== "check") {
      await host.goal(ctx, item.command);
      return true;
    }
    if (await goalPrompt(ctx, host, item.command)) return true;
  }
}

async function goalPrompt(ctx: ExtensionContext, host: FlockHost, command: "set" | "check"): Promise<boolean> {
  const text = command === "set"
    ? await ctx.ui.editor("Goal objective (max 2000 chars)", "")
    : await ctx.ui.input("Acceptance check (max 500 chars)", "e.g. provider and consumer tests pass");
  if (!text?.trim()) return false;
  await host.goal(ctx, command, text.trim());
  return true;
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
    const task = await ctx.ui.editor(`Task for ${profile} (empty: wait for instructions)`, "");
    if (task !== undefined) {
      host.spawn(ctx, profile, task.trim());
      return true;
    }
    profile = undefined;
  }
}
