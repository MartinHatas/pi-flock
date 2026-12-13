/**
 * TG-3b: did the last Telegram call fail? One flag per source (the topic's card and topic calls, the poller, TG-7's
 * Mini App relay push); the `telegram` switch shows the error colour while publishing and any is set. Each clears on
 * that source's next success.
 */

export type HealthSource = "topic" | "poller" | "miniapp";
const failing = new Set<HealthSource>();
let listener: (() => void) | undefined;

export function telegramFailed(source: HealthSource): void {
  if (failing.has(source)) return;
  failing.add(source);
  listener?.();
}

export function telegramOk(source: HealthSource): void {
  if (failing.delete(source)) listener?.();
}

export const telegramFailing = () => failing.size > 0;
/** Called when the switch may have changed: a health flip, a pairing that landed (index.ts redraws the panel). */
export const onTelegramChange = (fn: (() => void) | undefined) => void (listener = fn);
export const telegramChanged = () => listener?.();
