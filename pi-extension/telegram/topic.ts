import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { BotClient, CallOptions } from "./client.ts";
import { isPaced, pacing } from "./pace.ts";
import { logLine } from "./files.ts";
import { floodWarning, isFlood, readFlood } from "./flood.ts";
import { telegramFailed, telegramOk } from "./health.ts";
import { Publisher } from "./publisher.ts";
import { PACKAGE_VERSION, POLLER_PROTO } from "./poller.ts";
import { Consumer, type RemoteActions } from "./consumer.ts";
import { UnboundError, type PairingBinding } from "./pairing.ts";
import { closeTopic, detachTopic, readTopics, registerTopic } from "./inbox.ts";
import { cardKeyboard, focusAppUrl, menuButton, type AppFocus, type MiniAppPusher } from "./miniapp.ts";
import type { Snapshot } from "../../miniapp/shared/snapshot.ts";
import { effectiveMode, type NotifySettings } from "../../miniapp/shared/notify.ts";

/**
 * TG-3: a lead session's own topic in the paired private chat. Opt-in (`/fl telegram on`), saved in the session
 * (`flock-telegram` entries) so resume and reload re-attach to the same topic; only a real quit closes it. One pinned
 * status card per topic, edited when its text changes, at most once per `everyMs`. Bot API errors never reach the
 * session: they are logged (redacted) and shown at most once a minute. TG-8: while the flood gate holds (flood.ts) the
 * card and the name wait, and the latest of each goes after it; its errors are one warning per gate, not logged.
 */

export const TOPIC_ENTRY = "flock-telegram";
/** Phone width of the card, in terminal columns. */
export const CARD_WIDTH = 40;
/** The icon colours createForumTopic accepts. */
export const ICON_COLORS = [7322096, 16766590, 13338331, 9367192, 16749490, 16478047];
/** TG-8: every lead shares one chat (~20 messages a minute, edits included); a card's clock moves once a minute anyway. */
export const CARD_EVERY_MS = 60_000;
export const NAME_EVERY_MS = 60_000;
/** rv-38: the plain title's one try at off or quit, out of the quit's 8 s. */
const RESTORE_MS = 2_000;
/**
 * rv-72: the quit's one deadline for its own slot waits and requests together, inside index.ts's 8 s (which also covers
 * what runs before this close starts).
 */
const QUIT_MS = 7_500;
/**
 * rv-72: the quit's messages leave closeForumTopic a slot this long before the deadline (room for a late slot and its
 * request); the close itself may take a slot up to CLOSE_LAST_MS before it.
 */
const CLOSE_REQUEST_MS = 1_500;
const CLOSE_LAST_MS = 500;
/** What the topic's name shows when it isn't known (a reload, a rename that failed or was aborted). */
const UNKNOWN_NAME = "?";
const NOTICE_EVERY_MS = 60_000;

/**
 * `chatId` (rv-35): the chat the topic and its card are in; Telegram's thread and message ids mean nothing in another
 * chat, so a topic saved for another chat (or without one, from before) is never reused. `pinned: false`: the card's pin
 * failed and is retried on a later refresh (absent: pinned, or from before).
 */
export type TopicState = { threadId: number; enabled: boolean; cardId?: number; title: string; chatId?: number; pinned?: boolean };
/** What the topic needs from its lead session (index.ts builds it). */
export type TopicHost = {
  sessionId: string;
  cwd: string;
  /** The goal's ticket, for the topic's name. */
  ticket(): string | undefined;
  /** The card's plain lines, each at most CARD_WIDTH columns. */
  card(): string[];
  /** One line for the end of the session: children, unread, goal. */
  summary(): string;
  /** This session's saved topic, if any. */
  saved(): TopicState | undefined;
  save(state: TopicState): void;
  /** TG-7: the Mini App's snapshot of this session (index.ts); none in tests that don't push. */
  /** rv-47 `secrets`: the door's own (the relay secret, the bot token), redacted before any cut. */
  snapshot?(secrets?: readonly string[]): Snapshot | undefined;
  /** TG-7 M2: an open needs-you item's choice labels as asked, by its ref (miniapp-actions.ts). */
  choices?(ref: string): string[] | undefined;
  /** TG-7 M2: how a needs-you item ended, by its ref, once it is no longer open. */
  settled?(ref: string): string | undefined;
  /** TG-7 M3: builds what a Mini App `fetch` asks for, checked against this session's own data (miniapp-artifacts.ts). */
  /** MA-12: what rings (the session's `flock-notify`), read at each send; none: TG-4's defaults. */
  notify?(): NotifySettings;
  artifact?(spec: import("../../miniapp/shared/snapshot.ts").FetchSpec, signal?: AbortSignal, secrets?: readonly string[]): Promise<{ artifact: import("../../miniapp/shared/snapshot.ts").Artifact } | { error: string }>;
};

/** `<ticket> · <cwd basename>`, or the basename; at most 128 characters. */
export function topicTitle(ticket: string | undefined, cwd: string): string {
  const base = basename(cwd.replace(/\/+$/, "")) || cwd;
  return Array.from(ticket ? `${ticket} · ${base}` : base).slice(0, 128).join("");
}

/** One of ICON_COLORS, the same for the same cwd. */
export const iconColor = (cwd: string) => ICON_COLORS[createHash("sha256").update(cwd).digest()[0] % ICON_COLORS.length];

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// eslint-disable-next-line no-control-regex
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");

/** The card message: each line cut to CARD_WIDTH columns, escaped, inside `<pre>` (parse_mode HTML). */
export const cardHtml = (lines: string[]) => `<pre>${lines.map((line) => escapeHtml(stripAnsi(truncateToWidth(line, CARD_WIDTH, "…")))).join("\n")}</pre>`;

/** The latest topic state this session saved; a fork (another session id) has none. */
export function savedTopic(branch: readonly any[], sessionId: string | undefined): TopicState | undefined {
  let saved: TopicState | undefined;
  for (const entry of branch) {
    const data = entry?.type === "custom" && entry.customType === TOPIC_ENTRY ? entry.data : undefined;
    if (data?.v !== 1 || !sessionId || data.session !== sessionId || !Number.isSafeInteger(data.threadId)) continue;
    saved = {
      threadId: data.threadId, enabled: !!data.enabled, ...(Number.isSafeInteger(data.cardId) ? { cardId: data.cardId } : {}), title: String(data.title ?? ""),
      ...(Number.isSafeInteger(data.chatId) ? { chatId: data.chatId } : {}), ...(typeof data.pinned === "boolean" ? { pinned: data.pinned } : {}),
    };
  }
  return saved;
}

const gone = (error: unknown) => /TOPIC_ID_INVALID|TOPIC_DELETED|thread not found/i.test((error as Error).message);
const notModified = (error: unknown) => /not modified|TOPIC_NOT_MODIFIED/i.test((error as Error).message);
/**
 * wo-3: whether the chat's topics can be closed and reopened: only a supergroup forum's (a negative chat id). Topics
 * in the bot's private chat can't (Telegram: 400 "the chat is not a supergroup forum"); there they stay open.
 */
export const closableTopics = (chatId: number) => chatId < 0;
/** wo-3: the 400 a close or reopen gets outside a supergroup forum, taken as not modified all the same. */
const notForum = (error: unknown) => /not a supergroup forum/i.test((error as Error).message);
const cardGone = (error: unknown) => /message to edit not found|MESSAGE_ID_INVALID/i.test((error as Error).message);

export type TopicOptions = {
  client: BotClient;
  dir: string;
  /** The paired chat. */
  chatId: number;
  host: TopicHost;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
  everyMs?: number;
  /** TG-4: the send queue's spacing and bound (tests). */
  publish?: { gapMs?: number; max?: number };
  /**
   * rv-33: the pairing this topic was made under; `client` checks it before every call (its guard). Once it no longer
   * holds (a revoke or a re-pair in any lead), this session stops publishing for good.
   */
  binding?: PairingBinding;
  /** TG-5: what the topic's input does (index.ts); without it the topic only publishes. */
  remote?: RemoteActions;
  /** How often the inbox is read while publishing (TG-5; at most 1 s). */
  inboxEveryMs?: number;
  /** TG-6: at most one rename per this many ms (30 s). */
  nameEveryMs?: number;
  /**
   * TG-7: `flock.telegram.miniApp.url` and this session's relay pusher: the chat's menu button and the card's
   * `📊 dashboard` button open the app; the pusher runs while this topic publishes, and a quit removes the session.
   */
  miniApp?: { url: string; pusher: MiniAppPusher };
};

export class TopicSession {
  private readonly o: TopicOptions;
  private readonly everyMs: number;
  private state?: TopicState;
  /** Publishing in this process right now. */
  private active = false;
  private lastText?: string;
  private lastEditAt = 0;
  private lastPinAt = 0;
  /** TG-6: the state the topic's name shows, the one wanted, and the rename throttle. */
  private shownState = "";
  private wantedState = "";
  private lastRenameAt = 0;
  private renaming = false;
  /** rv-42: the id this attachment's route carries. */
  private attachment?: string;
  private renamed?: Promise<void>;
  private renameAbort?: AbortController;
  /** The `life` renames run in: set when publishing starts. */
  private namesLife = -1;
  private nameTimer?: ReturnType<typeof setTimeout>;
  /** rv-36: bumped by stop, off and close; a start under way that sees it change ends there. */
  private life = 0;
  private editing = false;
  private lastNoticeAt = -Infinity;
  /** rv-68: the gate period this lead warned about (each lead once per gate). */
  private floodWarned?: number;
  private timer?: ReturnType<typeof setInterval>;
  private trailing?: ReturnType<typeof setTimeout>;
  /** TG-4: this topic's send queue; kept across off and on in this process. */
  private publisher?: Publisher;
  /** TG-5: reads the topic's input while publishing. */
  private consumer?: Consumer;
  /** The `on()` in flight: a second caller (a re-attach racing a typed `on`) gets the same one (rv-27). */
  private starting?: Promise<string>;
  /** TG-7: the chat's menu button was set by this process. */
  private menuSet = false;

  constructor(options: TopicOptions) {
    this.o = options;
    this.everyMs = options.everyMs ?? CARD_EVERY_MS;
    // rv-35: a topic saved in another chat (a re-pair since) is not this chat's: a new one is made on `on`.
    const saved = options.host.saved();
    this.state = saved?.chatId === options.chatId ? saved : undefined;
    options.binding?.onLost(() => this.stop());
    // rv-33: a saved topic, on or off, has its publisher from the start: settlement edits are owed either way.
    if (this.state) this.ensurePublisher();
    // TG-6: a saved topic's name may show a state from before (a reload): unknown, so the first state is written.
    if (this.state) this.shownState = UNKNOWN_NAME;
  }

  private ensurePublisher(): void {
    if (this.publisher || !this.state) return;
    const { host, dir } = this.o;
    this.publisher = new Publisher({
      client: this.o.client, dir, chatId: this.o.chatId, thread: () => this.state!.threadId, sessionId: host.sessionId, ...this.o.publish,
      // MA-3: with the Mini App configured, ringing messages open it at what they are about.
      ...(this.o.miniApp ? { appUrl: (focus: AppFocus) => focusAppUrl(this.o.miniApp!.url, host.sessionId, focus) } : {}),
      // MA-12: per kind, quiet hours turning a ring silent, as the session says now.
      ...(host.notify ? { mode: (kind) => effectiveMode(host.notify!(), kind, Date.now()) } : {}),
      onError: (what, error) => this.problem(what, error),
      onFlood: () => this.floodSeen(),
      onOk: () => telegramOk("topic"),
    });
  }

  get topic(): TopicState | undefined {
    return this.state;
  }

  /** TG-2c: unrouted updates since this session attached; undefined while it doesn't read its topic. */
  get unrouted(): number | undefined {
    return this.consumer?.unroutedSinceAttach();
  }

  /** TG-3b: publishing from this process now (the `telegram` switch's green). */
  get publishing(): boolean {
    // A changed pairing stops it here too (the switch reads this), not only at the next call.
    return this.active && !!this.state?.enabled && this.o.binding?.holds() !== false;
  }

  /** TG-7: the relay pusher, when the Mini App is configured. */
  get miniApp(): MiniAppPusher | undefined {
    return this.o.miniApp?.pusher;
  }

  /** TG-4: where events go while publishing; undefined otherwise. */
  get out(): Publisher | undefined {
    return this.publishing ? this.publisher : undefined;
  }

  /** rv-29: this topic's publisher while it is attached, publishing or off: a decision in the TUI still edits its message. */
  get edits(): Publisher | undefined {
    return this.o.binding?.holds() === false ? undefined : this.publisher;
  }

  /**
   * Create or reuse this session's topic, then publish the card. Throws (redacted) when the topic can't be had.
   * `announce`: post `↩ resumed` in a reused topic; a reload re-attaches quietly (rv-27).
   */
  on(announce = true): Promise<string> {
    this.starting ??= this.start(announce).finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async start(announce: boolean): Promise<string> {
    const { host } = this.o;
    if (this.active && this.state?.enabled) return `Telegram: already on, topic ${this.state.title} (#${this.state.threadId}).`;
    // rv-36: a stop, off or quit while this start awaits Telegram ends it: nothing is enabled, read or timed after it.
    const life = this.life;
    const ended = () => life !== this.life;
    const stopped = "Telegram: stopped before publishing started.";
    let resumed = false;
    if (this.state) resumed = await this.reuse(this.state, announce);
    if (ended()) return stopped;
    if (!resumed) await this.create();
    if (ended()) return stopped;
    this.enable();
    await this.setMenu();
    try {
      await this.writeCard(cardHtml(host.card()));
    } catch (error) {
      // A quiet re-attach doesn't probe the topic: the card finds out it's gone, and a new topic takes its place.
      if (resumed && gone(error) && !ended()) {
        resumed = false;
        await this.create();
        if (ended()) return stopped;
        this.enable();
        await this.writeCard(cardHtml(host.card())).catch((again) => this.problem("card", again));
      } else this.problem("card", error);
    }
    if (ended()) return stopped;
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.refresh(), this.everyMs);
    this.timer.unref?.();
    const state = this.state!;
    return resumed
      ? `Telegram: publishing again to topic ${state.title} (#${state.threadId}).`
      : `Telegram: publishing to the new topic ${state.title} (#${state.threadId}).`;
  }

  /** A new topic for this session; a previous one's mapping is closed. */
  private async create(): Promise<void> {
    const { client, chatId, host, dir } = this.o;
    const title = topicTitle(host.ticket(), host.cwd);
    const topic = await client.call<{ message_thread_id: number }>("createForumTopic", { chat_id: chatId, name: title, icon_color: iconColor(host.cwd) });
    if (this.state) closeTopic(dir, this.state.threadId, { chatId: this.o.chatId, sessionId: host.sessionId });
    this.state = { threadId: topic.message_thread_id, enabled: true, title, chatId: this.o.chatId };
    this.lastText = undefined;
  }

  private enable(): void {
    const { host, dir } = this.o;
    const state = (this.state = { ...this.state!, enabled: true });
    // rv-42: this attachment's route, taking messages from General too; a detach clears only its own.
    this.attachment = randomUUID();
    registerTopic(dir, state.threadId, { sessionId: host.sessionId, cwd: host.cwd, title: state.title, state: "open", chatId: this.o.chatId, publishing: true, pid: process.pid, generalInput: true, attachment: this.attachment, proto: POLLER_PROTO, version: PACKAGE_VERSION });
    this.save();
    this.active = true;
    // TG-6: renames belong to this run of publishing; off, quit and reload (`life++`) end them at once.
    this.namesLife = this.life;
    this.ensurePublisher();
    // TG-5: while publishing, its input is read too; what waited in the inbox is listed, not acted on.
    if (this.o.remote && !this.consumer) {
      this.consumer = new Consumer({
        client: this.o.client, dir, sessionId: host.sessionId, chatId: this.o.chatId, thread: () => this.state!.threadId, publisher: this.publisher!,
        actions: this.o.remote, holds: () => this.o.binding?.holds() !== false, refreshCard: () => this.refresh(), notify: this.o.notify, everyMs: this.o.inboxEveryMs,
      });
      this.consumer.start();
    }
    this.o.miniApp?.pusher.start();
  }

  /** TG-7: the paired chat's menu button opens the Mini App; once per process, again after a failure. */
  private async setMenu(): Promise<void> {
    const app = this.o.miniApp;
    if (!app || this.menuSet) return;
    try {
      await this.o.client.call("setChatMenuButton", { chat_id: this.o.chatId, menu_button: menuButton(app.url) });
      this.menuSet = true;
    } catch (error) {
      this.problem("setChatMenuButton", error);
    }
  }

  /** TG-5: stop reading the topic's input (off, a reload, a quit, a changed pairing). */
  private stopConsumer(): void {
    this.consumer?.stop();
    this.consumer = undefined;
  }

  /** The saved topic, reopened when it was closed (a supergroup forum only, wo-3), with a silent `↩ resumed` when announced; false when Telegram no longer has it. */
  private async reuse(saved: TopicState, announce: boolean): Promise<boolean> {
    const { client, chatId, dir } = this.o;
    try {
      if (closableTopics(chatId) && readTopics(dir)[saved.threadId]?.state === "closed") {
        await client.call("reopenForumTopic", { chat_id: chatId, message_thread_id: saved.threadId }).catch((error) => {
          if (!notModified(error) && !notForum(error)) throw error;
        });
      }
      // TG-8: during a flood wait the topic is taken as it is; the note is dropped, like any message then.
      if (announce) await client.call("sendMessage", { chat_id: chatId, message_thread_id: saved.threadId, text: "↩ resumed", disable_notification: true }).catch((error) => {
        if (!isFlood(error) && !isPaced(error)) throw error;
      });
      return true;
    } catch (error) {
      if (gone(error)) return false;
      throw error;
    }
  }

  /** Stop publishing; topic and mapping stay. The card says so, once. */
  async off(): Promise<string> {
    // A start under way ends too, even before it enabled anything.
    this.life++;
    if (!this.state?.enabled) return "Telegram: publishing is already off.";
    // TG-6b: not publishing from here on, before the first wait: nothing new goes out while the title is restored or
    // the card written. The publisher stays (`edits`): the final card and owed settlement edits still go.
    this.state = { ...this.state, enabled: false };
    this.save();
    // TG-2c: the route stays open (what comes in waits to be listed), marked not publishing.
    registerTopic(this.o.dir, this.state.threadId, { sessionId: this.o.host.sessionId, cwd: this.o.host.cwd, title: this.state.title, state: "open", chatId: this.o.chatId, publishing: false, pid: process.pid, generalInput: true, ...(this.attachment ? { attachment: this.attachment } : {}), proto: POLLER_PROTO, version: PACKAGE_VERSION });
    this.stopTimers();
    this.stopConsumer();
    this.o.miniApp?.pusher.stop();
    this.publisher?.clear();
    await this.plainName();
    try {
      await this.writeCard(cardHtml([...this.o.host.card(), "⏸ publishing off"]));
    } catch (error) {
      this.problem("card", error);
    }
    this.active = false;
    return `Telegram: publishing off; topic ${this.state.title} (#${this.state.threadId}) stays.`;
  }

  /**
   * TG-6: the session's state in the topic's name (`🙋 ABC-1 · api`; "" is the plain title). Only while publishing,
   * only on change, at most once per `nameEveryMs`; a change inside the wait lands at its end.
   */
  setState(state: string): void {
    this.wantedState = state;
    this.syncName();
  }

  private syncName(): void {
    if (this.namesLife !== this.life || !this.publishing || this.wantedState === this.shownState || this.renaming) return;
    // TG-8: not before the flood gate ends either; the name wanted then is the one that goes.
    const flood = readFlood(this.o.dir);
    if (flood) this.floodSeen();
    const wait = Math.max(this.lastRenameAt + (this.o.nameEveryMs ?? NAME_EVERY_MS), flood?.until ?? 0) - Date.now();
    if (wait > 0) {
      this.nameTimer ??= setTimeout(() => {
        this.nameTimer = undefined;
        this.syncName();
      }, wait);
      this.nameTimer.unref?.();
      return;
    }
    this.renamed = this.rename(this.wantedState);
  }

  /**
   * Names the topic for `state`. A success or "not modified" (the name is right already) clears the topic's failure;
   * a failure leaves the name unknown (`?`), so it is tried again. `restore` is the plain title at off or quit: one
   * try within RESTORE_MS, no 429 wait; rv-72 `by`: a quit's deadline, for its slot wait and request together.
   */
  private async rename(state: string, restore = false, by?: number): Promise<void> {
    const topic = this.state;
    if (!topic) return;
    this.renaming = true;
    this.lastRenameAt = Date.now();
    const abort = (this.renameAbort = new AbortController());
    const name = Array.from(state ? `${state} ${topic.title}` : topic.title).slice(0, 128).join("");
    try {
      // rv-68: one try: after a 429 the coalescer (syncName) sends the name wanted by then, not this one again.
      // TG-9: a name is latest-wins: it yields to messages queued in the chat; the restore waits at most its own bound.
      const pace = restore ? { maxWaitMs: RESTORE_MS } : { coalesce: true };
      await this.o.client.call("editForumTopic", { chat_id: this.o.chatId, message_thread_id: topic.threadId, name }, { signal: abort.signal, retries: 0, pace, ...(restore ? { timeoutMs: RESTORE_MS } : {}), ...(by === undefined ? {} : { deadline: by }) });
      this.shownState = state;
      telegramOk("topic");
    } catch (error) {
      if (notModified(error)) {
        this.shownState = state;
        telegramOk("topic");
      } else if (isPaced(error)) {
        // TG-9: not sent, so the name is as it was; after a yield the name wanted then goes one gap later.
        if (!restore) this.lastRenameAt = Date.now() - (this.o.nameEveryMs ?? NAME_EVERY_MS) + Math.max(10, pacing.gapMs);
      } else {
        // It may have landed (a timeout, an abort): what the name shows is unknown.
        this.shownState = UNKNOWN_NAME;
        if (!abort.signal.aborted) this.problem("editForumTopic", error);
      }
    } finally {
      this.renaming = false;
    }
    if (this.wantedState !== this.shownState) this.syncName();
  }

  /**
   * rv-38, off or quit: the plain title back. Renames ended already (`life++`); one still under way is aborted and
   * waited for, so the restore comes after it, and the restore is one bounded try whatever the name may show.
   */
  private async plainName(by?: number): Promise<void> {
    await this.endRenames();
    if (this.shownState) await this.rename("", true, by);
  }

  /** Renames end: none timed, one under way aborted and waited for. */
  private async endRenames(): Promise<void> {
    clearTimeout(this.nameTimer);
    this.nameTimer = undefined;
    this.wantedState = "";
    this.renameAbort?.abort();
    await this.renamed;
  }

  /**
   * A real quit: what is queued and a silent summary (while publishing), then the topic is closed, then the card's
   * final state and the plain title. rv-72: one deadline for every slot wait and request, and the close beats the
   * cosmetics: the messages take only slots that leave the close one, and the card and title get what is left after it.
   */
  async close(): Promise<void> {
    const end = Date.now() + QUIT_MS;
    this.life++;
    this.stopTimers();
    this.stopConsumer();
    // TG-7: the relay forgets this session, alongside the Telegram calls below (its own 2 s bound).
    const removed = this.o.miniApp?.pusher.remove();
    const state = this.state;
    if (!state) return void (await removed);
    const { client, chatId, host, dir } = this.o;
    // Both now, while the session's state is still there (shutdown clears it right after).
    const summary = host.summary();
    const card = cardHtml([...host.card(), "■ session ended"]);
    // Local first (rv-27): when Telegram is slow or gone and the quit's wait runs out, the poller still answers this
    // topic with "session not running" instead of filing messages for a session that has ended.
    // TG-5b: only this session's route in this chat: a re-pair since may have given another chat's topic the same id.
    closeTopic(dir, state.threadId, { chatId: this.o.chatId, sessionId: host.sessionId });
    await this.endRenames();
    // The latest slot each may take: the close's leaves time for its request; the summary's one gap before; the queue's one more.
    const gap = pacing.gapMs;
    const closeBy = end - CLOSE_REQUEST_MS;
    const left = (by: number) => Math.max(0, by - Date.now());
    /** Its slot by `slotBy`, its request (and slot) done by `doneBy`. */
    const quit = (slotBy: number, doneBy: number): CallOptions => ({ pace: { maxWaitMs: left(slotBy) }, deadline: doneBy });
    // TG-4: what is queued goes first, within its part of the window; what doesn't go is counted (rv-72).
    await this.publisher?.flush(left(closeBy - 2 * gap), closeBy - 2 * gap);
    this.publisher?.stop();
    if (state.enabled) {
      await client.call("sendMessage", { chat_id: chatId, message_thread_id: state.threadId, text: summary, disable_notification: true }, quit(closeBy - gap, closeBy)).catch((error) => {
        // TG-9: a summary the window had no slot for is counted, like any message not sent.
        if (isPaced(error)) this.publisher?.addDropped(1);
        this.problem("summary", error);
      });
    }
    // wo-3: a private chat's topic stays open in Telegram (it can't be closed there); it is closed locally all the same.
    if (closableTopics(chatId)) await client.call("closeForumTopic", { chat_id: chatId, message_thread_id: state.threadId }, quit(end - CLOSE_LAST_MS, end)).catch((error) => {
      if (!notModified(error) && !notForum(error)) this.problem("closeForumTopic", error);
    });
    // Cosmetic, after the close: whatever of the window is left.
    if (state.enabled) await this.writeCard(card, { deadline: end }).catch((error) => this.problem("card", error));
    if (this.shownState) await this.rename("", true, end);
    await removed;
    this.active = false;
  }

  /** A reload or a session switch: stop here, keep the topic open; what is queued is dropped. */
  stop(): void {
    this.life++;
    this.stopTimers();
    this.stopConsumer();
    // rv-42: nobody reads the topic from here: its route says so (General stops counting it); the saved setting stays,
    // so the next attach publishes again.
    if (this.attachment && this.state) {
      try {
        detachTopic(this.o.dir, this.state.threadId, { chatId: this.o.chatId, sessionId: this.o.host.sessionId, attachment: this.attachment });
      } catch (error) {
        this.problem("route", error);
      }
    }
    this.o.miniApp?.pusher.stop();
    this.publisher?.stop();
    this.active = false;
  }

  /** Edit the card when its text changed: at most once per `everyMs`; a change inside the wait lands at its end. */
  async refresh(): Promise<void> {
    if (!this.active || !this.state?.enabled) return;
    // TG-8: nothing during a flood wait; at its end the card goes as it is then (rv-68: said, and timed to the end).
    const flood = readFlood(this.o.dir);
    if (flood) {
      if (this.state.pinned === false || cardHtml(this.o.host.card()) !== this.lastText) {
        this.floodSeen();
        this.later(flood.until - Date.now());
      }
      return;
    }
    // rv-35: a card whose pin failed is pinned again, at most once per interval, without being sent again.
    if (this.state.pinned === false && this.state.cardId !== undefined && !this.editing && Date.now() - this.lastPinAt >= this.everyMs) {
      this.editing = true;
      try {
        await this.pin({ pace: { coalesce: true } });
      } catch (error) {
        this.problem("pinChatMessage", error);
      } finally {
        this.editing = false;
      }
    }
    const text = cardHtml(this.o.host.card());
    if (text === this.lastText) return;
    const wait = this.lastEditAt + this.everyMs - Date.now();
    if (wait > 0 || this.editing) return this.later(Math.max(wait, 10));
    const before = this.lastEditAt;
    this.editing = true;
    try {
      // TG-9: the card is latest-wins: it yields to messages queued in the chat, and the card as it is then goes a gap later.
      await this.writeCard(text, { pace: { coalesce: true } });
    } catch (error) {
      if (isPaced(error)) {
        this.lastEditAt = before;
        return this.later(Math.max(10, pacing.gapMs));
      }
      this.problem("editMessageText", error);
      // rv-68: after a 429 the coalescer runs again at the gate's end, with the card as it is then.
      if (isFlood(error)) this.later(Math.max(10, (readFlood(this.o.dir)?.until ?? 0) - Date.now()));
    } finally {
      this.editing = false;
    }
  }

  private later(ms: number) {
    if (this.trailing) return;
    this.trailing = setTimeout(() => {
      this.trailing = undefined;
      void this.refresh();
    }, ms);
    this.trailing.unref?.();
  }

  /** Edit the card, or send and pin one when there is none (or it was deleted). */
  private async writeCard(text: string, options: CallOptions = {}): Promise<void> {
    const { client, chatId } = this.o;
    const state = this.state!;
    this.lastEditAt = Date.now();
    // TG-7: every edit carries the keyboard, or Telegram drops it.
    const markup = this.o.miniApp ? { reply_markup: cardKeyboard(this.o.miniApp.url, this.o.host.sessionId) } : {};
    if (state.cardId !== undefined) {
      try {
        // rv-68: one try each: after a 429 the card is rebuilt, never this payload sent again.
        await client.call("editMessageText", { chat_id: chatId, message_id: state.cardId, text, parse_mode: "HTML", ...markup }, { ...options, retries: 0 });
        this.lastText = text;
        telegramOk("topic");
        return;
      } catch (error) {
        if (notModified(error)) {
          this.lastText = text;
          telegramOk("topic");
          return;
        }
        if (!cardGone(error)) throw error;
      }
    }
    const sent = await client.call<{ message_id: number }>("sendMessage", { chat_id: chatId, message_thread_id: state.threadId, text, parse_mode: "HTML", disable_notification: true, ...markup }, { ...options, retries: 0 });
    // rv-35: saved unpinned first, so a failed pin is retried by a later refresh, never by sending the card again.
    this.state = { ...this.state!, cardId: sent.message_id, pinned: false };
    this.lastText = text;
    this.save();
    await this.pin(options);
  }

  /** Pins the card and records it; a failure leaves `pinned: false` for the next refresh to try again. */
  private async pin(options: CallOptions = {}): Promise<void> {
    const state = this.state!;
    this.lastPinAt = Date.now();
    await this.o.client.call("pinChatMessage", { chat_id: this.o.chatId, message_id: state.cardId, disable_notification: true }, { ...options, retries: 0 });
    if (this.state?.cardId === state.cardId) {
      this.state = { ...this.state, pinned: true };
      this.save();
    }
    telegramOk("topic");
  }

  private save() {
    if (this.state) this.o.host.save(this.state);
  }

  private stopTimers() {
    clearInterval(this.timer);
    clearTimeout(this.trailing);
    clearTimeout(this.nameTimer);
    this.nameTimer = undefined;
    this.timer = this.trailing = undefined;
  }

  /**
   * TG-8 / rv-68: this lead met the shared flood gate (a refused call, or something held back for it): the switch goes red
   * and the lead warns once per gate period, whichever lead or process opened it.
   */
  private floodSeen(): void {
    telegramFailed("topic");
    const gate = readFlood(this.o.dir);
    if (!gate || this.floodWarned === gate.since) return;
    this.floodWarned = gate.since;
    this.o.notify(floodWarning(gate), "warning");
  }

  /** Logged every time (redacted by the client and the log), shown at most once a minute. */
  private problem(what: string, error: unknown) {
    // A changed pairing is no failure: the binding stopped this session and said so once.
    if (error instanceof UnboundError) return;
    // TG-8: the gate logged its one line; the TUI gets one warning per gate, not one per refused call.
    if (isFlood(error)) return this.floodSeen();
    const message = (error as Error).message;
    // TG-9: not sent for the chat's pacing: logged; counted and said in the topic by the publisher, no failure.
    if (isPaced(error)) return logLine(this.o.dir, `topic ${what} not sent: ${message}`);
    logLine(this.o.dir, `topic ${what} failed: ${message}`);
    telegramFailed("topic");
    if (Date.now() - this.lastNoticeAt < NOTICE_EVERY_MS) return;
    this.lastNoticeAt = Date.now();
    this.o.notify(`Telegram: ${what} failed: ${message} (details in telegram.log)`, "warning");
  }
}
