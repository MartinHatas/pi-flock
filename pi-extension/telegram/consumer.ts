import type { BotClient } from "./client.ts";
import { logLine } from "./files.ts";
import { readInbox, threadOf } from "./inbox.ts";
import { readPairing, type Update } from "./pairing.ts";
import type { OutboxEntry, Publisher } from "./publisher.ts";

/**
 * TG-5: the session's topic as a remote control (docs/telegram.md#messages-in-tg-5). A publishing lead reads its inbox
 * (TG-2 routes the paired user's updates there by topic) every `everyMs`: free text goes to the lead, a reply to a
 * message about a child to that child, a button answers or decides through the same once-only path as the TUI dialog,
 * and `/status`, `/stop`, `/children`, `/goal` answer in the topic. What waited in the inbox when it attached is listed
 * in the TUI, never acted on.
 */

export type RemoteAnswer =
  | { kind: "question"; text: string }
  | { kind: "lead"; text: string; index?: number }
  | { kind: "approval"; yes: boolean }
  | { kind: "gate"; action: "review" | "skip" | "lead" };

/** What flock does for the topic (index.ts). Every call is the TUI's own path. */
export type RemoteActions = {
  /** Free text: a turn for the lead when idle, a steer while it works. */
  steer(text: string): void;
  /** A reply to a message about `child`: an order to it; a reason when it can't go. */
  order(child: string, text: string): string | undefined;
  /** An open item by its outbox ref; the first answer wins. */
  answer(ref: string, value: RemoteAnswer): "done" | "already" | "unknown";
  /** `/stop`: what happened. */
  stop(): string;
  status(): string;
  children(): string;
  goal(): string;
};

export type ConsumerOptions = {
  client: BotClient;
  dir: string;
  sessionId: string;
  chatId: number;
  thread: () => number;
  publisher: Publisher;
  actions: RemoteActions;
  /** The topic's pairing still holds (rv-33): otherwise nothing is acted on. */
  holds: () => boolean;
  refreshCard: () => Promise<void>;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
  everyMs?: number;
};

const HELP = "Commands: /status · /stop · /children · /goal. Anything else you write goes to the lead; a reply to a message about a child goes to that child; a reply to a question answers it.";
const PREFIX_KIND: Record<string, OutboxEntry["kind"]> = { q: "question", u: "lead", a: "approval", g: "gate" };
const childOf = (entry: OutboxEntry) => (entry.kind === "question" ? entry.ref.slice(0, entry.ref.lastIndexOf("/")) : entry.kind === "event" ? entry.ref : undefined);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export class Consumer {
  private readonly o: ConsumerOptions;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private stopped = false;

  constructor(options: ConsumerOptions) {
    this.o = options;
  }

  /** Attach: what waited in the inbox is listed, not acted on; then read it every `everyMs`. */
  start(): void {
    if (this.timer || this.stopped) return;
    const waiting = readInbox(this.o.sessionId, this.o.dir);
    const texts = waiting.map((update) => update.message?.text ?? (update.callback_query ? "(a button press)" : undefined)).filter((text): text is string => !!text);
    if (texts.length) {
      const lines = texts.slice(0, 5).map((text) => `  ${oneLine(text).slice(0, 80)}`);
      this.o.notify([`Telegram: ${texts.length} message${texts.length === 1 ? "" : "s"} arrived while this session was closed (not acted on):`, ...lines, ...(texts.length > 5 ? [`  +${texts.length - 5} more`] : [])].join("\n"), "info");
    }
    this.timer = setInterval(() => void this.tick(), this.o.everyMs ?? 500);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One read of the inbox; never two at once. */
  async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      if (!this.o.holds()) return this.stop();
      for (const update of readInbox(this.o.sessionId, this.o.dir)) {
        if (this.stopped) break;
        try {
          await this.handle(update);
        } catch (error) {
          logLine(this.o.dir, `inbound update ${update.update_id} failed: ${(error as Error).message}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async handle(update: Update): Promise<void> {
    // Checked per update, against the files as they are now: the pairing (its user and chat) and this topic.
    const pairing = readPairing(this.o.dir);
    if (!pairing || !this.o.holds() || pairing.chatId !== this.o.chatId) return;
    if (threadOf(update) !== this.o.thread()) return logLine(this.o.dir, `inbound update ${update.update_id} ignored: not this session's topic`);
    if (update.callback_query) return this.button(update, pairing.userId);
    const message = update.message as (Update["message"] & { message_id: number; reply_to_message?: { message_id: number } }) | undefined;
    if (!message?.text || message.from?.id !== pairing.userId || message.chat.id !== pairing.chatId) return;
    await this.react(message.message_id, "👀");
    const text = message.text.trim();
    if (/^\/\w+(@\w+)?(\s|$)/.test(text)) return this.command(text, message.message_id);
    const replyTo = message.reply_to_message?.message_id;
    const entry = replyTo === undefined ? undefined : this.o.publisher.entryFor(replyTo);
    if (entry?.open && (entry.kind === "question" || entry.kind === "lead")) {
      const result = this.o.actions.answer(entry.ref, entry.kind === "question" ? { kind: "question", text } : { kind: "lead", text });
      if (result === "done") {
        if (entry.kind === "question") this.o.publisher.done(entry.ref, `✓ answered in Telegram: ${oneLine(text).slice(0, 300)}`);
        return this.react(message.message_id, "👍");
      }
      return this.o.publisher.say(result === "already" ? `already answered${entry.resolution ? `: ${entry.resolution}` : ""}` : "no longer waiting", message.message_id);
    }
    const child = entry && childOf(entry);
    if (child) {
      const problem = this.o.actions.order(child, text);
      if (problem) return this.o.publisher.say(problem, message.message_id);
      return this.react(message.message_id, "👍");
    }
    this.o.actions.steer(text);
    await this.react(message.message_id, "👍");
  }

  /** A button: `q:`/`u:` a choice or `reply`, `a:` y/n, `g:` review/skip/lead (`user`: the TG-4 label's alias for lead). */
  private async button(update: Update, userId: number): Promise<void> {
    const query = update.callback_query as NonNullable<Update["callback_query"]> & { id: string; data?: string };
    if (query.from.id !== userId) return;
    const answer = (text: string, alert = false) => this.o.client.call("answerCallbackQuery", { callback_query_id: query.id, text: text.slice(0, 200), show_alert: alert });
    const match = /^([quag]):([0-9a-z]{1,16}):(\w+)$/.exec(query.data ?? "");
    const entry = match ? this.o.publisher.entry(match[2]) : undefined;
    if (!match || !entry || entry.kind !== PREFIX_KIND[match[1]]) return void (await answer("no longer waiting", true));
    if (!entry.open) return void (await answer(`already answered${entry.resolution ? `: ${entry.resolution}` : ""}`, true));
    const [, prefix, , arg] = match;
    let value: RemoteAnswer;
    let said: string;
    if (prefix === "q" || prefix === "u") {
      if (arg === "reply") return void (await answer("reply to this message with your answer"));
      const index = Number(arg);
      const label = entry.options?.[index];
      if (label === undefined) return void (await answer("no longer waiting", true));
      value = prefix === "q" ? { kind: "question", text: label } : { kind: "lead", text: label, index };
      said = label;
    } else if (prefix === "a") {
      value = { kind: "approval", yes: arg === "y" };
      said = arg === "y" ? "yes" : "no";
    } else {
      const action = arg === "user" ? "lead" : arg;
      if (action !== "review" && action !== "skip" && action !== "lead") return void (await answer("no longer waiting", true));
      value = { kind: "gate", action };
      said = action === "lead" ? "lead decides" : action;
    }
    const result = this.o.actions.answer(entry.ref, value);
    if (result === "done") {
      if (entry.kind === "question") this.o.publisher.done(entry.ref, `✓ answered in Telegram: ${said}`);
      return void (await answer(`✓ ${said}`));
    }
    if (result === "unknown") this.o.publisher.done(entry.ref, "✗ no longer waiting");
    const now = this.o.publisher.entry(match[2]);
    await answer(result === "already" ? `already answered${now?.resolution ? `: ${now.resolution}` : ""}` : "no longer waiting", true);
  }

  private async command(text: string, messageId: number): Promise<void> {
    const name = text.slice(1).split(/[\s@]/)[0].toLowerCase();
    const { actions, publisher } = this.o;
    if (name === "status") {
      await this.o.refreshCard();
      return publisher.say(actions.status(), messageId);
    }
    if (name === "stop") return publisher.say(actions.stop(), messageId);
    if (name === "children") return publisher.say(actions.children(), messageId);
    if (name === "goal") return publisher.say(actions.goal(), messageId);
    publisher.say(HELP, messageId);
  }

  private async react(messageId: number, emoji: string): Promise<void> {
    await this.o.client.call("setMessageReaction", { chat_id: this.o.chatId, message_id: messageId, reaction: [{ type: "emoji", emoji }] }).catch((error) => logLine(this.o.dir, `reaction failed: ${(error as Error).message}`));
  }
}
