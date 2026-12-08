/**
 * flock replaces Pi's two-line footer with an empty one and shows the useful bits in its own frames:
 * the lead's panel and each child's card. Bits in drop order: git branch (lead only), model and thinking,
 * session cost, context %. The same numbers as Pi's footer, from the same APIs.
 */
import type { ContextUsage, ExtensionAPI, ExtensionContext, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { PALETTE, RESET } from "./palette.ts";
import { formatContextUsage } from "./renderers.ts";

const dim = (text: string) => `${PALETTE.ready.ansi}${text}${RESET}`;

/** Pi's footer data (git branch) and the TUI, captured by the empty footer. A field of one object: see state.ts `live`. */
const footer: { data?: ReadonlyFooterDataProvider; tui?: { requestRender(): void } } = {};

/** Usage of every entry as Pi's footer sums it: assistant messages, sub-agent `usage` entries, tool results and summaries. */
export function sessionCost(entries: readonly any[]): number {
  let cost = 0;
  for (const entry of entries) {
    const usage = entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction"
      ? entry.usage
      : entry.type === "message" && (entry.message?.role === "assistant" || entry.message?.role === "toolResult") ? entry.message.usage : undefined;
    cost += usage?.cost?.total ?? 0;
  }
  return cost;
}

/** Entries only append and every append moves the leaf, so cost and context change only with the session, leaf or model. */
let cached: { key: string; cost: number; context?: ContextUsage } | undefined;

/** Painted bits in drop order: branch (when asked), model · thinking, cost, context %. Empty for a ctx Pi has retired. */
export function footerBits(ctx: ExtensionContext | null | undefined, opts: { branch?: boolean } = {}): string[] {
  if (!ctx) return [];
  try {
    const session = ctx.sessionManager;
    const model = ctx.model;
    const key = `${session.getSessionId?.()}|${session.getLeafId?.()}|${model?.provider}/${model?.id}`;
    if (cached?.key !== key) cached = { key, cost: sessionCost(session.getEntries?.() ?? []), context: ctx.getContextUsage?.() };
    const bits: string[] = [];
    const branch = opts.branch ? footer.data?.getGitBranch() : undefined;
    if (branch) bits.push(dim(`⎇ ${branch}`));
    if (model) bits.push(dim(model.reasoning ? `${model.id} • ${ctx.thinkingLevel ?? "off"}` : model.id));
    if (cached.cost) bits.push(dim(`$${cached.cost.toFixed(2)}`));
    const context = cached.context;
    if (context?.contextWindow) {
      const percent = context.percent ?? 0;
      // Unknown right after a compaction, until the next response.
      const text = context.tokens == null ? "?%" : formatContextUsage(context.tokens, context.contextWindow);
      bits.push(`${percent > 90 ? PALETTE.failed.ansi : percent > 70 ? PALETTE.question.ansi : PALETTE.ready.ansi}${text}${RESET}`);
    }
    return bits;
  } catch {
    return []; // a ctx from before /reload throws on every read
  }
}

/** Install the empty footer in every session with a UI (where flock's frame shows); without one Pi's footer stays. */
export function registerFooter(pi: ExtensionAPI): void {
  const repaint = () => footer.tui?.requestRender();
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    ctx.ui.setFooter?.((tui, _theme, data) => {
      footer.tui = tui;
      footer.data = data;
      const stop = data.onBranchChange(repaint);
      return {
        render: () => [],
        invalidate() {},
        dispose() {
          stop();
          footer.tui = footer.data = undefined;
        },
      };
    });
  });
  pi.on("model_select", repaint);
  pi.on("thinking_level_select", repaint);
}
