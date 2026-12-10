import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { keyHint } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { stateFg } from "./progress.ts";
import { REVIEW_PALETTE, type ReviewPhase, type StatePhase } from "./palette.ts";
import { displayPath, humanIds, oneLine } from "./display.ts";
import { formatReportChip, isInternalContract, type ReportStatus } from "./reports.ts";
import type { SessionStats } from "./session.ts";
import { live, PANE_CLOSED } from "./state.ts";
import { compactLine, compactRow, FL_TAIL } from "./transcript.ts";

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
        if (compactRow(options.expanded)) return [compactMessageLine("subagent_result", message, theme, width)!];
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
          const by = typeof details.autoClosed === "string" ? `auto-closed: ${details.autoClosed}` : "closed by the user";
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
        if (compactRow(options.expanded)) return [compactMessageLine("subagent_status", message, theme, width)!];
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
      if (compactRow(options.expanded)) return [compactMessageLine(customType, message, theme, width)!];
      const text = typeof message.content === "string" ? message.content : "";
      return ["", stateFg("ready", truncateToWidth(`  ↪ ${humanIds(oneLine(text))}`, width))];
    },
  });
  for (const customType of ["subagent_takeover", "subagent_user_question", "subagent_inbox_note"]) pi.registerMessageRenderer(customType, renderChildNote(customType));

  // ── flock_user_message renderer (display-only note of a dashboard send) ──
  pi.registerMessageRenderer("flock_user_message", (message, options, theme) => ({
    invalidate() {},
    render(width: number): string[] {
      if (compactRow(options.expanded)) return [compactMessageLine("flock_user_message", message, theme, width)!];
      const text = userMessageNote(message.details, typeof message.content === "string" ? message.content : "");
      return ["", stateFg("ready", truncateToWidth(`  ✉ ${text}`, width))];
    },
  }));

  // ── flock_ask_lead renderer (RX-1: the user asked the lead for a waiting child's next step) ──
  pi.registerMessageRenderer("flock_ask_lead", (message, options, theme) => ({
    invalidate() {},
    render(width: number): string[] {
      if (compactRow(options.expanded)) return [compactMessageLine("flock_ask_lead", message, theme, width)!];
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
        if (compactRow(options.expanded)) return [compactMessageLine("subagent_undelivered", message, theme, width)!];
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
        if (compactRow(options.expanded)) return [compactMessageLine("subagent_question", message, theme, width)!];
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
      render: (width: number) => compactRow(options.expanded)
        ? [compactMessageLine("subagent_review", message, theme, width)!]
        : renderReviewLines(details, typeof message.content === "string" ? message.content : "", options.expanded, width, theme),
    };
  });

  // ── flock_review: the user started a review by hand (/flock review, dashboard r) ──
  pi.registerMessageRenderer("flock_review", (message, options, theme) => ({
    invalidate() {},
    render(width: number): string[] {
      if (compactRow(options.expanded)) return [compactMessageLine("flock_review", message, theme, width)!];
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
        if (compactRow(options.expanded)) return [compactMessageLine("subagent_report", message, theme, width)!];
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
 * `subagent_review` box: `Review rv-2 of api wo-3 @abc1234 · ✗ BLOCK 1·P0 2·P1` coloured by the verdict; collapsed, the
 * P0/P1 headlines; expanded, the reviewer's whole result (the content the lead reads, unchanged).
 */
export function renderReviewLines(details: any, content: string, expanded: boolean, width: number, theme: any): string[] {
  const review = details.review ?? {};
  const phase: ReviewPhase = review.phase in REVIEW_PALETTE ? review.phase : "failed";
  const target = `Review ${review.id ?? "?"} of ${review.child ?? "?"}${review.re ? ` ${review.re}` : ""}${review.sha ? ` @${String(review.sha).slice(0, 7)}` : ""}`;
  const header = `${theme.fg("toolTitle", theme.bold(target))}${theme.fg("dim", " · ")}${reviewChipText({ phase, text: review.text ?? "no verdict" })}`;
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

// ── DX-4: the compact transcript, one line per flock message (`glyph child verb object · /fl`) ──

const childOf = (content: string) => content.match(/^Sub-agent "([^"]+)": /);
/** `Sub-agent "api": text` → `api: text`, ids in words, on one line. */
const childNote = (content: string) => humanIds(oneLine(content.replace(/^Sub-agent "([^"]+)": /, "$1: ")));
const quoted = (text: string) => `"${oneLine(text)}"`;

/** A finished child's line: finished, failed (why) or closed, with its tools and time. */
function compactResult(details: any, theme: any): string {
  const name = theme.bold(details.name ?? "subagent");
  const exitCode = details.exitCode ?? 0;
  const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
  const closed = !!details.closed;
  const failed = !closed && (exitCode !== 0 || !!errorMessage);
  const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "";
  const stats = details.stats as SessionStats | undefined;
  const verb = failed
    ? stateFg("failed", errorMessage === PANE_CLOSED ? "failed (pane closed)" : errorMessage ? "failed (provider/agent error)" : `failed (exit ${exitCode})`)
    : closed ? (typeof details.autoClosed === "string" ? `auto-closed: ${details.autoClosed}` : "closed by the user")
    : details.exitCode === undefined ? "ended" : "finished";
  const meta = [stats && !failed && !closed ? `${stats.toolCount} tools` : "", elapsed, leftBehindLines(details).length ? "left a worktree" : ""].filter(Boolean);
  return [`${failed ? stateFg("failed", "✗") : stateFg("done", "✓")} ${name} ${verb}`, ...meta.map((part) => theme.fg("dim", part))].join(theme.fg("dim", " · "));
}

/** `◆ api ✓ reported done on order 3 · ◇ lead deciding · ⇄ contract changes · feat/x@abc1234`. */
function compactReport(details: any, theme: any): string {
  const fields = details.fields;
  const status: ReportStatus = fields?.status ?? (details.status === "cancelled" ? "cancelled" : "unknown");
  const badge = REPORT_BADGES[status] ?? REPORT_BADGES.unknown;
  const verb = `${status === "unknown" ? "" : `${stateFg(badge.phase, badge.glyph)} `}reported${status === "unknown" ? "" : ` ${stateFg(badge.phase, status)}`}${details.re ? ` on ${humanIds(details.re)}` : ""}${details.aborted ? " (aborted)" : ""}`;
  const ref = fields?.branch ? `${fields.branch}${fields.commit ? `@${String(fields.commit).slice(0, 7)}` : ""}` : fields?.commit ? `commit ${String(fields.commit).slice(0, 7)}` : "";
  const contract = typeof fields?.contractChanges === "string" && !isInternalContract(fields.contractChanges) ? stateFg("question", "⇄ contract changes") : "";
  const reviewChip = details.reviewChip && typeof details.review === "string" ? reviewChipText(details.reviewChip) : "";
  // What asks for attention (the review gate, a contract to relay) comes before the branch, which is cut first.
  return [`${stateFg("reported", "◆")} ${theme.bold(details.name ?? "subagent")} ${verb}`, reviewChip, contract, ref && theme.fg("dim", ref)].filter(Boolean).join(theme.fg("dim", " · "));
}

/** `✗ api review rv-2 on order 3 BLOCK 1·P1`, in the verdict's colour. */
function compactReview(details: any, theme: any): string {
  const review = details.review ?? {};
  const phase: ReviewPhase = review.phase in REVIEW_PALETTE ? review.phase : "failed";
  const glyph = (REVIEW_PALETTE[phase] ?? REVIEW_PALETTE.failed).glyph;
  return `${reviewFg(phase, glyph)} ${theme.bold(review.child ?? "?")} review ${review.id ?? "?"}${review.re ? ` on ${humanIds(review.re)}` : ""} ${reviewFg(phase, review.text ?? "no verdict")}`;
}

/**
 * The compact line of a lead-side flock message, cut to `width` with the `· /fl` tail kept; a question that waits for an
 * answer keeps its key hint (`/fl → a`, `/fl → f` for one asked in the child's pane). Undefined: no compact line (Pi's own).
 */
export function compactMessageLine(customType: string, message: { content: unknown; details?: unknown }, theme: any, width: number): string | undefined {
  const details = (message.details ?? {}) as any;
  const content = typeof message.content === "string" ? message.content : "";
  const name = () => theme.bold(details.name ?? childOf(content)?.[1] ?? "subagent");
  switch (customType) {
    case "subagent_report": return compactLine(compactReport(details, theme), width);
    case "subagent_result": return compactLine(compactResult(details, theme), width);
    case "subagent_review": return compactLine(compactReview(details, theme), width);
    case "flock_review": {
      const head = `${reviewFg("reviewing", REVIEW_PALETTE.reviewing.glyph)} ${theme.bold(details.child ?? "?")} review ${reviewFg("reviewing", `${details.id ?? "review"} started`)}`;
      return compactLine([head, details.sha ? `@${String(details.sha).slice(0, 7)}` : "", "by you"].filter(Boolean).join(theme.fg("dim", " · ")), width);
    }
    case "subagent_question": {
      const icon = stateFg("question", "?");
      if (details.settled) return compactLine(`${icon} ${name()} asked ${details.id ? humanIds(details.id) : "a question"} ${theme.fg("dim", "· settled, no reply needed")}`, width);
      const you = details.audience === "user" ? ` ${theme.bold(theme.inverse(stateFg("question", " YOU ")))}` : "";
      return compactLine(`${icon} ${name()} asks${you}: ${quoted(details.question ?? "")}`, width, `${FL_TAIL} → a`);
    }
    case "subagent_user_question": {
      if (details.state === "asked-user") {
        const you = theme.bold(theme.inverse(stateFg("question", " YOU ")));
        return compactLine(`${stateFg("question", "?")} ${name()} asks ${you} in its pane: ${quoted(details.question ?? "")}`, width, `${FL_TAIL} → f`);
      }
      return compactLine(stateFg("ready", `↪ ${childNote(content)}`), width);
    }
    case "subagent_status": {
      const lines: string[] = Array.isArray(details.lines) ? details.lines : [];
      const more = lines.length - 1 + (typeof details.overflow === "number" ? details.overflow : 0);
      return compactLine(`${stateFg("working", "•")} ${humanIds(oneLine(lines[0] ?? content))}${more > 0 ? theme.fg("dim", ` (+${more} more)`) : ""}`, width);
    }
    case "subagent_undelivered": {
      const open = [
        details.messages?.length ? `${details.messages.length} undelivered message(s)` : "",
        details.openOrders?.length ? `${details.openOrders.length} unreported order(s)` : "",
        details.maybeDelivered?.length ? `${details.maybeDelivered.length} maybe delivered` : "",
        details.preUpgrade?.length ? "pre-upgrade not run" : "",
      ].filter(Boolean).join(", ") || "inbox not checked";
      return compactLine(`${stateFg("failed", "!")} ${name()} ${stateFg("failed", `closed with ${open}`)}`, width);
    }
    case "subagent_takeover": case "subagent_inbox_note": return compactLine(stateFg("ready", `↪ ${childNote(content)}`), width);
    case "flock_user_message": return compactLine(stateFg("ready", `✉ ${userMessageNote(message.details, content)}`), width);
    case "flock_ask_lead": return compactLine(stateFg("reported", `✋ ${humanIds(oneLine(content))}`), width);
  }
  return undefined;
}

// ── DX-6: one-line tool rows for subagent, subagent_message and subagent_review in the compact transcript ──

/** A tool row of one line, cut with `…`; `hidden()`, read at render time, empties it (the call row once its result row says it all). */
export const toolLine = (line: string, hidden = () => false) => ({
  invalidate() {},
  render: (width: number) => (hidden() ? [] : [truncateToWidth(line, Math.max(0, width), "…")]),
});

/** The first non-empty line of a task or message, quoted, for a one-line row. */
export const firstLineQuoted = (text: unknown) => {
  const line = typeof text === "string" ? text.split("\n").find((item) => item.trim()) ?? "" : "";
  return line.trim() ? `"${oneLine(line)}"` : "";
};
