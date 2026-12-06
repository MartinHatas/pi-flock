import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@mariozechner/pi-tui";
import { stripVTControlCharacters } from "node:util";

type ApprovalContext = Pick<ExtensionContext, "hasUI" | "ui">;
type Action = "approve" | "edit" | "cancel";
// Keep permission prompts distinct from ordinary output, regardless of the Pi theme.
const BANNER = "\x1b[1;38;5;234;48;5;221m";
const BODY = "\x1b[38;5;255;48;5;23m";
const RESET = "\x1b[0m";
let approvalQueue: Promise<unknown> = Promise.resolve();

function displayText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n/g, "\n").replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

function preview(ctx: ApprovalContext, signal: AbortSignal | undefined, title: string, details: string[], task: string) {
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
    const body = displayText([...details, "", "WORK ORDER", task].join("\n"));
    return {
      invalidate() {},
      dispose() { signal?.removeEventListener("abort", abort); },
      render(width: number) {
        if (width <= 0) return [];
        const lines = wrapTextWithAnsi(body, Math.max(1, width - 2));
        total = lines.length;
        const height = Math.max(1, Math.min(20, tui.terminal.rows - 6));
        page = Math.max(1, height - 3);
        offset = Math.max(0, Math.min(offset, total - page));
        const footer = "↑↓ PgUp/Dn · E edit · Enter approve · Esc cancel";
        const header = `◆ APPROVAL REQUIRED · ${displayText(title)}`;
        const position = `Lines ${offset + 1}–${Math.min(offset + page, total)} of ${total}`;
        const content = lines.slice(offset, offset + page).map((line) => `  ${line}`);
        const rows = [header, ...content, position, footer].slice(0, height);
        return rows.map((line, index) => {
          const clipped = truncateToWidth(line, width, "…");
          const padded = clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
          const style = index === 0 || (index === rows.length - 1 && line === footer) ? BANNER : BODY;
          return `${style}${padded}${RESET}`;
        });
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
  }, { blocked: { kind: "permission", message: title } });
}

export function approvePane(ctx: ApprovalContext, signal: AbortSignal | undefined, title: string, details: string[], initialTask: string, autoApprove = false): Promise<string | undefined> {
  const approval = approvalQueue.then(async () => {
    if (!ctx.hasUI || signal?.aborted) return;
    if (autoApprove) return initialTask.trim() ? initialTask : undefined;
    let task = initialTask;
    while (!signal?.aborted) {
      const action = await preview(ctx, signal, title, details, task);
      if (signal?.aborted || action === "cancel" || !action) return;
      if (action === "approve") return task.trim() ? task : undefined;
      const edited = await ctx.ui.editor("Edit work order", task);
      if (edited?.trim()) task = edited;
    }
  });
  approvalQueue = approval.catch(() => {});
  return approval;
}
