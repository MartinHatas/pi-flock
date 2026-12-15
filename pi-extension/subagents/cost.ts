/**
 * MA-14: cost and usage from Pi's own accounting (miniapp/shared/cost.ts): each entry's `usage.cost.total` as Pi's
 * footer sums it (footer.ts sessionCost), by time, for the lead (its session entries) and each child (its session file);
 * today and this week in the operator's zone; the budget alerts, once per period and level.
 *
 * rv-60: cheap to ask often. Costs go into 15-minute buckets (every zone's midnight is on one), so a period is a few
 * hundred additions; each ledger caches its rows until it changes. The lead's entries are read only when Pi's entry
 * count moved, and only the new ones; a fork's copied entries (older than its header) are its parent's spend, not its
 * own. A child's file is caught up off the caller's path, in bounded chunks; a closed child's file once.
 */
import { promises as fsp, statSync } from "node:fs";
import { budgetAlert, budgetLevel, periodStarts, type Budget, type BudgetAlert, type CostRow, type SnapshotCost } from "../../miniapp/shared/cost.ts";

/** One entry's cost; `unpriced`: it used tokens but Pi had no price for its model (cost 0 or none). */
export type CostItem = { at: number; cost: number; unpriced: boolean };
type Starts = ReturnType<typeof periodStarts>;

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
/** The usage of an entry, as Pi's footer counts it: assistant messages and tool results, `usage` entries, summaries. */
function usageOf(entry: any): any {
  if (entry?.type === "usage" || entry?.type === "branch_summary" || entry?.type === "compaction") return entry.usage;
  return entry?.type === "message" && (entry.message?.role === "assistant" || entry.message?.role === "toolResult") ? entry.message.usage : undefined;
}
const timeOf = (entry: any) => {
  const at = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(at) ? at : num(entry?.message?.timestamp);
};

/** Every entry with usage: when, what it cost, and whether a price was missing. */
export function entryCosts(entries: readonly unknown[]): CostItem[] {
  const items: CostItem[] = [];
  for (const entry of entries) {
    const usage = usageOf(entry);
    if (!usage || typeof usage !== "object") continue;
    const cost = num(usage.cost?.total);
    const tokens = num(usage.input) + num(usage.output) + num(usage.cacheRead) + num(usage.cacheWrite);
    items.push({ at: timeOf(entry), cost, unpriced: cost <= 0 && tokens > 0 });
  }
  return items;
}

/** Micro-dollars: sums of floats stay exact enough to show and compare. */
const round = (value: number) => Math.round(value * 1e6) / 1e6;
/** Every zone's offset is a multiple of 15 minutes: a local midnight is a bucket's start. */
export const BUCKET_MS = 15 * 60_000;
/** Buckets older than this can't be in this week, in any zone. */
const KEEP_MS = 9 * 24 * 3_600_000;

/** One source's costs by 15-minute bucket; its rows cached until it changes or the period does. */
export class CostLedger {
  private readonly buckets = new Map<number, { cost: number; unpriced: boolean }>();
  private version = 0;
  private cached?: { version: number; day: number; week: number; row: CostRow };

  add(items: readonly CostItem[]): void {
    for (const item of items) {
      const key = Math.floor(item.at / BUCKET_MS);
      const bucket = this.buckets.get(key);
      if (bucket) {
        bucket.cost += item.cost;
        bucket.unpriced ||= item.unpriced;
      } else this.buckets.set(key, { cost: item.cost, unpriced: item.unpriced });
    }
    if (items.length) this.version++;
  }

  row(starts: Pick<Starts, "day" | "week">): CostRow {
    const cached = this.cached;
    if (cached && cached.version === this.version && cached.day === starts.day && cached.week === starts.week) return cached.row;
    let today = 0;
    let week = 0;
    let unpriced = false;
    let unpricedToday = false;
    const weekKey = Math.floor(starts.week / BUCKET_MS);
    const dayKey = Math.floor(starts.day / BUCKET_MS);
    for (const [key, bucket] of this.buckets) {
      if (key < weekKey) {
        if ((key + 1) * BUCKET_MS < starts.week - KEEP_MS) this.buckets.delete(key);
        continue;
      }
      week += bucket.cost;
      unpriced ||= bucket.unpriced;
      if (key >= dayKey) {
        today += bucket.cost;
        unpricedToday ||= bucket.unpriced;
      }
    }
    const row: CostRow = { today: round(today), week: round(week), ...(unpriced ? { unpriced: true as const } : {}), ...(unpricedToday ? { unpricedToday: true as const } : {}) };
    this.cached = { version: this.version, day: starts.day, week: starts.week, row };
    return row;
  }
}

/** Today and this week of these items. */
export function costRow(items: readonly CostItem[], starts: Pick<Starts, "day" | "week">): CostRow {
  const ledger = new CostLedger();
  ledger.add(items);
  return ledger.row(starts);
}

/** What the lead's session manager offers (Pi's: `getEntryCount` doesn't copy the entries). */
export type LeadSession = { getSessionId?(): string; getEntryCount?(): number; getEntries?(): unknown[]; getBranch(): unknown[]; getHeader?(): { timestamp?: string; parentSession?: string } | null };

/**
 * The lead's ledger: the entries appended since the last look, only when Pi's count moved. rv-60: in a fork (its header
 * names a parent session), the entries it copied (older than the fork) are the parent's spend: only its own count.
 */
export class LeadCosts {
  private session?: string;
  private seen = 0;
  private from = -Infinity;
  ledger = new CostLedger();

  update(session: LeadSession): CostLedger {
    const id = session.getSessionId?.();
    if (id !== this.session) {
      this.session = id;
      this.seen = 0;
      this.ledger = new CostLedger();
      const header = session.getHeader?.();
      const forkedAt = header?.parentSession && header.timestamp ? Date.parse(header.timestamp) : NaN;
      this.from = Number.isFinite(forkedAt) ? forkedAt : -Infinity;
    }
    const count = session.getEntryCount?.();
    if (count !== undefined && count === this.seen) return this.ledger;
    const entries = session.getEntries?.() ?? session.getBranch();
    if (entries.length < this.seen) {
      this.seen = 0;
      this.ledger = new CostLedger();
    }
    this.ledger.add(entryCosts(entries.slice(this.seen)).filter((item) => item.at >= this.from));
    this.seen = entries.length;
    return this.ledger;
  }
}

/**
 * Children's session files: each a ledger, caught up off the caller's path (one file at a time, CHUNK bytes per read,
 * yielding between reads); `changed` once new costs are in. A running child's file is checked for growth (a stat) on
 * each look; a closed child's is read once. A file that shrank or was replaced is read again from the start.
 */
export class SessionFileCosts {
  private readonly files = new Map<string, { offset: number; rest: string; ledger: CostLedger; ino: number; done: boolean }>();
  private readonly queue: string[] = [];
  private running?: Promise<void>;
  private readonly chunk: number;
  private readonly changed: () => void;
  /** Bytes read so far (tests: a warm look reads none). */
  bytesRead = 0;

  constructor(options: { chunkBytes?: number; changed?: () => void } = {}) {
    this.chunk = options.chunkBytes ?? 256 * 1024;
    this.changed = options.changed ?? (() => {});
  }

  /** The file's ledger as far as it is read; `live`: a running child's (it may grow). */
  ledger(file: string, live = true): CostLedger {
    let known = this.files.get(file);
    if (!known) {
      known = { offset: 0, rest: "", ledger: new CostLedger(), ino: -1, done: false };
      this.files.set(file, known);
      this.enqueue(file);
    } else if (live || !known.done) {
      let size = -1;
      let ino = -1;
      try {
        const stat = statSync(file);
        size = stat.size;
        ino = stat.ino;
      } catch {}
      if (size < 0) return known.ledger;
      if (ino !== known.ino || size !== known.offset) this.enqueue(file);
    }
    return known.ledger;
  }

  /** Settles when no catch-up runs. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private enqueue(file: string): void {
    if (!this.queue.includes(file)) this.queue.push(file);
    this.running ??= this.drain().finally(() => (this.running = undefined));
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      const file = this.queue.shift()!;
      if (await this.catchUp(file)) this.changed();
    }
  }

  /** Reads what is new in the file, a chunk at a time; true when costs were added. */
  private async catchUp(file: string): Promise<boolean> {
    const known = this.files.get(file);
    if (!known) return false;
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(file, "r");
    } catch {
      known.done = true;
      return false;
    }
    let added = false;
    try {
      const stat = await handle.stat();
      if (stat.ino !== known.ino || stat.size < known.offset) Object.assign(known, { offset: 0, rest: "", ledger: known.ino === -1 ? known.ledger : new CostLedger(), ino: stat.ino });
      const buffer = Buffer.alloc(this.chunk);
      while (known.offset < stat.size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(this.chunk, stat.size - known.offset), known.offset);
        if (!bytesRead) break;
        known.offset += bytesRead;
        this.bytesRead += bytesRead;
        const lines = (known.rest + buffer.subarray(0, bytesRead).toString("utf8")).split("\n");
        known.rest = lines.pop() ?? "";
        const items: CostItem[] = [];
        for (const line of lines) {
          // Only lines that can hold usage are parsed (a session file is mostly messages without it).
          if (!line.includes('"usage"')) continue;
          try {
            items.push(...entryCosts([JSON.parse(line)]));
          } catch {} // A torn or foreign line: skipped, as Pi skips it.
        }
        if (items.length) {
          known.ledger.add(items);
          added = true;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      known.done = true;
    } finally {
      await handle.close();
    }
    return added;
  }
}

/** The snapshot's `cost`: the lead, its children by this week's cost, the total, the budget and the alert now. */
export function buildCost(input: { lead: CostLedger | readonly CostItem[]; contextPct?: number; children: ReadonlyArray<{ name: string; ledger?: CostLedger; items?: readonly CostItem[] }>; now: number; tz: string; budget?: Budget }): SnapshotCost {
  const starts = periodStarts(input.now, input.tz);
  const rowOf = (source: CostLedger | readonly CostItem[] | undefined) => (source instanceof CostLedger ? source.row(starts) : costRow(source ?? [], starts));
  const lead = rowOf(input.lead);
  const children = input.children.map(({ name, ledger, items }) => ({ name, ...rowOf(ledger ?? items) })).sort((a, b) => b.week - a.week || b.today - a.today);
  const rows = [lead, ...children];
  const total: CostRow = {
    today: round(rows.reduce((sum, row) => sum + row.today, 0)), week: round(rows.reduce((sum, row) => sum + row.week, 0)),
    ...(rows.some((row) => row.unpriced) ? { unpriced: true as const } : {}),
    ...(rows.some((row) => row.unpricedToday) ? { unpricedToday: true as const } : {}),
  };
  const budget = input.budget && (input.budget.daily || input.budget.weekly) ? { ...(input.budget.daily ? { daily: input.budget.daily } : {}), ...(input.budget.weekly ? { weekly: input.budget.weekly } : {}) } : undefined;
  const alert = budgetAlert(total, budget);
  return {
    lead: { ...lead, ...(input.contextPct !== undefined ? { contextPct: input.contextPct } : {}) },
    children, total, currency: "USD", tz: input.tz, ...(budget ? { budget } : {}), ...(alert ? { alert } : {}),
  };
}

/** An alert to send, with the keys it settles (a jump past both levels settles the 80 % one too). */
export type DueAlert = BudgetAlert & { keys: string[] };

/**
 * The budget's warnings: each level (80 %, 100 %) of each period once. `fired`: the keys already sent
 * (`daily:2026-12-16:80`, kept in the session: a reload doesn't ring again). rv-60: a key is spent only once its
 * message went (`sent`); while it is on its way it isn't due again; one not sent (`failed`, or nothing to send it
 * through) stays due.
 */
export class BudgetAlerts {
  private readonly fired: Set<string>;
  private readonly flying = new Set<string>();

  constructor(fired: readonly string[]) {
    this.fired = new Set(fired);
  }

  /** What is due now: the highest unsent level per period. */
  due(cost: SnapshotCost, starts: Starts): DueAlert[] {
    const due: DueAlert[] = [];
    for (const period of ["daily", "weekly"] as const) {
      const limit = cost.budget?.[period];
      const spent = period === "daily" ? cost.total.today : cost.total.week;
      const level = budgetLevel(spent, limit);
      if (!level) continue;
      const key = (at: 80 | 100) => `${period}:${period === "daily" ? starts.dayKey : starts.weekKey}:${at}`;
      const keys = ([80, 100] as const).filter((at) => at <= level && !this.fired.has(key(at))).map(key);
      if (!keys.length || keys.some((item) => this.flying.has(item))) continue;
      due.push({ period, level, spent, limit: limit!, keys });
    }
    return due;
  }

  sending(keys: readonly string[]): void {
    for (const key of keys) this.flying.add(key);
  }

  sent(keys: readonly string[]): void {
    for (const key of keys) {
      this.flying.delete(key);
      this.fired.add(key);
    }
  }

  failed(keys: readonly string[]): void {
    for (const key of keys) this.flying.delete(key);
  }
}

/**
 * rv-60: one round of the budget's warnings. `send` gives the message to Telegram: a promise of whether it went, or
 * undefined when nothing publishes (then nothing is spent: it is due again next time). `persist` keeps a sent key.
 * `notice` tells the TUI (once per key in this process). Resolves when the sends settled.
 */
export async function ringBudget(alerts: BudgetAlerts, cost: SnapshotCost, starts: Starts, io: { text: (alert: BudgetAlert) => string; send: (text: string) => Promise<boolean> | undefined; persist: (key: string) => void; notice?: (text: string, key: string) => void }): Promise<void> {
  const sends: Promise<void>[] = [];
  for (const alert of alerts.due(cost, starts)) {
    const text = io.text(alert);
    io.notice?.(text, alert.keys.at(-1)!);
    const sending = io.send(text);
    if (!sending) continue;
    alerts.sending(alert.keys);
    sends.push(sending.then((ok) => {
      if (!ok) return alerts.failed(alert.keys);
      alerts.sent(alert.keys);
      for (const key of alert.keys) io.persist(key);
    }, () => alerts.failed(alert.keys)));
  }
  await Promise.all(sends);
}
