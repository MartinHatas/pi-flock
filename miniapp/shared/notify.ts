/**
 * MA-12: what rings on Telegram, per kind of message, and quiet hours (docs/telegram.md#notifications-ma-12). Kept on Pi
 * (the session's `flock-notify` entry), changed from the app (`notify` action), applied by the TG-4 publisher at send.
 * Shared: the relay checks an action's shape here; Pi checks its values (the time zone, approval and gate never off).
 * TG-10: quiet by default: only what needs you rings; the lead's reply only when you asked from Telegram or the app.
 */

export const NOTIFY_KINDS = ["child-question", "lead-question", "approval", "gate", "lead-reply", "events", "budget"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
/**
 * `ring` (a sound), `silent` (no sound), `off` (not sent to Telegram; the app still shows it). TG-10 `asked`, the lead's
 * reply only: it rings for a turn your Telegram text or Mini App message started or steered, else it isn't sent.
 */
export const NOTIFY_MODES = ["ring", "silent", "asked", "off"] as const;
export type NotifyMode = (typeof NOTIFY_MODES)[number];
/** What a message does when it goes: a mode with `asked` resolved. */
export type SendMode = Exclude<NotifyMode, "asked">;
/** TG-10: the only kind `asked` is for. */
export const ASKED_KIND: NotifyKind = "lead-reply";
/** A decision is needed: ring or silent, never off. */
export const NEEDS_DECISION: ReadonlySet<NotifyKind> = new Set(["approval", "gate"]);
/** Never off, and why: a decision is needed (approval, gate), or MA-14's budget warning must reach you. */
export const NEVER_OFF: ReadonlyMap<NotifyKind, string> = new Map([
  ["approval", "needs a decision"], ["gate", "needs a decision"], ["budget", "must reach you"],
] as Array<[NotifyKind, string]>);
/** `HH:MM` (24 h) local to `tz` (IANA); a window may cross midnight; start and end differ. */
export type QuietHours = { start: string; end: string; tz: string };
export type NotifySettings = { kinds: Record<NotifyKind, NotifyMode>; quiet: QuietHours | null };
/** One change: a kind's mode, or quiet hours (null: none). */
export type NotifyChange = { type: NotifyKind; mode: NotifyMode } | { quiet: QuietHours | null };
export const NOTIFY_ENTRY = "flock-notify";

/** TG-10: also what a broken or unreadable setting falls back to. */
export const DEFAULT_NOTIFY: NotifySettings = {
  kinds: { "child-question": "ring", "lead-question": "ring", approval: "ring", gate: "ring", "lead-reply": "asked", events: "off", budget: "ring" },
  quiet: null,
};
/** TG-10: `flock-notify` entries of this version only; an older one (v1) is ignored, so every session starts at the defaults once. */
export const NOTIFY_VERSION = 2;

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** An IANA name's shape (`Europe/Prague`, `UTC`, `Etc/GMT+1`): the relay's check; Pi asks Intl. */
const TZ_SHAPE = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const has = <T extends string>(list: readonly T[], value: unknown): value is T => (list as readonly unknown[]).includes(value);

/** The relay's check of a `notify` action: exactly one of `type` + `mode`, or `quiet` (null or `{start, end, tz}`). */
export function notifyShapeProblem(body: Record<string, unknown>): string | undefined {
  const perKind = body.type !== undefined || body.mode !== undefined;
  if (perKind === (body.quiet !== undefined)) return "notify takes type and mode, or quiet";
  if (perKind) {
    if (!has(NOTIFY_KINDS, body.type)) return `type must be one of ${NOTIFY_KINDS.join(", ")}`;
    if (!has(NOTIFY_MODES, body.mode)) return "mode must be ring, silent, asked or off";
    return askedProblem(body.type, body.mode);
  }
  if (body.quiet === null) return undefined;
  if (!isObject(body.quiet)) return "quiet must be {start, end, tz} or null";
  const { start, end, tz } = body.quiet;
  if (typeof start !== "string" || !HHMM.test(start) || typeof end !== "string" || !HHMM.test(end)) return "quiet start and end must be HH:MM";
  return typeof tz === "string" && TZ_SHAPE.test(tz) ? undefined : "quiet tz must be an IANA time zone name";
}

/** Only the fields of its kind (what the relay queues). */
export function notifyOf(body: Record<string, unknown>): NotifyChange {
  if (body.quiet !== undefined) {
    const quiet = body.quiet as QuietHours | null;
    return { quiet: quiet ? { start: quiet.start, end: quiet.end, tz: quiet.tz } : null };
  }
  return { type: body.type as NotifyKind, mode: body.mode as NotifyMode };
}

export function validTimeZone(tz: unknown): boolean {
  // rv-57: a string first (Intl takes a missing zone for the host's, and String(null) is a fine-looking "null").
  if (typeof tz !== "string" || !TZ_SHAPE.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Pi's check of the values (never trust the relay): known kinds and modes, approval and gate never off, a real tz. */
export function notifyChangeProblem(change: NotifyChange): string | undefined {
  if ("quiet" in change) {
    if (change.quiet === null) return undefined;
    // rv-57: stored data too: every field a string before any check (never a throw, never a default zone).
    if (!isObject(change.quiet)) return "quiet hours need a start, an end and a time zone";
    const { start, end, tz } = change.quiet as Record<string, unknown>;
    if (typeof start !== "string" || typeof end !== "string" || !HHMM.test(start) || !HHMM.test(end)) return "quiet hours need HH:MM times";
    if (start === end) return "quiet hours need a start and an end that differ";
    return validTimeZone(tz) ? undefined : `unknown time zone: ${String(tz).slice(0, 64)}`;
  }
  if (!has(NOTIFY_KINDS, change.type)) return `unknown kind: ${String(change.type).slice(0, 40)}`;
  if (!has(NOTIFY_MODES, change.mode)) return `unknown mode: ${String(change.mode).slice(0, 20)}`;
  return change.mode === "off" && NEVER_OFF.has(change.type) ? `${change.type} ${NEVER_OFF.get(change.type)}: ring or silent, never off` : askedProblem(change.type, change.mode);
}

/** TG-10: `asked` is the lead reply's only. */
const askedProblem = (kind: NotifyKind, mode: NotifyMode) => (mode === "asked" && kind !== ASKED_KIND ? `asked is for ${ASKED_KIND} only` : undefined);

/** The settings with one change (checked first: notifyChangeProblem). */
export function applyNotify(settings: NotifySettings, change: NotifyChange): NotifySettings {
  return "quiet" in change ? { ...settings, quiet: change.quiet } : { ...settings, kinds: { ...settings.kinds, [change.type]: change.mode } };
}

/** What the change sets, for the audit and the TUI: `notify gate=silent`, `notify quiet=22:00-07:30 Europe/Prague`, `notify quiet=off`. */
export function notifyTarget(change: NotifyChange): string {
  if ("quiet" in change) return `notify quiet=${change.quiet ? `${change.quiet.start}-${change.quiet.end} ${change.quiet.tz}` : "off"}`;
  return `notify ${change.type}=${change.mode}`;
}

/** The change is already so. */
export function notifySame(settings: NotifySettings, change: NotifyChange): boolean {
  if (!("quiet" in change)) return settings.kinds[change.type] === change.mode;
  const a = settings.quiet;
  const b = change.quiet;
  return a === b || (!!a && !!b && a.start === b.start && a.end === b.end && a.tz === b.tz);
}

/**
 * A stored entry's settings (`{v: 2, kinds, quiet}`; TG-10: a v1 entry is none): unknown or bad values fall back to the
 * defaults, never off for a decision, `asked` only for the lead's reply.
 */
export function parseNotify(data: unknown): NotifySettings | undefined {
  if (!isObject(data) || data.v !== NOTIFY_VERSION) return undefined;
  const kinds = { ...DEFAULT_NOTIFY.kinds };
  const saved = isObject(data.kinds) ? data.kinds : {};
  for (const kind of NOTIFY_KINDS) {
    const mode = saved[kind];
    if (has(NOTIFY_MODES, mode) && notifyChangeProblem({ type: kind, mode }) === undefined) kinds[kind] = mode;
  }
  const quiet = isObject(data.quiet) && notifyChangeProblem({ quiet: data.quiet as QuietHours }) === undefined
    ? { start: data.quiet.start as string, end: data.quiet.end as string, tz: data.quiet.tz as string } : null;
  return { kinds, quiet };
}

/** Minutes since local midnight in `tz` at `now` (Intl: DST included). */
export function localMinutes(now: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value ?? 0);
  return (part("hour") % 24) * 60 + part("minute");
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Inside the window: [start, end), across midnight when start > end; an invalid window or tz is never quiet. */
export function inQuiet(quiet: QuietHours | null | undefined, now: number): boolean {
  if (!quiet || notifyChangeProblem({ quiet }) !== undefined) return false;
  const at = localMinutes(now, quiet.tz);
  const start = minutes(quiet.start);
  const end = minutes(quiet.end);
  return start < end ? at >= start && at < end : at >= start || at < end;
}

/** TG-10: `asked` rings when the operator asked (`asked`), else nothing goes; the other modes as they are. */
export const sendMode = (mode: NotifyMode, asked = false): SendMode => (mode === "asked" ? (asked ? "ring" : "off") : mode);

/** What a message of `kind` does now: its mode (`asked`: a reply the operator asked for), a ring silent inside quiet hours. */
export function effectiveMode(settings: NotifySettings, kind: NotifyKind, now: number, asked = false): SendMode {
  const mode = sendMode(settings.kinds[kind], asked);
  return mode === "ring" && inQuiet(settings.quiet, now) ? "silent" : mode;
}
