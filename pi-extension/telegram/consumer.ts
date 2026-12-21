import { join } from "node:path";
import type { BotClient } from "./client.ts";
import { logLine, readJson } from "./files.ts";
import { isFlood } from "./flood.ts";
import { isPaced } from "./pace.ts";
import { epochOf, readInbox, readUnrouted, takeUnrouted, threadOf } from "./inbox.ts";
import { readPairing, type Update } from "./pairing.ts";
import { PENDING_MARK, TEXT_MAX, type OutboxEntry, type Publisher } from "./publisher.ts";
import { answerResult, audited, readLine, type AuditInput } from "./remote-audit.ts";
import type { LaunchRequest } from "../../miniapp/shared/launch.ts";
import type { GoalOp, Snapshot } from "../../miniapp/shared/snapshot.ts";
import type { NotifyChange } from "../../miniapp/shared/notify.ts";
import type { BudgetChange } from "../../miniapp/shared/cost.ts";

/**
 * TG-5: the session's topic as a remote control (docs/telegram.md#messages-in-tg-5). A publishing lead reads its inbox
 * (TG-2 routes the paired user's updates there by topic) every `everyMs`: free text goes to the lead, a reply to a
 * message about a child to that child, a button answers or decides through the same once-only path as the TUI dialog,
 * and `/status`, `/stop`, `/children`, `/goal` answer in the topic. What waited in the inbox when it attached is listed
 * in the TUI, never acted on.
 */

/** `via`: where the answer came from when not Telegram (TG-7 M2: the Mini App), for the TUI's and Telegram's wording. */
export type RemoteAnswer = (
  | { kind: "question"; text: string }
  | { kind: "lead"; text: string; index?: number }
  | { kind: "approval"; yes: boolean }
  | { kind: "gate"; action: "review" | "skip" | "lead" }
) & { via?: "Mini App" };

/** What flock does for the topic (index.ts). Every call is the TUI's own path. */
export type RemoteActions = {
  /** Free text: a turn for the lead when idle, a steer while it works. `via`: as for RemoteAnswer (MA-1: its source). */
  steer(text: string, via?: "Mini App"): void;
  /** MA-5: close a child the TUI's way (dashboard `c`); a reason when it can't be (busy, a review running). The app's only. */
  close?(child: string): string | undefined;
  /** A reply to a message about `child`: an order to it; a reason when it can't go. `via`: as for RemoteAnswer. */
  order(child: string, text: string, via?: "Mini App"): string | undefined;
  /** An open item by its outbox ref; the first answer wins. */
  /** `sent`: an answer for a question in a child's pane, which decides there (its note says who won). */
  answer(ref: string, value: RemoteAnswer): "done" | "sent" | "already" | "unknown";
  /** `/stop`: what happened (rv-50: `already` when the lead was idle, nothing stopped). */
  stop(): { status: "done" | "already"; message: string };
  status(): string;
  children(): string;
  goal(): string;
  /** TG-6: an event's full text from the event log (its child and time), if it is still there. */
  detail(child: string, ts: number): string | undefined;
  /** TG-6: a report's diff (`sha`) from the child's checkout. */
  diff(child: string, sha: string, signal: AbortSignal): Promise<{ stat: string; diff?: string; note?: string } | { error: string }>;
  /** MA-6: a state-changing remote action as taken (remote-audit.ts): one `remote` flock event. */
  audit?(entry: AuditInput): void;
  /**
   * MA-8: the app asks the lead to launch a child: checked against this Pi's own lists, then a message to the lead (it
   * decides and launches). The dir's label (`…/<basename>`) when sent, else why not. The app's only.
   */
  launchRequest?(request: LaunchRequest): { label: string; error?: undefined } | { error: string; label?: undefined };
  /**
   * MA-9: one of the lead's switches (SETTING_VALUES), through `/fl`'s own setter, read back. `after`: what must wait for
   * the result to be posted (telegram off stops the pusher). The app's only.
   */
  /**
   * MA-10: the goal from the app, checked against it as it is, through `/fl goal`'s own handler (the phone's confirm is
   * the confirmation). `check`: 0-based, for accept and reject. The app's only.
   */
  goalAction?(request: { op: GoalOp; rev: string; check?: number; checkText?: string }): Promise<{ status: "done" | "already" | "rejected"; message: string }>;
  setting?(name: string, value: string): { status: "done" | "already" | "rejected"; message: string; after?: () => void; final?: (snapshot: Snapshot) => Snapshot };
  /** MA-12: what rings on Telegram (shared/notify.ts): checked, saved in the session (`flock-notify`), applied at the next send. The app's only. */
  notify?(change: NotifyChange): { status: "done" | "already" | "rejected"; message: string };
  /** MA-13: seen as the TUI marks it (DX-3's markSeen for a child, HL-1's `M` for all). The app's only. */
  seen?(target: { child: string } | { all: true }): { status: "done" | "already" | "rejected"; message: string };
  /** MA-14: the session's budget (null: none), saved in the session over the config. The app's only. */
  budget?(change: BudgetChange): { status: "done" | "already" | "rejected"; message: string };
  /**
   * MA-16 rv-62: prune exactly these worktrees (the operator's confirmed keys), each checked again against a fresh scan
   * and removed with flock's checked prune, else skipped with why: a receipt, or why nothing was tried. The app's only.
   */
  prune?(keys: string[], actionId: string): Promise<{ receipt: { removed: Array<{ key: string; name: string }>; skipped: Array<{ key: string; name: string; reason: string }> }; error?: undefined } | { error: string; receipt?: undefined }>;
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
/** MA-6: a gate button's audit action (`user`: the TG-4 label's alias for lead). */
const GATE_ACTION: Record<string, string> = { review: "review", skip: "skip", lead: "lead-decides", user: "lead-decides" };
const childOf = (entry: OutboxEntry) => (entry.kind === "question" ? entry.ref.slice(0, entry.ref.lastIndexOf("/")) : entry.kind === "event" ? entry.ref : undefined);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * rv-36: Telegram text is the user's words, never one of flock's markers: a line opening with `[orchestrator` (what a
 * child takes for the lead's envelope) gets a full-width bracket, and `__SUBAGENT_DONE_` (an exit marker) a zero-width
 * break. Everything else is as written.
 */
export const inert = (text: string) => text.replace(/^\[(?=\s*orchestrator\b)/gim, "［").replace(/__SUBAGENT_DONE_/g, "_\u200b_SUBAGENT_DONE_");

export class Consumer {
  private readonly o: ConsumerOptions;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private stopped = false;
  /** rv-38: aborts work a press started (a diff's git) when this consumer stops. */
  private readonly aborter = new AbortController();
  /**
   * rv-36: the attach cutoff. An update the poller had already fetched when this session attached (update_id below the
   * poller's offset then), or a message sent before it (`date`, in seconds), was meant for a session that wasn't
   * there: listed, never run, even when a slow first poll brings it in later.
   */
  private cutoffId = 0;
  private cutoffSec = 0;
  /** TG-2b: the update_id sequence the cutoff's id belongs to; a later epoch (Telegram restarted ids) is all after it. */
  private cutoffEpoch = 0;

  constructor(options: ConsumerOptions) {
    this.o = options;
  }

  /** Attach: set the cutoff, list what waited, then read the inbox every `everyMs`. */
  start(): void {
    if (this.timer || this.stopped) return;
    this.cutoffSec = Math.floor(Date.now() / 1000);
    try {
      const saved = readJson<{ offset?: number; epoch?: number }>(join(this.o.dir, "offset.json"));
      this.cutoffId = saved?.offset ?? 0;
      this.cutoffEpoch = saved?.epoch ?? 0;
      // TG-2c: and what an older poller, not knowing this topic's route, filed as unrouted: listed too, never run.
      this.listMissed([...takeUnrouted(this.o.dir, this.o.thread(), this.o.chatId), ...readInbox(this.o.sessionId, this.o.dir)]);
    } catch (error) {
      // Left unread: the first tick lists it (it is before the cutoff).
      logLine(this.o.dir, `inbox read failed: ${(error as Error).message}`);
    }
    this.timer = setInterval(() => void this.tick(), this.o.everyMs ?? 500);
    this.timer.unref?.();
  }

  /** For good: no tick starts, and no action of a tick under way runs from now on. */
  stop(): void {
    this.stopped = true;
    this.aborter.abort();
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Still allowed to act: not stopped, and the pairing still holds (checked right before every action). */
  private live(): boolean {
    return !this.stopped && this.o.holds();
  }

  /** TG-2c: updates filed as unrouted since this session attached (any topic, or none): a sign routing is off. */
  unroutedSinceAttach(): number {
    try {
      return readUnrouted(this.o.dir).filter((update) => !this.missed(update)).length;
    } catch {
      return 0;
    }
  }

  private listMissed(updates: Update[]): void {
    const texts = updates.map((update) => update.message?.text ?? (update.callback_query ? "(a button press)" : undefined)).filter((text): text is string => !!text);
    if (!texts.length) return;
    const lines = texts.slice(0, 5).map((text) => `  ${oneLine(text).slice(0, 80)}`);
    this.o.notify([`Telegram: ${texts.length} message${texts.length === 1 ? "" : "s"} arrived while this session was closed (not acted on):`, ...lines, ...(texts.length > 5 ? [`  +${texts.length - 5} more`] : [])].join("\n"), "info");
  }

  /**
   * Before the attach cutoff: see `cutoffId`. A message's `date` decides when it is older; ids are compared within an
   * epoch only (TG-2b: after Telegram restarts its ids lower, a new epoch is wholly after the cutoff, never old). A
   * button press has no date of its own: its (epoch, update_id) decides.
   */
  private missed(update: Update): boolean {
    const date = (update.message as { date?: number } | undefined)?.date;
    const epoch = epochOf(update);
    const before = epoch < this.cutoffEpoch || (epoch === this.cutoffEpoch && update.update_id < this.cutoffId);
    return before || (typeof date === "number" && date < this.cutoffSec);
  }

  /** One read of the inbox; never two at once, and never a rejection (rv-36: a failed read is logged and retried). */
  async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      if (!this.o.holds()) return this.stop();
      // A read that fails (its cursor write too) leaves the updates unread for the next tick.
      const updates = readInbox(this.o.sessionId, this.o.dir);
      const missed: Update[] = [];
      for (const update of updates) {
        if (!this.live()) break;
        if (this.missed(update)) {
          missed.push(update);
          continue;
        }
        try {
          await this.handle(update);
        } catch (error) {
          // TG-8: a reply refused during a flood wait; the gate logged it once.
          if (!isFlood(error)) logLine(this.o.dir, `inbound update ${update.update_id} failed: ${(error as Error).message}`);
        }
      }
      this.listMissed(missed);
    } catch (error) {
      logLine(this.o.dir, `inbox read failed: ${(error as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private async handle(update: Update): Promise<void> {
    // Checked per update, against the files as they are now: the pairing (its user and chat) and this topic.
    const pairing = readPairing(this.o.dir);
    if (!pairing || !this.live() || pairing.chatId !== this.o.chatId) return;
    // TG-2c: a message from General, sent here by the poller (the one session publishing), carries this topic as `flock_thread`.
    const thread = threadOf(update) ?? (update as { flock_thread?: number }).flock_thread;
    if (thread !== this.o.thread()) return logLine(this.o.dir, `inbound update ${update.update_id} ignored: not this session's topic`);
    if (update.callback_query) return this.button(update, pairing.userId);
    const message = update.message as (Update["message"] & { message_id: number; reply_to_message?: { message_id: number } }) | undefined;
    if (!message?.text || message.from?.id !== pairing.userId || message.chat.id !== pairing.chatId) return;
    // Receipts never hold up an action, and an action never waits for one (rv-36).
    this.react(message.message_id, "👀");
    const text = inert(message.text.trim());
    // A reply to a question or to a message about a child is that, whatever it starts with (rv-36: `/tmp` is an answer).
    const replyTo = message.reply_to_message?.message_id;
    const entry = replyTo === undefined ? undefined : this.o.publisher.entryFor(replyTo);
    // rv-50: every action through audited(): one entry however it ends (a throw: `error`, then logged by tick()).
    const record = this.o.actions.audit?.bind(this.o.actions);
    const base = { surface: "telegram" as const, userId: pairing.userId, text };
    if (entry?.open && (entry.kind === "question" || entry.kind === "lead")) {
      return audited(record, { ...base, action: "answer", ref: entry.ref, ...(childOf(entry) ? { target: childOf(entry) } : {}) }, (note) => {
        const result = this.o.actions.answer(entry.ref, entry.kind === "question" ? { kind: "question", text } : { kind: "lead", text });
        note(answerResult(result), result === "already" ? "already answered" : result === "unknown" ? "no longer waiting" : undefined);
        if (result === "done" || result === "sent") {
          if (entry.kind === "question") this.o.publisher.done(entry.ref, result === "sent" ? `${PENDING_MARK} sent to its pane: ${oneLine(text).slice(0, 300)}` : `✓ answered in Telegram: ${oneLine(text).slice(0, 300)}`);
          return this.react(message.message_id, "👍");
        }
        return this.o.publisher.say(result === "already" ? `already answered${entry.resolution ? `: ${entry.resolution}` : ""}` : "no longer waiting", message.message_id);
      });
    }
    const child = entry && childOf(entry);
    if (child) {
      return audited(record, { ...base, action: "order", target: child }, (note) => {
        const problem = this.o.actions.order(child, text);
        note(problem ? "rejected" : "done", problem);
        if (problem) return this.o.publisher.say(problem, message.message_id);
        return this.react(message.message_id, "👍");
      });
    }
    if (/^\/\w+(@\w+)?(\s|$)/.test(text)) return this.command(text, message.message_id, pairing.userId);
    audited(record, { ...base, action: "steer" }, (note) => {
      this.o.actions.steer(text);
      note("done");
    });
    this.react(message.message_id, "👍");
  }

  /** A button: `q:`/`u:` a choice or `reply`, `a:` y/n, `g:` review/skip/lead (`user`: the TG-4 label's alias for lead). */
  private async button(update: Update, userId: number): Promise<void> {
    const query = update.callback_query as NonNullable<Update["callback_query"]> & { id: string; data?: string; message?: { message_id?: number; chat: { id: number } } };
    if (query.from.id !== userId) return;
    const answer = (text: string, alert = false, signal?: AbortSignal) => this.o.client.call("answerCallbackQuery", { callback_query_id: query.id, text: text.slice(0, 200), show_alert: alert }, signal ? { signal } : undefined);
    const extra = /^([df]):([0-9a-z]{1,16})(?::(less))?$/.exec(query.data ?? "");
    if (extra) return this.eventButton(query.message, extra[1], extra[2], extra[3] === "less", answer);
    const match = /^([quag]):([0-9a-z]{1,16}):(\w+)$/.exec(query.data ?? "");
    const entry = match ? this.o.publisher.entry(match[2]) : undefined;
    // rv-36: the press must come from the very message the key was sent with, in this chat.
    const same = !!entry && query.message?.message_id === entry.messageId && query.message?.chat.id === this.o.chatId;
    // ✍ reply: an instruction, not an action (the reply that follows is).
    if (match && same && entry!.kind === PREFIX_KIND[match[1]] && entry!.open && (match[1] === "q" || match[1] === "u") && match[3] === "reply") return void (await answer("reply to this message with your answer"));
    // MA-6/rv-50: what the press would do (`decline`, `skip`, …), on the record exactly once whatever comes of it.
    const kind = !match ? "button" : match[1] === "a" ? (match[3] === "n" ? "decline" : "approve") : match[1] === "g" ? GATE_ACTION[match[3]] ?? "gate" : "answer";
    return audited(this.o.actions.audit?.bind(this.o.actions), { surface: "telegram", userId, action: kind, ...(entry ? { ref: entry.ref, ...(childOf(entry) ? { target: childOf(entry) } : {}) } : {}) }, async (note, set) => {
      const gone = async () => (note("expired", "no longer waiting"), void (await answer("no longer waiting", true)));
      if (!match || !entry || !same || entry.kind !== PREFIX_KIND[match[1]]) return gone();
      if (!entry.open) return void (note("already", "already answered"), await answer(`already answered${entry.resolution ? `: ${entry.resolution}` : ""}`, true));
      const [, prefix, , arg] = match;
      let value: RemoteAnswer;
      let said: string;
      if (prefix === "q" || prefix === "u") {
        const index = Number(arg);
        const label = entry.options?.[index];
        if (label === undefined) return gone();
        value = prefix === "q" ? { kind: "question", text: label } : { kind: "lead", text: label, index };
        said = label;
        set({ text: label });
      } else if (prefix === "a") {
        value = { kind: "approval", yes: arg === "y" };
        said = arg === "y" ? "yes" : "no";
      } else {
        const action = arg === "user" ? "lead" : arg;
        if (action !== "review" && action !== "skip" && action !== "lead") return gone();
        value = { kind: "gate", action };
        said = action === "lead" ? "lead decides" : action;
      }
      if (!this.live()) return note("rejected", "this session no longer reads Telegram");
      const result = this.o.actions.answer(entry.ref, value);
      note(answerResult(result), result === "already" ? "already answered" : result === "unknown" ? "no longer waiting" : undefined);
      if (result === "done" || result === "sent") {
        if (entry.kind === "question") this.o.publisher.done(entry.ref, result === "sent" ? `${PENDING_MARK} sent to its pane: ${said}` : `✓ answered in Telegram: ${said}`);
        return void (await answer(result === "sent" ? `sent to its pane: ${said}` : `✓ ${said}`));
      }
      if (result === "unknown") this.o.publisher.done(entry.ref, "✗ no longer waiting");
      const now = this.o.publisher.entry(match[2]);
      await answer(result === "already" ? `already answered${now?.resolution ? `: ${now.resolution}` : ""}` : "no longer waiting", true);
    });
  }

  /**
   * TG-6: an event line's ⓘ details / ▴ less (`d:`) and 🧾 diff (`f:`), with TG-5's checks: the key must be this
   * message's, in this chat; otherwise, or once its event is gone, `no longer available`.
   */
  private async eventButton(message: { message_id?: number; chat: { id: number } } | undefined, prefix: string, key: string, less: boolean, answer: (text: string, alert?: boolean, signal?: AbortSignal) => Promise<unknown>): Promise<void> {
    const signal = this.aborter.signal;
    // An answer that only answers (an alert, an edit's): best effort, never waited for.
    const ack = (text: string, alert = false) => void answer(text, alert).catch((error) => isFlood(error) || logLine(this.o.dir, `answerCallbackQuery failed: ${(error as Error).message}`));
    /**
     * TG-6b: a file (or the stat) goes only once the press is answered, with this consumer's signal: off, reload, quit
     * or a changed pairing aborts the answer and the upload, a 429 wait included. A failed answer while still live is
     * logged and the file goes anyway (Telegram may find a slow press's query too old).
     */
    const upload = async (text: string, send: () => void) => {
      try {
        await answer(text, false, signal);
      } catch (error) {
        if (!this.live()) return;
        if (!isFlood(error)) logLine(this.o.dir, `answerCallbackQuery failed: ${(error as Error).message}`);
      }
      if (this.live()) send();
    };
    const entry = this.o.publisher.entry(key);
    const same = !!entry && entry.kind === "event" && message?.message_id === entry.messageId && message?.chat.id === this.o.chatId;
    // MA-6: a read: one line in telegram.log (never an event, never its content); rv-50: what came of it, once known.
    const read = (result: "done" | "expired" | "rejected" | "error") => logLine(this.o.dir, readLine("telegram", prefix === "d" ? "details" : "diff", entry?.ref, result));
    if (!entry || !same || entry.event === undefined || !this.live()) return (read("expired"), ack("no longer available", true));
    if (prefix === "d") {
      if (!entry.details) return (read("expired"), ack("no longer available", true));
      if (less) {
        read("done");
        this.o.publisher.showEvent(key, undefined);
        return ack("less");
      }
      let detail: string | undefined;
      try {
        detail = this.o.actions.detail(entry.ref, entry.event);
      } catch (error) {
        read("error");
        throw error;
      }
      if (!detail) return (read("expired"), ack("no longer available", true));
      read("done");
      const full = `${entry.text}\n\n${detail}`;
      if ([...full].length > TEXT_MAX) return upload("sent as a file", () => this.o.publisher.document(detail, `${entry.ref}-details.md`, entry.text, entry.messageId, signal));
      this.o.publisher.showEvent(key, full);
      return ack("details");
    }
    if (!entry.sha) return (read("expired"), ack("no longer available", true));
    // git is aborted when this consumer stops (off, reload, quit, a changed pairing).
    let result: Awaited<ReturnType<RemoteActions["diff"]>>;
    try {
      result = await this.o.actions.diff(entry.ref, entry.sha, signal);
    } catch (error) {
      read("error");
      throw error;
    }
    // Its reason may name a path: the log has the result only.
    read("error" in result ? "rejected" : "done");
    if (!this.live()) return;
    // The press is answered once, with the reason when there is no diff.
    if ("error" in result) return ack(result.error, true);
    if (result.diff === undefined) return upload("the diff is over the cap: the stat only", () => this.o.publisher.say(`${result.stat}\n\n${result.note ?? ""}`.trim(), entry.messageId, signal));
    const diff = result.diff;
    return upload("the diff is on its way", () => this.o.publisher.document(diff, `${entry.ref}-${entry.sha!.slice(0, 7)}.diff`, result.stat, entry.messageId, signal));
  }

  private async command(text: string, messageId: number, userId: number): Promise<void> {
    const name = text.slice(1).split(/[\s@]/)[0].toLowerCase();
    const { actions, publisher } = this.o;
    // MA-6: `/stop` is an action (audited); `/status`, `/children` and `/goal` are reads (telegram.log, once answered).
    const read = (result: "done" | "error") => logLine(this.o.dir, readLine("telegram", name, undefined, result));
    if (name === "status" || name === "children" || name === "goal") {
      let said: string;
      try {
        if (name === "status") {
          await this.o.refreshCard();
          if (!this.live()) return;
        }
        said = name === "status" ? actions.status() : name === "children" ? actions.children() : actions.goal();
      } catch (error) {
        read("error");
        throw error;
      }
      read("done");
      return publisher.say(said, messageId);
    }
    if (name === "stop") {
      // rv-50: an idle lead has nothing to stop: `already`, with Pi's reason.
      return audited(actions.audit?.bind(actions), { surface: "telegram", userId, action: "stop" }, (note) => {
        const outcome = actions.stop();
        note(outcome.status, outcome.message);
        return publisher.say(outcome.message, messageId);
      });
    }
    publisher.say(HELP, messageId);
  }

  /** A receipt, in the background: never awaited by an action. */
  private react(messageId: number, emoji: string): void {
    // TG-9: a receipt is best effort: it yields to messages queued in the chat rather than delay them.
    void this.o.client.call("setMessageReaction", { chat_id: this.o.chatId, message_id: messageId, reaction: [{ type: "emoji", emoji }] }, { pace: { coalesce: true } }).catch((error) => isFlood(error) || isPaced(error) || logLine(this.o.dir, `reaction failed: ${(error as Error).message}`));
  }
}
