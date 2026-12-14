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

/** How a run says what came of it (once known; the last word counts). */
export type AuditNote = (result: RemoteResult, message?: string) => void;
/** What it was about, learned while it runs (a choice's label, resolved before delivery). */
export type AuditSet = (more: Partial<Pick<AuditInput, "action" | "target" | "ref" | "text">>) => void;

/**
 * rv-50: every remote action on both surfaces runs through this: exactly one entry however it ends. A run notes its
 * result; a throw before that is `error` with its message (then thrown on); an early return without a note is `error`
 * too (never silently missing). Sync or async alike. No `action` (set up front or while running): not an action, no entry.
 */
export function audited<T>(record: ((entry: AuditInput) => void) | undefined, input: Omit<AuditInput, "result" | "message" | "action"> & { action?: string }, run: (note: AuditNote, set: AuditSet) => T): T {
  const entry: Omit<AuditInput, "result" | "action"> & { action?: string; result?: RemoteResult } = { ...input };
  let done = false;
  const finish = (error?: unknown) => {
    if (done) return;
    done = true;
    if (!entry.action) return;
    const result = entry.result ?? "error";
    const message = entry.result ? entry.message : entry.message ?? (error === undefined ? "no outcome" : (error as Error)?.message ?? String(error));
    try {
      record?.({ ...entry, action: entry.action, result, ...(message ? { message } : {}) } as AuditInput);
    } catch {} // The record's failure never changes what the action did.
  };
  const note: AuditNote = (result, message) => {
    entry.result = result;
    entry.message = message;
  };
  const set: AuditSet = (more) => Object.assign(entry, more);
  let value: T;
  try {
    value = run(note, set);
  } catch (error) {
    finish(error);
    throw error;
  }
  if (value instanceof Promise) return value.then((resolved) => (finish(), resolved), (error) => (finish(error), Promise.reject(error))) as T;
  finish();
  return value;
}
