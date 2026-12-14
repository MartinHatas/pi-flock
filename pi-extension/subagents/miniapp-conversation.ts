import { createHash } from "node:crypto";
import { CONVERSATION_ITEMS, CONVERSATION_MAX_BYTES, CONVERSATION_TEXT_MAX, type ConversationArtifact, type ConversationItem } from "../../miniapp/shared/snapshot.ts";
import { redactForRelay } from "../telegram/snapshot-redact.ts";
import { scrubBlock } from "./miniapp-snapshot.ts";

/**
 * MA-1: the lead's conversation for the Mini App, from its session branch: what the user said (typed in the TUI, or
 * sent from Telegram or the app, as its source marker says) and the lead's final text of each turn, the one TG-4 sends:
 * an assistant message that ended the turn (not `toolUse`), its text parts only. Tool calls, their results, thinking,
 * the text between tool calls and flock's own messages (reports, notes) never go. Redacted, then cut.
 */

/** A session entry left just before a remote user message: where it came from, by a digest of its text (not the text). */
export const MESSAGE_SOURCE_ENTRY = "flock-message-source";
export type MessageSourceMarker = { v: 1; source: "telegram" | "miniapp"; digest: string };
const digest = (text: string) => createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
export const sourceMarker = (text: string, source: MessageSourceMarker["source"]): MessageSourceMarker => ({ v: 1, source, digest: digest(text) });

type Entry = { type: string; timestamp?: string; customType?: string; data?: unknown; message?: { role?: string; content?: unknown; stopReason?: string; timestamp?: number } };
type Part = { type?: string; text?: string };

const partsText = (content: unknown) => (typeof content === "string" ? content : Array.isArray(content) ? (content as Part[]).filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : "").trim();

/** Every item of the branch, oldest first, as written (not redacted yet). */
export function conversationItems(branch: readonly Entry[]): ConversationItem[] {
  const markers: MessageSourceMarker[] = [];
  const items: ConversationItem[] = [];
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === MESSAGE_SOURCE_ENTRY) {
      const marker = entry.data as MessageSourceMarker | undefined;
      if (marker?.digest) markers.push(marker);
      continue;
    }
    const message = entry.type === "message" ? entry.message : undefined;
    if (!message) continue;
    const at = typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp ?? "") || 0;
    if (message.role === "user") {
      const text = partsText(message.content) || (Array.isArray(message.content) && message.content.length ? "(image)" : "");
      if (!text) continue;
      // Its own marker only, used once: the same words typed again later are the TUI's.
      const mine = markers.findIndex((marker) => marker.digest === digest(text));
      items.push({ at, role: "user", source: mine >= 0 ? markers.splice(mine, 1)[0].source : "tui", text });
    } else if (message.role === "assistant" && message.stopReason !== "toolUse") {
      const text = partsText(message.content);
      if (text) items.push({ at, role: "lead", text });
    }
  }
  return items;
}

/** The `conversation` artifact: the last CONVERSATION_ITEMS before `before`, each redacted then cut, ≤ 64 KB as sent. */
export function conversationArtifact(branch: readonly Entry[], { before, secrets = [] }: { before?: number; secrets?: readonly string[] } = {}): ConversationArtifact {
  const all = conversationItems(branch).filter((item) => before === undefined || item.at < before);
  const items = all.slice(-CONVERSATION_ITEMS).map((item) => ({ ...item, text: scrubBlock(item.text, secrets, CONVERSATION_TEXT_MAX) }));
  let truncated = all.length > items.length;
  // Measured as the relay gets it (serialized, redacted, UTF-8); the oldest go first.
  while (items.length > 1 && Buffer.byteLength(redactForRelay(JSON.stringify({ kind: "conversation", items, truncated: true }))) > CONVERSATION_MAX_BYTES) {
    items.shift();
    truncated = true;
  }
  return { kind: "conversation", items, ...(truncated ? { truncated: true } : {}) };
}
