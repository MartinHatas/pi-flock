import { createHash, randomInt, randomUUID } from "node:crypto";
import { linkSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readJson, writePrivate } from "./files.ts";

/**
 * TG-1: pairing. `/fl telegram pair` shows a one-time code; the user sends `/pair <code>` to the bot in a private chat,
 * and that user and chat become the only ones flock listens to (`isAllowed`). Saved in `~/.pi/flock/telegram/pairing.json`.
 * TG-2: the shared poller reads the `/pair` message (poller.ts), against the pending pair below.
 */

/** `~/.pi/flock/telegram`, beside Pi's agent dir: it moves with PI_CODING_AGENT_DIR (the tests' hermetic dir included). */
export const TELEGRAM_DIR = join(dirname(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")), "flock", "telegram");
export const PAIR_CODE_TTL_MS = 10 * 60_000;
/** Lowercase letters and digits a phone keyboard types without Shift, minus look-alikes (0/o, 1/l/i). */
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const CODE_LENGTH = 8;
export const PAIRED_REPLY = "paired with pi-flock ✓";

export type Pairing = { userId: number; chatId: number; username?: string; pairedAt: string };
export type PairCode = { code: string; expiresAt: number };

type Chat = { id: number; type: string };
type User = { id: number; username?: string };
type Message = { text?: string; from?: User; chat: Chat; message_thread_id?: number };
/** The parts of a Bot API Update flock reads. */
export type Update = {
  update_id: number;
  message?: Message;
  edited_message?: Message;
  callback_query?: { id?: string; from: User; message?: { chat: Chat; message_thread_id?: number } };
  message_reaction?: { chat: Chat; user?: User };
};

export const newPairCode = (now = Date.now(), ttlMs = PAIR_CODE_TTL_MS): PairCode => ({
  code: Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join(""),
  expiresAt: now + ttlMs,
});

const pairingFile = (dir: string) => join(dir, "pairing.json");

export function readPairing(dir = TELEGRAM_DIR): Pairing | undefined {
  const saved = readJson<Pairing>(pairingFile(dir));
  return Number.isSafeInteger(saved?.userId) && Number.isSafeInteger(saved?.chatId) ? saved : undefined;
}

/** Directory 0700, file 0600, written through a temp file and a rename. */
export function savePairing(dir: string, pairing: Pairing): void {
  writePrivate(pairingFile(dir), `${JSON.stringify(pairing, null, 2)}\n`);
}

/** Deletes the pairing; false when there was none. */
export function clearPairing(dir = TELEGRAM_DIR): boolean {
  const had = readPairing(dir) !== undefined;
  rmSync(pairingFile(dir), { force: true });
  return had;
}

/** The update's sender and chat: a message, an edited message, a button press or a reaction. */
export const origin = (update: Update): { from?: User; chat?: Chat } => {
  const message = update.message ?? update.edited_message;
  if (message) return { from: message.from, chat: message.chat };
  if (update.message_reaction) return { from: update.message_reaction.user, chat: update.message_reaction.chat };
  return { from: update.callback_query?.from, chat: update.callback_query?.message?.chat };
};

/** Only the paired user, in the paired private chat. */
export function isAllowed(update: Update, pairing: Pairing | undefined): boolean {
  const { from, chat } = origin(update);
  return !!pairing && chat?.type === "private" && from?.id === pairing.userId && chat.id === pairing.chatId;
}

/** The code typed in a private `/pair <code>` (or `/pair@<bot> <code>`) message, else undefined. */
export function pairCodeIn(update: Update): string | undefined {
  const message = update.message;
  if (message?.chat.type !== "private" || !message.from) return undefined;
  return message.text?.trim().match(/^\/pair(?:@\w+)?\s+(\S+)$/)?.[1];
}

/**
 * TG-2: a pair in progress, for the shared poller (whichever session runs it): the code's sha256 and its expiry, never
 * the code. `/fl telegram pair` writes it; the poller pairs on a match and deletes it; revoke and cancel delete it.
 */
export type PendingPair = { codeHash: string; expiresAt: number };
export const hashCode = (code: string) => createHash("sha256").update(code).digest("hex");
const pendingFile = (dir: string) => join(dir, "pair-pending.json");

export function writePendingPair(dir: string, code: Pick<PairCode, "code" | "expiresAt">): PendingPair {
  const pending = { codeHash: hashCode(code.code), expiresAt: code.expiresAt };
  writePrivate(pendingFile(dir), `${JSON.stringify(pending)}\n`);
  return pending;
}

export function readPendingPair(dir = TELEGRAM_DIR): PendingPair | undefined {
  const pending = readJson<PendingPair>(pendingFile(dir));
  return typeof pending?.codeHash === "string" && typeof pending.expiresAt === "number" ? pending : undefined;
}

/** Deletes the pending pair: only the one with `codeHash` when given (a newer pair stays). True when one was deleted. */
export function clearPendingPair(dir = TELEGRAM_DIR, codeHash?: string): boolean {
  const pending = readPendingPair(dir);
  if (!pending || (codeHash !== undefined && pending.codeHash !== codeHash)) return false;
  rmSync(pendingFile(dir), { force: true });
  return true;
}

/**
 * rv-26: takes the pending pair if it is still `codeHash`'s, in one rename (a revoke or a newer pair in another pane
 * can't slip in between). True only when this call removed it. Someone else's pending pair goes back in place.
 */
export function consumePendingPair(dir: string, codeHash: string): boolean {
  const taken = `${pendingFile(dir)}.${randomUUID()}.taken`;
  try {
    renameSync(pendingFile(dir), taken);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    if (readJson<PendingPair>(taken)?.codeHash === codeHash) return true;
    try {
      // Back in place, unless an even newer pair was written meanwhile.
      linkSync(taken, pendingFile(dir));
    } catch {}
    return false;
  } finally {
    rmSync(taken, { force: true });
  }
}

/**
 * The poller's side of a matching `/pair <code>`: saves the pairing, then consumes the pending pair. When the consume
 * fails (revoked, or replaced by a newer pair, between the two), the pairing is rolled back and undefined returned:
 * no "paired" reply. `afterSave` lets a test put a revoke in between.
 */
export function pairOnCode(dir: string, pending: PendingPair, from: User, chat: { id: number }, afterSave?: () => void): Pairing | undefined {
  const previous = readPairing(dir);
  const pairing: Pairing = { userId: from.id, chatId: chat.id, ...(from.username ? { username: from.username } : {}), pairedAt: new Date().toISOString() };
  savePairing(dir, pairing);
  afterSave?.();
  if (consumePendingPair(dir, pending.codeHash)) return pairing;
  // A newer pair keeps the pairing from before it; a revoke leaves none.
  if (readPendingPair(dir) && previous) savePairing(dir, previous);
  else clearPairing(dir);
  return undefined;
}

/** rv-33: a topic call refused because the pairing it was made under is gone or changed. */
export class UnboundError extends Error {
  constructor() {
    super("Telegram pairing changed: publishing stopped");
    this.name = "UnboundError";
  }
}

/**
 * rv-33: the pairing a topic was made under ({userId, chatId}). `holds()` compares it with pairing.json, re-read only
 * when the file changes (a stat per call); once it doesn't hold it never holds again, and `onLost` listeners run once.
 * A revoke or a re-pair in any lead's pane therefore stops every other lead's topic at its next call.
 */
export class PairingBinding {
  readonly userId: number;
  readonly chatId: number;
  private readonly dir: string;
  private seen?: { stamp: string; holds: boolean };
  private lost = false;
  private readonly listeners: Array<() => void> = [];

  constructor(dir: string, pairing: Pick<Pairing, "userId" | "chatId">) {
    this.dir = dir;
    this.userId = pairing.userId;
    this.chatId = pairing.chatId;
  }

  holds(): boolean {
    if (this.lost) return false;
    let stamp: string;
    try {
      const stat = statSync(pairingFile(this.dir));
      stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      stamp = "missing";
    }
    if (this.seen?.stamp !== stamp) {
      const pairing = stamp === "missing" ? undefined : readPairing(this.dir);
      this.seen = { stamp, holds: pairing?.userId === this.userId && pairing.chatId === this.chatId };
    }
    if (this.seen.holds) return true;
    this.lost = true;
    for (const listener of this.listeners.splice(0)) {
      try {
        listener();
      } catch {} // One listener's failure is its own.
    }
    return false;
  }

  /** For a client's guard: throws UnboundError when it no longer holds. */
  assert(): void {
    if (!this.holds()) throw new UnboundError();
  }

  onLost(listener: () => void): void {
    if (this.lost) listener();
    else this.listeners.push(listener);
  }
}
