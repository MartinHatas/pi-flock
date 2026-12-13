import { stripVTControlCharacters } from "node:util";
import { oneLine } from "./display.ts";
import { flockEvents, type FlockEvent } from "./events.ts";
import { eventQuip } from "./flair.ts";
import { runningSubagents, type RunningSubagent } from "./state.ts";
import { NOT_OPEN, type OpenQuestion } from "../telegram/publisher.ts";

/**
 * TG-4: what flock tells its Telegram topic, in flock's terms (index.ts wires it to `telegramOut`): the child
 * questions waiting for you, how one ended, and the silent line for a flock event.
 */

/** A question's ref in the outbox: `<child>/<q-N>` (question ids are per child). */
export const questionRef = (child: string, id: string) => `${child}/${id}`;

/** Every open child question to you (asked in its pane, or routed through the lead), with its choices. */
export function openUserQuestions(agents: Iterable<Pick<RunningSubagent, "name" | "questions">> = runningSubagents.values()): OpenQuestion[] {
  return [...agents].flatMap((agent) => [...(agent.questions ?? [])]
    .filter(([, question]) => question.audience === "user")
    // The user may always type an answer of their own: a free-text reply button.
    .map(([id, question]) => ({ ref: questionRef(agent.name, id), child: agent.name, question: question.question ?? id, options: question.options ?? [], freeText: true })));
}

/** How a question to you ended, from the flock event log: `✓ answered in TUI: v2`, `✗ cancelled in TUI`, … */
export function settledText(ref: string, events: readonly FlockEvent[] = flockEvents()): string {
  const cut = ref.lastIndexOf("/");
  const [child, id] = [ref.slice(0, cut), ref.slice(cut + 1)];
  const answer = events.findLast((event) => event.kind === "answer" && event.child === child && event.re === id);
  // Its answer event may come after: the message is edited again then (index.ts, onEventRecorded).
  if (!answer) return NOT_OPEN;
  if (/ in its pane$/.test(answer.text)) return / cancelled /.test(answer.text) ? "✗ cancelled in TUI" : "✓ answered in TUI";
  const text = oneLine(answer.detail ?? "").slice(0, 300);
  return `${/ ← lead: /.test(answer.text) ? "✓ answered by the lead" : "✓ answered in TUI"}${text ? `: ${text}` : ""}`;
}

/**
 * The silent line for a flock event: its Feed text and quip, plain. None for what rings already: a question to you,
 * and the answer to one (its message is edited instead).
 */
export function eventMessage(event: FlockEvent, events: readonly FlockEvent[] = flockEvents()): string | undefined {
  const toYou = (e: FlockEvent) => e.kind === "question" && e.level === "warn";
  if (toYou(event)) return;
  if (event.kind === "answer" && events.some((e) => toYou(e) && e.child === event.child && e.re === event.re)) return;
  return stripVTControlCharacters(`${event.text}${eventQuip(event, events)}`);
}

/** rv-29: how the lead's own question (ask_user_question) ended, from its tool result. */
export function leadAnswerText(result: { details?: { status?: string; picked?: Array<{ label: string }>; typed?: string; via?: string } } | undefined, isError = false): string {
  const details = result?.details;
  if (isError || !details?.status) return "✗ no longer waiting";
  if (details.status !== "answered") return "✗ cancelled in TUI";
  const answer = oneLine([...(details.picked ?? []).map((pick) => pick.label), ...(details.typed ? [details.typed] : [])].join(" · ")).slice(0, 300);
  return `✓ answered in ${details.via === "telegram" ? "Telegram" : "TUI"}${answer ? `: ${answer}` : ""}`;
}
