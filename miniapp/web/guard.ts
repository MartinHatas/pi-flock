/**
 * MA-6: the second confirmation, client-side only. The relay and Pi decide nothing from it: the real gate stays
 * Telegram's signed initData and the pairing (docs/miniapp.md#audit-trail-and-second-confirmation-ma-6).
 *
 * Risky actions (decline a launch, stop the lead, close a child, launch; any action marked risky) are confirmed
 * (`showConfirm`, with what they do), then need Telegram's biometrics when the device has them and access is granted
 * (asked once), else a 1.5 s hold for close and stop. With "Require biometrics for approvals" on, an approval or an
 * answer needs the biometrics too, else a confirm. A cancel or a failure anywhere sends nothing.
 */

/** Telegram's BiometricManager (Bot API 7.2+), as far as used here. */
export type BiometricLike = {
  isInited?: boolean;
  isBiometricAvailable?: boolean;
  isAccessRequested?: boolean;
  isAccessGranted?: boolean;
  init(cb?: () => void): void;
  requestAccess(params: { reason?: string }, cb?: (granted: boolean) => void): void;
  authenticate(params: { reason?: string }, cb?: (ok: boolean, token?: string) => void): void;
};

/** rv-55 `goal-complete`: closing the goal (the relay also wants a sign-in at most 10 min old). */
export const RISKY = new Set(["decline", "stop", "close", "launch", "goal-complete", "prune"]);
/** Risky and destructive (MA-8: or starting work): without biometrics, a hold as well as the confirm (not a single tap). */
export const HOLD_KINDS = new Set(["close", "stop", "launch", "goal-complete", "prune"]);
export const HOLD_MS = 1_500;
const APPROVALS = new Set(["approve", "answer"]);

/** What a body asks for, in these terms: a launch declined is `decline`. */
export const guardKind = (body: { kind: string; yes?: boolean; op?: string }) =>
  body.kind === "approve" && body.yes === false ? "decline" : body.kind === "launch-request" ? "launch" : body.kind === "prune-request" ? "prune" : body.kind === "goal" && body.op === "complete" ? "goal-complete" : body.kind;

export type GuardDeps = {
  bio?: BiometricLike;
  /** rv-50: how long Telegram gets to answer init (else no biometrics: the fallback), and an authentication (else no). */
  initMs?: number;
  authMs?: number;
  /** "Require biometrics for approvals" (Settings). */
  bioApprovals: boolean;
  confirm(text: string): Promise<boolean>;
  hold(text: string): Promise<boolean>;
  /** An action marked risky by its caller (later kinds). */
  risky?: boolean;
};
/** How it passed (`none`: nothing asked), or false: don't send. */
export type GuardPass = "biometric" | "hold" | "confirm" | "none" | false;

export const BIO_INIT_MS = 3_000;
/** A permission or a face/fingerprint dialog waits on the user: this long at most. */
export const BIO_PROMPT_MS = 60_000;

/** rv-50: a Telegram callback API, bounded and exception-safe: its answer, else `fallback` (thrown, or no answer in time). */
function answered<T>(start: (cb: (value: T) => void) => void, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), ms);
    try {
      start(finish);
    } catch {
      finish(fallback);
    }
  });
}

const inits = new WeakMap<BiometricLike, Promise<boolean>>();
/** rv-50: init once (app start and the first guard share it), bounded and exception-safe: false means no biometrics. */
export function initBiometrics(bio: BiometricLike, ms = BIO_INIT_MS): Promise<boolean> {
  if (bio.isInited) return Promise.resolve(true);
  let started = inits.get(bio);
  if (!started) {
    started = answered<boolean>((cb) => bio.init(() => cb(true)), ms, false);
    inits.set(bio, started);
  }
  // A late init still counts once it has happened.
  return started.then((ok) => ok || !!bio.isInited);
}

/** Biometrics usable now: inited, available, access granted (asked the first time). */
export async function biometricState(bio: BiometricLike | undefined, reason: string, initMs = BIO_INIT_MS): Promise<"ready" | "unavailable" | "denied"> {
  if (!bio || !(await initBiometrics(bio, initMs))) return "unavailable";
  if (!bio.isBiometricAvailable) return "unavailable";
  if (bio.isAccessGranted) return "ready";
  if (bio.isAccessRequested) return "denied";
  const granted = await answered<boolean>((cb) => bio.requestAccess({ reason }, (ok) => cb(!!ok)), BIO_PROMPT_MS, false);
  return granted ? "ready" : "denied";
}

/**
 * rv-50: "Require biometrics for approvals" as it stands; not read yet (a fresh device waiting on Telegram's storage)
 * counts as on: an unread setting never lowers the bar.
 */
export const approvalsProtected = (store: { ready(): boolean; get(): { bioApprovals?: boolean } }) => !store.ready() || !!store.get().bioApprovals;

export type GuardTexts = { confirm: string; reason: string };
/**
 * rv-50: a failed action's Retry passes the guard again, as the policy is now: what to ask. MA-7: `original`, the
 * first confirm (kept with the action: an unmerged branch, a stalled turn, the launch declined), asked again as it was.
 */
export function retryTexts(body: { kind: string; child?: string; yes?: boolean }, said: string, original?: GuardTexts): GuardTexts {
  const kind = guardKind(body);
  const reason = original?.reason ?? (kind === "close" ? `Close ${body.child ?? "the child"}` : kind === "stop" ? "Stop the lead" : kind === "decline" ? "Decline the launch" : kind === "approve" ? "Approve the launch" : kind === "answer" ? "Send the answer" : kind === "launch" ? "Ask the lead to launch" : `Send ${kind}`);
  // rv-51: Telegram's confirm holds 256 characters: one that wouldn't fit with the prefix goes as it was, never cut again
  // (a close confirm leaves room for it: model.ts closeConfirmText).
  const prefixed = original ? `Try again? ${original.confirm}` : `Try again: ${said}?`;
  const confirm = [...prefixed].length <= 256 ? prefixed : original ? original.confirm : `${[...prefixed].slice(0, 255).join("")}…`;
  return { confirm, reason };
}

/** rv-50: a hold that fires only while held: release (let go, key up, focus lost) before `ms` and nothing happens. */
export class Hold {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly ms: number;
  private readonly done: () => void;
  constructor(ms: number, done: () => void) {
    this.ms = ms;
    this.done = done;
  }
  get holding(): boolean {
    return this.timer !== undefined;
  }
  press(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.done();
    }, this.ms);
  }
  release(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** `kind` (guardKind); `confirm`: what the confirm says; `reason`: the biometric prompt's and the hold's short line ("Close db"). */
export async function secondFactor(kind: string, texts: { confirm: string; reason: string }, deps: GuardDeps): Promise<GuardPass> {
  const risky = RISKY.has(kind) || !!deps.risky;
  if (!risky && !(deps.bioApprovals && APPROVALS.has(kind))) return "none";
  // A risky action says first what it does (the confirm carries it: an unmerged branch, a stalled turn).
  if (risky && !(await deps.confirm(texts.confirm))) return false;
  if ((await biometricState(deps.bio, texts.reason, deps.initMs)) === "ready") {
    // A throw, a no, or no answer: nothing goes.
    const ok = await answered<boolean>((cb) => deps.bio!.authenticate({ reason: texts.reason }, (passed) => cb(!!passed)), deps.authMs ?? BIO_PROMPT_MS, false);
    return ok ? "biometric" : false;
  }
  if (risky) return HOLD_KINDS.has(kind) ? ((await deps.hold(texts.reason)) ? "hold" : false) : "confirm";
  return (await deps.confirm(texts.confirm)) ? "confirm" : false;
}

/**
 * rv-54: what a failed action's Retry asks, as the policy is now: a setting its first confirm again (warning and all;
 * a confirm only, as the first time), every other kind the guard (rv-50).
 */
export async function retryCheck(
  body: { kind: string; child?: string; yes?: boolean; op?: string }, tracked: { said: string; guard?: GuardTexts },
  deps: { confirm(text: string): Promise<boolean>; guard(kind: string, confirm: string, reason: string): Promise<boolean>; blocked?: () => string | undefined },
): Promise<boolean> {
  // rv-55: never while the session can't act (offline, publishing off), checked again once the operator has said yes.
  if (deps.blocked?.()) return false;
  const texts = retryTexts(body, tracked.said, tracked.guard);
  const asked = body.kind === "setting" ? await deps.confirm(texts.confirm)
    // MA-12: a notify change asks again only what it asked: its off confirm, else nothing.
    : body.kind === "notify" ? (tracked.guard ? await deps.confirm(texts.confirm) : true)
    // MA-10: a goal op asks again what it asked: complete its guard (rv-55: risky), the others nothing.
    : body.kind === "goal" ? (body.op === "complete" ? await deps.guard(guardKind(body), texts.confirm, texts.reason) : true)
    : await deps.guard(guardKind(body), texts.confirm, texts.reason);
  return asked && !deps.blocked?.();
}
