import { createHash } from "node:crypto";
import { CONVERSATION_ITEMS, CONVERSATION_MAX_BYTES, CONVERSATION_TEXT_MAX, type ConversationArtifact, type ConversationItem } from "../../miniapp/shared/snapshot.ts";
import { relayBytes } from "../telegram/snapshot-redact.ts";
import { scrubBlock } from "./miniapp-snapshot.ts";

/**
 * MA-1: the lead's conversation for the Mini App, from its session branch. rv-45: only what the operator said and the
 * lead's completed replies leave Pi.
 * - A user message goes only when a source marker vouches for it: left at input time with a digest of the text as
 *   typed (the TUI's, from Pi's `input` event, before skill and template expansion) or as sent (Telegram's and the
 *   app's steers). A skill's or template's expansion, flock's own prompts, anything injected and older history have
 *   none (or one that doesn't match the stored text): they never go.
 * - A lead reply goes when it completed a turn (`stopReason: "stop"`): never a tool call's turn, an aborted or failed
 *   attempt, or one Pi omitted from the model's context (a recovery); its text parts only, never thinking.
 * Redacted, then cut.
 */

/** A session entry left at input time: where a user message came from, by a digest of its text (not the text). */
export const MESSAGE_SOURCE_ENTRY = "flock-message-source";
/** rv-53 `display`: what the app shows instead of the text (a launch request without its local path). */
export type MessageSourceMarker = { v: 1; source: "tui" | "telegram" | "miniapp"; digest: string; display?: string };
const digest = (text: string) => createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
export const sourceMarker = (text: string, source: MessageSourceMarker["source"]): MessageSourceMarker => ({ v: 1, source, digest: digest(text) });

type Entry = {
  type: string; id?: string; timestamp?: string; customType?: string; data?: unknown; targetId?: string; replacement?: { content: unknown } | null;
  message?: { role?: string; content?: unknown; stopReason?: string; timestamp?: number };
};
type Part = { type?: string; text?: string };

const partsText = (content: unknown) => (typeof content === "string" ? content : Array.isArray(content) ? (content as Part[]).filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : "").trim();

/** TG-10: the digest a remote message is known by until an agent run takes it in (takeRemote). */
export const messageDigest = digest;

/**
 * TG-10: whether an agent run's `messages` hold a user message Telegram or the app sent (its digest in `pending`);
 * each digest found is taken out, so one message counts for one run only.
 */
export function takeRemote(messages: readonly { role?: string; content?: unknown }[] | undefined, pending: string[]): boolean {
  let found = false;
  for (const message of messages ?? []) {
    const at = message?.role === "user" ? pending.indexOf(digest(partsText(message.content))) : -1;
    if (at < 0) continue;
    pending.splice(at, 1);
    found = true;
  }
  return found;
}

/** Every item of the branch, oldest first, as written (not redacted yet). */
export function conversationItems(branch: readonly Entry[]): ConversationItem[] {
  // Pi's context edits: an omitted entry (a recovered attempt) never goes; a replaced one goes as replaced.
  const edits = new Map(branch.filter((entry) => entry.type === "context_edit" && entry.targetId).map((entry) => [entry.targetId!, entry.replacement ?? null]));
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
    const edit = entry.id ? edits.get(entry.id) : undefined;
    if (edit === null) continue;
    const content = edit ? edit.content : message.content;
    const at = typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp ?? "") || 0;
    if (message.role === "user") {
      const text = partsText(content);
      // Its own marker only, used once: unvouched text (an expansion, an injected or generated prompt) stays here.
      const mine = text ? markers.findIndex((marker) => marker.digest === digest(text)) : -1;
      if (mine >= 0) {
        const marker = markers.splice(mine, 1)[0];
        items.push({ at, role: "user", source: marker.source, text: typeof marker.display === "string" ? marker.display : text });
      }
    } else if (message.role === "assistant" && message.stopReason === "stop") {
      const text = partsText(content);
      if (text) items.push({ at, role: "lead", text });
    }
  }
  return items;
}

/**
 * The `conversation` artifact: the last CONVERSATION_ITEMS before `before`, each redacted with the upload's own
 * `secrets` then cut, at most 64 KB as the relay gets it (the oldest go first).
 */
export function conversationArtifact(branch: readonly Entry[], { before, secrets = [] }: { before?: number; secrets?: readonly (string | undefined)[] } = {}): ConversationArtifact {
  const all = conversationItems(branch).filter((item) => before === undefined || item.at < before);
  const items = all.slice(-CONVERSATION_ITEMS).map((item) => ({ ...item, text: scrubBlock(item.text, secrets, CONVERSATION_TEXT_MAX) }));
  let truncated = all.length > items.length;
  while (items.length > 1 && relayBytes({ kind: "conversation", items, truncated: true }, secrets) > CONVERSATION_MAX_BYTES) {
    items.shift();
    truncated = true;
  }
  return { kind: "conversation", items, ...(truncated ? { truncated: true } : {}) };
}
