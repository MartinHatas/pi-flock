// TG-7: shared Mini App relay fixtures: a test Ed25519 key standing in for Telegram's, signed initData, a snapshot.
import { generateKeyPairSync, sign } from "node:crypto";
import type { Snapshot } from "../miniapp/shared/snapshot.ts";

export const BOT_ID = "8123456789";
export const USER = 42;
export const { publicKey, privateKey } = generateKeyPairSync("ed25519");
export const T0 = 1_800_000_000_000;

/** initData as Telegram signs it for third parties: `<bot_id>:WebAppData`, then the fields but hash and signature, sorted by key. */
export function initData({ user = { id: USER, first_name: "Hat" } as object, authDate = T0 / 1000 - 60, key = privateKey, botId = BOT_ID, extra = {} as Record<string, string> } = {}) {
  const fields: Record<string, string> = { query_id: "AAH", user: JSON.stringify(user), auth_date: String(authDate), ...extra };
  const check = [`${botId}:WebAppData`, ...Object.keys(fields).sort().map((name) => `${name}=${fields[name]}`)].join("\n");
  return new URLSearchParams({ ...fields, hash: "a".repeat(64), signature: sign(null, Buffer.from(check), key).toString("base64url") }).toString();
}

export function snapshot(sessionId: string, over: Partial<Snapshot> = {}): Snapshot {
  return {
    v: 1, sessionId, title: "ABC-1 · api", cwd: "api", updatedAt: T0, switches: { flock: true, autospawn: false, autoclose: true, review: "ask", telegram: "on" },
    goal: { objective: "Ship v2", status: "active", checks: [{ text: "tests", accepted: true }] },
    children: [{ name: "web", profile: "repo", state: "asking", label: "asking · question 2 → YOU", elapsedSec: 61, order: "wo-3", questions: [{ id: "q-2", text: "Ship v1 or v2?", toUser: true }], reviews: [] }],
    feed: [{ at: T0 - 1000, child: "web", kind: "question", text: "web asks YOU: Ship v1 or v2?" }], unread: 1, needsYou: [{ kind: "question", child: "web", text: "Ship v1 or v2?" }],
    ...over,
  };
}
