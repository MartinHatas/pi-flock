import type { DiffFile } from "../shared/snapshot.ts";
import type { DiffComment } from "../shared/diff-order.ts";
import type { Pending } from "./model.ts";
import { SyncedStore, type CloudLike, type LocalLike, type SyncedCodec } from "./synced.ts";

/**
 * MA-2: the diff viewer's comments, without a DOM (test/miniapp-diff-comments.test.ts): line numbers from the hunk
 * headers, the drafts kept per (session, child, commit) for 24 h, what a send leaves of them, the older-commit warning
 * and the confirm. app.ts renders them and keeps the drafts in CloudStorage.
 */

/** A diff line with its number: new-file for `+` and context, old-file for `-`; `anchor` (`n12`, `o11`) is unique in its file. */
export type NumberedLine = { t: "+" | "-" | " "; s: string; line: number; anchor: string; hunk: number; index: number };

export function numberLines(hunks: DiffFile["hunks"]): NumberedLine[] {
  return hunks.flatMap((hunk, h) => {
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk.header);
    let old = Number(head?.[1] ?? 0);
    let now = Number(head?.[2] ?? 0);
    return hunk.lines.map((line, index): NumberedLine => {
      const number = line.t === "-" ? old++ : now++;
      if (line.t === " ") old++;
      return { t: line.t, s: line.s, line: number, anchor: `${line.t === "-" ? "o" : "n"}${number}`, hunk: h, index };
    });
  });
}

/** The line and up to `around` lines either side, within its hunk: the comment sheet's quote. */
export function quoteContext(lines: readonly NumberedLine[], anchor: string, around = 2): NumberedLine[] {
  const at = lines.findIndex((line) => line.anchor === anchor);
  if (at < 0) return [];
  return lines.slice(Math.max(0, at - around), at + around + 1).filter((line) => line.hunk === lines[at].hunk);
}

export type DraftComment = DiffComment & { anchor: string };
/** One diff's drafts; `savedAt`: the last change (they go 24 h after it). */
export type DraftSet = { savedAt: number; comments: DraftComment[] };
export const DRAFTS_KEEP_MS = 24 * 3_600_000;
/** CloudStorage holds at most this many characters per value. */
const CLOUD_VALUE_MAX = 4096;

/** A CloudStorage key for one (session, child, commit): `dc_` and a hash (keys allow `A-Za-z0-9_-`, ≤ 128). */
export function draftsKey(sessionId: string, child: string, commit: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (const char of `${sessionId}\u0000${child}\u0000${commit}`) {
    a = Math.imul(a ^ char.charCodeAt(0), 0x01000193) >>> 0;
    b = Math.imul(b ^ char.charCodeAt(0), 0x85ebca6b) >>> 0;
  }
  return `dc_${a.toString(36)}${b.toString(36)}`;
}

/** A new comment, or its edit (same file and line: kept in its place). */
export function upsertDraft(set: DraftSet | undefined, comment: DraftComment, now: number): DraftSet {
  const comments = set?.comments ?? [];
  const at = comments.findIndex((item) => item.file === comment.file && item.anchor === comment.anchor);
  return { savedAt: now, comments: at < 0 ? [...comments, comment] : comments.map((item, i) => (i === at ? comment : item)) };
}
export function removeDraft(set: DraftSet | undefined, file: string, anchor: string, now: number): DraftSet | undefined {
  const comments = (set?.comments ?? []).filter((item) => item.file !== file || item.anchor !== anchor);
  return comments.length ? { savedAt: now, comments } : undefined;
}
/** For CloudStorage; too long for it: none (kept in memory only, with a warning). */
export function encodeDrafts(set: DraftSet): string | undefined {
  const text = JSON.stringify({ v: 1, ...set });
  return text.length <= CLOUD_VALUE_MAX ? text : undefined;
}
export function decodeDrafts(raw: string | undefined, now: number): DraftSet | undefined {
  try {
    const value = JSON.parse(raw ?? "") as { v?: number; savedAt?: number; comments?: DraftComment[] };
    if (value.v !== 1 || typeof value.savedAt !== "number" || !Array.isArray(value.comments) || !value.comments.length) return;
    if (now - value.savedAt >= DRAFTS_KEEP_MS) return;
    return { savedAt: value.savedAt, comments: value.comments.filter((item) => typeof item?.file === "string" && typeof item.anchor === "string" && typeof item.note === "string") };
  } catch {
    return;
  }
}

/**
 * After a send: only once the order is done, and only the comments it carried, as they were (rv-46: one edited or added
 * while it was on its way stays); anything else keeps them all (its reason shows).
 */
export function draftsAfterSend(current: DraftSet | undefined, sent: readonly DraftComment[], status: Pending["status"]): DraftSet | undefined {
  if (status !== "done" || !current) return current;
  const carried = (item: DraftComment) => sent.some((was) => was.file === item.file && was.anchor === item.anchor && was.note === item.note);
  const comments = current.comments.filter((item) => !carried(item));
  return comments.length === current.comments.length ? current : comments.length ? { ...current, comments } : undefined;
}

/** The child has moved on since this diff: say so once there is a draft on it (sending still works). */
export function olderCommit(diffCommit: string, latest: string | undefined, drafts: number): string | undefined {
  if (!latest || !drafts) return;
  const a = diffCommit.toLowerCase();
  const b = latest.toLowerCase();
  return a.startsWith(b) || b.startsWith(a) ? undefined : `comments are on an older commit (${a.slice(0, 7)}); the child is at ${b.slice(0, 7)}`;
}

const clip = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
};
/** The confirm before sending: the child, the short commit, how many, the first two. */
/** `older`: the child's latest commit when the diff is an older one (warned again here). */
export function diffConfirmText({ child, commit, comments, toLead, older }: { child: string; commit: string; comments: readonly DiffComment[]; toLead: boolean; older?: string }): string {
  const n = comments.length;
  const what = `${n} comment${n === 1 ? "" : "s"}`;
  // Telegram's confirm holds at most 256 characters.
  return clip256([
    toLead ? `Send ${what} to the lead (${child} isn't running)?` : `Send ${what} to ${child} as one order?`,
    `${child} · ${commit.slice(0, 7)}`,
    ...(older ? [`⚠️ older commit: ${child} is at ${older.slice(0, 7)}`] : []),
    ...comments.slice(0, 2).map((item) => `${item.file}:${item.line} · ${clip(item.note, 50)}`),
    ...(n > 2 ? [`and ${n - 2} more`] : []),
  ].join("\n"));
}
const clip256 = (text: string) => (text.length <= 256 ? text : `${text.slice(0, 255)}…`);

/** rv-48: how the drafts are stored (synced.ts): a set, or a marker of when they were cleared; both go after 24 h. */
const draftCodec: SyncedCodec<DraftSet> = {
  encode: (entry) => JSON.stringify({ v: 1, savedAt: entry.savedAt, comments: entry.value?.comments ?? [] }),
  decode(raw, now) {
    try {
      const value = JSON.parse(raw) as { v?: number; savedAt?: number; comments?: unknown[] };
      // Cleared on this device (even if Telegram's clear failed): an older copy from anywhere stays cleared.
      if (value.v === 1 && typeof value.savedAt === "number" && Array.isArray(value.comments) && !value.comments.length) return now - value.savedAt < DRAFTS_KEEP_MS ? { savedAt: value.savedAt } : undefined;
    } catch {
      return undefined;
    }
    const set = decodeDrafts(raw, now);
    return set ? { savedAt: set.savedAt, value: set } : undefined;
  },
  expired: (entry, now) => now - entry.savedAt >= DRAFTS_KEEP_MS,
  notes: { tooLong: "Too many comments to keep on Telegram: kept on this device only." },
};

export type { CloudLike, LocalLike };

/**
 * rv-46/rv-48: the drafts, by (session, child, commit), in memory, on this device and in Telegram's CloudStorage
 * (synced.ts: no cloud write before a cloud read; the newer copy wins; failures said). Expired drafts (24 h after the
 * last change) are dropped wherever they are read.
 */
export class DraftStore {
  private readonly store: SyncedStore<DraftSet>;
  constructor(o: { cloud?: CloudLike; local?: LocalLike; now: () => number; changed: () => void; readTimeoutMs?: number }) {
    this.store = new SyncedStore({ ...o, codec: draftCodec });
  }

  get(key: string): DraftSet | undefined {
    return this.store.get(key);
  }

  note(key: string): string | undefined {
    return this.store.note(key);
  }

  load(key: string): void {
    this.store.load(key);
  }

  /** A change (none: cleared); refused (false) on a fresh device until Telegram's storage has answered (wo-18). */
  set(key: string, set: DraftSet | undefined): boolean {
    return this.store.set(key, set);
  }

  /** May it be edited now (wo-18; synced.ts ready). */
  ready(key: string): boolean {
    return this.store.ready(key);
  }

  /** rv-49: Telegram's read failed or timed out: "this device only" is offered. */
  stuck(key: string): boolean {
    return this.store.stuck(key);
  }
  useDeviceOnly(key: string): void {
    this.store.useDeviceOnly(key);
  }
  retry(key: string): void {
    this.store.retry(key);
  }
}
