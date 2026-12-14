import { ACTION_TEXT_MAX } from "./snapshot.ts";

/**
 * MA-2: review comments on a diff, sent from the Mini App as ONE order to the child. The app writes the body; Pi reads
 * it back (`diffOrderMeta`) to label the order event "from diff, N comments". The quoted code is the diff artifact's,
 * which Pi redacted before it left: nothing new leaves the laptop.
 */

/** One comment: the file, its line (new-file number for `+` and context, old-file for `-`), the quoted line, my note. */
export type DiffComment = { file: string; line: number; t: "+" | "-" | " "; quote: string; note: string };

export const DIFF_ORDER_TOO_LONG = "too long: send fewer comments or shorten them";
const KIND: Record<DiffComment["t"], string> = { "+": "+", "-": "-", " ": "ctx" };
const GOAL = /^## Goal\nAddress review comments on (\S+)@([0-9a-f]{7,40}) \(from the Mini App\)\.$/m;
const indent = (text: string) => text.split("\n").map((line) => `   ${line}`).join("\n");

/** The order's text; over the action's 4000 characters it is refused, never split. */
export function diffOrderBody({ branch, commit, comments }: { branch: string; commit: string; comments: readonly DiffComment[] }): { text: string } | { error: string } {
  const text = [
    "## Goal",
    `Address review comments on ${branch}@${commit} (from the Mini App).`,
    "## Comments",
    ...comments.map((comment, i) => [`${i + 1}. \`${comment.file}:${comment.line}\` (${KIND[comment.t]})`, indent(comment.quote.split("\n").map((line) => `> ${line}`).join("\n")), indent(comment.note.trim())].join("\n")),
    "## Acceptance",
    `Fix each comment or reply why not; tests green; report strict ${branch}@${commit}.`,
  ].join("\n");
  return text.length > ACTION_TEXT_MAX ? { error: DIFF_ORDER_TOO_LONG } : { text };
}

/** The child isn't running: the same body to the lead, as a steer. */
export const leadFallback = (child: string, body: string) => `Ask ${child}'s replacement or handle:\n\n${body}`;

/** Pi's read of a body the app made: how many comments, on which commit; anything else isn't one. */
export function diffOrderMeta(text: string): { from: "diff"; comments: number; commit: string } | undefined {
  const goal = GOAL.exec(text);
  if (!goal) return;
  const section = text.slice(goal.index).split(/^## Comments$/m)[1]?.split(/^## Acceptance$/m)[0] ?? "";
  const comments = section.split("\n").filter((line) => /^\d+\. `[^`\n]+:\d+` \((?:\+|-|ctx)\)$/.test(line)).length;
  return comments ? { from: "diff", comments, commit: goal[2] } : undefined;
}
