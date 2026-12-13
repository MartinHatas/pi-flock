import type { ActionResultStatus, QueuedAction } from "../../miniapp/shared/snapshot.ts";
import { inert, type RemoteActions, type RemoteAnswer } from "./consumer.ts";

/**
 * TG-7 M2: a Mini App action, run through the same RemoteActions as the topic's buttons and text (TG-5): the first
 * answer wins (TUI, Telegram or the app), an item settled already says how, and the user's text is made inert first.
 * Only the paired user's actions run, and only while this session still publishes under its pairing.
 */

export type ActionHost = {
  remote: RemoteActions;
  /** The user this session's pairing was made with; the relay's verified user id must be it. */
  pairedUserId: () => number | undefined;
  /** Still publishing under that pairing (TG-5's fence): nothing runs otherwise. */
  live: () => boolean;
  /** An open item's choice labels, as asked (not the snapshot's redacted copy), by its ref. */
  choices: (ref: string) => string[] | undefined;
  /** How an item ended, when it is no longer open (`✓ answered in TUI: v2`). */
  settled: (ref: string) => string | undefined;
  /** A child's question answered here: its Telegram message is settled too (as TG-5 does for its own answers). */
  answered?: (ref: string, resolution: string) => void;
};
export type ActionOutcome = { status: ActionResultStatus; message: string };

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 300);
const GATE_WORD = { review: "review", skip: "skip", lead: "lead decides" } as const;

export function runAction(action: QueuedAction, host: ActionHost): ActionOutcome {
  if (action.userId !== host.pairedUserId()) return { status: "rejected", message: "not the paired Telegram user" };
  if (!host.live()) return { status: "rejected", message: "this session no longer publishes to Telegram" };
  try {
    switch (action.kind) {
      case "steer":
        host.remote.steer(inert(action.text.trim()));
        return { status: "done", message: "✓ sent to the lead" };
      case "order": {
        const problem = host.remote.order(action.child, inert(action.text.trim()));
        return problem ? { status: "rejected", message: problem } : { status: "done", message: `✓ order sent to ${action.child}` };
      }
      case "stop":
        return { status: "done", message: host.remote.stop() };
      case "approve":
        return answer(host, action.ref, { kind: "approval", yes: action.yes }, action.yes ? "yes" : "no");
      case "gate":
        return answer(host, action.ref, { kind: "gate", action: action.decision }, GATE_WORD[action.decision]);
      case "answer": {
        const lead = action.ref.startsWith("lead/");
        if (action.choice !== undefined) {
          const label = host.choices(action.ref)?.[action.choice];
          if (label === undefined) return gone(host, action.ref);
          return answer(host, action.ref, lead ? { kind: "lead", text: label, index: action.choice } : { kind: "question", text: label }, label);
        }
        const text = inert((action.text ?? "").trim());
        return answer(host, action.ref, lead ? { kind: "lead", text } : { kind: "question", text }, text);
      }
    }
  } catch (error) {
    return { status: "error", message: oneLine((error as Error).message) };
  }
}

function answer(host: ActionHost, ref: string, value: RemoteAnswer, said: string): ActionOutcome {
  const result = host.remote.answer(ref, value);
  if (result === "done" || result === "sent") {
    const text = result === "sent" ? `sent to its pane: ${oneLine(said)}` : `✓ ${oneLine(said)}`;
    if (value.kind === "question") host.answered?.(ref, result === "sent" ? `⏳ sent to its pane: ${oneLine(said)}` : `✓ answered in the Mini App: ${oneLine(said)}`);
    return { status: "done", message: text };
  }
  if (result === "already") return already(host, ref);
  return gone(host, ref);
}

const already = (host: ActionHost, ref: string): ActionOutcome => {
  const how = host.settled(ref);
  return { status: "already", message: `already answered${how ? `: ${how.replace(/^[✓✗]\s*/, "")}` : ""}` };
};
/** Not open any more: settled (say how), else no longer waiting at all. */
const gone = (host: ActionHost, ref: string): ActionOutcome => (host.settled(ref) ? already(host, ref) : { status: "rejected", message: "no longer waiting" });
