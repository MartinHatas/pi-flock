import { type Remembered, type Route } from "./model.ts";
import { diffPrefs, state } from "./state.ts";
import { supports, tg } from "./tg.ts";

// MA-R1: the user's preferences: the tab and session last open, the diff's wrap and size.
const PREFS_KEY = "flock_ui";

// ── Preferences (CloudStorage, else localStorage) ──
export function loadPrefs(): Promise<Remembered | undefined> {
  const parse = (raw?: string | null) => {
    try {
      return raw ? (JSON.parse(raw) as Remembered) : undefined;
    } catch {
      return undefined;
    }
  };
  return new Promise((resolve) => {
    if (tg?.CloudStorage && supports("6.9")) {
      const timer = setTimeout(() => resolve(undefined), 1_500);
      tg.CloudStorage.getItem(PREFS_KEY, (error, value) => {
        clearTimeout(timer);
        resolve(error ? undefined : parse(value));
      });
    } else resolve(parse(localStorage.getItem(PREFS_KEY)));
  });
}
export function savePrefs(): void {
  const tab = state.stack.find((route): route is Extract<Route, { view: "tabs" }> => route.view === "tabs")?.tab;
  const session = state.stack.find((route): route is Extract<Route, { view: "session" }> => route.view === "session")?.id;
  const value = JSON.stringify({ ...(tab ? { tab } : {}), ...(session ? { session } : {}), diffWrap: diffPrefs.wrap, diffSize: diffPrefs.size });
  try {
    if (tg?.CloudStorage && supports("6.9")) tg.CloudStorage.setItem(PREFS_KEY, value);
    else localStorage.setItem(PREFS_KEY, value);
  } catch {}
}
