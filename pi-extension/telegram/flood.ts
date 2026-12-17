import { join } from "node:path";
import { logLine, readJson, withFileLockSync, writePrivate } from "./files.ts";

/**
 * TG-8: the shared flood gate. A 429 with `retry_after` from Telegram is authoritative for the whole bot: every flock
 * process (each lead shares one bot and one chat) reads `flood.json` before a Bot API call and makes none before
 * `until`. Writes merge under a lock and keep the later `until`, so the order of racing writers doesn't matter.
 * A missing or corrupt file is no gate; a gate never lasts past 48 h from the 429 that set it.
 */

export const FLOOD_FILE = "flood.json";
/** No gate lasts longer than this, whatever the file or a retry_after says. */
export const MAX_FLOOD_MS = 48 * 3_600_000;
/** An `at` this far in the future is no clock skew but a broken file: no gate. */
const SKEW_MS = 60_000;

/** The long poll: Telegram answered it through both bans, so only its own 429 holds it back (`poll`). */
export const POLL_METHOD = "getUpdates";

/**
 * `until`: no call before (epoch ms); `method`: the latest 429's; `at`: the latest 429's time (the 48 h cap counts
 * from it); `since`: when this gate period began; `poll`: rv-68, until when getUpdates waits too (its own 429 only).
 */
export type FloodGate = { until: number; method: string; at: number; since: number; poll?: number };

/** The gate in force at `now`, or undefined (none, over, or a file that isn't one). */
export function readFlood(dir: string, now = Date.now()): FloodGate | undefined {
  let raw: Partial<FloodGate> | undefined;
  try {
    raw = readJson<Partial<FloodGate>>(join(dir, FLOOD_FILE));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const { until, at } = raw;
  if (typeof until !== "number" || typeof at !== "number" || !Number.isFinite(until) || !Number.isFinite(at) || at > now + SKEW_MS) return undefined;
  const capped = Math.min(until, at + MAX_FLOOD_MS);
  if (capped <= now) return undefined;
  const since = typeof raw.since === "number" && Number.isFinite(raw.since) && raw.since <= at ? raw.since : at;
  const poll = typeof raw.poll === "number" && Number.isFinite(raw.poll) ? Math.min(raw.poll, capped) : 0;
  return { until: capped, method: typeof raw.method === "string" ? raw.method : "?", at, since, ...(poll > now ? { poll } : {}) };
}

/**
 * A 429 told us to wait `retryAfterS`: the gate goes to the later of its `until` and now + that (at most 48 h).
 * `opened`: no gate was in force, so this starts a new period (its one telegram.log line is written here).
 */
export function noteFlood(dir: string, method: string, retryAfterS: number, now = Date.now()): { gate: FloodGate; opened: boolean } {
  const result = withFileLockSync(join(dir, `${FLOOD_FILE}.lock`), () => {
    const old = readFlood(dir, now);
    // rv-68: each candidate is capped on its own before the max, so a writer that read its clock earlier never cuts a gate.
    const mine = now + Math.min(Math.max(0, retryAfterS) * 1000, MAX_FLOOD_MS);
    const until = Math.max(old?.until ?? 0, mine);
    const poll = Math.max(old?.poll ?? 0, method === POLL_METHOD ? mine : 0);
    const gate: FloodGate = { until, method, at: Math.max(old?.at ?? 0, now), since: old?.since ?? now, ...(poll ? { poll } : {}) };
    writePrivate(join(dir, FLOOD_FILE), `${JSON.stringify(gate)}\n`);
    return { gate, opened: !old };
  });
  if (result.opened) logLine(dir, `flood control: ${method} got 429, retry after ${retryAfterS} s: no Bot API call from any flock process until ${new Date(result.gate.until).toISOString()}`);
  return result;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** `HH:MM` local time; with the date in front when it isn't today. */
export function clock(ms: number, now = Date.now()): string {
  const at = new Date(ms);
  const hm = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return at.toDateString() === new Date(now).toDateString() ? hm : `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${hm}`;
}

/** What the TUI, status and setup say about a gate. */
export const floodText = (gate: FloodGate, now = Date.now()) => `Telegram paused by flood control until ${clock(gate.until, now)}`;

/** A call failed for the gate (a 429 that set it, or one refused before it went): the gate's one line and warning say it all. */
export const isFlood = (error: unknown): boolean => typeof (error as { floodUntil?: unknown })?.floodUntil === "number";

/** The TUI warning for a gate (each lead shows it once per gate period: topic.ts). */
export const floodWarning = (gate: FloodGate, now = Date.now()) =>
  `${floodText(gate, now)} (a 429 on ${gate.method}): no calls until then; the latest card and topic name go after it, other messages are dropped and counted (details in telegram.log)`;
