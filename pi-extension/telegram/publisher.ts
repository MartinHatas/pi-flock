import { createHash } from "node:crypto";
import { join } from "node:path";
import type { BotClient } from "./client.ts";
import { logLine, readJson, writePrivate } from "./files.ts";
import { safeName } from "./inbox.ts";
import { markdownToHtml } from "./markdown.ts";

/**
 * TG-4: what a publishing session sends its topic, through one paced queue (docs/telegram.md#events-out-tg-4).
 * Ringing (`disable_notification: false`): a child's question to you, a launch approval, a review-gate decision, the
 * lead's reply at the end of a turn. Silent: one line per flock event. Items with buttons get a short key in
 * `outbox/<sessionId>.json`; their callback_data is `q:<key>:<i>|reply`, `a:<key>:y|n`, `g:<key>:review|skip|user`
 * (TG-5 reads them). Resolved in the TUI, the message is edited to say so and loses its keyboard.
 */

export const TEXT_MAX = 4096;
export const CAPTION_MAX = 1024;
export const QUEUE_MAX = 100;
export const SEND_GAP_MS = 1_000;
export const MAX_OPTIONS = 8;
export const LABEL_MAX = 40;
/** Outbox entries kept: the newest, resolved ones dropped first. */
const OUTBOX_MAX = 500;

export type OpenQuestion = { ref: string; child: string; question: string; options: string[]; freeText: boolean };
export type AskKind = "approval" | "gate";
/** `text`: the message as sent (HTML); `resolution`: what the TUI decided, once it did. */
export type OutboxEntry = { kind: "question" | AskKind; ref: string; messageId?: number; text: string; open: boolean; resolution?: string };
type Button = { text: string; callback_data: string };
type Item = { ring: boolean; key?: string; run: () => Promise<void> };

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cut = (text: string, max: number) => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
};
const button = (text: string, data: string): Button => {
  // Telegram's limit; keys keep it far below.
  if (Buffer.byteLength(data) > 64) throw new Error(`callback_data over 64 bytes: ${data}`);
  return { text: cut(text, LABEL_MAX), callback_data: data };
};
const firstLine = (text: string) => text.split("\n").map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "reply";

export type PublisherOptions = {
  client: BotClient;
  dir: string;
  chatId: number;
  /** The topic's thread now (a deleted topic is replaced). */
  thread: () => number;
  sessionId: string;
  gapMs?: number;
  max?: number;
  onError: (what: string, error: unknown) => void;
  onOk: () => void;
};

export class Publisher {
  private readonly o: PublisherOptions;
  private readonly gapMs: number;
  private readonly max: number;
  private readonly file: string;
  private outbox: Record<string, OutboxEntry>;
  private queue: Item[] = [];
  private pumping = false;
  private stopped = false;
  private lastSentAt = 0;
  private wake?: () => void;

  constructor(options: PublisherOptions) {
    this.o = options;
    this.gapMs = options.gapMs ?? SEND_GAP_MS;
    this.max = options.max ?? QUEUE_MAX;
    const name = safeName(options.sessionId) ? options.sessionId : createHash("sha256").update(options.sessionId).digest("hex").slice(0, 32);
    this.file = join(options.dir, "outbox", `${name}.json`);
    this.outbox = readJson<Record<string, OutboxEntry>>(this.file) ?? {};
    // Dialogs live in one process: an approval or a gate left open by an earlier run waits for nothing now.
    for (const [key, entry] of Object.entries(this.outbox)) if (entry.open && entry.kind !== "question") this.resolveKey(key, "✗ no longer waiting");
  }

  /** Reconcile the child questions to you: new ones ring, ones no longer open are resolved with `settled(ref)`. */
  questions(open: OpenQuestion[], settled: (ref: string) => string): void {
    const live = new Set(open.map((question) => question.ref));
    for (const question of open) {
      if (this.openKey(question.ref)) continue;
      const text = `❓ ${escapeHtml(question.child)}: ${escapeHtml(cut(question.question, 3500))}`;
      this.ringWithButtons("question", question.ref, text, (key) => [
        ...question.options.slice(0, MAX_OPTIONS).map((label, i) => [button(label, `q:${key}:${i}`)]),
        ...(question.freeText ? [[button("✍ reply", `q:${key}:reply`)]] : []),
      ]);
    }
    for (const [key, entry] of Object.entries(this.outbox)) if (entry.kind === "question" && entry.open && !live.has(entry.ref)) this.resolveKey(key, settled(entry.ref));
  }

  /** A launch approval or a review-gate decision waiting for you in the TUI. */
  ask(kind: AskKind, ref: string, text: string): void {
    if (this.openKey(ref)) return;
    this.ringWithButtons(kind, ref, escapeHtml(cut(text, 3500)), (key) =>
      kind === "approval"
        ? [[button("✅ yes", `a:${key}:y`), button("❌ no", `a:${key}:n`)]]
        : [[button("🦉 review", `g:${key}:review`), button("⏭ skip", `g:${key}:skip`), button("🙋 leave to me", `g:${key}:user`)]]);
  }

  /** The TUI decided `ref`: its message says how and loses its keyboard; not sent yet, it never goes. */
  done(ref: string, resolution: string): void {
    const key = this.openKey(ref);
    if (key) this.resolveKey(key, resolution);
  }

  /** The lead's reply at the end of a turn: Telegram HTML, plain text if refused, a .md file when too long. */
  reply(markdown: string): void {
    if (!markdown.trim()) return;
    this.push({ ring: true, run: () => this.sendReply(markdown) });
  }

  /** One silent line (a flock event). */
  event(text: string): void {
    this.push({ ring: false, run: () => this.send({ text: cut(text, TEXT_MAX), disable_notification: true }) });
  }

  /** Drops what is queued (publishing off); later items queue again. */
  clear(): void {
    this.queue = [];
  }

  /** For good (reload, switch): nothing more is sent. */
  stop(): void {
    this.stopped = true;
    this.queue = [];
    this.wake?.();
  }

  /** Waits until the queue is sent, or `ms` passed (a quit's window). */
  async flush(ms: number): Promise<void> {
    const until = Date.now() + ms;
    while ((this.queue.length || this.pumping) && Date.now() < until && !this.stopped) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  private openKey(ref: string): string | undefined {
    return Object.keys(this.outbox).find((key) => this.outbox[key].open && this.outbox[key].ref === ref);
  }

  /** The next key: base 36 after the highest one in this session's outbox. */
  private nextKey(): string {
    const top = Math.max(0, ...Object.keys(this.outbox).map((key) => parseInt(key, 36)).filter(Number.isFinite));
    return (top + 1).toString(36);
  }

  private ringWithButtons(kind: OutboxEntry["kind"], ref: string, text: string, keyboard: (key: string) => Button[][]): void {
    const key = this.nextKey();
    let rows: Button[][];
    try {
      rows = keyboard(key);
    } catch (error) {
      return this.o.onError("keyboard", error);
    }
    this.outbox[key] = { kind, ref, text, open: true };
    this.save();
    this.push({ ring: true, key, run: async () => {
      const sent = await this.send({ text, parse_mode: "HTML", disable_notification: false, reply_markup: { inline_keyboard: rows } });
      const entry = this.outbox[key];
      if (!entry) return;
      entry.messageId = sent.message_id;
      this.save();
      // Decided in the TUI while it was on its way: say so at once.
      if (!entry.open && entry.resolution) this.pushEdit(key);
    } });
  }

  private resolveKey(key: string, resolution: string): void {
    const entry = this.outbox[key];
    if (!entry?.open) return;
    entry.open = false;
    entry.resolution = resolution;
    this.save();
    if (entry.messageId === undefined) {
      this.queue = this.queue.filter((item) => item.key !== key);
      return;
    }
    this.pushEdit(key);
  }

  /** The message as sent plus its resolution, without reply_markup: Telegram removes the keyboard. */
  private pushEdit(key: string): void {
    const entry = this.outbox[key];
    // Never dropped: an edit is as important as the message it settles.
    this.push({ ring: true, run: async () => {
      await this.o.client.call("editMessageText", { chat_id: this.o.chatId, message_id: entry.messageId, text: `${entry.text}\n\n${escapeHtml(entry.resolution ?? "")}`, parse_mode: "HTML" });
    } });
  }

  private async sendReply(markdown: string): Promise<void> {
    const html = markdownToHtml(markdown);
    if ([...html].length > TEXT_MAX) return this.sendDocument(markdown);
    try {
      await this.send({ text: html, parse_mode: "HTML", disable_notification: false });
    } catch (error) {
      if (!/can't parse entities/i.test((error as Error).message)) throw error;
      if ([...markdown].length > TEXT_MAX) return this.sendDocument(markdown);
      await this.send({ text: markdown, disable_notification: false });
    }
  }

  private async sendDocument(markdown: string): Promise<void> {
    await this.o.client.call(
      "sendDocument",
      { chat_id: this.o.chatId, message_thread_id: this.o.thread(), caption: cut(firstLine(markdown), CAPTION_MAX), disable_notification: false },
      { file: { field: "document", name: "reply.md", content: markdown }, timeoutMs: 60_000 },
    );
  }

  private send(params: Record<string, unknown>): Promise<{ message_id: number }> {
    return this.o.client.call<{ message_id: number }>("sendMessage", { chat_id: this.o.chatId, message_thread_id: this.o.thread(), ...params });
  }

  private push(item: Item): void {
    if (this.stopped) return;
    this.queue.push(item);
    const over = this.queue.length - this.max;
    if (over > 0) {
      // The oldest silent ones go first; ringing items and edits are never dropped.
      const drop = new Set(this.queue.filter((queued) => !queued.ring).slice(0, over));
      if (drop.size) {
        this.queue = this.queue.filter((queued) => !drop.has(queued));
        logLine(this.o.dir, `topic send queue full: dropped ${drop.size} silent message(s)`);
      }
    }
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.stopped) {
        const wait = this.lastSentAt + this.gapMs - Date.now();
        if (wait > 0) await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        const item = this.queue.shift();
        if (!item || this.stopped) break;
        try {
          await item.run();
          this.o.onOk();
        } catch (error) {
          this.o.onError("send", error);
        }
        this.lastSentAt = Date.now();
      }
    } finally {
      this.pumping = false;
      this.wake = undefined;
    }
  }

  private save(): void {
    const keys = Object.keys(this.outbox);
    if (keys.length > OUTBOX_MAX) {
      const closed = keys.filter((key) => !this.outbox[key].open).sort((a, b) => parseInt(a, 36) - parseInt(b, 36));
      for (const key of closed.slice(0, keys.length - OUTBOX_MAX)) delete this.outbox[key];
    }
    try {
      writePrivate(this.file, `${JSON.stringify(this.outbox, null, 2)}\n`);
    } catch (error) {
      this.o.onError("outbox", error);
    }
  }
}
