/**
 * U-5: a child's user-audience question opens a dialog in the lead at once,
 * like `ask_user_question`, instead of a detour through the lead model.
 * Dialogs run one at a time; a question answered elsewhere never opens one.
 */
import { stripVTControlCharacters } from "node:util";

export type AskOption = { label: string; description?: string };

export type DialogQuestion = {
  name: string;
  id: string;
  re?: string;
  question: string;
  options?: AskOption[];
  multiSelect?: boolean;
};

type DialogOpts = { signal?: AbortSignal; blockedKind?: "question" };
export type DialogUI = {
  select(title: string, items: string[], opts?: DialogOpts): Promise<string | undefined>;
  input(title: string, placeholder?: string, opts?: DialogOpts): Promise<string | undefined>;
};

export const TYPE_OWN = "Type my own answer…";
export const ANSWER_LATER = "Answer later";
export const MAX_OPTIONS = 6;

/** `PI_FLOCK_ASK_DIALOG=0` falls back to the U-4 flow (lead model asks). */
export const askDialogEnabled = (env: NodeJS.ProcessEnv = process.env) => env.PI_FLOCK_ASK_DIALOG?.trim() !== "0";

const clean = (text: string) => stripVTControlCharacters(text).replace(/\r\n/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");

/** First line is the header (also the terminal's blocked message); the question is the body. */
export function dialogTitle(q: DialogQuestion): string {
  return `${clean(q.name)} asks you · ${q.id}${q.re ? ` (re ${q.re})` : ""}\n\n${clean(q.question).trim()}`;
}

/** The user's answer text, or undefined to answer later (Esc, "Answer later", empty input). */
export async function promptAnswer(ui: DialogUI, q: DialogQuestion, signal?: AbortSignal): Promise<string | undefined> {
  const opts: DialogOpts = { signal, blockedKind: "question" };
  const title = dialogTitle(q);
  const typeOwn = async (prefix: string[] = []) => {
    const typed = (await ui.input(title, "Type your answer · Esc to answer later", opts))?.trim();
    return typed ? [...prefix, typed].join(", ") : undefined;
  };
  const options = (q.options ?? []).filter((o) => o.label?.trim()).slice(0, MAX_OPTIONS);
  if (!options.length) return typeOwn();
  const item = (o: AskOption) => clean(`${o.label.trim()}${o.description?.trim() ? ` — ${o.description.trim()}` : ""}`);
  if (!q.multiSelect) {
    const items = [...options.map(item), TYPE_OWN, ANSWER_LATER];
    const choice = await ui.select(title, items, opts);
    const index = choice === undefined ? -1 : items.indexOf(choice);
    if (index < 0 || choice === ANSWER_LATER) return undefined;
    return choice === TYPE_OWN ? typeOwn() : options[index].label.trim();
  }
  // Multi-select through plain selects: each pick toggles, Done submits.
  const picked = new Set<number>();
  while (!signal?.aborted) {
    const done = picked.size ? `Done (${picked.size} selected)` : undefined;
    const items = [...options.map((o, i) => `${picked.has(i) ? "[x]" : "[ ]"} ${item(o)}`), ...(done ? [done] : []), TYPE_OWN, ANSWER_LATER];
    const choice = await ui.select(title, items, opts);
    const labels = () => options.filter((_, i) => picked.has(i)).map((o) => o.label.trim());
    if (choice === undefined || choice === ANSWER_LATER) return undefined;
    if (choice === done) return labels().join(", ");
    if (choice === TYPE_OWN) return typeOwn(labels());
    const index = items.indexOf(choice);
    if (index < 0 || index >= options.length) return undefined;
    if (!picked.delete(index)) picked.add(index);
  }
  return undefined;
}

export type AskDialogDeps = {
  /** UI at the time the dialog opens; undefined (headless) skips it. */
  ui: () => DialogUI | undefined;
  /** Still unanswered? Checked before opening and while open. */
  isPending: (q: DialogQuestion) => boolean;
  answer: (q: DialogQuestion, text: string) => void;
  pollMs?: number;
};

/** One dialog at a time, in arrival order; a queued or open question is not queued twice. */
export function createAskDialogQueue(deps: AskDialogDeps) {
  let chain: Promise<void> = Promise.resolve();
  const queued = new Set<string>();
  const key = (q: DialogQuestion) => `${q.name}\0${q.id}`;
  async function show(q: DialogQuestion) {
    const ui = deps.ui();
    if (!ui || !deps.isPending(q)) return;
    const controller = new AbortController();
    // Answered in the pane or dashboard while open: close the dialog.
    const poll = setInterval(() => { if (!deps.isPending(q)) controller.abort(); }, deps.pollMs ?? 1000);
    poll.unref?.();
    try {
      const text = await promptAnswer(ui, q, controller.signal);
      if (text !== undefined && deps.isPending(q)) deps.answer(q, text);
    } finally {
      clearInterval(poll);
    }
  }
  return {
    enqueue(q: DialogQuestion): Promise<void> {
      if (queued.has(key(q))) return chain;
      queued.add(key(q));
      chain = chain.then(() => show(q)).catch(() => {}).finally(() => queued.delete(key(q)));
      return chain;
    },
  };
}
