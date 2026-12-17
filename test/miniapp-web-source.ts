// MA-R1: the Mini App's web code as source text, for the tests that assert on how it is wired. app.ts was split into a
// shell, state.ts and screen modules; these tests read the whole module set (or, where an assertion names a place, the
// one module that is that place).
import { readdirSync, readFileSync } from "node:fs";

const WEB = new URL("../miniapp/web/", import.meta.url);

/** The DOM-free helpers: each has tests of its own, and none is part of the app's wiring. */
export const WEB_HELPERS = ["actions.ts", "artifacts.ts", "cache.ts", "chips.ts", "comments.ts", "filters.ts", "forget.ts", "guard.ts", "launch.ts", "model.ts", "open-flow.ts", "scroll.ts", "search.ts", "seen.ts", "synced.ts"];

/** Every .ts of miniapp/web (its subdirectories too), sorted, relative to it. */
export function webFiles(): string[] {
  return readdirSync(WEB, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts")).sort();
}

/** The app's modules: the shell, its state and its screens (every web .ts but the helpers). */
export const webModules = (): string[] => webFiles().filter((name) => !WEB_HELPERS.includes(name));

/** One module's source (`app.ts`, `ui/sheets.ts`, `screens/settings.ts`, …). */
export const webModule = (name: string): string => readFileSync(new URL(name, WEB), "utf8");

/** The whole module set's source, one module after another. */
export const webSource = (): string => webModules().map(webModule).join("\n");
