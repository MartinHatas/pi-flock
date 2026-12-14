import { createPublicKey, verify, type KeyObject } from "node:crypto";

/**
 * TG-7: Telegram Mini App initData, verified the third-party way: no bot token on the relay, only the bot id and
 * Telegram's Ed25519 public key. https://core.telegram.org/bots/webapps#validating-data-for-third-party-use
 *
 * data-check-string: `<bot_id>:WebAppData`, a line feed, then every received field except `hash` and `signature`,
 * sorted by key, as `key=<value>` (values URL-decoded), joined by line feeds. `signature` is the base64url Ed25519
 * signature of it.
 */

/** Telegram's production Ed25519 key (hex), from the doc above ("Production"). Pinned: never read from the environment. */
export const TELEGRAM_PUBLIC_KEY_HEX = "e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d";
/** initData older than this is refused. */
export const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;
/** M2: an action needs initData at most this old (an hour-old open app still reads; it acts only when fresh). */
export const ACTION_MAX_AGE_SEC = 60 * 60;
/** rv-55: closing the goal (`goal complete`) needs a sign-in at most this old: the operator, just now. */
export const CLOSE_GOAL_MAX_AGE_SEC = 10 * 60;
/** A header longer than this is no initData. */
const INIT_DATA_MAX_BYTES = 8 * 1024;
/** auth_date this far ahead of the relay's clock still counts (clock skew). */
const FUTURE_SKEW_SEC = 5 * 60;

/** A raw 32-byte Ed25519 public key as a KeyObject (SPKI DER: a fixed prefix, then the key). */
export const ed25519Key = (raw: Buffer): KeyObject =>
  createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });

export const TELEGRAM_PUBLIC_KEY = ed25519Key(Buffer.from(TELEGRAM_PUBLIC_KEY_HEX, "hex"));

export type InitDataCheck = {
  botId: string;
  allowedUserId: number;
  /** Tests inject their own key; production uses TELEGRAM_PUBLIC_KEY. */
  publicKey?: KeyObject;
  /** ms since the epoch. */
  now?: number;
  /** Oldest auth_date accepted (s): INIT_DATA_MAX_AGE_SEC by default, ACTION_MAX_AGE_SEC for actions. */
  maxAgeSec?: number;
};

/** The data-check-string for `fields` (hash and signature left out). */
export function dataCheckString(botId: string, fields: URLSearchParams): string {
  const lines = [...fields].filter(([key]) => key !== "hash" && key !== "signature").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => `${key}=${value}`);
  return [`${botId}:WebAppData`, ...lines].join("\n");
}

/** The allowed user's id when `initData` is Telegram's, fresh and theirs; undefined for anything else. Never throws. */
export function verifyInitData(initData: string | undefined, { botId, allowedUserId, publicKey = TELEGRAM_PUBLIC_KEY, now = Date.now(), maxAgeSec = INIT_DATA_MAX_AGE_SEC }: InitDataCheck): number | undefined {
  try {
    if (!initData || initData.length > INIT_DATA_MAX_BYTES) return;
    const fields = new URLSearchParams(initData);
    const keys = [...fields.keys()];
    // A repeated key would make the checked string ambiguous.
    if (new Set(keys).size !== keys.length) return;
    const signature = fields.get("signature");
    if (!signature || !/^[A-Za-z0-9_-]+$/.test(signature)) return;
    const bytes = Buffer.from(signature, "base64url");
    if (bytes.length !== 64) return;
    if (!verify(null, Buffer.from(dataCheckString(botId, fields)), publicKey, bytes)) return;
    const authDate = Number(fields.get("auth_date"));
    const age = now / 1000 - authDate;
    if (!Number.isSafeInteger(authDate) || age > maxAgeSec || age < -FUTURE_SKEW_SEC) return;
    const user = JSON.parse(fields.get("user") ?? "null");
    return user?.id === allowedUserId ? allowedUserId : undefined;
  } catch {
    return;
  }
}
