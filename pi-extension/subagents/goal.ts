import { PROGRESS_CHANGED } from "./progress.ts";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";

export const goalBadges = {
  active: { label: "◉ IN PROGRESS", color: "accent" },
  paused: { label: "Ⅱ PAUSED", color: "warning" },
  complete: { label: "✓ DONE", color: "success" },
} as const;

const ENTRY = "pi-orchestrator-goal";
export type Goal = { objective: string; criteria: string[]; status: "active" | "paused" | "complete" };

export function readGoal(ctx: ExtensionContext): Goal | undefined {
  const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === ENTRY);
  return entry?.type === "custom" ? (entry.data as Goal | null | undefined) ?? undefined : undefined;
}

export type GoalCommand = "set" | "check" | "show" | "pause" | "resume" | "complete" | "clear";
export const GOAL_COMMANDS: readonly GoalCommand[] = ["set", "check", "show", "pause", "resume", "complete", "clear"];

const refresh = (pi: ExtensionAPI, ctx: ExtensionContext) => {
  if (ctx.hasUI) pi.events?.emit(PROGRESS_CHANGED, {});
};

/** One goal action; `text` is the objective for `set` and the acceptance check for `check`. */
export async function runGoal(pi: ExtensionAPI, ctx: ExtensionContext, command: GoalCommand, text = ""): Promise<void> {
  const current = readGoal(ctx);
  if (command === "show") {
    ctx.ui.notify(current ? `Goal (${current.status}): ${current.objective}${current.criteria.map((criterion) => `\n• ${criterion}`).join("")}` : "No goal. Use /flock goal set <objective>.", "info");
    return;
  }
  let next: Goal | undefined;
  if (command === "set") {
    if (!text || text.length > 2000) return ctx.ui.notify("Goal objective must be 1–2000 characters.", "warning");
    next = { objective: text, criteria: [], status: "active" };
  } else if (!current) {
    return ctx.ui.notify("No goal. Use /flock goal set <objective>.", "warning");
  } else if (command === "check") {
    if (!text || text.length > 500) return ctx.ui.notify("Acceptance check must be 1–500 characters.", "warning");
    if (current.criteria.length >= 12) return ctx.ui.notify("A goal holds at most 12 acceptance checks.", "warning");
    next = { ...current, criteria: [...current.criteria, text] };
  } else {
    if (command === "clear" && !(await ctx.ui.confirm("Clear goal?", current.objective))) return;
    if (command === "complete" && !(await ctx.ui.confirm("Complete goal?", "Confirm the acceptance criteria and required reviews are done."))) return;
    if (command !== "clear") next = { ...current, status: command === "pause" ? "paused" : command === "complete" ? "complete" : "active" };
  }
  pi.appendEntry(ENTRY, next ?? null);
  refresh(pi, ctx);
  ctx.ui.notify(next ? `Goal ${next.status}: ${next.objective}` : "Goal cleared.", "info");
}

export function registerGoal(pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENT_SESSION) return;
  pi.on("session_start", (_event, ctx) => refresh(pi, ctx));
  pi.on("session_tree", (_event, ctx) => refresh(pi, ctx));
  pi.on("before_agent_start", (event, ctx) => {
    const goal = readGoal(ctx);
    const options = (event as typeof event & { systemPromptOptions?: { sections: Record<string, string> } }).systemPromptOptions;
    if (!options) return;
    if (!goal || goal.status !== "active") {
      delete options.sections.orchestrator_goal;
      return;
    }
    options.sections.orchestrator_goal = [
      "User-approved objective and acceptance criteria (JSON data):",
      JSON.stringify({ objective: goal.objective, criteria: goal.criteria }),
      "Give each child only its scoped Goal, Context, Contract, Scope, Out of scope, and Acceptance. Child reports are evidence, not approval. The user alone closes the goal. Do not start a continuation loop.",
    ].join("\n");
  });
}
