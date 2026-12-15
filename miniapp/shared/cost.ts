/**
 * MA-14: what a flock costs (docs/miniapp.md#cost-and-usage-ma-14). Pi's own accounting: the `usage.cost.total` Pi
 * records with each assistant message (and its `usage` entries), summed as its footer sums it, for the lead and each
 * child session Pi still has. Today and this week (from Monday) in the operator's zone. A model without pricing (usage
 * but no cost) is "unpriced": its turns count as unknown, never as a guess. Shared: the relay checks the `budget`
 * action's shape here; the app formats with it.
 */

/** Today and this week, in USD; `unpriced`: this week had usage without a price (the amounts are a floor). */
export type CostRow = { today: number; week: number; unpriced?: true };
export type Budget = { daily?: number; weekly?: number };
/** The app's change: a limit (a positive number), none (null), or as it is (absent). */
export type BudgetChange = { daily?: number | null; weekly?: number | null };
export type BudgetPeriod = "daily" | "weekly";
export type BudgetAlert = { period: BudgetPeriod; level: 80 | 100; spent: number; limit: number };
export type SnapshotCost = {
  lead: CostRow & { contextPct?: number };
  /** By this week's cost, the highest first; closed children too while their session files exist. */
  children: Array<CostRow & { name: string }>;
  total: CostRow;
  currency: "USD";
  /** The zone "today" and "week" are in (MA-12's quiet-hours zone, else the system's). */
  tz: string;
  budget?: Budget;
  /** The highest budget level crossed now (the app's banner). */
  alert?: BudgetAlert;
};
export const BUDGET_MAX = 1_000_000;
export const BUDGET_ENTRY = "flock-budget";

const budgetValue = (value: unknown) => value === undefined || value === null || (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= BUDGET_MAX);
/** The relay's check of a `budget` action: daily and/or weekly, each a positive number (≤ 1,000,000) or null. */
export function budgetShapeProblem(body: Record<string, unknown>): string | undefined {
  const some = body.daily !== undefined || body.weekly !== undefined;
  return some && budgetValue(body.daily) && budgetValue(body.weekly) ? undefined : `budget takes daily and/or weekly: a positive number (at most ${BUDGET_MAX}) or null`;
}
export const budgetOf = (body: Record<string, unknown>): BudgetChange => ({
  ...(body.daily !== undefined ? { daily: body.daily as number | null } : {}),
  ...(body.weekly !== undefined ? { weekly: body.weekly as number | null } : {}),
});

/** Where today and this week began at `now` in `tz` (local midnight; the week from Monday), and their keys (local dates). */
export function periodStarts(now: number, tz: string): { day: number; week: number; dayKey: string; weekKey: string } {
  const local = localDate(now, tz);
  const weekday = (new Date(Date.UTC(local.y, local.m - 1, local.d)).getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(local.y, local.m - 1, local.d - weekday));
  const key = (date: Date) => date.toISOString().slice(0, 10);
  return {
    day: midnight(local.y, local.m, local.d, tz), week: midnight(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate(), tz),
    dayKey: key(new Date(Date.UTC(local.y, local.m - 1, local.d))), weekKey: key(monday),
  };
}

function localParts(at: number, tz: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(at));
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value ?? 0);
  return { y: part("year"), m: part("month"), d: part("day"), h: part("hour") % 24, min: part("minute"), s: part("second") };
}
const localDate = (at: number, tz: string) => localParts(at, tz);
/** The zone's offset at `at` (local wall clock minus UTC), in ms. */
const offsetAt = (at: number, tz: string) => {
  const p = localParts(at, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(at / 1000) * 1000;
};
/** The instant of local midnight of that date (the offset of that moment: DST days too). */
function midnight(y: number, m: number, d: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d);
  let at = wall - offsetAt(wall, tz);
  at = wall - offsetAt(at, tz);
  return at;
}

/** 0, 80 or 100: how much of `limit` is spent. */
export function budgetLevel(spent: number, limit: number | undefined): 0 | 80 | 100 {
  if (!limit) return 0;
  return spent >= limit ? 100 : spent >= limit * 0.8 ? 80 : 0;
}

/** The highest level crossed now: 100 before 80, the week before the day on a tie. */
export function budgetAlert(total: CostRow, budget: Budget | undefined): BudgetAlert | undefined {
  const alerts = (["weekly", "daily"] as const).flatMap((period) => {
    const limit = budget?.[period];
    const spent = period === "daily" ? total.today : total.week;
    const level = budgetLevel(spent, limit);
    return level ? [{ period, level, spent, limit: limit! }] : [];
  });
  return alerts.sort((a, b) => b.level - a.level)[0];
}
