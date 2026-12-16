import { deviceStorageKV } from "./cache.ts";
import { type BiometricLike } from "./guard.ts";

// MA-R1: the Telegram WebApp handle (window.Telegram.WebApp) and what the app asks of it directly.
// ── Telegram ──
type BottomButton = {
  setParams(params: Record<string, unknown>): void; show(): void; hide(): void; onClick(fn: () => void): void; offClick(fn: () => void): void;
  showProgress?(leaveActive?: boolean): void; hideProgress?(): void;
};
type WebApp = {
  initData: string; initDataUnsafe?: { start_param?: string; user?: { id?: number } }; platform: string;
  /** Bot API 8.0: the Mini App is active (not behind another Mini App tab or the chat); older clients: undefined. */
  isActive?: boolean; colorScheme?: string; themeParams?: Record<string, string>;
  safeAreaInset?: Record<string, number>; contentSafeAreaInset?: Record<string, number>;
  ready(): void; expand(): void; isVersionAtLeast?(version: string): boolean; requestFullscreen?(): void;
  setHeaderColor?(color: string): void; setBackgroundColor?(color: string): void; setBottomBarColor?(color: string): void;
  onEvent?(event: string, handler: () => void): void;
  showConfirm?(message: string, callback: (ok: boolean) => void): void;
  openLink?(url: string, options?: { try_instant_view?: boolean }): void;
  BackButton?: { show(): void; hide(): void; onClick(fn: () => void): void };
  MainButton?: BottomButton; SecondaryButton?: BottomButton;
  HapticFeedback?: { notificationOccurred(type: string): void; selectionChanged(): void; impactOccurred(style: string): void };
  /** MA-6 (Bot API 7.2): the second confirmation's biometrics (guard.ts). */
  BiometricManager?: BiometricLike;
  /** MA-15 (Bot API 9.0): the opening cache's storage on this device. */
  DeviceStorage?: Parameters<typeof deviceStorageKV>[0];
  CloudStorage?: { getItem(key: string, cb: (error: unknown, value?: string) => void): void; setItem(key: string, value: string, cb?: (error: unknown) => void): void; removeItem?(key: string, cb?: (error: unknown) => void): void };
};
export const tg: WebApp | undefined = (window as unknown as { Telegram?: { WebApp?: WebApp } }).Telegram?.WebApp;
export const supports = (version: string) => !!tg?.isVersionAtLeast?.(version);

export const haptic = (kind: "success" | "error" | "warning" | "selection" | "light" | "soft") => {
  try {
    if (kind === "selection") tg?.HapticFeedback?.selectionChanged();
    else if (kind === "light" || kind === "soft") tg?.HapticFeedback?.impactOccurred(kind);
    else tg?.HapticFeedback?.notificationOccurred(kind);
  } catch {}
};
export const confirmAsk = (message: string) => new Promise<boolean>((resolve) => {
  if (tg?.showConfirm && supports("6.2")) tg.showConfirm(message, (ok) => resolve(!!ok));
  else resolve(window.confirm(message));
});
export const useBottomButtons = () => !!tg?.MainButton && supports("6.1");
