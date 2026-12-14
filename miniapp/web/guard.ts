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

export const RISKY = new Set(["decline", "stop", "close", "launch"]);
/** Risky and destructive: without biometrics, a hold as well as the confirm (not a single tap). */
export const HOLD_KINDS = new Set(["close", "stop"]);
export const HOLD_MS = 1_500;
const APPROVALS = new Set(["approve", "answer"]);

/** What a body asks for, in these terms: a launch declined is `decline`. */
export const guardKind = (body: { kind: string; yes?: boolean }) => (body.kind === "approve" && body.yes === false ? "decline" : body.kind);

export type GuardDeps = {
  bio?: BiometricLike;
  /** "Require biometrics for approvals" (Settings). */
  bioApprovals: boolean;
  confirm(text: string): Promise<boolean>;
  hold(text: string): Promise<boolean>;
  /** An action marked risky by its caller (later kinds). */
  risky?: boolean;
};
/** How it passed (`none`: nothing asked), or false: don't send. */
export type GuardPass = "biometric" | "hold" | "confirm" | "none" | false;

/** Biometrics usable now: inited, available, access granted (asked the first time). */
export async function biometricState(bio: BiometricLike | undefined, reason: string): Promise<"ready" | "unavailable" | "denied"> {
  if (!bio) return "unavailable";
  if (!bio.isInited) await new Promise<void>((resolve) => bio.init(() => resolve()));
  if (!bio.isBiometricAvailable) return "unavailable";
  if (bio.isAccessGranted) return "ready";
  if (bio.isAccessRequested) return "denied";
  const granted = await new Promise<boolean>((resolve) => bio.requestAccess({ reason }, (ok) => resolve(!!ok)));
  return granted ? "ready" : "denied";
}

/** `kind` (guardKind); `confirm`: what the confirm says; `reason`: the biometric prompt's and the hold's short line ("Close db"). */
export async function secondFactor(kind: string, texts: { confirm: string; reason: string }, deps: GuardDeps): Promise<GuardPass> {
  const risky = RISKY.has(kind) || !!deps.risky;
  if (!risky && !(deps.bioApprovals && APPROVALS.has(kind))) return "none";
  // A risky action says first what it does (the confirm carries it: an unmerged branch, a stalled turn).
  if (risky && !(await deps.confirm(texts.confirm))) return false;
  if ((await biometricState(deps.bio, texts.reason)) === "ready") {
    const ok = await new Promise<boolean>((resolve) => deps.bio!.authenticate({ reason: texts.reason }, (passed) => resolve(!!passed)));
    return ok ? "biometric" : false;
  }
  if (risky) return HOLD_KINDS.has(kind) ? ((await deps.hold(texts.reason)) ? "hold" : false) : "confirm";
  return (await deps.confirm(texts.confirm)) ? "confirm" : false;
}
