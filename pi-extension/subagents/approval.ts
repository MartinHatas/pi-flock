import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@mariozechner/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { frameBox } from "./frame.ts";
import { PALETTE, RESET } from "./palette.ts";
import { setLeadAttention } from "./tmux.ts";

type ApprovalContext = Pick<ExtensionContext, "hasUI" | "ui">;
type Action = "approve" | "edit" | "cancel";
// Same frame as the flock panel and the question dialog; amber because it waits for the user.
const AMBER = PALETTE.question.ansi;
const BOLD = "\x1b[1m";
const DIM = PALETTE.ready.ansi;
let approvalQueue: Promise<unknown> = Promise.resolve();

function displayText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n/g, "\n").replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

function preview(ctx: ApprovalContext, signal: AbortSignal | undefined, title_: string, details: string[], task: string) {
  return ctx.ui.custom<Action>((tui, _theme, _keys, done) => {
    let offset = 0;
    let total = 0;
    let page = 1;
    let finished = false;
    const finish = (action: Action) => {
      if (finished) return;
      finished = true;
      done(action);
    };
    const abort = () => finish("cancel");
    signal?.addEventListener("abort", abort, { once: true });
    const details_ = displayText(details.join("\n"));
    const order = displayText(task);
    return {
      invalidate() {},
      dispose() { signal?.removeEventListener("abort", abort); },
      render(width: number) {
        if (width <= 0) return [];
        const inner = Math.max(1, width - 4);
        const lines = [
          ...wrapTextWithAnsi(details_, inner),
          "",
          `${BOLD}Work order${RESET}`,
          ...wrapTextWithAnsi(order, inner),
        ];
        total = lines.length;
        const height = Math.max(3, Math.min(20, tui.terminal.rows - 6));
        page = Math.max(1, height - 2);
        offset = Math.max(0, Math.min(offset, total - page));
        const title = `${BOLD}${AMBER}◆ APPROVE · ${displayText(title_)}${RESET}`;
        const position = total > page ? `${DIM}${offset + 1}–${Math.min(offset + page, total)} of ${total}${RESET}` : "";
        const hint = `${BOLD}${AMBER}Enter approve${RESET}${DIM} · E edit · ${total > page ? "↑↓ PgUp/Dn · " : ""}Esc cancel${RESET}`;
        return frameBox({ title, right: position, body: lines.slice(offset, offset + page).map((line) => ` ${line}`), hint }, width, AMBER);
      },
      handleInput(data: string) {
        if (matchesKey(data, "escape")) return finish("cancel");
        if (matchesKey(data, "enter")) return finish("approve");
        if (matchesKey(data, "e") || data === "E") return finish("edit");
        if (matchesKey(data, "up")) offset--;
        else if (matchesKey(data, "down")) offset++;
        else if (matchesKey(data, "pageUp")) offset -= page;
        else if (matchesKey(data, "pageDown")) offset += page;
        else if (matchesKey(data, "home")) offset = 0;
        else if (matchesKey(data, "end")) offset = total;
        else return;
        tui.requestRender();
      },
    };
  }, { blocked: { kind: "permission", message: title_ } });
}

export function approvePane(ctx: ApprovalContext, signal: AbortSignal | undefined, title: string, details: string[], initialTask: string, autoApprove = false): Promise<string | undefined> {
  const approval = approvalQueue.then(async () => {
    if (!ctx.hasUI || signal?.aborted) return;
    if (autoApprove) return initialTask.trim() ? initialTask : undefined;
    let task = initialTask;
    setLeadAttention(true, title);
    try {
      while (!signal?.aborted) {
        const action = await preview(ctx, signal, title, details, task);
        if (signal?.aborted || action === "cancel" || !action) return;
        if (action === "approve") return task.trim() ? task : undefined;
        const edited = await ctx.ui.editor("Edit work order", task);
        if (edited?.trim()) task = edited;
      }
    } finally {
      setLeadAttention(false, title);
    }
  });
  approvalQueue = approval.catch(() => {});
  return approval;
}
