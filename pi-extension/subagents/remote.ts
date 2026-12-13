/**
 * TG-5: what the user may answer from outside the TUI (the session's Telegram topic), by the ref TG-4 gave it in the
 * outbox: `launch-<n>`, `review-<n>`, `lead/<toolCallId>`. Each open dialog registers here; both its own TUI
 * completion and a remote answer go through the same once-only decision, so the first answer wins and the other side
 * sees "already answered". (Child questions are settled through their own lock: the lead's open-question map.)
 */

/** `via`: where it came from when not Telegram (TG-7 M2: the Mini App). */
export type RemoteValue = (
  | { kind: "approval"; yes: boolean }
  | { kind: "gate"; action: "review" | "skip" | "lead" }
  | { kind: "lead"; text: string; index?: number }
) & { via?: "Mini App" };
/** rv-43: how a remote answer's source reads: `the Mini App` or `Telegram`. */
export const answeredFrom = (via: "Mini App" | undefined) => (via === "Mini App" ? "the Mini App" : "Telegram");
export type RemoteResult = "done" | "already" | "unknown";

/** `answer`: decides it now and returns true, or false when it was already decided (by the TUI or before). */
type Remote = { answer(value: RemoteValue): boolean };
const open = new Map<string, Remote>();

export function registerRemote(ref: string, remote: Remote): void {
  open.set(ref, remote);
}

export function unregisterRemote(ref: string): void {
  open.delete(ref);
}

export function answerRemote(ref: string, value: RemoteValue): RemoteResult {
  const remote = open.get(ref);
  if (!remote) return "unknown";
  return remote.answer(value) ? "done" : "already";
}

/** A one-time decision: `take()` is true for the first caller only. Shared by a dialog's TUI and remote paths. */
export function once(): { take(): boolean; readonly taken: boolean } {
  let taken = false;
  return {
    take() {
      if (taken) return false;
      taken = true;
      return true;
    },
    get taken() {
      return taken;
    },
  };
}
