import type { DiffFile } from "../shared/snapshot.ts";
import type { DiffComment } from "../shared/diff-order.ts";
import type { Pending } from "./model.ts";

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

/** When the drafts were cleared on this device (a marker with no comments), unless that was over 24 h ago. */
function clearedAt(raw: string | null | undefined, now: number): number | undefined {
  try {
    const value = JSON.parse(raw ?? "") as { v?: number; savedAt?: number; comments?: unknown[] };
    return value.v === 1 && typeof value.savedAt === "number" && Array.isArray(value.comments) && !value.comments.length && now - value.savedAt < DRAFTS_KEEP_MS ? value.savedAt : undefined;
  } catch {
    return undefined;
  }
}

/** Telegram's CloudStorage (Bot API 6.9+): callbacks with an error first. */
export type CloudLike = {
  getItem(key: string, cb: (error: unknown, value?: string) => void): void;
  setItem(key: string, value: string, cb?: (error: unknown, ok?: boolean) => void): void;
  removeItem?(key: string, cb?: (error: unknown, ok?: boolean) => void): void;
};
export type LocalLike = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

/**
 * rv-46: the drafts, in memory, with a copy on this device (localStorage) and one in Telegram's CloudStorage. Every
 * change is written to both; a CloudStorage write or clear that fails says so (`note`) and the device copy stays. On
 * load the newer copy wins. Expired drafts (24 h after the last change) are dropped wherever they are read, and their
 * keys removed.
 */
export class DraftStore {
  private readonly sets = new Map<string, DraftSet>();
  private readonly asked = new Set<string>();
  private readonly notes = new Map<string, string>();
  private readonly o: { cloud?: CloudLike; local?: LocalLike; now: () => number; changed: () => void };
  constructor(o: { cloud?: CloudLike; local?: LocalLike; now: () => number; changed: () => void }) {
    this.o = o;
  }

  /** The drafts, unless expired (then they go, with their keys). */
  get(key: string): DraftSet | undefined {
    const set = this.sets.get(key);
    if (set && this.o.now() - set.savedAt >= DRAFTS_KEEP_MS) {
      this.sets.delete(key);
      this.erase(key);
      return undefined;
    }
    return set;
  }

  note(key: string): string | undefined {
    return this.notes.get(key);
  }

  /** Read once: the device copy at once, CloudStorage's when it answers; the newer wins, an expired one is removed. */
  load(key: string): void {
    if (this.asked.has(key)) return;
    this.asked.add(key);
    let local: string | null | undefined;
    try {
      local = this.o.local?.getItem(key);
    } catch {} // No device storage: CloudStorage's alone.
    // Cleared on this device (even if Telegram's clear failed): an older copy from anywhere stays cleared.
    const cleared = clearedAt(local, this.o.now());
    const take = (raw: string | null | undefined) => {
      const found = decodeDrafts(raw ?? undefined, this.o.now());
      if (!found || (cleared !== undefined && found.savedAt <= cleared)) {
        if (raw && raw !== local) this.eraseCloud(key);
        else if (raw && cleared === undefined) this.erase(key);
        return;
      }
      const have = this.sets.get(key);
      if (!have || found.savedAt > have.savedAt) {
        this.sets.set(key, found);
        this.o.changed();
      }
    };
    take(local);
    this.o.cloud?.getItem(key, (error, value) => (error ? undefined : take(value)));
  }

  /** A change (none: cleared), written everywhere; a write that fails is said, the other copies stay. */
  set(key: string, set: DraftSet | undefined): void {
    if (set) this.sets.set(key, set);
    else this.sets.delete(key);
    this.notes.delete(key);
    const text = set ? encodeDrafts(set) : undefined;
    if (set && text === undefined) this.notes.set(key, "Too many comments to keep on Telegram: kept on this device only.");
    try {
      // Cleared: a marker of when, so a copy Telegram failed to clear never comes back.
      this.o.local?.setItem(key, set ? text ?? JSON.stringify({ v: 1, ...set }) : JSON.stringify({ v: 1, savedAt: this.o.now(), comments: [] }));
    } catch {
      this.notes.set(key, "Couldn't save on this device: kept until the app closes.");
    }
    const failed = (said: string) => (error: unknown) => {
      if (!error) return;
      this.notes.set(key, said.replace("%s", String(error)));
      this.o.changed();
    };
    if (set && text !== undefined) this.o.cloud?.setItem(key, text, failed("Couldn't save to Telegram (%s): kept on this device only."));
    else if (!set) this.eraseCloud(key, failed("Couldn't clear on Telegram (%s): cleared on this device."));
    this.o.changed();
  }

  /** Expired: gone everywhere. */
  private erase(key: string): void {
    try {
      this.o.local?.removeItem(key);
    } catch {}
    this.eraseCloud(key);
  }
  private eraseCloud(key: string, done?: (error: unknown) => void): void {
    if (this.o.cloud?.removeItem) this.o.cloud.removeItem(key, done);
    else this.o.cloud?.setItem(key, "", done);
  }
}

