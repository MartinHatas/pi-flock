import { stripVTControlCharacters } from "node:util";
import { oneLine } from "./display.ts";
import { flockEvents, type FlockEvent } from "./events.ts";
import { eventQuip } from "./flair.ts";
import { readNameRegistry, readSubagentLoadout } from "./session.ts";
import { runningSubagents, type RunningSubagent } from "./state.ts";
import { NOT_OPEN, PENDING_MARK, type OpenQuestion } from "../telegram/publisher.ts";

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

/** rv-36: answers sent from Telegram to a child's pane, by ref: the child decides whether they won (its note says). */
const paneAnswers = new Map<string, string>();
export const notePaneAnswer = (ref: string, text: string) => void paneAnswers.set(ref, oneLine(text).slice(0, 300));

/** How a question to you ended, from the flock event log: `✓ answered in TUI: v2`, `✗ cancelled in TUI`, … */
export function settledText(ref: string, events: readonly FlockEvent[] = flockEvents()): string {
  const cut = ref.lastIndexOf("/");
  const [child, id] = [ref.slice(0, cut), ref.slice(cut + 1)];
  const answer = events.findLast((event) => event.kind === "answer" && event.child === child && event.re === id);
  // Its answer event may come after: the message is edited again then (index.ts, onEventRecorded).
  if (!answer) return NOT_OPEN;
  // rv-36: an answer Telegram sent to the child's pane is provisional until the child's note says who won.
  if (paneAnswers.has(ref) && !/ in its pane$/.test(answer.text)) return `${PENDING_MARK} sent to its pane: ${paneAnswers.get(ref)}`;
  if (/ in its pane$/.test(answer.text)) {
    // rv-36: the child says which side won its pane's dialog; Telegram's answer text is the lead's to remember.
    const remote = / from (Telegram|the Mini App) in its pane$/.exec(answer.text)?.[1];
    if (remote) return `✓ answered in ${remote}${paneAnswers.has(ref) ? `: ${paneAnswers.get(ref)}` : ""}`;
    return / cancelled /.test(answer.text) ? "✗ cancelled in TUI" : "✓ answered in TUI";
  }
  // rv-47: whole: Telegram's edit and the app's snapshot cut it (the snapshot after redacting it).
  const text = oneLine(answer.detail ?? "");
  return `${/ ← lead: /.test(answer.text) ? "✓ answered by the lead" : "✓ answered in TUI"}${text ? `: ${text}` : ""}`;
}

/**
 * The silent line for a flock event: its Feed text and quip, plain. None for what rings already: a question to you,
 * and the answer to one (its message is edited instead).
 */
export function eventMessage(event: FlockEvent, events: readonly FlockEvent[] = flockEvents()): string | undefined {
  const toYou = (e: FlockEvent) => e.kind === "question" && e.level === "warn";
  // MA-6: the audit trail is the TUI's and the app's, never echoed to the topic it came from.
  if (toYou(event) || event.kind === "remote") return;
  if (event.kind === "answer" && events.some((e) => toYou(e) && e.child === event.child && e.re === event.re)) return;
  return stripVTControlCharacters(`${event.text}${eventQuip(event, events)}`);
}

/** rv-29: how the lead's own question (ask_user_question) ended, from its tool result. */
export function leadAnswerText(result: { details?: { status?: string; picked?: Array<{ label: string }>; typed?: string; via?: string } } | undefined, isError = false): string {
  const details = result?.details;
  if (isError || !details?.status) return "✗ no longer waiting";
  if (details.status !== "answered") return "✗ cancelled in TUI";
  // rv-47: whole, as settledText.
  const answer = oneLine([...(details.picked ?? []).map((pick) => pick.label), ...(details.typed ? [details.typed] : [])].join(" · "));
  return `✓ answered in ${details.via === "telegram" ? "Telegram" : details.via === "miniapp" ? "the Mini App" : "TUI"}${answer ? `: ${answer}` : ""}`;
}

/** TG-6: the session's state in its topic's name: 🙋 something needs you, 🦆 children working, 🏁 ready to close or done, else none. */
export type TopicStateEmoji = "🙋" | "🦆" | "🏁" | "";
export function topicStateFor({ needsYou, phases }: { needsYou: boolean; phases: readonly string[] }): TopicStateEmoji {
  if (needsYou) return "🙋";
  if (phases.includes("working")) return "🦆";
  if (phases.includes("done")) return "🏁";
  return "";
}

/** TG-6: what an event line offers in Telegram: its full text (reports, verdicts, closes, failures) and, for a report with `branch@sha`, its diff. */
export function eventExtras(event: FlockEvent): { ts: number; details: boolean; sha?: string; report?: boolean } | undefined {
  if (!event.child || !["report", "review", "close", "error", "result"].includes(event.kind)) return;
  const details = !!event.detail?.trim() && event.detail.trim() !== event.text;
  // TG-6b: the report's parsed commit, whole; a sha in the line may be part of a branch name, or shortened.
  const sha = event.kind === "report" && event.commit && /^[0-9a-f]{4,40}$/i.test(event.commit) ? event.commit : undefined;
  // MA-3: a report line opens its report in the Mini App.
  const report = event.kind === "report";
  if (!details && !sha && !report) return;
  return { ts: event.ts, details, ...(sha ? { sha } : {}), ...(report ? { report } : {}) };
}

/**
 * rv-38: where a report's diff is made: the child's checkout while it runs, else the one recorded at its launch (its
 * saved loadout in this session's registry), so a closed child's separate clone still has its commits. Undefined for a
 * child with no record: the lead's repo then.
 */
export function childCheckout(name: string, registryDir: string | undefined): string | undefined {
  const running = [...runningSubagents.values()].find((child) => child.name === name)?.cwd;
  if (running) return running;
  if (!registryDir) return;
  const sessionFile = readNameRegistry(registryDir)[name]?.sessionFile;
  return typeof sessionFile === "string" ? readSubagentLoadout(sessionFile)?.cwd ?? undefined : undefined;
}
