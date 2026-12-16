/**
 * MA-8: a launch request from the phone (docs/miniapp.md#launch-a-child-ma-8). The app never launches anything: it asks
 * the lead, in a message, to launch a child with a work order; the lead decides and calls `subagent` itself, so its
 * policy, the approval dialog and its Needs-you card apply as for any launch. Shared by the relay (the shape and size),
 * Pi (the allowlist and the cwd keys are its own) and the app (the form).
 */

/** The work-order sections, in order; only the Goal is required (RQ-1: Failure semantics is optional, as for the lead). */
export const LAUNCH_SECTIONS = ["Goal", "Context", "Contract", "Failure semantics", "Scope", "Out of scope", "Acceptance"] as const;
export type LaunchSection = (typeof LAUNCH_SECTIONS)[number];
/** The task (all its sections, as sent) at most this many characters. */
export const LAUNCH_TASK_MAX = 8000;
/** A profile name as agents are named. */
export const LAUNCH_PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A cwd's key: Pi's hash of its path (the path itself never leaves Pi). */
export const LAUNCH_CWD_KEY = /^[0-9a-f]{12}$/;
/** A child's name: lowercase, the worktree slug's characters (flock names ignore case: lowercase only here). */
export const LAUNCH_NAME = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export type LaunchTemplate = { id: string; label: string; sections: Partial<Record<LaunchSection, string>> };
/** What the snapshot offers the form; `cwds[].path` is `…/<basename>`, never a path. */
/** rv-53 `profiles[].worktree`: it can work in a worktree (a persistent profile); absent: it can't. */
export type LaunchOptions = { profiles: Array<{ name: string; description?: string; worktree?: true }>; cwds: Array<{ path: string; key: string }>; templates: LaunchTemplate[] };
export type LaunchRequest = { profile: string; cwdKey: string; worktree: boolean; name?: string; task: string };

export const LAUNCH_TEMPLATES: LaunchTemplate[] = [
  { id: "blank", label: "Blank", sections: {} },
  {
    id: "bugfix", label: "Bugfix", sections: {
      Goal: "Fix: ",
      Context: "What happens:\nWhat should happen:\nHow to reproduce:",
      "Failure semantics": "What is authoritative; what happens on failure, timeout and partial success; what may run concurrently (or: none).",
      Scope: "The root cause, a failing test first, the fix.",
      "Out of scope": "Refactors and unrelated changes.",
      Acceptance: "A test that failed before passes; the full test suite passes.",
    },
  },
  {
    id: "feature", label: "Feature", sections: {
      Goal: "Add: ",
      Context: "Why:",
      Contract: "APIs, events or schemas other repos rely on (or: none).",
      "Failure semantics": "What is authoritative; what happens on failure, timeout and partial success; what may run concurrently (or: none, docs or UI only).",
      Scope: "",
      "Out of scope": "",
      Acceptance: "Tests for the new behaviour; docs and CHANGELOG updated; the full test suite passes.",
    },
  },
  {
    id: "investigate", label: "Investigate", sections: {
      Goal: "Find out: ",
      Context: "What we know so far:",
      Scope: "Read and run only: no changes, no commits.",
      Acceptance: "A short report: findings with evidence (files, lines, commands), the likely cause, the options with their trade-offs.",
    },
  },
];

/** The work order as the lead and the child read it: `Goal: …` then each filled section as `Name:` and its text. */
export function composeTask(sections: Partial<Record<LaunchSection, string>>): string {
  return LAUNCH_SECTIONS.flatMap((name) => {
    const text = (sections[name] ?? "").trim();
    if (!text) return [];
    return [text.includes("\n") ? `${name}:\n${text}` : `${name}: ${text}`];
  }).join("\n\n");
}

/** Why `body` (its fields beyond `id` and `kind`) is no valid launch request, or undefined. */
export function launchProblem(body: Record<string, unknown>): string | undefined {
  if (typeof body.profile !== "string" || !LAUNCH_PROFILE.test(body.profile)) return "profile is required";
  if (typeof body.cwdKey !== "string" || !LAUNCH_CWD_KEY.test(body.cwdKey)) return "cwdKey must be one of the session's keys";
  if (typeof body.worktree !== "boolean") return "worktree must be a boolean";
  if (body.name !== undefined && (typeof body.name !== "string" || !LAUNCH_NAME.test(body.name))) return "name must be lowercase letters, digits, dots, dashes or underscores (at most 48)";
  if (typeof body.task !== "string" || !body.task.trim()) return "task is required";
  if ([...body.task].length > LAUNCH_TASK_MAX) return `task must be at most ${LAUNCH_TASK_MAX} characters`;
  return undefined;
}
