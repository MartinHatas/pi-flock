/**
 * CX-1: a reused child's context grows across orders until Pi compacts it near the window's end, mid-task; turns get
 * slower and dearer on the way (a 38-order child: $0.057 and 8.9 s per turn under 200k, $0.258 and 13.5 s at 800k-1M).
 * Over `flock.defaults.childCompactAtTokens`, a persistent child compacts at the clean boundary instead: right after
 * its final report on an order, before the next order reaches its model. subagent-done.ts holds its inbox meanwhile.
 *
 * Pi's ctx.compact() aborts a running agent first, so it starts only from agent_settled (idle; Pi defers prompts sent
 * there until handlers return). A prompt sent while it runs throws and a custom message would start a run next to it,
 * which is why nothing is delivered until onComplete or onError.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatTokens } from "./renderers.ts";
import { queueReport, type CompactedNote } from "./reports.ts";
import { statusConfig } from "./state.ts";

/** What the summary keeps: what the child learned about the repo and the lead's standing decisions, not the finished work. */
export const CHILD_COMPACT_INSTRUCTIONS = [
  "This is a long-lived agent for one repository; it just finished a work order and more will follow. Summarize for the next order.",
  "Keep: the repository's conventions and layout; the commands that work (tests, builds, lints, screenshots, how to run them, flags and timeouts that matter) and the ones that failed and why;",
  "decisions, constraints and preferences from the lead (orchestrator) and the user that still hold; the current branch, its last commit and whether it is pushed, merged or dirty;",
  "and open loose ends: unanswered questions, follow-ups promised, known failing tests, work deferred.",
  "Drop the detail of finished orders: diffs, file contents, logs, tool output and step-by-step history. One line per finished order (its id, goal and outcome) is enough.",
].join(" ");

type CompactContext = Pick<ExtensionContext, "getContextUsage" | "compact">;

export function createChildCompactor(sessionFile: string) {
  let running = false;
  /** Orders already compacted after: a later report on one (a follow-up) is no second compaction. */
  const done = new Set<string>();

  const finish = (payload: CompactedNote) => {
    running = false;
    try {
      queueReport(sessionFile, payload);
    } catch {} // Feed note only.
  };

  return {
    /** True from the call until Pi's onComplete or onError: the inbox waits. */
    get compacting() {
      return running;
    },
    /** After a persistent child's final report on `re`, once its run settled: compact when over the threshold. */
    afterReport(ctx: CompactContext, re: string | undefined) {
      const limit = statusConfig.childCompactAtTokens;
      if (!limit || running || (re && done.has(re)) || typeof ctx.compact !== "function") return;
      let tokens: number | null | undefined;
      try {
        tokens = ctx.getContextUsage?.()?.tokens;
      } catch {}
      // Unknown (just after a compaction, or no usage yet): never guess.
      if (tokens == null || tokens <= limit) return;
      const before = tokens;
      if (re) done.add(re);
      running = true;
      const failed = (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        finish({ v: 2, state: "compacted", before, error: message, report: `context compaction failed: ${message}` });
      };
      try {
        ctx.compact({
          customInstructions: CHILD_COMPACT_INSTRUCTIONS,
          onComplete: (result) => {
            const from = result?.tokensBefore || before;
            const after = result?.estimatedTokensAfter;
            finish({ v: 2, state: "compacted", before: from, ...(Number.isFinite(after) ? { after } : {}), report: `context compacted ${formatTokens(from)}${Number.isFinite(after) ? ` → ~${formatTokens(after!)}` : ""}` });
          },
          onError: failed,
        });
      } catch (error) {
        failed(error);
      }
    },
  };
}
