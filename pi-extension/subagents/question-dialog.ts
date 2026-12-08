import { stripVTControlCharacters } from "node:util";
import { Editor, matchesKey, wrapTextWithAnsi, type EditorTheme } from "@earendil-works/pi-tui";
import { frameBox } from "./frame.ts";
import { PALETTE, RESET } from "./palette.ts";
import { humanIds } from "./display.ts";

/**
 * U-8: the dialog a child opens in its own pane for an `audience: "user"` question,
 * and the lead's `ask_user_question` (lead-question.ts).
 * Ported from the user's ask-user-question extension: free text, single choice,
 * multi choice with checkboxes, "Other…" typed answer; Esc cancels. Drawn in the
 * flock frame in question amber so it matches the child card above it.
 */

export type QuestionOption = { label: string; description?: string };
/** `details`: extra context shown dim under the question. */
export type DialogQuestion = { id: string; question: string; details?: string; options?: QuestionOption[]; multiSelect?: boolean };
/** How the answer was given: `picked` option indices (0-based, blank labels skipped), `typed` free text. */
export type DialogChoice = { picked: number[]; typed?: string };
type Done = (answer: string | undefined, choice?: DialogChoice) => void;

type Tui = { requestRender(): void; terminal: { rows: number } };
type Item = { label: string; description?: string; kind: "option" | "other" | "submit" };

const AMBER = PALETTE.question.ansi;
const GREEN = PALETTE.done.ansi;
const DIM = PALETTE.ready.ansi;
const BOLD = "\x1b[1m";
const amber = (text: string) => `${AMBER}${text}${RESET}`;
const dim = (text: string) => `${DIM}${text}${RESET}`;
const clean = (text: string) => stripVTControlCharacters(text).replace(/\r\n/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");

const editorTheme: EditorTheme = {
  borderColor: amber,
  selectList: { selectedPrefix: amber, selectedText: amber, description: dim, scrollInfo: dim, noMatch: amber },
};

/** Dialog component: `done(answer, choice)` with the answer text, or `done(undefined)` on Esc. */
export class QuestionDialog {
  private readonly items: Item[];
  private readonly multi: boolean;
  private readonly editor: Editor;
  private cursor = 0;
  /** Typing the free-text answer: always for a question without options, else after picking "Other…". */
  private editing: boolean;
  private readonly picked = new Set<number>();
  /** First body line shown; the body pages when it is taller than the pane (UX2-08). */
  private offset = 0;
  private page = 1;
  /** Arrow keys and typing bring the cursor back into view; PgUp/PgDn read the question freely. */
  private follow = true;
  private other = "";
  private readonly tui: Tui;
  private readonly q: DialogQuestion;
  private readonly done: Done;

  constructor(tui: Tui, q: DialogQuestion, done: Done) {
    this.tui = tui;
    this.q = q;
    this.done = done;
    const options = (q.options ?? []).filter((o) => o.label.trim());
    this.multi = !!q.multiSelect && options.length > 0;
    this.items = options.length
      ? [
        ...options.map((o) => ({ label: o.label.trim(), description: o.description?.trim() || undefined, kind: "option" as const })),
        { label: "Other…", kind: "other" },
        ...(this.multi ? [{ label: "Submit", kind: "submit" as const }] : []),
      ]
      : [];
    this.editing = !this.items.length;
    this.editor = new Editor(tui, editorTheme);
    this.editor.onSubmit = (value) => this.submitText(value.trim());
  }

  invalidate() {}

  private submitText(text: string) {
    if (!text) return;
    if (!this.multi) return this.done(text, { picked: [], typed: text });
    this.other = text;
    this.editing = false;
    this.tui.requestRender();
  }

  /** Multi-select answer: picked labels in option order, then the typed one, joined with `, `. */
  private multiAnswer(): string {
    const labels = this.items.filter((item, i) => item.kind === "option" && this.picked.has(i)).map((item) => item.label);
    return [...labels, ...(this.other ? [this.other] : [])].join(", ");
  }

  handleInput(data: string) {
    if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      this.offset += matchesKey(data, "pageUp") ? -this.page : this.page;
      this.follow = false;
      return this.tui.requestRender();
    }
    this.follow = true;
    if (this.editing) {
      if (matchesKey(data, "escape")) {
        // Without options Esc cancels; after "Other…" it goes back to the list.
        if (!this.items.length) return this.done(undefined);
        this.editing = false;
      } else this.editor.handleInput(data);
      return this.tui.requestRender();
    }
    if (matchesKey(data, "escape")) return this.done(undefined);
    if (matchesKey(data, "up") || matchesKey(data, "down")) {
      this.cursor = Math.max(0, Math.min(this.items.length - 1, this.cursor + (matchesKey(data, "up") ? -1 : 1)));
      return this.tui.requestRender();
    }
    const item = this.items[this.cursor];
    const enter = matchesKey(data, "enter");
    if (!enter && !(this.multi && matchesKey(data, "space"))) return;
    if (item.kind === "other") {
      // Space on a typed Other clears it; Enter (or Space on an empty one) edits it.
      if (!enter && this.other) this.other = "";
      else {
        this.editing = true;
        this.editor.setText(this.other);
      }
    } else if (item.kind === "submit") {
      if (enter && (this.picked.size || this.other)) {
        const picked = [...this.picked].sort((a, b) => a - b);
        return this.done(this.multiAnswer(), { picked, ...(this.other ? { typed: this.other } : {}) });
      }
    } else if (!this.multi) {
      return this.done(item.label, { picked: [this.cursor] });
    } else if (!this.picked.delete(this.cursor)) this.picked.add(this.cursor);
    this.tui.requestRender();
  }

  render(width: number): string[] {
    if (width < 4) return [];
    const inner = width - 4;
    const wrap = (text: string, indent = "") => wrapTextWithAnsi(text, Math.max(1, inner - indent.length)).map((line) => ` ${indent}${line}`);
    const details = clean(this.q.details ?? "").trim();
    const body: string[] = [...wrap(`${BOLD}${clean(this.q.question).trim()}${RESET}`), ...(details ? ["", ...wrap(dim(details))] : []), ""];
    // The lines that must stay in view: the selected option and its description, or the answer editor.
    let focus = [0, 0];
    this.items.forEach((item, i) => {
      const here = i === this.cursor && !this.editing;
      if (here) focus = [body.length, body.length];
      const mark = here ? amber("›") : " ";
      let label: string;
      if (item.kind === "submit") {
        const count = this.picked.size + (this.other ? 1 : 0);
        label = count ? `${GREEN}✓ Submit (${count} selected)${RESET}` : dim("○ Submit");
      } else {
        const checked = item.kind === "option" ? this.picked.has(i) : !!this.other;
        const box = this.multi ? `${checked ? `${GREEN}[x]${RESET}` : "[ ]"} ` : "";
        const number = item.kind === "option" ? `${i + 1}. ` : "";
        const typed = item.kind === "other" && this.other ? dim(` — ${clean(this.other)}`) : "";
        label = `${box}${number}${clean(item.label)}${typed}`;
      }
      body.push(` ${mark} ${here ? `${BOLD}${AMBER}${stripVTControlCharacters(label)}${RESET}` : label}`);
      if (item.description) body.push(...wrap(dim(clean(item.description)), "     "));
      if (here) focus = [focus[0], body.length - 1];
    });
    if (this.editing) {
      if (this.items.length) body.push("", dim(" Your answer:"));
      focus = [body.length - (this.items.length ? 1 : 0), body.length];
      body.push(...this.editor.render(Math.max(1, inner)).map((line) => ` ${line}`));
      focus = [focus[0], body.length - 1];
    }
    // Room for the card above and Pi's footer below; the frame's edges always show, so the hint does too.
    this.page = Math.max(4, this.tui.terminal.rows - 8) - 2;
    const pages = body.length > this.page;
    if (this.follow) this.offset = Math.max(Math.min(this.offset, focus[0]), focus[1] - this.page + 1);
    this.offset = Math.max(0, Math.min(this.offset, body.length - this.page));
    const scroll = pages ? "PgUp/Dn scroll · " : "";
    const hint = this.editing
      ? this.items.length ? `Enter save · ${scroll}Esc back` : `Enter send · ${scroll}Esc cancel`
      : this.multi ? `↑↓ move · Space toggle · Enter pick/submit · ${scroll}Esc cancel` : `↑↓ move · Enter pick · ${scroll}Esc cancel`;
    const title = `${BOLD}${AMBER}${PALETTE.question.glyph} ${humanIds(this.q.id).toUpperCase()} FOR YOU${RESET}`;
    const right = pages ? dim(`${this.offset + 1}–${Math.min(this.offset + this.page, body.length)} of ${body.length}`) : "";
    return frameBox({ title, right, body: body.slice(this.offset, this.offset + this.page), hint: dim(hint) }, width, AMBER);
  }
}

// One dialog at a time: parallel ask_question calls wait their turn (pi shows one custom component).
let lock: Promise<unknown> = Promise.resolve();

type DialogUI = { custom<T>(factory: (tui: any, theme: any, keys: any, done: (result: T) => void) => any): Promise<T> };

export type DialogAnswer = DialogChoice & { text: string };

/** The dialog in this pane, one at a time; resolves with `answer(text, choice)`, or undefined when cancelled (Esc or `signal`). */
function inPane<T>(ui: DialogUI, q: DialogQuestion, signal: AbortSignal | undefined, answer: (text: string, choice: DialogChoice) => T): Promise<T | undefined> {
  const run = () => signal?.aborted ? Promise.resolve(undefined) : ui.custom<T | undefined>((tui, _theme, _keys, done) => {
    signal?.addEventListener("abort", () => done(undefined), { once: true });
    return new QuestionDialog(tui, q, (text, choice) => done(text === undefined ? undefined : answer(text, choice ?? { picked: [] })));
  });
  const result = lock.then(run, run);
  lock = result.catch(() => {});
  return result;
}

/** Show the dialog in this pane; resolves with the answer text, or undefined when cancelled (Esc or `signal`). */
export const askInPane = (ui: DialogUI, q: DialogQuestion, signal?: AbortSignal) => inPane(ui, q, signal, (text) => text);

/** As askInPane, with which options were picked and what was typed. */
export const askInPaneChoice = (ui: DialogUI, q: DialogQuestion, signal?: AbortSignal) =>
  inPane(ui, q, signal, (text, choice): DialogAnswer => ({ ...choice, text }));
