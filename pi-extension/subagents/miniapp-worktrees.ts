/**
 * MA-16: worktrees and branches in the Mini App (docs/miniapp.md#worktrees-and-branches-ma-16). The TUI's Worktrees
 * tab's source (`flockWorktrees`) and prunable rule (`keepReason`), as rows with basenames only and keys bound to the
 * session, the worktree's real path and its branch; cached off the snapshot's push (an async scan: git never blocks
 * Pi's event loop). rv-62: a `prune-request` is Pi's own: the operator's guarded confirm is the gate, each confirmed
 * key is checked again against a fresh, complete scan and removed with flock's checked prune (the TUI's), else skipped
 * with why; the result is a receipt. No LLM in the deletion path.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import type { PruneReceipt, WorktreeRow } from "../../miniapp/shared/snapshot.ts";
import { keepReason, type FlockWorktree } from "./worktree.ts";

export const WORKTREES_MAX = 50;
/** A list this old is refreshed (in the background) when asked for. */
export const WORKTREES_TTL_MS = 60_000;

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
/** rv-62: a worktree's key: the session, its real path and its branch (a branch replaced at the same path is another key). */
export const worktreeKey = (path: string, branch: string, scope: string) => createHash("sha256").update(`${scope}\0${real(path)}\0${branch}`).digest("hex").slice(0, 12);

const inside = (dir: string, path: string) => dir === path || dir.startsWith(`${path}/`);
/** The rows: the TUI's rule (prunable unless keepReason says why not), the owning child, at most WORKTREES_MAX. */
export function worktreeRows(list: readonly FlockWorktree[], scope: string, owners: ReadonlyArray<{ name: string; cwd: string }>): WorktreeRow[] {
  return list.slice(0, WORKTREES_MAX).map((worktree) => {
    const reason = keepReason(worktree);
    const child = owners.find((owner) => inside(owner.cwd, worktree.path))?.name;
    return {
      key: worktreeKey(worktree.path, worktree.branch, scope), repo: basename(worktree.root), path: `…/${basename(worktree.path)}`, branch: worktree.branch,
      ...(child ? { child } : {}), merged: worktree.merged, ...(worktree.signal ? { signal: worktree.signal } : {}), clean: !worktree.dirty, prunable: !reason, ...(reason ? { reason } : {}),
    };
  });
}

/**
 * The list, cached: `list()` never runs git (a stale or missing list is refreshed in the background, then `changed`;
 * a failed refresh keeps the last list for display only); `fresh()` scans now and fails when the scan does (a prune
 * is checked against what is, never against the cache). `invalidate()`: the next look refreshes.
 */
export class WorktreeCache {
  private readonly o: { compute: () => Promise<FlockWorktree[]>; ttlMs: number; now: () => number; changed: () => void };
  private value?: { at: number; list: FlockWorktree[] };
  private stale = true;
  private running?: Promise<void>;

  constructor(options: { compute: () => Promise<FlockWorktree[]>; ttlMs?: number; now?: () => number; changed?: () => void }) {
    this.o = { ttlMs: WORKTREES_TTL_MS, now: Date.now, changed: () => {}, ...options };
  }

  list(): FlockWorktree[] {
    if (this.stale || !this.value || this.o.now() - this.value.at >= this.o.ttlMs) this.refreshSoon();
    return this.value?.list ?? [];
  }

  /** A scan now: its list (also kept for display), or its failure. */
  async fresh(): Promise<FlockWorktree[]> {
    const list = await this.o.compute();
    this.value = { at: this.o.now(), list };
    this.stale = false;
    return list;
  }

  invalidate(): void {
    this.stale = true;
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private refreshSoon(): void {
    // Not on the caller's path at all: the scan starts on a later turn (its setup reads the registry, asks tmux).
    this.running ??= new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.fresh()).then(() => this.o.changed(), () => {
      // Kept for display; asked again after the TTL.
      if (this.value) this.value.at = this.o.now();
      this.stale = false;
    }).finally(() => (this.running = undefined));
  }
}

export const NOT_LISTED = "no longer listed (pruned, moved, or its branch changed)";
/**
 * rv-62: the operator's confirmed keys, each checked against a fresh, complete scan (uncapped): found by key (path and
 * branch), it goes through `prune` (flock's checked prune: merged, clean, ignored files, a child in it, its branch,
 * again at removal, never forced) or is skipped with why; not found, it is skipped. A failed scan prunes nothing.
 */
export async function pruneConfirmed(keys: readonly string[], scan: () => Promise<FlockWorktree[]>, scope: string, prune: (worktree: FlockWorktree, steps: string[]) => string | undefined): Promise<{ receipt: Omit<PruneReceipt, "id" | "at"> } | { error: string }> {
  let list: FlockWorktree[];
  try {
    list = await scan();
  } catch (error) {
    return { error: `couldn't check the worktrees now (${String((error as Error).message ?? error).split("\n")[0].slice(0, 120)}): nothing pruned` };
  }
  const byKey = new Map(list.map((worktree) => [worktreeKey(worktree.path, worktree.branch, scope), worktree]));
  const removed: PruneReceipt["removed"] = [];
  const skipped: PruneReceipt["skipped"] = [];
  for (const key of keys) {
    const worktree = byKey.get(key);
    if (!worktree) {
      skipped.push({ key, name: "", reason: NOT_LISTED });
      continue;
    }
    const name = `…/${basename(worktree.path)}`;
    let kept: string | undefined;
    const steps: string[] = [];
    try {
      kept = prune(worktree, steps);
    } catch (error) {
      kept = String((error as Error).message ?? error).slice(0, 160);
    }
    if (kept) skipped.push({ key, name, reason: kept });
    // The prune deleted exactly this tip for this signal (it refuses when either moved since the scan).
    else removed.push({ key, name, ...(worktree.signal && worktree.tip ? { signal: worktree.signal, tip: worktree.tip } : {}), ...(steps.length ? { steps } : {}) });
  }
  return { receipt: { removed, skipped } };
}
