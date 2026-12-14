import { ExtensionEditorComponent, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { frameBox } from "./frame.ts";
import { PALETTE, RESET } from "./palette.ts";
import { setLeadAttention } from "./tmux.ts";
import { answeredFrom, once, registerRemote, unregisterRemote } from "./remote.ts";

type ApprovalContext = Pick<ExtensionContext, "hasUI" | "ui">;
/** `pi.events`: a child's subagent-done.ts hears APPROVAL_DIALOG and shows its own attention. */
type Events = { emit(channel: string, data: unknown): void };
type Action = "approve" | "edit" | "each" | "cancel";
/** Event bus channel: `{ open, reason }` when an approval dialog opens or closes in this pane (P1-7). */
export const APPROVAL_DIALOG = "pi-flock:approval-dialog";
/** P1-8: approvals requested this close together share one dialog. Parallel tool calls and codemode batches arrive within a tick. */
export const BATCH_WINDOW_MS = 100;
// Same frame as the flock panel and the question dialog; amber because it waits for the user.
const AMBER = PALETTE.question.ansi;
const BOLD = "\x1b[1m";
const DIM = PALETTE.ready.ansi;
let approvalQueue: Promise<unknown> = Promise.resolve();

/**
 * TG-4: who else hears about a launch approval or a review decision waiting for the user (index.ts: the session's
 * Telegram topic): `open` when it starts waiting, `done` with how it ended. Plain text; the tap never blocks a dialog.
 */
/** TG-7 M3 `about`: a review decision's child and commit (the Mini App offers its diff and report beside it). */
export type DialogTap = { open(kind: "approval" | "gate", ref: string, text: string, about?: { child?: string; commit?: string }): void; done(ref: string, text: string): void };
let tap: DialogTap | undefined;
export const setDialogTap = (next: DialogTap | undefined) => void (tap = next);
let tapped = 0;
const tell = (run: () => void) => {
  try {
    run();
  } catch {} // A tap's failure is its own; the dialog goes on.
};
/** DX-9: settles once the launch and review dialogs queued so far are closed. */
export const dialogsSettled = (): Promise<void> => approvalQueue.then(() => undefined, () => undefined);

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

/** What a framed dialog's keys do: `keys` maps a key (`enter` or a letter, either case) to an action; Esc gives `escape`. `hintRight`: dim text at the bottom right (the review mode). */
type DialogKeys<A extends string> = { hints: string[][]; keys: Array<[string, A]>; escape: A; hintRight?: string };

/** The scrollable amber frame shared by launch approvals and review decisions: `◆ <verb> · <title>`, body, key hints. */
function framedDialog<A extends string>(ctx: ApprovalContext, signal: AbortSignal | undefined, verb: string, title_: string, body: (inner: number) => string[], spec: DialogKeys<A>) {
  return ctx.ui.custom<A>((tui, _theme, _keys, done) => {
    let offset = 0;
    let total = 0;
    let page = 1;
    let finished = false;
    const finish = (action: A) => {
      if (finished) return;
      finished = true;
      done(action);
    };
    const abort = () => finish(spec.escape);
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
        // The scroll keys take a body row of their own so the footer keeps all decision keys (UX2-09).
        const scrolls = total > page;
        if (scrolls) page = Math.max(1, page - 1);
        offset = Math.max(0, Math.min(offset, total - page));
        const title = `${BOLD}${AMBER}◆ ${verb} · ${displayText(title_)}${RESET}`;
        const position = scrolls ? `${DIM}${offset + 1}–${Math.min(offset + page, total)} of ${total}${RESET}` : "";
        // The widest wording that fits the bottom edge (`╰ hint ╯`).
        const [first, ...rest] = spec.hints.find((keys) => visibleWidth(keys.join(" · ")) + 4 <= width) ?? spec.hints.at(-1)!;
        const hint = `${BOLD}${AMBER}${first}${RESET}${DIM} · ${rest.join(" · ")}${RESET}`;
        const rows = lines.slice(offset, offset + page).map((line) => ` ${line}`);
        if (scrolls) rows.push(`${DIM} ↑↓ PgUp/Dn scroll${RESET}`);
        return frameBox({ title, right: position, body: rows, hint, ...(spec.hintRight ? { hintRight: `${DIM}${spec.hintRight}${RESET}` } : {}) }, width, AMBER);
      },
      handleInput(data: string) {
        if (matchesKey(data, "escape")) return finish(spec.escape);
        const key = spec.keys.find(([name]) => matchesKey(data, name as KeyId) || (name.length === 1 && data === name.toUpperCase()));
        if (key) return finish(key[1]);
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

/** The launch approval frame; `batch` swaps E edit for R one by one and words the keys for all. */
function preview(ctx: ApprovalContext, signal: AbortSignal | undefined, title: string, body: (inner: number) => string[], batch = false) {
  return framedDialog<Action>(ctx, signal, "APPROVE", title, body, batch
    ? { hints: [["Enter approve all", "R one by one", "Esc cancel all"], ["Enter approve all", "R each", "Esc cancel all"], ["Enter all", "R each", "Esc cancel all"]], keys: [["enter", "approve"], ["r", "each"]], escape: "cancel" }
    : { hints: [["Enter approve", "E edit", "Esc cancel"]], keys: [["enter", "approve"], ["e", "edit"]], escape: "cancel" });
}

/**
 * Pi's editor dialog in `ctx.ui.custom`: `ctx.ui.editor` takes no signal (Pi 1.8), so an aborted launch
 * left it open and the approval queue stuck behind it (A1-12). Here the abort closes it.
 */
function editTask(ctx: ApprovalContext, signal: AbortSignal | undefined, task: string, heading = "Edit work order") {
  return ctx.ui.custom<string | undefined>((tui, _theme, keybindings, done) => {
    const cancel = () => done(undefined);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const editor = new ExtensionEditorComponent(tui, keybindings, heading, task, done, cancel);
    return Object.assign(editor, { dispose: () => signal?.removeEventListener("abort", cancel) });
  }, { blocked: { kind: "question", message: heading } });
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

/** Several launches: one dialog to approve or cancel them all, or go through them one by one (edit or skip each). */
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
    if (action === "each") request.resolve(await approveOne(ctx, events, request));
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
export function approvePane(ctx: ApprovalContext, signal: AbortSignal | undefined, title: string, details: string[], task: string, autoSpawn = false, events?: Events): Promise<string | undefined> {
  if (!ctx.hasUI || signal?.aborted) return Promise.resolve(undefined);
  if (autoSpawn) return Promise.resolve(task.trim() ? task : undefined);
  const ref = `launch-${++tapped}`;
  tell(() => tap?.open("approval", ref, [`🛂 Launch ${displayText(title)}?`, ...details.map(displayText).filter(Boolean).slice(0, 6), "", `Work order: ${displayText(task).split("\n").find((line) => line.trim()) ?? ""}`].join("\n")));
  // TG-5: Telegram may decide it too; whichever answers first wins, and the dialog closes if Telegram did.
  const remote = new AbortController();
  const dialogSignal = signal ? AbortSignal.any([signal, remote.signal]) : remote.signal;
  const decision = once();
  return new Promise((resolve, reject) => {
    // `via`: the remote side that answered (Telegram, or the Mini App); none: the TUI.
    const settle = (result: string | undefined, via?: string) => {
      if (!decision.take()) return false;
      unregisterRemote(ref);
      tell(() => tap?.done(ref, via ? `✓ answered in ${via}: ${result !== undefined ? "yes" : "no"}` : result !== undefined ? "✓ approved in TUI" : signal?.aborted ? "✗ no longer waiting" : "✗ declined in TUI"));
      resolve(result);
      return true;
    };
    // rv-36: the caller gave up (its tool call was aborted): settled and unregistered at once, dialog open or not.
    signal?.addEventListener("abort", () => void settle(undefined), { once: true });
    registerRemote(ref, { answer: (value) => {
      if (value.kind !== "approval" || signal?.aborted || !settle(value.yes && task.trim() ? task : undefined, answeredFrom(value.via))) return false;
      remote.abort();
      tell(() => ctx.ui.notify(`${displayText(title)}: answered in ${answeredFrom(value.via)} (${value.yes ? "yes" : "no"})`, "info"));
      return true;
    } });
    pending ??= { ctx, events, requests: [] };
    pending.requests.push({ signal: dialogSignal, title, details, task, resolve: (result) => void settle(result), reject });
    // shortcut: a launch whose preflight is slow (a `repo` clone's ls-remote) can miss the window and get its own dialog; hold the batch for it if that annoys.
    clearTimeout(pending.timer);
    pending.timer = setTimeout(flush, BATCH_WINDOW_MS);
  });
}

/**
 * One finished child turn that may be reviewed: the dialog title (`<child> · <wo-N> · round N (last: …)`), its summary
 * lines, its diff (stat, then patch) for `d`, and the review mode for the footer.
 */
/** TG-7 M3 `child`, `sha`: what is up for review (the Mini App's gate card links its diff and report). */
export type ReviewAsk = { title: string; lines: string[]; diff?: () => string[]; mode?: string; child?: string; sha?: string };
/**
 * The user's review decision; `always` also switches the review gate to always; `lead`: the lead decides this one, as
 * in auto. `headless`: no UI could ask. `aborted`: the lead session ended (or its review work was aborted) before the
 * user decided; nothing was decided.
 */
export type ReviewChoice = { action: "review" | "skip" | "always" | "lead"; note?: string; headless?: boolean; aborted?: boolean };
type ReviewAction = "review" | "note" | "diff" | "lead" | "skip" | "always" | "each";
type ReviewRequest = ReviewAsk & { signal?: AbortSignal; resolve: (choice: ReviewChoice) => void; reject: (error: unknown) => void };
/** Reports reach the lead on each child's 1 s watcher tick: done reports a tick or so apart share one dialog. */
export const REVIEW_BATCH_WINDOW_MS = 1500;
let pendingReviews: { ctx: ApprovalContext; events?: Events; requests: ReviewRequest[]; timer?: ReturnType<typeof setTimeout> } | undefined;
const ABORTED: ReviewChoice = { action: "skip", aborted: true };
const GATE_DONE: Record<ReviewChoice["action"], string> = { review: "✓ review chosen in TUI", always: "✓ review chosen in TUI (always from now on)", lead: "✓ left to the lead in TUI", skip: "✓ skipped in TUI" };
const GATE_WORD: Record<ReviewChoice["action"], string> = { review: "review", always: "review (always)", lead: "lead decides", skip: "skip" };

const reviewBody = ({ lines }: ReviewAsk, note: string | undefined, inner: number) => [
  ...wrapTextWithAnsi(displayText(lines.join("\n")), inner),
  ...(note ? ["", `${BOLD}Focus note${RESET}`, ...wrapTextWithAnsi(displayText(note), inner)] : []),
];

/** `d` in the review dialog: the diff, read-only, scrolled with ↑↓ PgUp/PgDn; Esc (or d, q) goes back to the decision. */
function showDiff(ctx: ApprovalContext, signal: AbortSignal | undefined, title: string, lines: string[]) {
  const paint = (line: string) => /^\+(?!\+\+ )/.test(line) ? `${PALETTE.done.ansi}${line}${RESET}` : /^-(?!-- )/.test(line) ? `${PALETTE.failed.ansi}${line}${RESET}` : /^@@/.test(line) ? `${PALETTE.working.ansi}${line}${RESET}` : line;
  const shown = lines.map((line) => paint(displayText(line)));
  return framedDialog<"back">(ctx, signal, "DIFF", title, (inner) => shown.map((line) => truncateToWidth(line, inner, "…")), {
    hints: [["Esc back to the decision", "read-only"], ["Esc back"]],
    keys: [["d", "back"], ["q", "back"]],
    escape: "back",
  });
}

/**
 * One review: Enter review, e focus note (then decide again), d diff, l lead decides, s skip, a always (always from now
 * on); Esc skips. An abort closes it undecided.
 */
async function decideOne(ctx: ApprovalContext, events: Events | undefined, request: ReviewAsk & { signal?: AbortSignal }): Promise<ReviewChoice> {
  const { signal } = request;
  if (signal?.aborted) return ABORTED;
  let note: string | undefined;
  attention(events, true, `Review ${request.title}`);
  try {
    for (;;) {
      const action = await framedDialog<ReviewAction>(ctx, signal, "REVIEW?", request.title, (inner) => reviewBody(request, note, inner), {
        hints: [
          ["Enter review", "e note", "d diff", "l lead decides", "s skip", "a always", "Esc skip"],
          ["Enter review", "e note", "d diff", "l lead", "s skip", "a always"],
          ["Enter review", "e", "d", "l", "s", "a"],
        ],
        keys: [["enter", "review"], ["e", "note"], ["d", "diff"], ["l", "lead"], ["s", "skip"], ["a", "always"]],
        escape: "skip",
        ...(request.mode ? { hintRight: `mode ${request.mode}` } : {}),
      });
      if (signal?.aborted) return ABORTED;
      if (action === "note") {
        const edited = await editTask(ctx, signal, note ?? "", "Focus note for the reviewer");
        if (signal?.aborted) return ABORTED;
        if (edited !== undefined) note = edited.trim() || undefined;
        continue;
      }
      if (action === "diff") {
        await showDiff(ctx, signal, request.title, request.diff?.() ?? ["(no diff)"]);
        if (signal?.aborted) return ABORTED;
        continue;
      }
      if (action === "review" || action === "always") return { action, ...(note ? { note } : {}) };
      if (action === "lead") return { action };
      return { action: "skip" };
    }
  } finally {
    attention(events, false, `Review ${request.title}`);
  }
}

/** Several: Enter review all, a always (review all, always from now on), l the lead decides all, R one by one, s or Esc skip all. Aborted ones decide nothing. */
async function decideBatch(ctx: ApprovalContext, events: Events | undefined, requests: ReviewRequest[]): Promise<void> {
  const open = requests.filter((request) => !request.signal?.aborted);
  for (const request of requests) if (!open.includes(request)) request.resolve(ABORTED);
  if (open.length < 2) {
    for (const request of open) request.resolve(await decideOne(ctx, events, request));
    return;
  }
  // The dialog closes once every request in it was aborted (one lead session asks them all).
  const allAborted = new AbortController();
  const onAbort = () => { if (open.every((request) => request.signal?.aborted)) allAborted.abort(); };
  for (const request of open) request.signal?.addEventListener("abort", onAbort, { once: true });
  const title = `${open.length} finished children`;
  let action: ReviewAction | undefined;
  attention(events, true, `Review ${title}`);
  try {
    action = await framedDialog<ReviewAction>(ctx, allAborted.signal, "REVIEW?", title, (inner) => open.flatMap((request, i) => [
      ...(i ? [""] : []),
      `${BOLD}${AMBER}${i + 1}. ${displayText(request.title)}${RESET}`,
      ...reviewBody(request, undefined, inner),
    ]), {
      hints: [["Enter review all", "R one by one", "l lead decides", "s skip all", "a always"], ["Enter all", "R each", "l lead", "s skip all", "a always"]],
      keys: [["enter", "review"], ["r", "each"], ["l", "lead"], ["s", "skip"], ["a", "always"]],
      escape: "skip",
      ...(open[0].mode ? { hintRight: `mode ${open[0].mode}` } : {}),
    });
  } finally {
    attention(events, false, `Review ${title}`);
    for (const request of open) request.signal?.removeEventListener("abort", onAbort);
  }
  for (const request of open) {
    if (request.signal?.aborted) request.resolve(ABORTED);
    else if (action === "each") request.resolve(await decideOne(ctx, events, request));
    else request.resolve({ action: action === "review" || action === "always" || action === "lead" ? action : "skip" });
  }
}

/**
 * Ask the user whether to review a child's finished work. Asks arriving within REVIEW_BATCH_WINDOW_MS of each other
 * share one dialog; review and launch dialogs never overlap. Without a UI nobody can answer: skipped (`headless`).
 * `signal` (the lead session's review work): aborted, the ask leaves its batch at once, or its open dialog closes, undecided.
 */
export function askReview(ctx: ApprovalContext, request: ReviewAsk, events?: Events, signal?: AbortSignal): Promise<ReviewChoice> {
  if (signal?.aborted) return Promise.resolve(ABORTED);
  if (!ctx.hasUI) return Promise.resolve({ action: "skip", headless: true });
  const ref = `review-${++tapped}`;
  tell(() => tap?.open("gate", ref, [`🙋 Review ${displayText(request.title)}?`, ...request.lines.map(displayText).filter(Boolean).slice(0, 8)].join("\n"), { ...(request.child ? { child: request.child } : {}), ...(request.sha ? { commit: request.sha } : {}) }));
  // TG-5: as for launches, Telegram may decide it; the first answer wins and the dialog closes if Telegram did.
  const remote = new AbortController();
  const dialogSignal = signal ? AbortSignal.any([signal, remote.signal]) : remote.signal;
  const decision = once();
  return new Promise((resolveChoice, reject) => {
    const settle = (choice: ReviewChoice, via?: string) => {
      if (!decision.take()) return false;
      unregisterRemote(ref);
      tell(() => tap?.done(ref, via ? `✓ answered in ${via}: ${GATE_WORD[choice.action]}` : choice.aborted ? "✗ no longer waiting" : GATE_DONE[choice.action]));
      resolveChoice(choice);
      return true;
    };
    const resolve = (choice: ReviewChoice) => void settle(choice);
    signal?.addEventListener("abort", () => void settle(ABORTED), { once: true });
    registerRemote(ref, { answer: (value) => {
      if (value.kind !== "gate" || signal?.aborted || !settle({ action: value.action }, answeredFrom(value.via))) return false;
      remote.abort();
      tell(() => ctx.ui.notify(`Review ${displayText(request.title)}: answered in ${answeredFrom(value.via)} (${GATE_WORD[value.action]})`, "info"));
      return true;
    } });
    const entry: ReviewRequest = { ...request, signal: dialogSignal, resolve, reject };
    const batch = (pendingReviews ??= { ctx, events, requests: [] });
    batch.requests.push(entry);
    // Not dispatched yet: an abort (or Telegram's answer) takes it out, and an empty batch never opens a dialog with a stale context.
    dialogSignal.addEventListener("abort", () => {
      if (pendingReviews !== batch) return;
      batch.requests = batch.requests.filter((other) => other !== entry);
      if (!batch.requests.length) {
        clearTimeout(batch.timer);
        pendingReviews = undefined;
      }
      resolve(ABORTED);
    }, { once: true });
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => {
      pendingReviews = undefined;
      approvalQueue = approvalQueue.then(() => decideBatch(batch.ctx, batch.events, batch.requests)).catch((error) => {
        for (const other of batch.requests) other.reject(error);
      });
    }, REVIEW_BATCH_WINDOW_MS);
    batch.timer.unref?.();
  });
}
