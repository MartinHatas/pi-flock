import { ExtensionEditorComponent, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { frameBox } from "./frame.ts";
import { PALETTE, RESET } from "./palette.ts";
import { setLeadAttention } from "./tmux.ts";

type ApprovalContext = Pick<ExtensionContext, "hasUI" | "ui">;
/** `pi.events`: a child's subagent-done.ts hears APPROVAL_DIALOG and shows its own attention. */
type Events = { emit(channel: string, data: unknown): void };
type Action = "approve" | "edit" | "review" | "cancel";
/** Event bus channel: `{ open, reason }` when an approval dialog opens or closes in this pane (P1-7). */
export const APPROVAL_DIALOG = "pi-flock:approval-dialog";
/** P1-8: approvals requested this close together share one dialog. Parallel tool calls and codemode batches arrive within a tick. */
export const BATCH_WINDOW_MS = 100;
// Same frame as the flock panel and the question dialog; amber because it waits for the user.
const AMBER = PALETTE.question.ansi;
const BOLD = "\x1b[1m";
const DIM = PALETTE.ready.ansi;
let approvalQueue: Promise<unknown> = Promise.resolve();

type Request = { signal?: AbortSignal; title: string; details: string[]; task: string; resolve: (task: string | undefined) => void; reject: (error: unknown) => void };
type Batch = { ctx: ApprovalContext; events?: Events; requests: Request[]; timer?: ReturnType<typeof setTimeout> };
let pending: Batch | undefined;

function displayText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n/g, "\n").replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

/** Details, then the work order under a bold heading. */
const requestLines = (details: string[], task: string, inner: number) => [
  ...wrapTextWithAnsi(displayText(details.join("\n")), inner),
  "",
  `${BOLD}Work order${RESET}`,
  ...wrapTextWithAnsi(displayText(task), inner),
];

/** The scrollable approval frame; `batch` swaps E edit for R one by one and words the keys for all. */
function preview(ctx: ApprovalContext, signal: AbortSignal | undefined, title_: string, body: (inner: number) => string[], batch = false) {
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
    return {
      invalidate() {},
      dispose() { signal?.removeEventListener("abort", abort); },
      render(width: number) {
        if (width <= 0) return [];
        const lines = body(Math.max(1, width - 4));
        total = lines.length;
        const height = Math.max(3, Math.min(20, tui.terminal.rows - 6));
        page = Math.max(1, height - 2);
        // The scroll keys take a body row of their own so the footer keeps all three decision keys (UX2-09).
        const scrolls = total > page;
        if (scrolls) page = Math.max(1, page - 1);
        offset = Math.max(0, Math.min(offset, total - page));
        const title = `${BOLD}${AMBER}◆ APPROVE · ${displayText(title_)}${RESET}`;
        const position = scrolls ? `${DIM}${offset + 1}–${Math.min(offset + page, total)} of ${total}${RESET}` : "";
        const hints = batch
          ? [["Enter approve all", "R one by one", "Esc cancel all"], ["Enter approve all", "R each", "Esc cancel all"], ["Enter all", "R each", "Esc cancel all"]]
          : [["Enter approve", "E edit", "Esc cancel"]];
        // The widest wording that fits the bottom edge (`╰ hint ╯`).
        const [first, ...rest] = hints.find((keys) => visibleWidth(keys.join(" · ")) + 4 <= width) ?? hints.at(-1)!;
        const hint = `${BOLD}${AMBER}${first}${RESET}${DIM} · ${rest.join(" · ")}${RESET}`;
        const rows = lines.slice(offset, offset + page).map((line) => ` ${line}`);
        if (scrolls) rows.push(`${DIM} ↑↓ PgUp/Dn scroll${RESET}`);
        return frameBox({ title, right: position, body: rows, hint }, width, AMBER);
      },
      handleInput(data: string) {
        if (matchesKey(data, "escape")) return finish("cancel");
        if (matchesKey(data, "enter")) return finish("approve");
        if (!batch && (matchesKey(data, "e") || data === "E")) return finish("edit");
        if (batch && (matchesKey(data, "r") || data === "R")) return finish("review");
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

/**
 * Pi's editor dialog in `ctx.ui.custom`: `ctx.ui.editor` takes no signal (Pi 1.8), so an aborted launch
 * left it open and the approval queue stuck behind it (A1-12). Here the abort closes it.
 */
function editTask(ctx: ApprovalContext, signal: AbortSignal | undefined, task: string) {
  return ctx.ui.custom<string | undefined>((tui, _theme, keybindings, done) => {
    const cancel = () => done(undefined);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const editor = new ExtensionEditorComponent(tui, keybindings, "Edit work order", task, done, cancel);
    return Object.assign(editor, { dispose: () => signal?.removeEventListener("abort", cancel) });
  }, { blocked: { kind: "question", message: "Edit work order" } });
}

/** UX-1 in the lead (border `● NEEDS YOU`); in a child, its card and bell via APPROVAL_DIALOG. */
function attention(events: Events | undefined, open: boolean, reason: string) {
  setLeadAttention(open, reason);
  events?.emit(APPROVAL_DIALOG, { open, reason });
}

/** One launch: approve, edit (then approve again) or cancel. */
async function approveOne(ctx: ApprovalContext, events: Events | undefined, { signal, title, details, task: initialTask }: Request): Promise<string | undefined> {
  if (signal?.aborted) return;
  let task = initialTask;
  attention(events, true, title);
  try {
    while (!signal?.aborted) {
      const action = await preview(ctx, signal, title, (inner) => requestLines(details, task, inner));
      if (signal?.aborted || action === "cancel" || !action) return;
      if (action === "approve") return task.trim() ? task : undefined;
      const edited = await editTask(ctx, signal, task);
      if (edited?.trim()) task = edited;
    }
  } finally {
    attention(events, false, title);
  }
}

/** Several launches: one dialog to approve or cancel them all, or review them one by one (edit or skip each). */
async function approveBatch({ ctx, events, requests }: Batch): Promise<void> {
  const open = requests.filter((request) => !request.signal?.aborted);
  for (const request of requests) if (!open.includes(request)) request.resolve(undefined);
  if (open.length < 2) {
    for (const request of open) request.resolve(await approveOne(ctx, events, request));
    return;
  }
  // The dialog closes once every launch in it was aborted.
  const allAborted = new AbortController();
  const onAbort = () => { if (open.every((request) => request.signal?.aborted)) allAborted.abort(); };
  for (const request of open) request.signal?.addEventListener("abort", onAbort, { once: true });
  const title = `${open.length} launches`;
  let action: Action | undefined;
  attention(events, true, title);
  try {
    action = await preview(ctx, allAborted.signal, title, (inner) => open.flatMap((request, i) => [
      ...(i ? [""] : []),
      `${BOLD}${AMBER}${i + 1}. ${displayText(request.title)}${RESET}`,
      ...requestLines(request.details, request.task, inner),
    ]), true);
  } finally {
    attention(events, false, title);
    for (const request of open) request.signal?.removeEventListener("abort", onAbort);
  }
  for (const request of open) {
    if (action === "review") request.resolve(await approveOne(ctx, events, request));
    else request.resolve(action === "approve" && !request.signal?.aborted && request.task.trim() ? request.task : undefined);
  }
}

function flush() {
  const batch = pending;
  pending = undefined;
  if (!batch) return;
  const run = approvalQueue.then(() => approveBatch(batch)).catch((error) => {
    for (const request of batch.requests) request.reject(error);
  });
  approvalQueue = run;
}

/**
 * Ask the user to approve a launch in this pane; resolves to the (possibly edited) work order, or undefined.
 * Requests arriving within BATCH_WINDOW_MS of each other share one dialog; dialogs never overlap.
 */
export function approvePane(ctx: ApprovalContext, signal: AbortSignal | undefined, title: string, details: string[], task: string, autoApprove = false, events?: Events): Promise<string | undefined> {
  if (!ctx.hasUI || signal?.aborted) return Promise.resolve(undefined);
  if (autoApprove) return Promise.resolve(task.trim() ? task : undefined);
  return new Promise((resolve, reject) => {
    pending ??= { ctx, events, requests: [] };
    pending.requests.push({ signal, title, details, task, resolve, reject });
    // shortcut: a launch whose preflight is slow (a `repo` clone's ls-remote) can miss the window and get its own dialog; hold the batch for it if that annoys.
    clearTimeout(pending.timer);
    pending.timer = setTimeout(flush, BATCH_WINDOW_MS);
  });
}
