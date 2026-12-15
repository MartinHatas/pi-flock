/**
 * MA-14: cost and usage from Pi's own accounting (miniapp/shared/cost.ts): each entry's `usage.cost.total` as Pi's
 * footer sums it (footer.ts sessionCost), by time, for the lead (its session entries) and each child (its session file,
 * read as it grows); today and this week in the operator's zone; the budget alerts, once per period and level.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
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
/** Today and this week of these items. */
export function costRow(items: readonly CostItem[], starts: Pick<Starts, "day" | "week">): CostRow {
  let today = 0;
  let week = 0;
  let unpriced = false;
  for (const item of items) {
    if (item.at < starts.week) continue;
    week += item.cost;
    if (item.at >= starts.day) today += item.cost;
    unpriced ||= item.unpriced;
  }
  return { today: round(today), week: round(week), ...(unpriced ? { unpriced: true as const } : {}) };
}

/**
 * A session file's costs, read as it grows: only the bytes since the last read, whole lines only (a partial line waits).
 * A file that shrank or was replaced is read again from the start.
 */
export class SessionFileCosts {
  private readonly files = new Map<string, { offset: number; rest: string; items: CostItem[]; ino: number }>();

  items(file: string): CostItem[] {
    let fd: number;
    try {
      fd = openSync(file, "r");
    } catch {
      this.files.delete(file);
      return [];
    }
    try {
      const stat = fstatSync(fd);
      let known = this.files.get(file);
      if (!known || known.ino !== stat.ino || stat.size < known.offset) known = { offset: 0, rest: "", items: [], ino: stat.ino };
      if (stat.size > known.offset) {
        const buffer = Buffer.alloc(stat.size - known.offset);
        const read = readSync(fd, buffer, 0, buffer.length, known.offset);
        known.offset += read;
        const text = known.rest + buffer.subarray(0, read).toString("utf8");
        const lines = text.split("\n");
        known.rest = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            known.items.push(...entryCosts([JSON.parse(line)]));
          } catch {} // A torn or foreign line: skipped, as Pi skips it.
        }
      }
      this.files.set(file, known);
      return known.items;
    } finally {
      closeSync(fd);
    }
  }
}

/** The snapshot's `cost`: the lead, its children by this week's cost, the total, the budget and the alert now. */
export function buildCost(input: { lead: readonly CostItem[]; contextPct?: number; children: ReadonlyArray<{ name: string; items: readonly CostItem[] }>; now: number; tz: string; budget?: Budget }): SnapshotCost {
  const starts = periodStarts(input.now, input.tz);
  const lead = costRow(input.lead, starts);
  const children = input.children.map(({ name, items }) => ({ name, ...costRow(items, starts) })).sort((a, b) => b.week - a.week || b.today - a.today);
  const rows = [lead, ...children];
  const total: CostRow = {
    today: round(rows.reduce((sum, row) => sum + row.today, 0)), week: round(rows.reduce((sum, row) => sum + row.week, 0)),
    ...(rows.some((row) => row.unpriced) ? { unpriced: true as const } : {}),
  };
  const budget = input.budget && (input.budget.daily || input.budget.weekly) ? { ...(input.budget.daily ? { daily: input.budget.daily } : {}), ...(input.budget.weekly ? { weekly: input.budget.weekly } : {}) } : undefined;
  const alert = budgetAlert(total, budget);
  return {
    lead: { ...lead, ...(input.contextPct !== undefined ? { contextPct: input.contextPct } : {}) },
    children, total, currency: "USD", tz: input.tz, ...(budget ? { budget } : {}), ...(alert ? { alert } : {}),
  };
}

/**
 * The budget's warnings: each level (80 %, 100 %) of each period once. `fired`: the keys already sent
 * (`daily:2026-12-16:80`, kept in the session: a reload doesn't ring again); `mark` keeps a new one. A jump past both
 * levels sends the 100 % only (both are marked).
 */
export class BudgetAlerts {
  private readonly fired: Set<string>;
  private readonly mark: (key: string) => void;

  constructor(fired: readonly string[], mark: (key: string) => void) {
    this.fired = new Set(fired);
    this.mark = mark;
  }

  /** The alerts to send now (the highest new level per period). */
  check(cost: SnapshotCost, starts: Starts): BudgetAlert[] {
    const send: BudgetAlert[] = [];
    for (const period of ["daily", "weekly"] as const) {
      const limit = cost.budget?.[period];
      const spent = period === "daily" ? cost.total.today : cost.total.week;
      const level = budgetLevel(spent, limit);
      if (!level) continue;
      const key = (at: 80 | 100) => `${period}:${period === "daily" ? starts.dayKey : starts.weekKey}:${at}`;
      const levels = ([80, 100] as const).filter((at) => at <= level && !this.fired.has(key(at)));
      if (!levels.length) continue;
      for (const at of levels) {
        this.fired.add(key(at));
        this.mark(key(at));
      }
      send.push({ period, level: levels.at(-1)!, spent, limit: limit! });
    }
    return send;
  }
}
