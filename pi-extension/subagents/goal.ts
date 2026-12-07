import { PROGRESS_CHANGED } from "./progress.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkContextFiles } from "./checkout.ts";

export const goalBadges = {
  active: { label: "◉ IN PROGRESS", color: "accent" },
  paused: { label: "Ⅱ PAUSED", color: "warning" },
  complete: { label: "✓ DONE", color: "success" },
} as const;

const ENTRY = "pi-orchestrator-goal";
/** `leadMay`: what the user also allows the lead beyond its role (`/flock goal lead-may`). `notes`: the lead's notes file, listed under "Read these first:" in every new work order. */
export type Goal = { objective: string; criteria: string[]; status: "active" | "paused" | "complete"; leadMay?: string[]; notes?: string };

export function readGoal(ctx: ExtensionContext): Goal | undefined {
  const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === ENTRY);
  return entry?.type === "custom" ? (entry.data as Goal | null | undefined) ?? undefined : undefined;
}

export type GoalCommand = "set" | "check" | "lead-may" | "notes" | "show" | "pause" | "resume" | "complete" | "clear";
export const GOAL_COMMANDS: readonly GoalCommand[] = ["set", "check", "lead-may", "notes", "show", "pause", "resume", "complete", "clear"];

/** `Lead may also: a, b` for the goal show and dashboard, or undefined. */
export const leadMayLine = (goal?: Pick<Goal, "leadMay">) => (goal?.leadMay?.length ? `Lead may also: ${goal.leadMay.join(", ")}` : undefined);

/** The active goal's notes file, as a `Read these first:` entry for work orders. */
export function goalNotes(ctx: ExtensionContext): string[] {
  const goal = readGoal(ctx);
  return goal?.status === "active" && goal.notes ? [goal.notes] : [];
}

const refresh = (pi: ExtensionAPI, ctx: ExtensionContext) => {
  if (ctx.hasUI) pi.events?.emit(PROGRESS_CHANGED, {});
};

/** One goal action; `text` is the objective for `set`, the acceptance check for `check`, a comma list (or `none`) for `lead-may` and a file path for `notes`. */
export async function runGoal(pi: ExtensionAPI, ctx: ExtensionContext, command: GoalCommand, text = ""): Promise<void> {
  const current = readGoal(ctx);
  if (command === "show") {
    const leadMay = leadMayLine(current);
    ctx.ui.notify(current ? `Goal (${current.status}): ${current.objective}${current.criteria.map((criterion) => `\n• ${criterion}`).join("")}${leadMay ? `\n${leadMay}` : ""}${current.notes ? `\nNotes: ${current.notes}` : ""}` : "No goal. Use /flock goal set <objective>.", "info");
    return;
  }
  let next: Goal | undefined;
  if (command === "set") {
    if (!text || text.length > 2000) return ctx.ui.notify("Goal objective must be 1–2000 characters.", "warning");
    // A new objective keeps the goal's other settings (lead-may, notes); only clear drops them.
    next = { ...current, objective: text, criteria: [], status: "active" };
  } else if (!current) {
    return ctx.ui.notify("No goal. Use /flock goal set <objective>.", "warning");
  } else if (command === "check") {
    if (!text || text.length > 500) return ctx.ui.notify("Acceptance check must be 1–500 characters.", "warning");
    if (current.criteria.length >= 12) return ctx.ui.notify("A goal holds at most 12 acceptance checks.", "warning");
    next = { ...current, criteria: [...current.criteria, text] };
  } else if (command === "lead-may") {
    const items = text.trim() === "none" ? [] : text.split(",").map((item) => item.trim()).filter(Boolean);
    if (!text.trim() || items.length > 12 || items.some((item) => item.length > 100)) return ctx.ui.notify("Lead may: up to 12 comma-separated items of 1–100 characters, or none.", "warning");
    next = { ...current, leadMay: items };
  } else if (command === "notes") {
    const { files: [notes], error } = checkContextFiles([text]);
    if (!text || error) return ctx.ui.notify("Usage: /flock goal notes <absolute or ~/ path of a readable file>.", "warning");
    next = { ...current, notes };
  } else {
    if (command === "clear" && !(await ctx.ui.confirm("Clear goal?", current.objective))) return;
    if (command === "complete" && !(await ctx.ui.confirm("Complete goal?", "Confirm the acceptance criteria and required reviews are done."))) return;
    if (command !== "clear") next = { ...current, status: command === "pause" ? "paused" : command === "complete" ? "complete" : "active" };
  }
  pi.appendEntry(ENTRY, next ?? null);
  refresh(pi, ctx);
  const note = command === "lead-may" ? (leadMayLine(next) ?? "Lead may: nothing beyond the lead role.") : next ? `Goal ${next.status}: ${next.objective}` : "Goal cleared.";
  ctx.ui.notify(note, "info");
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
