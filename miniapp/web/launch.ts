import { composeTask, LAUNCH_NAME, LAUNCH_SECTIONS, LAUNCH_TASK_MAX, type LaunchOptions, type LaunchRequest, type LaunchSection, type LaunchTemplate } from "../shared/launch.ts";
import type { Snapshot } from "../shared/snapshot.ts";

/**
 * MA-8: the "New child" form's model (no DOM): its draft, the template picker, what's missing, the request and its
 * confirm, and the follow-up that turns "sent to the lead" into "launched ✓" once the child shows up.
 */

export type LaunchDraft = {
  profile: string; cwdKey: string; worktree: boolean;
  /** The user set the worktree switch: a profile change keeps it. */
  worktreeTouched: boolean;
  name: string; template: string; sections: Record<LaunchSection, string>;
};
const EMPTY = Object.fromEntries(LAUNCH_SECTIONS.map((name) => [name, ""])) as Record<LaunchSection, string>;
/** A worktree by default for the repo profile (one checkout per child); off for the others. */
const worktreeFor = (profile: string) => profile === "repo";

/** A fresh draft: `repo` when offered (else the first profile), the first dir, a blank work order. */
export function newDraft(options: LaunchOptions): LaunchDraft {
  const profile = options.profiles.find((item) => item.name === "repo")?.name ?? options.profiles[0]?.name ?? "";
  return { profile, cwdKey: options.cwds[0]?.key ?? "", worktree: worktreeFor(profile), worktreeTouched: false, name: "", template: "blank", sections: { ...EMPTY } };
}

export const setProfile = (draft: LaunchDraft, profile: string): LaunchDraft => ({ ...draft, profile, worktree: draft.worktreeTouched ? draft.worktree : worktreeFor(profile) });

/** A template's sections replace the work order (the app asks first when something is written: `dirty`). */
export const applyTemplate = (draft: LaunchDraft, template: LaunchTemplate): LaunchDraft => ({ ...draft, template: template.id, sections: { ...EMPTY, ...template.sections } });

export type LaunchFormView = { task: string; count: string; over: boolean; problems: string[]; canSend: boolean; dirty: boolean };
/** What would go, its size, and why it can't go yet. `taken`: the session's children's names (names ignore case). */
export function launchFormView(draft: LaunchDraft, options: LaunchOptions, taken: readonly string[]): LaunchFormView {
  const task = composeTask(draft.sections);
  const length = [...task].length;
  const name = draft.name.trim();
  const problems = [
    ...(!options.profiles.some((item) => item.name === draft.profile) ? ["Pick a profile."] : []),
    ...(!options.cwds.some((item) => item.key === draft.cwdKey) ? ["Pick a working dir."] : []),
    ...(name && !LAUNCH_NAME.test(name) ? ["The name: lowercase letters, digits, dots, dashes or underscores, at most 48."] : []),
    ...(name && taken.some((other) => other.toLowerCase() === name.toLowerCase()) ? [`A child is already named ${name}: pick another name.`] : []),
    ...(!draft.sections.Goal.trim() ? ["The Goal is required."] : []),
    ...(length > LAUNCH_TASK_MAX ? [`At most ${LAUNCH_TASK_MAX} characters in all.`] : []),
  ];
  return { task, count: `${length}/${LAUNCH_TASK_MAX}`, over: length > LAUNCH_TASK_MAX, problems, canSend: problems.length === 0, dirty: LAUNCH_SECTIONS.some((section) => draft.sections[section].trim() !== "") };
}

/** The action's body. */
export function launchBody(draft: LaunchDraft): { kind: "launch-request" } & LaunchRequest {
  const name = draft.name.trim();
  return { kind: "launch-request", profile: draft.profile, cwdKey: draft.cwdKey, worktree: draft.worktree, ...(name ? { name } : {}), task: composeTask(draft.sections) };
}

/** The guard's confirm: what is asked of whom, then the Goal; within Telegram's 256 (the Goal gives way). */
export function launchConfirmText(draft: LaunchDraft, options: LaunchOptions): string {
  const dir = options.cwds.find((item) => item.key === draft.cwdKey)?.path ?? "?";
  const name = draft.name.trim();
  const head = `Ask the lead to launch ${draft.profile} in ${dir}${draft.worktree ? " (worktree)" : ""}${name ? ` as ${name}` : ""}? It decides; its launch approval follows.`;
  const goal = draft.sections.Goal.trim().replace(/\s+/g, " ");
  const room = 256 - head.length - 8;
  return goal && room > 10 ? `${head}\n\nGoal: ${[...goal].length > room ? `${[...goal].slice(0, room - 1).join("")}…` : goal}` : head.slice(0, 256);
}

/** A request on its way: who it asked for, when, and the children there were then. */
export type LaunchTrack = { profile: string; name?: string; at: number; known: readonly string[] };
/** The lead has this long to launch it before the app says it hasn't yet. */
export const LAUNCH_FOLLOW_MS = 10 * 60_000;
/**
 * Launched once a child of that name shows up (names ignore case); without a name, a child of that profile that wasn't
 * there when it was asked. `late` once LAUNCH_FOLLOW_MS passed without one.
 */
export function launchFollowUp(track: LaunchTrack, snapshot: Pick<Snapshot, "children"> | undefined, now: number): { state: "waiting" } | { state: "launched"; child: string } | { state: "late" } {
  const known = new Set(track.known.map((name) => name.toLowerCase()));
  const child = snapshot?.children.find((row) => (track.name ? row.name.toLowerCase() === track.name.toLowerCase() : !known.has(row.name.toLowerCase()) && row.profile === track.profile));
  if (child) return { state: "launched", child: child.name };
  return now - track.at > LAUNCH_FOLLOW_MS ? { state: "late" } : { state: "waiting" };
}
