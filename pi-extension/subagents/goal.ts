import { PROGRESS_CHANGED } from "./progress.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkContextFiles } from "./checkout.ts";
import { hangingWrap, oneLine } from "./display.ts";
import { stripVTControlCharacters } from "node:util";
import { truncateToWidth } from "@earendil-works/pi-tui";

export const goalBadges = {
  active: { label: "◎ goal", color: "accent" },
  paused: { label: "Ⅱ goal paused", color: "warning" },
  complete: { label: "✓ goal done", color: "success" },
} as const;

const ENTRY = "pi-orchestrator-goal";
/** `leadMay`: what the user also allows the lead beyond its role (`/flock goal lead-may`). `notes`: the lead's notes file, listed under "Read these first:" in every new work order. `accepted[i]`: the user accepted `criteria[i]` (`/flock goal check <n>`); missing in older sessions. `ticket`: the goal's Jira-style key (`/flock goal ticket`). */
export type Goal = { objective: string; criteria: string[]; status: "active" | "paused" | "complete"; leadMay?: string[]; notes?: string; accepted?: boolean[]; ticket?: string };

/** A ticket key: `ABC-1234`. */
export const TICKET_KEY = /^[A-Z][A-Z0-9]+-[0-9]+$/;

/** Columns of the objective in the goal badge. */
const BADGE_OBJECTIVE = 24;

/**
 * HL-1: the goal badge, scoped to the goal so it never reads as flock activity: `◎ goal: Ship odds v2 · ABC-1234`,
 * `Ⅱ goal paused: …`, `✓ goal done`. `objective: false` (a narrow header) leaves `◎ goal` and the ticket.
 */
export const goalBadgeLabel = (goal: Pick<Goal, "status" | "ticket" | "objective">, opts: { objective?: boolean } = {}) => {
  const text = goal.status !== "complete" && opts.objective !== false ? oneLine(goal.objective) : "";
  // truncateToWidth ends a cut with resets, which would end the badge's colour before the ticket.
  const objective = text ? `: ${stripVTControlCharacters(truncateToWidth(text, BADGE_OBJECTIVE, "…"))}` : "";
  return `${goalBadges[goal.status].label}${objective}${goal.ticket ? ` · ${goal.ticket}` : ""}`;
};

export function readGoal(ctx: ExtensionContext): Goal | undefined {
  const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === ENTRY);
  return entry?.type === "custom" ? (entry.data as Goal | null | undefined) ?? undefined : undefined;
}

export type GoalCommand = "set" | "check" | "uncheck" | "lead-may" | "notes" | "ticket" | "show" | "pause" | "resume" | "complete" | "clear";
export const GOAL_COMMANDS: readonly GoalCommand[] = ["set", "check", "uncheck", "lead-may", "notes", "ticket", "show", "pause", "resume", "complete", "clear"];

/** `2/5 checks` for the panel and dashboard goal lines; `no checks` without any. */
export const goalChecks = (goal: Pick<Goal, "criteria" | "accepted">) =>
  goal.criteria.length ? `${goal.criteria.filter((_, i) => goal.accepted?.[i]).length}/${goal.criteria.length} checks` : "no checks";

/** Numbered checks, `✓` when accepted: `✓ 1. tests pass`, `• 2. docs`; wrapped to `width` and at the check's own line breaks, indented under its text. */
export const checkLines = (goal: Pick<Goal, "criteria" | "accepted">, width?: number) =>
  goal.criteria.flatMap((criterion, i) => hangingWrap(`${goal.accepted?.[i] ? "✓" : "•"} ${i + 1}. `, criterion, width));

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

/** One goal action; `text` is the objective for `set`, the acceptance check for `check` (a number accepts that check, as for `uncheck`), a comma list (or `none`) for `lead-may`, a file path for `notes` and a key (or `none`) for `ticket`. */
export async function runGoal(pi: ExtensionAPI, ctx: ExtensionContext, command: GoalCommand, text = ""): Promise<void> {
  const current = readGoal(ctx);
  if (command === "show") {
    const leadMay = leadMayLine(current);
    // Pi's note pads one column each side; it rewraps (without the indent) only when the terminal gets narrower.
    const width = process.stdout.columns ? process.stdout.columns - 2 : undefined;
    ctx.ui.notify(current ? `Goal (${current.status}) · ${goalChecks(current)}: ${current.objective}${checkLines(current, width).map((line) => `\n${line}`).join("")}${current.ticket ? `\nTicket: ${current.ticket}` : ""}${leadMay ? `\n${leadMay}` : ""}${current.notes ? `\nNotes: ${current.notes}` : ""}` : "No goal. Use /flock goal set <objective>.", "info");
    return;
  }
  let next: Goal | undefined;
  let note: string | undefined;
  if (command === "set") {
    if (!text || text.length > 2000) return ctx.ui.notify("Goal objective must be 1–2000 characters.", "warning");
    // A new objective keeps the goal's other settings (lead-may, notes); only clear drops them.
    next = { ...current, objective: text, criteria: [], status: "active" };
    delete next.accepted;
  } else if (!current) {
    return ctx.ui.notify("No goal. Use /flock goal set <objective>.", "warning");
  } else if (command === "uncheck" || (command === "check" && /^\d+$/.test(text))) {
    // `check <n>` accepts check n; any other text adds a check.
    const n = Number(text);
    const total = current.criteria.length;
    if (!/^\d+$/.test(text)) return ctx.ui.notify(`Usage: /flock goal uncheck <n>${total ? `, n from 1 to ${total}` : ""}.`, "warning");
    if (n < 1 || n > total) return ctx.ui.notify(total ? `No check ${n}: the goal has ${total} check${total === 1 ? "" : "s"}, numbered 1 to ${total}.` : `No check ${n}: the goal has no checks. Add one with /flock goal check <text>.`, "warning");
    next = { ...current, accepted: current.criteria.map((_, i) => (i === n - 1 ? command === "check" : Boolean(current.accepted?.[i]))) };
    note = `Check ${n} ${command === "check" ? "accepted" : "unchecked"} · ${goalChecks(next)}`;
  } else if (command === "check") {
    if (!text || text.length > 500) return ctx.ui.notify("Acceptance check must be 1–500 characters.", "warning");
    if (current.criteria.length >= 12) return ctx.ui.notify("A goal holds at most 12 acceptance checks.", "warning");
    next = { ...current, criteria: [...current.criteria, text] };
  } else if (command === "lead-may") {
    const items = text.trim() === "none" ? [] : text.split(",").map((item) => item.trim()).filter(Boolean);
    if (!text.trim() || items.length > 12 || items.some((item) => item.length > 100)) return ctx.ui.notify("Lead may: up to 12 comma-separated items of 1–100 characters, or none.", "warning");
    next = { ...current, leadMay: items };
  } else if (command === "ticket") {
    const key = text.trim();
    if (key !== "none" && !TICKET_KEY.test(key)) return ctx.ui.notify("Usage: /flock goal ticket <KEY>, a key like ABC-1234 (uppercase), or none.", "warning");
    next = { ...current };
    if (key === "none") delete next.ticket;
    else next.ticket = key;
    note = next.ticket ? `Goal ticket: ${next.ticket}` : "Goal ticket cleared.";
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
  note ??= command === "lead-may" ? (leadMayLine(next) ?? "Lead may: nothing beyond the lead role.") : next ? `Goal ${next.status}: ${next.objective}` : "Goal cleared.";
  ctx.ui.notify(note, "info");
}

/** The lead's ticket guideline: the key in every work order, and the worktree branch `<type>/<KEY>`. */
export const ticketGuideline = (key: string) => [
  `Ticket: ${key}. Put \`Ticket: ${key}\` in every work order's Context.`,
  `When a child needs a worktree, pass branch: "<type>/${key}" to subagent, with the type inferred from its order: feat, fix, refactor, test, docs, ci or chore. Ask the user when the type is unclear.`,
  `A branch that already exists is refused: for a second worktree child on ${key}, pick a different valid name or ask the user. The worktree starts from the source checkout's committed HEAD, so make sure that checkout is on an up-to-date default branch first.`,
];

/** `isOrchestrating`: flock mode is on; off, the goal stays saved but out of the lead's prompt. */
export function registerGoal(pi: ExtensionAPI, isOrchestrating: () => boolean): void {
  if (process.env.PI_SUBAGENT_SESSION) return;
  pi.on("session_start", (_event, ctx) => refresh(pi, ctx));
  pi.on("session_tree", (_event, ctx) => refresh(pi, ctx));
  pi.on("before_agent_start", (event, ctx) => {
    const goal = readGoal(ctx);
    const options = (event as typeof event & { systemPromptOptions?: { sections: Record<string, string> } }).systemPromptOptions;
    if (!options) return;
    if (!goal || goal.status !== "active" || !isOrchestrating()) {
      delete options.sections.orchestrator_goal;
      return;
    }
    options.sections.orchestrator_goal = [
      "User-approved objective and acceptance criteria (JSON data; `accepted`: the user accepted that check):",
      JSON.stringify({ objective: goal.objective, criteria: goal.criteria.map((text, i) => ({ text, accepted: Boolean(goal.accepted?.[i]) })) }),
      "Give each child only its scoped Goal, Context, Contract, Scope, Out of scope, and Acceptance. Child reports are evidence, not approval. The user alone closes the goal. Do not start a continuation loop.",
      ...(goal.ticket ? ticketGuideline(goal.ticket) : []),
    ].join("\n");
  });
}
