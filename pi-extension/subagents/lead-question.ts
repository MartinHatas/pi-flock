/** The lead's `ask_user_question`: one question to the user in flock's QuestionDialog (question-dialog.ts). */
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { askInPaneChoice, type DialogAnswer } from "./question-dialog.ts";
import { oneLine } from "./display.ts";
import { answeredFrom, once, registerRemote, unregisterRemote } from "./remote.ts";

type Option = { label: string; value: string; description?: string };
type Picked = { index: number; label: string; value: string };
export type AskUserQuestionDetails = {
  question: string;
  details?: string;
  status: "answered" | "cancelled";
  picked?: Picked[];
  typed?: string;
  /** TG-5: answered from the session's Telegram topic, TG-7: or the Mini App (the model reads the same answer text). */
  via?: "telegram" | "miniapp";
};

const parameters = Type.Object({
  question: Type.String({ description: "The single question to ask the user. Ask exactly one question per tool call." }),
  details: Type.Optional(Type.String({ description: "Optional extra context or instructions shown under the question." })),
  options: Type.Optional(Type.Array(Type.Object({
    label: Type.String({ description: "Display label for the option. If you recommend an option, place it first and append \"(Recommended)\" to the label." }),
    description: Type.Optional(Type.String({ description: "Optional extra detail shown below the option." })),
    value: Type.Optional(Type.String({ description: "Optional machine-readable value returned for the option. Defaults to the label." })),
  }), { description: "Optional choices (up to 6). Omit or pass an empty array for a free-text answer; the user can always type their own." })),
  multiSelect: Type.Optional(Type.Boolean({ description: "Allow picking several options." })),
});

/** Options as the dialog shows them: trimmed, blank labels dropped, `value` defaulting to the label. */
function normalize(options: Static<typeof parameters>["options"]): Option[] {
  return (options ?? [])
    .map(({ label, value, description }) => ({ label: label.trim(), value: value?.trim() || label.trim(), ...(description?.trim() ? { description: description.trim() } : {}) }))
    .filter(({ label }) => label);
}

const pickLine = ({ index, label, value }: Picked) => `${index}. ${label}${value !== label ? ` (value: ${value})` : ""}`;

/** What the model reads: `User selected: …`, `User answered: …` or `User cancelled the question.` */
export function answerText(details: AskUserQuestionDetails): string {
  if (details.status === "cancelled") return "User cancelled the question.";
  const picked = details.picked ?? [];
  const lines = picked.length === 1 && !details.typed
    ? [`User selected: ${pickLine(picked[0])}`]
    : picked.length ? ["User selected:", ...picked.map((pick) => `- ${pickLine(pick)}`)] : [];
  if (details.typed) lines.push(`User answered: ${details.typed}`);
  return lines.join("\n");
}

function resultDetails(params: Static<typeof parameters>, options: Option[], answer: DialogAnswer | undefined): AskUserQuestionDetails {
  const base = { question: params.question, ...(params.details?.trim() ? { details: params.details.trim() } : {}) };
  if (!answer) return { ...base, status: "cancelled" };
  const picked = answer.picked.map((i) => ({ index: i + 1, label: options[i].label, value: options[i].value }));
  return { ...base, status: "answered", ...(picked.length ? { picked } : {}), ...(answer.typed ? { typed: answer.typed } : {}) };
}

export const askUserQuestionTool = {
  name: "ask_user_question",
  label: "ask_user_question",
  description:
    "Ask the user a single question in a dialog and wait for the answer. Use this when requirements are ambiguous, a preference or decision is the user's, " +
    "or you need confirmation before proceeding. Prefer asking over guessing. Pass `options` for a choice (up to 6; the user can always type their own) " +
    "and `multiSelect` when several may apply; omit them for a free-text answer. Returns `User selected: …`, `User answered: …` or `User cancelled the question.` " +
    "Ask exactly one question per call; make separate calls for unrelated questions.",
  promptSnippet:
    "Use this tool to ask the user one clarifying, missing-requirement, preference, or decision question in a dialog before continuing — instead of guessing.",
  promptGuidelines: [
    "Ask exactly one question per tool call.",
    "If you need answers to multiple things, make separate ask_user_question calls instead of bundling them.",
    "Prefer this tool over guessing when requirements, preferences, or implementation choices are unclear.",
    "Use it when multiple valid paths exist and the right one depends on the user's choice.",
    "Offer `options` when the answer is a choice (max 6, short labels, optional description); the user can always type their own answer.",
    "If you recommend an option, put it first and append \"(Recommended)\" to its label.",
    "Use multiSelect: true only when several options may apply together.",
  ],
  parameters,
  async execute(toolCallId: string, params: Static<typeof parameters>, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: any) {
    // Print, JSON and RPC modes have no terminal dialog (RPC's `custom()` returns undefined): fail instead of hanging.
    if (!ctx?.hasUI || ctx.mode !== "tui") {
      throw new Error("ask_user_question needs Pi's interactive terminal UI; no user can answer in this mode. Decide yourself and say what you assumed, or ask in your reply.");
    }
    const options = normalize(params.options);
    // TG-5: the session's Telegram topic may answer it too (ref lead/<toolCallId>); the first answer wins.
    const ref = `lead/${toolCallId}`;
    const remote = new AbortController();
    const decision = once();
    let fromTelegram: DialogAnswer | undefined;
    let fromApp = false;
    registerRemote(ref, { answer: (value) => {
      if (value.kind !== "lead" || !decision.take()) return false;
      const picked = value.index !== undefined && options[value.index] ? [value.index] : [];
      fromTelegram = { picked, ...(picked.length ? {} : { typed: value.text }), text: value.text } as DialogAnswer;
      fromApp = value.via === "Mini App";
      remote.abort();
      ctx.ui.notify?.(`Question answered in ${answeredFrom(value.via)}: ${oneLine(value.text)}`, "info");
      return true;
    } });
    let answer: DialogAnswer | undefined;
    try {
      answer = await askInPaneChoice(ctx.ui, {
        id: "question", // title: `? QUESTION FOR YOU`
        question: params.question,
        ...(params.details?.trim() ? { details: params.details } : {}),
        ...(options.length ? { options, ...(params.multiSelect ? { multiSelect: true } : {}) } : {}),
      }, signal ? AbortSignal.any([signal, remote.signal]) : remote.signal);
    } finally {
      unregisterRemote(ref);
    }
    // A dialog that returned an answer was answered in the TUI (Telegram's answer closes it with none).
    decision.take();
    if (answer === undefined && fromTelegram) answer = fromTelegram;
    const details = { ...resultDetails(params, options, answer), ...(fromTelegram && answer === fromTelegram ? { via: fromApp ? "miniapp" as const : "telegram" as const } : {}) };
    return { content: [{ type: "text" as const, text: answerText(details) }], details };
  },
  renderCall(args: any, theme: any) {
    return new Text(theme.fg("toolTitle", theme.bold("ask_user_question ")) + theme.fg("muted", oneLine(String(args?.question ?? ""))), 0, 0);
  },
  renderResult(result: any, _options: unknown, theme: any) {
    const details = result.details as AskUserQuestionDetails | undefined;
    if (details?.status !== "answered") {
      const text = details ? "cancelled" : oneLine(result.content?.[0]?.text ?? "");
      return new Text(theme.fg("warning", text), 0, 0);
    }
    const answers = [...(details.picked ?? []).map(pickLine), ...(details.typed ? [details.typed] : [])];
    return new Text(theme.fg("success", "✓ ") + theme.fg("accent", oneLine(answers.join(" · "))), 0, 0);
  },
};
