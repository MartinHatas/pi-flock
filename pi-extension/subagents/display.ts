import { homedir } from "node:os";
import { isAbsolute } from "node:path";

/**
 * Path for human eyes: `~` or `~/…` under `home`, anything else unchanged.
 * Display only: the model, tool params, registry and launch scripts keep absolute paths.
 */
export function displayPath(path: string, home = homedir()): string {
  const base = home.replace(/\/+$/, "");
  if (!base || !isAbsolute(path)) return path;
  if (path === base || path === `${base}/`) return "~";
  // Match on a path boundary so `/Users/me2` never shortens against `/Users/me`.
  return path.startsWith(`${base}/`) ? `~${path.slice(base.length)}` : path;
}
