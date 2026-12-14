import { REMOTE_EXCERPT_MAX, REMOTE_MESSAGE_MAX, type RemoteEntry, type RemoteResult, type RemoteSurface } from "../../miniapp/shared/snapshot.ts";
import { redactThenCut } from "./snapshot-redact.ts";

/**
 * MA-6: the audit trail. Every state-changing remote action (Telegram text, replies, buttons, `/stop`; every Mini App
 * action but `fetch`) is one `remote` flock event, recorded through `RemoteActions.audit` (index.ts). Reads (the app's
 * `fetch`, Telegram's ⓘ details and 🧾 diff, `/status`, `/children`, `/goal`) are no event: one line in the local
 * telegram.log each (readLine), never sent to the relay.
 */

/** What a surface says it did; `text`: the user's own words (a steer, an order, an answer), of which only an excerpt stays. */
export type AuditInput = {
  surface: RemoteSurface; action: string; target?: string; ref?: string; userId: number; result: RemoteResult;
  message?: string; text?: string; at?: number;
};

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** The kinds whose user text is kept as an excerpt. */
const WORDS = new Set(["steer", "order", "answer"]);

/** The entry as stored: user text cut to its excerpt (redacted first), Pi's reason only when not done. */
export function auditEntry(input: AuditInput): RemoteEntry {
  const { surface, action, target, ref, userId, result } = input;
  const excerpt = WORDS.has(action) && input.text?.trim() ? redactThenCut(oneLine(input.text), [], REMOTE_EXCERPT_MAX) : undefined;
  const message = result !== "done" && input.message?.trim() ? redactThenCut(oneLine(input.message), [], REMOTE_MESSAGE_MAX) : undefined;
  return { at: input.at ?? Date.now(), surface, action, ...(target ? { target } : {}), ...(ref ? { ref } : {}), userId, result, ...(message ? { message } : {}), ...(excerpt ? { excerpt } : {}) };
}

export const SURFACE_LABEL: Record<RemoteSurface, string> = { telegram: "💬 Telegram", miniapp: "📲 Mini App" };

/** The Feed's line: `📲 Mini App · close db · done`, `💬 Telegram · answer api/q-2 · already`; the reason, else the excerpt. */
export function remoteLine(entry: RemoteEntry): string {
  const what = entry.ref ?? entry.target;
  const tail = entry.message ? `: ${entry.message}` : entry.excerpt ? `: “${entry.excerpt}”` : "";
  return `${SURFACE_LABEL[entry.surface]} · ${entry.action}${what ? ` ${what}` : ""} · ${entry.result}${tail}`;
}

/** An answer's outcome (RemoteActions.answer) as a result: gone (no longer waiting) is `expired`. */
export const answerResult = (result: "done" | "sent" | "already" | "unknown"): RemoteResult => (result === "already" ? "already" : result === "unknown" ? "expired" : "done");

/** A read, for telegram.log only: surface, kind, target, result; never its content. */
export const readLine = (surface: RemoteSurface, kind: string, target: string | undefined, result: string) => `read ${surface} ${kind}${target ? ` ${oneLine(target)}` : ""} ${result}`;
