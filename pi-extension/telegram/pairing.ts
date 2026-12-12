import { randomInt } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BotClient } from "./client.ts";

/**
 * TG-1: pairing. `/fl telegram pair` shows a one-time code; the user sends `/pair <code>` to the bot in a private chat,
 * and that user and chat become the only ones flock listens to (`isAllowed`). Saved in `~/.pi/flock/telegram/pairing.json`.
 */

export const TELEGRAM_DIR = join(homedir(), ".pi", "flock", "telegram");
export const PAIR_CODE_TTL_MS = 10 * 60_000;
/** Lowercase letters and digits a phone keyboard types without Shift, minus look-alikes (0/o, 1/l/i). */
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const CODE_LENGTH = 8;
/** One getUpdates long poll, in seconds. */
const POLL_SECONDS = 25;
export const PAIRED_REPLY = "paired with pi-flock ✓";

export type Pairing = { userId: number; chatId: number; username?: string; pairedAt: string };
export type PairCode = { code: string; expiresAt: number; used: boolean };
export type PairResult = { status: "paired"; pairing: Pairing; replyError?: string } | { status: "expired" | "used" | "aborted" };

type Chat = { id: number; type: string };
type User = { id: number; username?: string };
type Message = { text?: string; from?: User; chat: Chat };
/** The parts of a Bot API Update flock reads. */
export type Update = {
  update_id: number;
  message?: Message;
  edited_message?: Message;
  callback_query?: { id?: string; from: User; message?: { chat: Chat } };
};

export const newPairCode = (now = Date.now()): PairCode => ({
  code: Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join(""),
  expiresAt: now + PAIR_CODE_TTL_MS,
  used: false,
});

const pairingFile = (dir: string) => join(dir, "pairing.json");

export function readPairing(dir = TELEGRAM_DIR): Pairing | undefined {
  try {
    const saved = JSON.parse(readFileSync(pairingFile(dir), "utf8"));
    return Number.isSafeInteger(saved?.userId) && Number.isSafeInteger(saved?.chatId) ? saved : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Directory 0700, file 0600, written through a temp file and a rename. */
export function savePairing(dir: string, pairing: Pairing): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const temp = `${pairingFile(dir)}.tmp`;
  rmSync(temp, { force: true });
  writeFileSync(temp, `${JSON.stringify(pairing, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, pairingFile(dir));
}

/** Deletes the pairing; false when there was none. */
export function clearPairing(dir = TELEGRAM_DIR): boolean {
  const had = readPairing(dir) !== undefined;
  rmSync(pairingFile(dir), { force: true });
  return had;
}

/** The update's sender and chat: a message, an edited message or a button press. */
const origin = (update: Update): { from?: User; chat?: Chat } => {
  const message = update.message ?? update.edited_message;
  if (message) return { from: message.from, chat: message.chat };
  return { from: update.callback_query?.from, chat: update.callback_query?.message?.chat };
};

/** Only the paired user, in the paired private chat. */
export function isAllowed(update: Update, pairing: Pairing | undefined): boolean {
  const { from, chat } = origin(update);
  return !!pairing && chat?.type === "private" && from?.id === pairing.userId && chat.id === pairing.chatId;
}

/** `/pair <code>` or `/pair@<bot> <code>` with exactly this code, in a private chat. */
const pairsWith = (update: Update, code: string) => {
  const message = update.message;
  const typed = message?.text?.trim().match(/^\/pair(?:@\w+)?\s+(\S+)$/)?.[1];
  return message?.chat.type === "private" && !!message.from && typed === code;
};

/**
 * Long-polls getUpdates (messages only) until `/pair <code>` arrives, the code expires or `signal` aborts. Every update
 * it reads is confirmed (offset), the match too; others are ignored without a reply. Until TG-2's shared poller.
 */
export async function waitForPair(client: BotClient, code: PairCode, options: { dir?: string; signal?: AbortSignal; pollSeconds?: number } = {}): Promise<PairResult> {
  const { dir = TELEGRAM_DIR, signal, pollSeconds = POLL_SECONDS } = options;
  if (code.used) return { status: "used" };
  let offset: number | undefined;
  const confirm = (next: number) => client.call("getUpdates", { offset: next, timeout: 0, limit: 1, allowed_updates: ["message"] }, { signal });
  try {
    for (;;) {
      if (signal?.aborted) return { status: "aborted" };
      const left = code.expiresAt - Date.now();
      if (left <= 0) {
        // The last batch read is confirmed, so TG-2's poller never sees it again.
        if (offset !== undefined) await confirm(offset);
        return { status: "expired" };
      }
      const timeout = Math.min(pollSeconds, Math.ceil(left / 1000));
      const updates = await client.call<Update[]>("getUpdates", { offset, timeout, allowed_updates: ["message"] }, { timeoutMs: (timeout + 10) * 1000, signal });
      let match: Update | undefined;
      for (const update of updates) {
        offset = update.update_id + 1;
        if (!match && Date.now() <= code.expiresAt && pairsWith(update, code.code)) match = update;
      }
      if (!match) continue;
      // A cancel (new pair, revoke) that landed with this batch: nothing is written.
      if (signal?.aborted) return { status: "aborted" };
      code.used = true;
      const { from, chat } = match.message as Required<Message>;
      const pairing: Pairing = { userId: from.id, chatId: chat.id, ...(from.username ? { username: from.username } : {}), pairedAt: new Date().toISOString() };
      savePairing(dir, pairing);
      try {
        // Confirms the batch the match came in, then says so in the chat.
        await confirm(offset!);
        await client.call("sendMessage", { chat_id: chat.id, text: PAIRED_REPLY }, { signal });
      } catch (error) {
        if (signal?.aborted) return { status: "aborted" };
        return { status: "paired", pairing, replyError: (error as Error).message };
      }
      return { status: "paired", pairing };
    }
  } catch (error) {
    if (signal?.aborted) return { status: "aborted" };
    throw error;
  }
}
