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
const GOAL = /^Goal: Address review comments on ([0-9a-f]{7}) \(from the Mini App\)\.$/m;
const COMMENT = /^\d+\. `[^`\n]+:\d+` \((?:\+|-|ctx)\)$/;
/**
 * rv-46: everything the reviewer wrote (a quoted line, a note) goes quoted, `   > ` on every line, so no line of it can
 * pass for a section (`## Acceptance`, `Goal:`) or the Goal's review link (`rv-N`) in the child's or Pi's parsers.
 */
const quoted = (text: string) => text.split("\n").map((line) => `   >${line ? ` ${line}` : ""}`).join("\n");

/**
 * The order's text; over the action's 4000 characters it is refused, never split. rv-46: its Goal is a `Goal:` line the
 * child reads as its scoped goal, naming the reviewed commit by its short sha only (no branch: nothing for RB-2 to take
 * as `rv-N`); Acceptance asks for the sha of the fixes, not the reviewed one.
 */
export function diffOrderBody({ commit, comments }: { commit: string; comments: readonly DiffComment[] }): { text: string } | { error: string } {
  const short = commit.slice(0, 7);
  const text = [
    `Goal: Address review comments on ${short} (from the Mini App).`,
    "## Context",
    `Review comments on the diff of ${commit}; quoted lines and notes are the reviewer's, as written.`,
    ...comments.map((comment, i) => [`${i + 1}. \`${comment.file}:${comment.line}\` (${KIND[comment.t]})`, quoted(comment.quote), "   Note:", quoted(comment.note.trim())].join("\n")),
    "## Acceptance",
    `Fix each comment or reply why not; tests green; report strict <branch>@<sha> of the commit with your fixes (not the reviewed ${short}).`,
  ].join("\n");
  return text.length > ACTION_TEXT_MAX ? { error: DIFF_ORDER_TOO_LONG } : { text };
}

/** The child isn't running: the same body to the lead, as a steer. */
export const leadFallback = (child: string, body: string) => `Ask ${child}'s replacement or handle:\n\n${body}`;

/** Pi's read of a body the app made: how many comments (never a quoted line), on which commit; anything else isn't one. */
export function diffOrderMeta(text: string): { from: "diff"; comments: number; commit: string } | undefined {
  const goal = GOAL.exec(text);
  if (!goal) return;
  const context = text.slice(goal.index).split(/^## Context$/m)[1]?.split(/^## Acceptance$/m)[0] ?? "";
  const commit = /^Review comments on the diff of ([0-9a-f]{7,40});/m.exec(context)?.[1];
  const comments = context.split("\n").filter((line) => COMMENT.test(line)).length;
  return comments && commit?.startsWith(goal[1]) ? { from: "diff", comments, commit } : undefined;
}
