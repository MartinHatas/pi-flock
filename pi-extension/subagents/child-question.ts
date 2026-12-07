/** Question ids and the pending-question bookkeeping behind the child's ask_question tool. */
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { readFileSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import type { QuestionAudience, QueuedQuestion } from "./reports.ts";

/** Text on one line, control sequences removed (bell and tmux messages, lead notes). */
export const oneLine = (text: string) => stripVTControlCharacters(text).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim();

/** Next `q-N` for this session; the counter lives in `${sessionFile}.questions.json` so a restarted child continues it. */
export function nextQuestionId(sessionFile: string): string {
  const file = `${sessionFile}.questions.json`;
  let last = 0;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))?.last;
    if (Number.isInteger(raw) && raw > 0) last = raw;
  } catch {}
  writeFileSync(file, JSON.stringify({ last: last + 1 }), { mode: 0o600 });
  return `q-${last + 1}`;
}

/**
 * Questions still pending after a submitted message. Answers tagged `re q-N` clear only
 * those questions; an answer without `re` (or `re` naming no pending question), any other
 * orchestrator message, and any human input clear all of them.
 */
export function remainingQuestions(text: string, fromOrchestrator: boolean, pending: ReadonlySet<string>): Set<string> {
  if (!fromOrchestrator) return new Set();
  const answered = [...text.matchAll(/\[orchestrator answer(?: re ([^\]\s]+))?\]/g)].map((match) => match[1]);
  if (!answered.length || answered.some((re) => !re || !pending.has(re))) return new Set();
  return new Set([...pending].filter((id) => !answered.includes(id)));
}

/** Everything about the ask_question tool except `execute`, which needs the child's state. */
export const askQuestionTool = {
  name: "ask_question",
  label: "ask_question",
  description:
    "Ask the orchestrator (the parent agent that spawned you) or the human user a single question. " +
    "Use this when requirements are ambiguous, a decision would materially affect your work, you're blocked, " +
    "or you need information or confirmation you don't have. Prefer asking over guessing. " +
    "Set `audience: \"user\"` when only the human user can decide (preferences, approvals, product or risk calls): " +
    "a dialog opens in your own pane and the tool returns the user's answer (`User answered: …` or `User cancelled the question.`). " +
    "Answers are recorded in your transcript, so never ask for secrets; for a secret, tell the user to put it in a file or env var themselves. " +
    "When the answer is a choice, pass `options` (up to 6, the user can still type their own) and `multiSelect` if several may apply. " +
    "The default `audience: \"orchestrator\"` returns a question id (`q-N`) at once; stop and wait, the reply arrives as your next message `[orchestrator answer re q-N]`. " +
    "Ask exactly one question per call; make separate calls for unrelated questions.",
  promptSnippet:
    "Use this tool to ask the orchestrator (or, with audience \"user\", the human in a dialog in your pane) one clarifying, missing-requirement, preference, or decision question before continuing — instead of guessing.",
  promptGuidelines: [
    "Ask exactly one question per tool call.",
    "If you need answers to multiple things, make separate ask_question calls instead of bundling them.",
    "Prefer this tool over guessing when requirements, preferences, or implementation choices are unclear.",
    "Use it when multiple valid paths exist and the right one depends on the orchestrator's intent.",
    "Give enough context in the question that the orchestrator can answer without re-reading your whole task.",
    "Use audience \"user\" when only the human can decide; it opens a dialog in your pane and the tool result is their answer. The default is \"orchestrator\".",
    "Offer `options` when the answer is a choice (max 6, short labels, optional description); the user can always type their own answer.",
    "Use multiSelect: true only when several options may apply together.",
    "After an orchestrator question, stop and wait — the reply will arrive as your next message, tagged with the question id (`re q-N`).",
  ],
  parameters: Type.Object({
    question: Type.String({
      description:
        "The single freeform question. Include enough context to answer it directly.",
    }),
    audience: Type.Optional(Type.Union([Type.Literal("orchestrator"), Type.Literal("user")], {
      description:
        "Who must decide: \"orchestrator\" (default) answers itself; \"user\" asks the human user in a dialog in your pane and returns their answer.",
    })),
    options: Type.Optional(Type.Array(Type.Object({
      label: Type.String({ description: "Short answer the user can pick." }),
      description: Type.Optional(Type.String({ description: "Optional detail shown next to the option." })),
    }), {
      maxItems: 6,
      description: "Optional choices (max 6). Omit for a free-text answer; the user can always type their own.",
    })),
    multiSelect: Type.Optional(Type.Boolean({ description: "Allow picking several options; the answer lists them joined with \", \"." })),
  }),
  renderCall(args: any, theme: any) {
    const text =
      theme.fg("toolTitle", theme.bold("ask_question ")) +
      ((args as any).audience === "user" ? theme.fg("warning", "→ user ") : "") +
      theme.fg("muted", String((args as any).question ?? ""));
    return new Text(text, 0, 0);
  },
};

/** The queued question for one ask_question call; takes the next `q-N` id. */
export function buildQuestion(sessionFile: string, params: Static<typeof askQuestionTool.parameters>, re: string | undefined): QueuedQuestion {
  const audience: QuestionAudience = params.audience === "user" ? "user" : "orchestrator";
  const options = (params.options ?? [])
    .map(({ label, description }) => ({ label: label.trim(), ...(description?.trim() ? { description: description.trim() } : {}) }))
    .filter(({ label }) => label)
    .slice(0, 6);
  const id = nextQuestionId(sessionFile);
  return {
    v: 2,
    id,
    ...(re ? { re } : {}),
    audience,
    name: process.env.PI_SUBAGENT_NAME ?? "subagent",
    agent: process.env.PI_SUBAGENT_AGENT ?? "",
    question: params.question,
    ...(options.length ? { options, ...(params.multiSelect ? { multiSelect: true } : {}) } : {}),
  };
}
