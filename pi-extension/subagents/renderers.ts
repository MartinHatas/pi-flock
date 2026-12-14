import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { keyHint } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stateFg } from "./progress.ts";
import { REVIEW_PALETTE, type ReviewPhase, type StatePhase } from "./palette.ts";
import { displayPath, humanIds, modelText, oneLine } from "./display.ts";
import { formatReportChip, isInternalContract, type ReportStatus } from "./reports.ts";
import type { SessionStats } from "./session.ts";
import { live, PANE_CLOSED } from "./state.ts";
import { compactLine, compactRow, FL_TAIL, flatRow } from "./transcript.ts";
import { chipText, flockEvents, messageEvent, type FlockEvent, type FlockEventInput } from "./events.ts";
import { emojiOn, eventQuip, fit, fitted, plainly } from "./flair.ts";

export function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

/** Compact token count: 850, 3.2k, 45k. */
export function formatTokens(n: number): string {
  return n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/** The part of Pi's model registry (`ctx.modelRegistry`) the context gauge reads. */
export type ModelLookup = { find(provider: string, modelId: string): { contextWindow?: number } | undefined };

/**
 * Context window of the model a child ran, for the context-usage gauge: Pi's model registry entry for
 * `provider/model`. Unknown models fall back to a window-less "Nk ctx" label.
 */
export function contextWindowFor(provider: string | null | undefined, model: string | null | undefined, registry?: ModelLookup | null): number | undefined {
  if (!model) return undefined;
  try {
    const window = provider ? registry?.find(provider, model)?.contextWindow : undefined;
    if (window) return window;
  } catch {
    // A registry error or a ctx retired by /reload: guess below.
  }
  // Fallback only when the registry has no entry (or no provider: stats saved before item 17): guess by family.
  const m = model.toLowerCase();
  if (m.includes("claude")) return 200_000;
  if (m.includes("gpt-4.1") || m.includes("gpt-4o")) return 128_000;
  if (m.includes("gemini")) return 1_000_000;
  return undefined;
}

/** The lead's model registry; a ctx retired by /reload throws on read. */
function liveModelRegistry(): ModelLookup | undefined {
  try {
    return live.ctx?.modelRegistry;
  } catch {
    return undefined;
  }
}

/** Context-usage gauge: "18.0%/200k" when window known, else "37k ctx". */
export function formatContextUsage(tokens: number, contextWindow: number | undefined): string {
  if (!contextWindow) return `${formatTokens(tokens)} ctx`;
  const pct = (tokens / contextWindow) * 100;
  const maxStr =
    contextWindow >= 1_000_000
      ? `${(contextWindow / 1_000_000).toFixed(1)}M`
      : `${Math.round(contextWindow / 1000)}k`;
  return `${pct.toFixed(1)}%/${maxStr}`;
}

/**
 * Build the dim usage line for a completed subagent, mirroring the format of
 * the in-process subagents extension: "↑in ↓out R… W… $cost · ctx".
 * `theme.fg` is applied by the caller; this returns plain segments joined.
 */
export function formatUsageSegments(stats: SessionStats): string[] {
  const segs: string[] = [];
  if (stats.inputTokens) segs.push(`↑${formatTokens(stats.inputTokens)}`);
  if (stats.outputTokens) segs.push(`↓${formatTokens(stats.outputTokens)}`);
  if (stats.cacheReadTokens) segs.push(`R${formatTokens(stats.cacheReadTokens)}`);
  if (stats.cacheWriteTokens) segs.push(`W${formatTokens(stats.cacheWriteTokens)}`);
  if (stats.cost) segs.push(`$${stats.cost.toFixed(3)}`);
  return segs;
}

/** A closed child's worktree, branch, state and cleanup command (UX-9); shown in full, so the command can be copied. */
const leftBehindLines = (details: { leftBehind?: unknown }): string[] =>
  Array.isArray(details.leftBehind) ? details.leftBehind.filter((line): line is string => typeof line === "string") : [];

export function registerMessageRenderers(pi: ExtensionAPI): void {
  // ── subagent_result message renderer ──
  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const line = compactRow(options.expanded) && compactMessageLine("subagent_result", message, theme, width);
        if (line) return [line];
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode ?? 0;
        const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
        const closed = !!details.closed;
        const failed = !closed && (exitCode !== 0 || !!errorMessage);
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const bgFn = failed
          ? (text: string) => theme.bg("toolErrorBg", text)
          : (text: string) => theme.bg("toolSuccessBg", text);
        const stats = (details.stats ?? null) as SessionStats | null;
        const icon = failed ? stateFg("failed", "✗") : stateFg("done", "✓");
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const modelTag = stats?.model ? theme.fg("dim", ` (${stats.model})`) : "";
        const titleSegment = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag}${modelTag} ${theme.fg("dim", "—")} `;

        // Success: icon already conveys "completed", so show "N tools · duration"
        // like the in-process extension. Failure: surface the failure reason.
        let header: string;
        if (failed) {
          const reason = errorMessage === PANE_CLOSED
            ? "failed (pane closed)"
            : errorMessage ? "failed (provider/agent error)" : `failed (exit ${exitCode})`;
          header = `${titleSegment}${stateFg("failed", reason)} ${theme.fg("dim", `· ${elapsed}`)}`;
        } else if (closed) {
          const by = typeof details.autoClosed === "string" ? `auto-closed: ${details.autoClosed}` : typeof details.closedFrom === "string" ? `closed from ${details.closedFrom}` : "closed by the user";
          header = `${titleSegment}${theme.fg("dim", `${by} · ${elapsed}`)}`;
        } else {
          const toolPart = stats ? `${stats.toolCount} tools · ${elapsed}` : elapsed;
          header = `${titleSegment}${theme.fg("dim", toolPart)}`;
        }

        // Usage line: ↑in ↓out R… W… $cost · context-gauge (color-coded by %).
        let usageLine: string | null = null;
        if (stats) {
          const segs = formatUsageSegments(stats).map((s) => theme.fg("dim", s));
          if (stats.contextTokens > 0) {
            const window = contextWindowFor(stats.provider, stats.model, liveModelRegistry());
            const ctxStr = formatContextUsage(stats.contextTokens, window);
            const pct = window ? (stats.contextTokens / window) * 100 : 0;
            const coloredCtx =
              pct > 90 ? theme.fg("error", ctxStr) : pct > 70 ? theme.fg("warning", ctxStr) : theme.fg("dim", ctxStr);
            segs.push(coloredCtx);
          }
          if (segs.length > 0) usageLine = segs.join(theme.fg("dim", " "));
        }

        const rawContent = typeof message.content === "string" ? message.content : "";

        // Clean summary (remove follow-up ref and leading label for display)
        const summary = closed ? "" : rawContent
          .replace(/\n\nFollow up with subagent_message[\s\S]+$/, "")
          .replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
          .replace(
            new RegExp(
              `^Sub-agent "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" failed after ${elapsed} \\((provider/agent error — auto-retry exhausted|pane closed before it finished)\\)\\.\\n\\n`,
            ),
            "",
          );

        // Build content for the box
        const contentLines = [header];
        if (usageLine) contentLines.push(usageLine);
        contentLines.push(...leftBehindLines(details).map((line) => theme.fg("dim", line)));

        if (options.expanded) {
          // Full view: complete summary + session info
          if (summary) {
            for (const line of summary.split("\n")) {
              contentLines.push(line.slice(0, width - 6));
            }
          }
          if (details.name || details.sessionFile) {
            contentLines.push("");
            if (details.name) {
              contentLines.push(
                theme.fg(
                  "dim",
                  `Follow up:  subagent_message({ name: "${details.name}", message: "…" })`,
                ),
              );
            }
            if (details.sessionFile) {
              contentLines.push(theme.fg("muted", `Session file: ${displayPath(details.sessionFile)}`));
            }
          }
        } else {
          // Collapsed: preview + expand hint
          if (summary) {
            const previewLines = summary.split("\n").slice(0, 5);
            for (const line of previewLines) {
              contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            }
            const totalLines = summary.split("\n").length;
            if (totalLines > 5) {
              contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
            }
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        // Render via Box for background + padding, with blank line above for separation
        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_status message renderer ──
  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      render(width: number): string[] {
        const line = compactRow(options.expanded) && compactMessageLine("subagent_status", message, theme, width);
        if (line) return [line];
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${stateFg("working", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line: string) => theme.fg("dim", truncateToWidth(humanIds(line), lineWidth))),
        ];

        if (overflow > 0) {
          contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        }
        if (!options.expanded) {
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── display-only child notes: takeover (P-10) and a user question asked in the child's pane (U-8) ──
  const renderChildNote = (customType: string) => (message: { content: unknown; details?: unknown }, options: { expanded?: boolean }, theme: any) => ({
    render(width: number): string[] {
      const line = compactRow(options.expanded) && compactMessageLine(customType, message, theme, width);
      if (line) return [line];
      const text = typeof message.content === "string" ? message.content : "";
      return ["", stateFg("ready", truncateToWidth(`  ↪ ${humanIds(oneLine(text))}`, width))];
    },
  });
  for (const customType of ["subagent_takeover", "subagent_user_question", "subagent_inbox_note"]) pi.registerMessageRenderer(customType, renderChildNote(customType));

  // ── flock_user_message renderer (display-only note of a dashboard send) ──
  pi.registerMessageRenderer("flock_user_message", (message, options, theme) => ({
    invalidate() {},
    render(width: number): string[] {
      const line = compactRow(options.expanded) && compactMessageLine("flock_user_message", message, theme, width);
      if (line) return [line];
      const text = userMessageNote(message.details, typeof message.content === "string" ? message.content : "");
      return ["", stateFg("ready", truncateToWidth(`  ✉ ${text}`, width))];
    },
  }));

  // ── flock_ask_lead renderer (RX-1: the user asked the lead for a waiting child's next step) ──
  pi.registerMessageRenderer("flock_ask_lead", (message, options, theme) => ({
    invalidate() {},
    render(width: number): string[] {
      const line = compactRow(options.expanded) && compactMessageLine("flock_ask_lead", message, theme, width);
      if (line) return [line];
      const text = typeof message.content === "string" ? message.content : "";
      return ["", stateFg("reported", truncateToWidth(`  ✋ ${humanIds(oneLine(text))}`, width))];
    },
  }));

  // ── subagent_undelivered message renderer ──
  pi.registerMessageRenderer("subagent_undelivered", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const line = compactRow(options.expanded) && compactMessageLine("subagent_undelivered", message, theme, width);
        if (line) return [line];
        const name = details.name ?? "subagent";
        const messages: string[] = details.messages ?? [];
        const openOrders: string[] = details.openOrders ?? [];
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const open = [
          messages.length ? `${messages.length} undelivered message(s)` : "",
          openOrders.length ? `${openOrders.length} unreported order(s)` : "",
          details.maybeDelivered?.length ? `${details.maybeDelivered.length} maybe delivered` : "",
          details.preUpgrade?.length ? "pre-upgrade not run" : "",
        ].filter(Boolean).join(", ") || "inbox not checked";
        const header = `${stateFg("failed", "!")} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ` +
          stateFg("failed", `— closed with ${open}`);
        const contentLines = [header];
        if (options.expanded) {
          contentLines.push("", humanIds(typeof message.content === "string" ? message.content : messages.join("\n\n")));
        } else {
          contentLines.push(theme.fg("dim", humanIds((messages[0] ?? openOrders[0] ?? "").split("\n")[0]).slice(0, width - 10)));
          contentLines.push(...leftBehindLines(details).map((line) => theme.fg("dim", line)));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }
        const box = new Box(1, 1, (text: string) => theme.bg("toolErrorBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_question message renderer ──
  pi.registerMessageRenderer("subagent_question", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const line = compactRow(options.expanded) && compactMessageLine("subagent_question", message, theme, width);
        if (line) return [line];
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

        const icon = stateFg("question", "?");
        const ids = [details.id ? humanIds(details.id) : "", details.re ? `on ${humanIds(details.re)}` : ""].filter(Boolean).join(" ");
        const userTag = details.audience === "user" ? ` ${stateFg("question", "→ user")} ${theme.bold(theme.inverse(stateFg("question", " YOU ")))}` : "";
        // A2-26: a question answered before it reached the lead is a record only.
        const asks = details.settled ? `— asked ${ids || "a question"} · settled, no reply needed` : `— asks ${ids || "a question"}`;
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", asks)}${userTag}`;

        const contentLines = [header];

        if (options.expanded) {
          contentLines.push("");
          contentLines.push(details.question ?? "");
          if (!details.settled) {
            contentLines.push("");
            contentLines.push(
              theme.fg("dim", `Reply: subagent_message({ name: "${name}", kind: "answer"${details.id ? `, re: "${details.id}"` : ""}, message: "…" })`),
            );
          }
        } else {
          const preview = (details.question ?? "").split("\n")[0].slice(0, width - 10);
          contentLines.push(theme.fg("dim", preview));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_review: a gate-launched reviewer's verdict ──
  pi.registerMessageRenderer("subagent_review", (message, options, theme) => {
    const details = message.details as any;
    if (!details?.review) return undefined;
    return {
      render: (width: number) => {
        const line = compactRow(options.expanded) && compactMessageLine("subagent_review", message, theme, width);
        return line ? [line] : renderReviewLines(details, typeof message.content === "string" ? message.content : "", options.expanded, width, theme);
      },
    };
  });

  // ── flock_review: the user started a review by hand (/flock review, dashboard r) ──
  pi.registerMessageRenderer("flock_review", (message, options, theme) => ({
    invalidate() {},
    render(width: number): string[] {
      const line = compactRow(options.expanded) && compactMessageLine("flock_review", message, theme, width);
      if (line) return [line];
      const details = (message.details ?? {}) as any;
      const chip = reviewChipText({ phase: "reviewing", text: `${details.id ?? "review"} started` });
      return ["", truncateToWidth(`  ${chip}${stateFg("ready", ` · ${details.child ?? ""}${details.sha ? ` @${String(details.sha).slice(0, 7)}` : ""} · by you`)}`, width)];
    },
  }));

  // ── subagent_report message renderer ──
  pi.registerMessageRenderer("subagent_report", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;
    return {
      render(width: number): string[] {
        const line = compactRow(options.expanded) && compactMessageLine("subagent_report", message, theme, width);
        if (line) return [line];
        return renderReportLines(details, typeof message.content === "string" ? message.content : "", options.expanded, width, theme);
      },
    };
  });
}

/**
 * The lead's note of a dashboard send in human words, e.g. `You answered question 2 from api: …`.
 * The content (what the model reads) keeps the ids; notes written before `details.text` existed fall back to it.
 */
export function userMessageNote(details: any, content: string): string {
  const { name, kind, id, re, reopened, text } = details ?? {};
  const ref = kind === "answer" || kind === "cancel" ? re : id;
  if (!name || !kind || typeof text !== "string" || (kind !== "info" && !ref)) return humanIds(content);
  const head = reopened ? `reopened ${name} with ${humanIds(ref)}`
    : kind === "answer" ? `answered ${humanIds(ref)} from ${name}`
    : kind === "cancel" ? `cancelled ${humanIds(ref)} for ${name}`
    : kind === "info" ? `sent info to ${name}`
    : `sent ${humanIds(ref)} to ${name}`;
  return `You ${head}${text ? `: ${text}` : ""}`;
}

/** Review palette foreground that resets only the foreground, so the box background survives. */
export function reviewFg(phase: ReviewPhase, text: string): string {
  return `${(REVIEW_PALETTE[phase] ?? REVIEW_PALETTE.failed).ansi}${text}\x1b[39m`;
}

/** `◉ rv-2 started`: a review state as one glyph-led chip. */
export const reviewChipText = (chip: { phase: ReviewPhase; text: string }) => reviewFg(chip.phase, `${(REVIEW_PALETTE[chip.phase] ?? REVIEW_PALETTE.failed).glyph} ${chip.text}`);

/**
 * `subagent_review` box: `Review rv-2 of api wo-3 @abc1234 · ✗ BLOCK 1·P0 2·P1 · gpt-5` coloured by the verdict; collapsed, the
 * P0/P1 headlines; expanded, the reviewer's whole result (the content the lead reads, unchanged).
 */
export function renderReviewLines(details: any, content: string, expanded: boolean, width: number, theme: any): string[] {
  const review = details.review ?? {};
  const phase: ReviewPhase = review.phase in REVIEW_PALETTE ? review.phase : "failed";
  const target = `Review ${review.id ?? "?"} of ${review.child ?? "?"}${review.re ? ` ${review.re}` : ""}${review.sha ? ` @${String(review.sha).slice(0, 7)}` : ""}`;
  const header = `${theme.fg("toolTitle", theme.bold(target))}${theme.fg("dim", " · ")}${reviewChipText({ phase, text: review.text ?? "no verdict" })}${theme.fg("dim", ` · ${modelText(typeof review.model === "string" ? review.model : undefined, true)}`)}`;
  const by = theme.fg("dim", `${details.name ?? "reviewer"}${review.round ? ` · round ${review.round}` : ""}${details.elapsed != null ? ` · ${formatElapsed(details.elapsed)}` : ""}`);
  const lineWidth = Math.max(0, width - 6);
  const lines = [truncateToWidth(header, Math.max(0, width - 4)), by];
  const findings: string[] = Array.isArray(review.findings) ? review.findings : [];
  if (expanded) {
    // The tag line is the header already.
    lines.push("", ...content.replace(/^Review rv-[^\n]*\n\n/, "").split("\n"));
  } else {
    lines.push(...findings.slice(0, 5).map((line) => reviewFg("block", truncateToWidth(`  ${line}`, lineWidth))));
    if (findings.length > 5) lines.push(theme.fg("muted", `  … ${findings.length - 5} more P0/P1`));
    lines.push(theme.fg("muted", keyHint("app.tools.expand", "for the full review")));
  }
  const box = new Box(1, 1, (text: string) => theme.bg(phase === "block" || phase === "failed" ? "toolErrorBg" : "toolSuccessBg", text));
  box.addChild(new Text(lines.join("\n"), 0, 0));
  return ["", ...box.render(width)];
}

export const REPORT_BADGES: Record<ReportStatus, { glyph: string; phase: StatePhase }> = {
  done: { glyph: "✓", phase: "done" },
  partial: { glyph: "◐", phase: "interrupted" },
  blocked: { glyph: "!", phase: "failed" },
  failed: { glyph: "✗", phase: "failed" },
  cancelled: { glyph: "⊘", phase: "ready" },
  unknown: { glyph: "◆", phase: "reported" },
};

/** `subagent_report` box: header with order id and status chip; prose collapsed to a preview. */
function renderReportLines(details: any, content: string, expanded: boolean, width: number, theme: any): string[] {
  const name = details.name ?? "subagent";
  const fields = details.fields;
  const status: ReportStatus = fields?.status ?? (details.status === "cancelled" ? "cancelled" : "unknown");
  const badge = REPORT_BADGES[status] ?? REPORT_BADGES.unknown;
  const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
  const chip = fields ? formatReportChip(fields) : details.status ?? "";
  const meta = [
    details.re ? theme.fg("dim", humanIds(details.re)) : "",
    chip ? stateFg(badge.phase, chip) : "",
    details.aborted ? theme.fg("dim", "aborted") : "",
  ].filter(Boolean).join(theme.fg("dim", " · "));
  const header = `${stateFg(badge.phase, badge.glyph)} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ` +
    `${theme.fg("dim", "— reports")}${meta ? ` ${meta}` : ""}`;
  // The prose follows the one-line content header; the review gate's trailer renders as its chip instead.
  const reviewChip = details.reviewChip && typeof details.review === "string" ? details.reviewChip : undefined;
  const prose = content.replace(/^[^\n]*\n\n/, "");
  const body = reviewChip && prose.endsWith(`\n\n${details.review}`) ? prose.slice(0, -details.review.length - 2) : prose;
  const lines = body.split("\n");
  const contentLines = [truncateToWidth(header, Math.max(0, width - 4))];
  // Contract changes stand out above the prose, verbatim, so the relay to consumers is not missed; one that stays
  // inside the repo (RL-1) shows without a relay prompt.
  const contract = typeof fields?.contractChanges === "string" ? fields.contractChanges.split("\n") : [];
  if (contract.length) {
    const consumers: string[] = Array.isArray(details.consumers) ? details.consumers : [];
    const title = isInternalContract(fields.contractChanges) ? "Contract changes · internal, nothing to relay"
      : `⇄ Contract changes · ${consumers.length ? `relay verbatim to ${consumers.join(", ")}` : "relay verbatim to its consumers"}`;
    const shown = expanded ? contract : contract.slice(0, 6);
    contentLines.push(stateFg("question", theme.bold(truncateToWidth(title, Math.max(0, width - 4)))),
      ...shown.map((line) => stateFg("question", truncateToWidth(`  ${line}`, Math.max(0, width - 4)))),
      ...(contract.length > shown.length ? [theme.fg("muted", `  … ${contract.length - shown.length} more lines`)] : []));
  }
  if (expanded) {
    contentLines.push("", ...lines);
  } else {
    contentLines.push(...lines.slice(0, 5).map((line) => theme.fg("dim", truncateToWidth(line, Math.max(0, width - 6)))));
    if (lines.length > 5) contentLines.push(theme.fg("muted", `… ${lines.length - 5} more lines`));
  }
  if (reviewChip) contentLines.push(truncateToWidth(reviewChipText(reviewChip), Math.max(0, width - 4)));
  if (!expanded) contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
  const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
  box.addChild(new Text(contentLines.join("\n"), 0, 0));
  return ["", ...box.render(width)];
}

// ── DX-4: the compact transcript, one line per flock message: the feed's chip (`messageEvent`) and `· /fl` ──

/** The chip in its level's colour: errors red, warnings amber (a question for you, a reminder, open work), the rest plain. */
const paintLevel = (level: string, text: string) => (level === "error" ? stateFg("failed", text) : level === "warn" ? stateFg("question", text) : text);

const filled = (value: unknown) => typeof value === "string" && value.trim() !== "";
/**
 * Whether a message has what its compact line says: its child, its id and its text. Older sessions wrote thinner details
 * (a dashboard send without `text`, an in-pane question without `question`); those, and any message missing them, render
 * full rather than lose the words that matter.
 */
function compactable(customType: string, d: any, content: unknown): boolean {
  switch (customType) {
    case "subagent_report": case "subagent_result": case "subagent_undelivered": case "flock_ask_lead": return filled(d.name);
    case "subagent_review": return filled(d.review?.child) && filled(d.review?.id);
    case "flock_review": return filled(d.child) && filled(d.id);
    case "subagent_question": return filled(d.name) && filled(d.id) && (!!d.settled || filled(d.question));
    case "subagent_user_question": return filled(d.name) && filled(d.id) && (d.state === "user-answered" || (d.state === "asked-user" && filled(d.question)));
    case "subagent_status": return Array.isArray(d.lines) && d.lines.some(filled);
    case "subagent_takeover": case "subagent_inbox_note": return filled(d.name) && filled(content);
    // As userMessageNote: an order needs its id, an answer or cancel its `re`.
    case "flock_user_message": return filled(d.name) && filled(d.kind) && typeof d.text === "string" && (d.kind === "info" || filled(d.kind === "answer" || d.kind === "cancel" ? d.re : d.id));
  }
  return false;
}

/** A message's event as the log recorded it, once found (it never changes after). */
const recordedEvents = new WeakMap<object, FlockEvent>();
function recordedEvent(message: object, event: FlockEventInput): FlockEvent | undefined {
  const known = recordedEvents.get(message);
  if (known) return known;
  const text = chipText(event.text);
  const found = flockEvents().findLast((item) => item.kind === event.kind && item.child === event.child && item.text === text);
  if (found) recordedEvents.set(message, found);
  return found;
}

/**
 * The compact line of a lead-side flock message: the same words as its feed event (events.ts `messageEvent`), cut to
 * `width` with the `· /fl` tail kept. A question that waits for an answer keeps its key hint (`/fl → a`; `/fl → f` for
 * one asked in the child's pane). A report adds what asks for attention past its chip: the review gate's state and a
 * contract to relay. Undefined: not a flock message, or one too thin for a line (compactable): it renders full.
 */
export function compactMessageLine(customType: string, message: { content: unknown; details?: unknown }, theme: any, width: number): string | undefined {
  const details = (message.details ?? {}) as any;
  if (!compactable(customType, details, message.content)) return undefined;
  const event = messageEvent({ customType, content: message.content, details: message.details });
  if (!event) return undefined;
  const tail = customType === "subagent_question" && !details.settled ? `${FL_TAIL} → a`
    : customType === "subagent_user_question" && details.state === "asked-user" ? `${FL_TAIL} → f`
    : FL_TAIL;
  const extra = customType === "subagent_report" ? [
    details.reviewChip && typeof details.review === "string" ? reviewChipText(details.reviewChip) : "",
    typeof details.fields?.contractChanges === "string" && !isInternalContract(details.fields.contractChanges) ? stateFg("question", "⇄ contract changes") : "",
  ].filter(Boolean) : [];
  // QO-1: the quip comes last, so a narrow line cuts it first; its recorded event gives it the log (42nd report, fix order).
  const recorded = emojiOn() && (event.kind === "report" || event.kind === "order") ? recordedEvent(message, event) : undefined;
  const quip = eventQuip(recorded ?? event, recorded && flockEvents());
  const head = [paintLevel(event.level, oneLine(event.text)), ...extra].join(theme.fg("dim", " · "));
  // Flair drops first: the quip only while the whole line fits with it.
  const fits = quip && visibleWidth(flatRow(`${head}${quip}`)) + visibleWidth(` · ${tail}`) <= width;
  return compactLine(fits ? `${head}${theme.fg("dim", quip)}` : head, width, tail);
}

// ── DX-6: one-line tool rows for subagent, subagent_message and subagent_review in the compact transcript ──

/**
 * A tool row of one line, cut with `…`; `hidden()`, read at render time, empties it (the call row once its result row says it
 * all). QO-1: a `line()` is built at render time, so `/fl emoji` switches rows already on screen, and drawn plain when its
 * flair doesn't fit.
 */
export const toolLine = (line: string | (() => string), hidden = () => false) => ({
  invalidate() {},
  render: (width: number) => {
    if (hidden()) return [];
    const text = typeof line === "string" ? flatRow(line) : fit(width, () => flatRow(line()));
    return [truncateToWidth(text, Math.max(0, width), "…")];
  },
});

/** QO-1: a Text built at render time (so `/fl emoji` switches it on screen), plain when its flair would take an extra row. */
export const liveText = (text: () => string) => ({
  invalidate() {},
  render: (width: number) => {
    const rows = () => new Text(text(), 0, 0).render(width);
    return fitted(rows, (rich) => rich.length <= plainly(rows).length);
  },
});

/**
 * A tool row that reads the transcript mode when it renders, so `/fl transcript` switches the rows already on screen
 * (Pi keeps a row's components until it invalidates it). `compact` undefined: the full row in both modes (an error, a refusal).
 */
export const modeRow = (expanded: boolean | undefined, compact: { render(width: number): string[]; invalidate?(): void } | undefined, full: { render(width: number): string[]; invalidate?(): void }) => ({
  invalidate() {
    compact?.invalidate?.();
    full.invalidate?.();
  },
  render: (width: number) => (compact && compactRow(expanded) ? compact : full).render(width),
});

/** The first non-empty line of a task or message, quoted, for a one-line row. */
export const firstLineQuoted = (text: unknown) => {
  const line = typeof text === "string" ? text.split("\n").find((item) => item.trim()) ?? "" : "";
  return line.trim() ? `"${oneLine(line)}"` : "";
};
