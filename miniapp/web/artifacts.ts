import type { Artifact } from "../shared/snapshot.ts";

/**
 * TG-7 M3 (rv-44): the app's fetched artifacts, without a DOM (test/miniapp-web-m3.test.ts). Kept a while (a diff or
 * report doesn't change, a timeline does), pruned when they expire and capped (oldest out). A download that failed is
 * an error until Try again; a 404 (the relay keeps artifacts 10 min) asks Pi again once, then is an error.
 */

type What = Artifact["kind"];
// MA-1: a conversation page doesn't change (new turns come with the snapshot's `lead.recent`).
// MA-11: a pane is a moment: kept as a timeline is (a minute), then fetched anew; never stored anywhere else.
const KEEP_MS: Record<What, number> = { diff: 30 * 60_000, report: 30 * 60_000, timeline: 60_000, conversation: 30 * 60_000, pane: 60_000 };

export class ArtifactStore {
  private readonly entries = new Map<string, { artifact: Artifact; what: What; at: number }>();
  private readonly errors = new Map<string, string>();
  private readonly refetched = new Set<string>();
  private readonly now: () => number;
  private readonly max: number;

  constructor({ now = Date.now, max = 12 }: { now?: () => number; max?: number } = {}) {
    this.now = now;
    this.max = max;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Expired entries go. */
  prune(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) if (now - entry.at >= KEEP_MS[entry.what]) this.entries.delete(key);
  }

  get(key: string, what: What): Artifact | undefined {
    this.prune();
    const entry = this.entries.get(key);
    return entry?.what === what ? entry.artifact : undefined;
  }

  error(key: string): string | undefined {
    return this.errors.get(key);
  }

  /** MA-11: forgotten (Peek's Refresh: the view asks Pi for a new capture). */
  drop(key: string): void {
    this.entries.delete(key);
    this.retry(key);
  }

  /** Try again: the error and the one-refetch mark go, so the view asks Pi afresh. */
  retry(key: string): void {
    this.errors.delete(key);
    this.refetched.delete(key);
  }

  /**
   * Fetches it from the relay: `ok` (stored), `refetch` (the relay no longer has it: ask Pi again, once), `failed` (an
   * error to show, retried by `retry`).
   */
  async download(key: string, what: What, get: () => Promise<Artifact | "gone">): Promise<"ok" | "refetch" | "failed"> {
    let found: Artifact | "gone";
    try {
      found = await get();
    } catch (error) {
      this.errors.set(key, `Couldn't download it (${(error as Error).message || "no connection"}).`);
      return "failed";
    }
    if (found === "gone") {
      if (!this.refetched.has(key)) {
        this.refetched.add(key);
        return "refetch";
      }
      this.errors.set(key, "The relay no longer has it (it keeps them 10 min).");
      return "failed";
    }
    this.entries.delete(key);
    this.entries.set(key, { artifact: found, what, at: this.now() });
    this.prune();
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
    return "ok";
  }
}
