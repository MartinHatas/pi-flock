import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { LAUNCH_TEMPLATES, type LaunchOptions, type LaunchRequest } from "../../miniapp/shared/launch.ts";

/**
 * MA-8: what the Mini App may ask the lead to launch, and the request as the lead reads it. The app gets profile names
 * and cwd keys only (`…/<basename>` to show); a request is checked against these, here, before anything is sent.
 * Nothing is launched from here: the lead gets a message and decides (its delegation rules, its approval dialog).
 */

/** Profiles a request from the phone may name unless `flock.telegram.miniApp.launchProfiles` says otherwise: not the gate's reviewer, nor read-only advisers and helpers a lead calls itself. */
export const LAUNCH_EXCLUDED = new Set(["reviewer", "oracle", "helper", "evidence-auditor"]);
/** Recent dirs offered, at most. */
export const LAUNCH_DIRS_MAX = 12;

export type LaunchDir = { path: string; key: string; dir: string };
export type LaunchChoices = { profiles: LaunchOptions["profiles"]; dirs: LaunchDir[] };

/** A dir's key: a hash of its real path (the path stays on the laptop). */
export const cwdKey = (dir: string) => createHash("sha256").update(dir).digest("hex").slice(0, 12);

/** The profiles offered: `configured` (those that exist) when set, else every one but LAUNCH_EXCLUDED and those a model may not call. */
export function launchProfiles(agents: ReadonlyArray<{ name: string; description?: string; disableModelInvocation?: boolean }>, configured?: readonly string[]): LaunchOptions["profiles"] {
  const offered = configured ? agents.filter((agent) => configured.includes(agent.name)) : agents.filter((agent) => !LAUNCH_EXCLUDED.has(agent.name) && !agent.disableModelInvocation);
  return offered.map(({ name, description }) => ({ name, ...(description ? { description: description.slice(0, 200) } : {}) })).sort((a, b) => a.name.localeCompare(b.name));
}

/** The session's recent dirs, first come first (the lead's, its children's, the closed ones'): existing dirs, each once (by its real path). */
export function launchDirs(candidates: ReadonlyArray<string | null | undefined>, max = LAUNCH_DIRS_MAX): LaunchDir[] {
  const seen = new Set<string>();
  const dirs: LaunchDir[] = [];
  for (const candidate of candidates) {
    if (!candidate || dirs.length >= max) continue;
    let dir: string;
    try {
      if (!existsSync(candidate) || !statSync(candidate).isDirectory()) continue;
      dir = realpathSync(candidate);
    } catch {
      continue;
    }
    if (seen.has(dir)) continue;
    seen.add(dir);
    const name = basename(dir) || dir;
    // Two with one basename: numbered, so the form tells them apart (the key does the real work).
    const same = dirs.filter((item) => basename(item.dir) === name).length;
    dirs.push({ path: `…/${name}${same ? ` (${same + 1})` : ""}`, key: cwdKey(dir), dir });
  }
  return dirs;
}

/** The snapshot's block: names, labels and keys, never a path. */
export const launchBlock = (choices: LaunchChoices): LaunchOptions => ({ profiles: choices.profiles, cwds: choices.dirs.map(({ path, key }) => ({ path, key })), templates: LAUNCH_TEMPLATES });

/** The request against what this Pi offers: its profile and dir, or why not. */
export function resolveLaunch(request: LaunchRequest, choices: LaunchChoices): { profile: string; dir: LaunchDir } | { error: string } {
  if (!choices.profiles.some((profile) => profile.name === request.profile)) return { error: `${request.profile} isn't a profile the app may ask for` };
  const dir = choices.dirs.find((item) => item.key === request.cwdKey);
  if (!dir) return { error: "that working dir isn't one of this session's any more: pick it again" };
  return { profile: request.profile, dir };
}

/** What the lead reads: the operator's request, its work order as written (made inert by the caller), and how to do it. */
export function launchMessage(request: LaunchRequest, resolved: { profile: string; dir: LaunchDir }): string {
  const { profile, dir } = resolved;
  const call = [`agent: ${JSON.stringify(profile)}`, `cwd: ${JSON.stringify(dir.dir)}`, ...(request.worktree ? ["worktree: true"] : []), ...(request.name ? [`name: ${JSON.stringify(request.name)}`] : []), "task: <the work order above>"].join(", ");
  return [
    `The operator asks you to launch a child: profile ${profile} in ${dir.dir} (worktree: ${request.worktree ? "yes" : "no"})${request.name ? `, name ${request.name}` : ""}, with this work order:`,
    "",
    request.task.trim(),
    "",
    `Launch it with subagent({ ${call} }) unless it conflicts with the goal or your delegation rules (then say why). The launch approval applies as always.`,
  ].join("\n");
}
