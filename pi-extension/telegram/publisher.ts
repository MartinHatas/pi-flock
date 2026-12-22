import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { MAX_RETRY_AFTER_S, type BotClient, type CallOptions } from "./client.ts";
import { logLine, readJson, writePrivate } from "./files.ts";
import { isFlood, readFlood } from "./flood.ts";
import { isPaced } from "./pace.ts";
import { safeName } from "./inbox.ts";
import { markdownToHtml } from "./markdown.ts";
import { OPEN_IN_APP, type AppFocus } from "./miniapp.ts";
import { DEFAULT_NOTIFY, NEVER_OFF, sendMode, type NotifyKind, type NotifyMode, type SendMode } from "../../miniapp/shared/notify.ts";

/**
 * TG-4: what a publishing session sends its topic, through one paced queue (docs/telegram.md#events-out-tg-4).
 * Ringing (`disable_notification: false`): a child's question to you, a launch approval, a review-gate decision, the
 * lead's reply at the end of a turn you asked for (TG-10). Event lines: off by default. MA-12: per kind as the session's settings say
 * (`mode`: ring, silent, or off: not sent), read at each send; settlement edits of sent messages go whatever the mode. Items with buttons get a short key in
 * `outbox/<sessionId>.json`; their callback_data is `q:<key>:<i>|reply`, `a:<key>:y|n`, `g:<key>:review|skip|user`
 * (TG-5 reads them). Resolved in the TUI, the message is edited to say so and loses its keyboard.
 */

export const TEXT_MAX = 4096;
export const CAPTION_MAX = 1024;
export const QUEUE_MAX = 100;
/** TG-8: at most 20 a minute from one topic; every lead shares one chat. */
export const SEND_GAP_MS = 3_000;
export const MAX_OPTIONS = 8;
export const LABEL_MAX = 40;
/** A settled message's resolution line, at most (rv-47: cut here, not before). */
export const RESOLUTION_MAX = 300;
/** Outbox entries kept: the newest, resolved ones dropped first. */
const OUTBOX_MAX = 500;

export type OpenQuestion = { ref: string; child: string; question: string; options: string[]; freeText: boolean };
/** rv-29: the lead's own `ask_user_question`. */
export type LeadQuestion = { question: string; details?: string; options: string[] };
export type AskKind = "approval" | "gate";
export type EntryKind = "question" | "lead" | AskKind | "event";
/**
 * A message with buttons that was SENT (`messageId`): only sent ones are in the outbox. `text`: as sent (HTML);
 * `resolution`: what the TUI decided, once it did; `at`: when it was sent. rv-33: `thread`, the topic it went to (a
 * replaced topic's entries don't count as sent); `edited: false` while its settlement edit hasn't reached Telegram.
 * rv-35: `chat`, the chat it is in: message and thread ids are per chat, so an entry of another chat (a re-pair since)
 * is never edited, answered or taken for sent here.
 */
export type OutboxEntry = {
  kind: EntryKind; ref: string; messageId: number; text: string; open: boolean; resolution?: string; at: number; thread?: number; edited?: boolean; options?: string[]; chat?: number;
  /** TG-6, an event line: its event's time (the details come from the event log), its report's sha, shown expanded now. */
  event?: number; sha?: string; details?: boolean; expanded?: boolean;
  /** MA-3: a report line (its `📲 Open in app` opens the report). */
  report?: boolean;
};
/** TG-6: what an event line offers: its full text (`details`) and, for a report, its diff (`sha`). */
/** MA-3 `report`: a report line (it gets `📲 Open in app`). */
export type EventExtras = { ts: number; details: boolean; sha?: string; report?: boolean };
/** TG-6: the glyphs of its buttons (scan-safe: not pictographs, or one Emoji_Presentation code point). */
export const DETAILS_LABEL = "ⓘ details";
export const LESS_LABEL = "▴ less";
export const DIFF_LABEL = "🧾 diff";
/** One on its way: queued or in flight, in this process only. Never in the outbox, so never taken for sent. */
/**
 * rv-72: `inFlight` once its request has started (not while it waits for its chat slot); `cancel` ends that wait when
 * it is settled first, so a question answered meanwhile never rings.
 */
type Pending = { kind: EntryKind; ref: string; text: string; inFlight: boolean; resolution?: string; cancel: AbortController };
type Button = { text: string; callback_data: string } | { text: string; web_app: { url: string } };
/**
 * rv-60 `drop`: told when it leaves the queue without running (off, stop). TG-8 / rv-68 `held`: kept through a flood
 * wait and sent after it (an open question, a budget warning, the drop summary; edits too), never counted as dropped.
 */
/**
 * TG-10 `alerts`: whether it would ring now (rv-73: its effective mode, read when it is dropped: settings and quiet hours
 * may have changed since it was queued): dropped, it is said (`⏸`); others are logged only.
 */
type Item = { ring: boolean; key?: string; edit?: string; held?: boolean; summary?: boolean; summed?: boolean; alerts?: () => boolean; run: () => Promise<void>; drop?: () => void };

/** A question settled with this is edited again once its answer is known (rv-29: the answer event comes after). */
export const NOT_OPEN = "✓ no longer open";
/** rv-36: a resolution starting with this is provisional too (an answer sent to a child's pane, not yet taken there). */
export const PENDING_MARK = "⏳";
const provisional = (resolution: string | undefined) => resolution === NOT_OPEN || !!resolution?.startsWith(PENDING_MARK);
/** rv-33: an open entry whose topic was replaced: closed, never edited (its topic is gone). */
export const TOPIC_REPLACED = "✗ topic replaced";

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
/** TG-6: an event line's buttons: ⓘ details or ▴ less (`d:<key>[:less]`), and 🧾 diff (`f:<key>`) for a report. */
const eventRows = (key: string, entry: { details?: boolean; sha?: string }, expanded: boolean): Button[][] => [[
  ...(entry.details ? [button(expanded ? LESS_LABEL : DETAILS_LABEL, expanded ? `d:${key}:less` : `d:${key}`)] : []),
  ...(entry.sha ? [button(DIFF_LABEL, `f:${key}`)] : []),
]].filter((row) => row.length);
/** MA-3: `📲 Open in app`, a row of its own after the others (a web_app button: private chats allow it). */
const appRow = (url: string | undefined): Button[][] => (url ? [[{ text: OPEN_IN_APP, web_app: { url } }]] : []);
/** Choice buttons, one per row, then ✍ reply: `<prefix>:<key>:<i>` and `<prefix>:<key>:reply`. */
const choiceRows = (prefix: string, key: string, options: string[], freeText: boolean): Button[][] => [
  ...options.slice(0, MAX_OPTIONS).map((label, i) => [button(label, `${prefix}:${key}:${i}`)]),
  ...(freeText ? [[button("✍ reply", `${prefix}:${key}:reply`)]] : []),
];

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
  /** rv-68: something was held back or dropped for the shared flood gate (the lead says so once per gate). */
  onFlood?: () => void;
  /** MA-3: the Mini App's URL for a focus (none: no Mini App, or not https): ringing messages get `📲 Open in app`. */
  appUrl?: (focus: AppFocus) => string | undefined;
  /** MA-12: what a message of this kind does now (quiet hours applied; TG-10 `asked`: a reply the operator asked for); none: the defaults. */
  mode?: (kind: NotifyKind, asked?: boolean) => NotifyMode;
};
const NOTIFY_OF: Record<AskKind | "question" | "lead", NotifyKind> = { question: "child-question", lead: "lead-question", approval: "approval", gate: "gate" };

export class Publisher {
  private readonly o: PublisherOptions;
  private readonly gapMs: number;
  private readonly max: number;
  private readonly file: string;
  private readonly pending = new Map<string, Pending>();
  private queue: Item[] = [];
  private pumping = false;
  private stopped = false;
  private lastSentAt = 0;
  private wake?: () => void;
  /** rv-68: `outbox/<session>.dropped.json`, the count of messages dropped for flood control not yet said (kept across reloads). */
  private readonly droppedFile: string;
  /** rv-68: the drop summary is queued or on its way. */
  private summaryQueued = false;
  /** rv-68: the pump's restart at the flood gate's end (cancelled by stop). */
  private recovery?: ReturnType<typeof setTimeout>;
  /** Settlement edits on their way now (rv-33: one per message). */
  private readonly editing = new Set<string>();
  /** TG-9: aborted by stop: a send still waiting for its chat slot gives up at once (counted), one on its way doesn't. */
  private readonly halt = new AbortController();
  /** rv-72: while a quit flushes, the latest chat slot a send may take. */
  private slotBy?: number;

  constructor(options: PublisherOptions) {
    this.o = options;
    this.gapMs = options.gapMs ?? SEND_GAP_MS;
    this.max = options.max ?? QUEUE_MAX;
    const name = safeName(options.sessionId) ? options.sessionId : createHash("sha256").update(options.sessionId).digest("hex").slice(0, 32);
    this.file = join(options.dir, "outbox", `${name}.json`);
    this.droppedFile = join(options.dir, "outbox", `${name}.dropped.json`);
    for (const [key, entry] of Object.entries(this.outbox())) {
      // rv-29: an entry without a messageId (written before the send by an older version) was never sent.
      if (typeof entry.messageId !== "number") this.write(key, undefined);
      // Dialogs live in one process: an approval, a gate or a lead question an earlier run left open waits for nothing now.
      else if (entry.open && entry.kind !== "question" && this.current(entry)) this.resolveKey(key, "✗ no longer waiting");
    }
    this.retire();
    this.resumeEdits();
    // rv-68: a count a reload left unsaid goes before the next message.
    this.queueSummary();
  }

  /** Sent to this topic of this chat: an entry of a replaced topic or of another chat doesn't count (rv-35: one without a chat, from before, is no chat's). */
  private current(entry: OutboxEntry): boolean {
    return entry.chat === this.o.chatId && (entry.thread === undefined || entry.thread === this.o.thread());
  }

  /** rv-33: open entries of a replaced topic are closed without an edit: their topic is gone, their question goes again. */
  private retire(): void {
    for (const [key, entry] of Object.entries(this.outbox())) if (entry.open && !this.current(entry)) this.write(key, { ...entry, open: false, resolution: TOPIC_REPLACED, edited: true });
  }

  /**
   * Reconcile the child questions to you: new ones ring (only when `ring`: publishing), ones no longer open are edited
   * with `settled(ref)`, publishing or not. One whose send failed or was dropped goes again.
   */
  questions(open: OpenQuestion[], settled: (ref: string) => string, ring = true): void {
    const live = new Set(open.map((question) => question.ref));
    this.retire();
    // MA-12: off: no new ones go (a sent one is still settled below).
    if (ring && this.modeOf("child-question") !== "off") for (const question of open) {
      if (this.openKey(question.ref)) continue;
      const text = `❓ ${escapeHtml(question.child)}: ${escapeHtml(cut(question.question, 3500))}`;
      this.ringWithButtons("question", question.ref, text, (key) => [...choiceRows("q", key, question.options, question.freeText), ...this.app({ ref: question.ref })], question.options.slice(0, MAX_OPTIONS));
    }
    for (const [key, entry] of Object.entries(this.outbox())) if (entry.kind === "question" && entry.open && !live.has(entry.ref)) this.resolveKey(key, settled(entry.ref));
    for (const [key, entry] of this.pending) if (entry.kind === "question" && !entry.resolution && !live.has(entry.ref)) this.resolveKey(key, settled(entry.ref));
    this.resumeEdits();
  }

  /** A launch approval or a review-gate decision waiting for you in the TUI. MA-3 `about`: a gate's held report. */
  ask(kind: AskKind, ref: string, text: string, about?: { child?: string; reportAt?: number; commit?: string }): void {
    if (this.openKey(ref)) return;
    const focus = { ref, ...(kind === "gate" && about?.child && about.reportAt ? { child: about.child, at: about.reportAt, ...(about.commit ? { commit: about.commit } : {}) } : {}) };
    this.ringWithButtons(kind, ref, escapeHtml(cut(text, 3500)), (key) => [
      ...(kind === "approval"
        ? [[button("✅ yes", `a:${key}:y`), button("❌ no", `a:${key}:n`)]]
        : [[button("🦉 review", `g:${key}:review`), button("⏭ skip", `g:${key}:skip`), button("👔 lead decides", `g:${key}:lead`)]]),
      ...this.app(focus),
    ]);
  }

  /** MA-3: the `📲 Open in app` row for a focus, when the Mini App is configured. */
  private app(focus: AppFocus): Button[][] {
    return appRow(this.o.appUrl?.(focus));
  }

  /** rv-29: the lead's own question to you: its choices (several picks show as plain buttons for now) and ✍ reply. */
  lead(ref: string, question: LeadQuestion): void {
    if (this.openKey(ref) || this.modeOf("lead-question") === "off") return;
    const details = question.details?.trim() ? `\n${cut(question.details.trim(), 800)}` : "";
    this.ringWithButtons("lead", ref, escapeHtml(`❓ lead: ${cut(question.question, 2500)}${details}`), (key) => [...choiceRows("u", key, question.options, true), ...this.app({ ref })], question.options.slice(0, MAX_OPTIONS));
  }

  /**
   * The TUI decided `ref`: its message says how and loses its keyboard; not sent yet, it never goes. A question already
   * edited with NOT_OPEN (its answer event came later) is edited again with the real answer.
   */
  done(ref: string, whole: string): void {
    // rv-47: a resolution comes whole (the app's copy is redacted, then cut); the message's is cut here.
    const resolution = cut(whole, RESOLUTION_MAX);
    const key = this.openKey(ref);
    if (key) return this.resolveKey(key, resolution);
    if (provisional(resolution)) return;
    for (const entry of this.pending.values()) if (entry.ref === ref && provisional(entry.resolution)) entry.resolution = resolution;
    const amend = Object.entries(this.outbox()).filter(([, entry]) => entry.ref === ref && !entry.open && provisional(entry.resolution) && this.current(entry)).at(-1);
    if (amend) {
      this.write(amend[0], { ...amend[1], resolution, edited: false });
      this.pushEdit(amend[0]);
    }
    this.resumeEdits();
  }

  /**
   * The lead's reply at the end of a turn: Telegram HTML, plain text if refused, a .md file when too long. TG-10 `asked`:
   * the turn's input came from Telegram or the Mini App (mode `asked`: only then it goes, and rings).
   */
  reply(markdown: string, asked = false): void {
    const mode = this.modeOf("lead-reply", asked);
    if (!markdown.trim() || mode === "off") return;
    this.push({ ring: true, alerts: () => this.modeOf("lead-reply", asked) === "ring", run: () => (this.modeOf("lead-reply", asked) === "off" ? Promise.resolve() : this.sendReply(markdown, asked)) });
  }

  /**
   * MA-14: a budget warning (80 % or 100 % of a period's limit): as the `budget` kind says, never off. rv-60: whether it
   * reached Telegram (false: failed, or dropped by off or a stop), so an unsent warning isn't taken for sent.
   */
  budget(text: string): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    return new Promise((resolve) => {
      const item: Item = { ring: true, held: true, alerts: () => this.modeOf("budget") === "ring", drop: () => resolve(false), run: async () => {
        try {
          await this.send({ text: cut(text, TEXT_MAX), disable_notification: this.modeOf("budget") !== "ring" });
          resolve(true);
        } catch (error) {
          // rv-68: refused for flood control: held until the gate ends, not failed (it is sent then, by itself).
          if (isFlood(error) && !this.stopped) this.queue.unshift(item);
          else resolve(false);
          throw error;
        }
      } };
      this.push(item);
    });
  }

  /**
   * One line for a flock event (TG-10: off by default, silent when on). TG-5: one about a child is recorded (kind `event`, ref the child, closed) so a reply
   * to it can go to that child.
   */
  event(text: string, child?: string, extras?: EventExtras): void {
    const line = cut(text, TEXT_MAX);
    // TG-6: ⓘ details (its full text, from the event log) and 🧾 diff (a report's `branch@sha`), through outbox keys.
    // MA-3: a report line also opens the report in the app.
    const report = !!child && !!extras?.report && !!this.o.appUrl?.({ report: { child, at: extras.ts } });
    const buttons = !!child && !!extras && (extras.details || !!extras.sha || report);
    const now = this.modeOf("events");
    if (now === "off") return;
    this.push({ ring: false, alerts: () => this.modeOf("events") === "ring", run: async () => {
      const mode = this.modeOf("events");
      if (mode === "off") return;
      const key = this.newKey();
      const entry = { details: !!extras?.details, ...(extras?.sha ? { sha: extras.sha } : {}), ...(report ? { report: true } : {}) };
      const sent = await this.send({ text: line, disable_notification: mode !== "ring", ...(buttons ? { reply_markup: { inline_keyboard: this.eventKeyboard(key, { ...entry, ref: child!, event: extras!.ts }, false) } } : {}) });
      if (child) this.write(key, { kind: "event", ref: child, messageId: sent.message_id, text: buttons ? line : "", open: false, edited: true, at: Date.now(), thread: this.o.thread(), chat: this.o.chatId, ...(buttons ? { event: extras!.ts, ...entry } : {}) });
    } });
  }

  /** MA-12: what a message of `kind` does now; a decision (approval, gate) is never off: silent at least. TG-10 `asked`: see reply. */
  private modeOf(kind: NotifyKind, asked = false): SendMode {
    let mode = sendMode(DEFAULT_NOTIFY.kinds[kind], asked);
    try {
      // rv-57: never a throw in the send path: broken settings are the defaults (logged).
      const set = this.o.mode?.(kind, asked);
      if (set === "ring" || set === "silent" || set === "off" || set === "asked") mode = sendMode(set, asked);
    } catch (error) {
      logLine(this.o.dir, `notify settings unreadable (${kind}): ${(error as Error).message}; the default goes`);
    }
    return mode === "off" && NEVER_OFF.has(kind) ? "silent" : mode;
  }

  /** TG-6: an event line shown with its full text (`full`), or back to its one line; its buttons follow. */
  showEvent(key: string, full: string | undefined): void {
    this.push({ ring: true, run: async () => {
      const entry = this.entry(key);
      if (!entry || entry.kind !== "event") return;
      await this.call("editMessageText", { chat_id: this.o.chatId, message_id: entry.messageId, text: cut(full ?? entry.text, TEXT_MAX), reply_markup: { inline_keyboard: this.eventKeyboard(key, entry, full !== undefined) } }).catch((error) => {
        if (!/not modified/i.test((error as Error).message)) throw error;
      });
      this.write(key, { ...entry, expanded: full !== undefined });
    } });
  }

  /** An event line's keyboard: its TG-6 buttons, and MA-3's `📲 Open in app` for a report line. */
  private eventKeyboard(key: string, entry: { details?: boolean; sha?: string; report?: boolean; ref?: string; event?: number }, expanded: boolean): Button[][] {
    return [...eventRows(key, entry, expanded), ...(entry.report && entry.ref && entry.event ? this.app({ report: { child: entry.ref, at: entry.event } }) : [])];
  }

  /** TG-6: a silent file in the topic (details over 4096 characters, a diff), as a reply to `replyTo`. */
  document(content: string, name: string, caption?: string, replyTo?: number, signal?: AbortSignal): void {
    // TG-6b: `signal` is the press's (its consumer's): aborted, the upload doesn't start, and one under way (a 429 wait
    // included) stops; an aborted upload is no failure.
    this.push({ ring: false, run: async () => {
      if (signal?.aborted) return;
      await this.call(
        "sendDocument",
        { chat_id: this.o.chatId, message_thread_id: this.o.thread(), ...(caption ? { caption: cut(caption, CAPTION_MAX) } : {}), disable_notification: true, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) },
        { file: { field: "document", name, content }, timeoutMs: 60_000, ...(signal ? { signal } : {}) },
      ).catch((error) => {
        if (!signal?.aborted) throw error;
      });
    } });
  }

  /** TG-5: a silent answer in the topic (a command's), as a reply to `replyTo`; never dropped from the queue. TG-6b: `signal` as for `document`. */
  say(text: string, replyTo?: number, signal?: AbortSignal): void {
    this.push({ ring: true, run: async () => {
      if (signal?.aborted) return;
      await this.send({ text: cut(text, TEXT_MAX), disable_notification: true, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) }, signal).catch((error) => {
        if (!signal?.aborted) throw error;
      });
    } });
  }

  /** TG-5: the sent entry with this key in this topic, if any (a button press names its key). */
  entry(key: string): OutboxEntry | undefined {
    const entry = this.outbox()[key];
    return entry && this.current(entry) ? entry : undefined;
  }

  /** TG-5: the sent entry for a message of this topic (a reply names its message). */
  entryFor(messageId: number): OutboxEntry | undefined {
    return Object.values(this.outbox()).find((entry) => entry.messageId === messageId && this.current(entry));
  }

  /**
   * Drops what is queued (publishing off); later items queue again, and a dropped question goes again. Settlement edits
   * stay: they are owed whether publishing is on or off (rv-33).
   */
  clear(): void {
    this.countUnsent("publishing off");
    // rv-72: only what leaves the queue stops being pending; one running (waiting for its slot) still goes.
    for (const item of this.queue) if (item.edit === undefined) this.dropItem(item);
    this.queue = this.queue.filter((item) => item.edit !== undefined);
    this.summaryQueued = false;
    // rv-68: off says nothing new at the gate's end; owed edits still go then.
    if (this.recovery) {
      const gate = readFlood(this.o.dir);
      clearTimeout(this.recovery);
      this.recovery = undefined;
      if (gate) this.recoverAt(gate.until, false);
    }
  }

  private dropItem(item: Item): void {
    item.drop?.();
    if (item.key) this.pending.delete(item.key);
  }

  /** For good (reload, switch, a changed pairing): nothing more is sent; a send already on its way still records itself. */
  stop(): void {
    this.stopped = true;
    this.halt.abort();
    clearTimeout(this.recovery);
    this.countUnsent("stopped");
    for (const item of this.queue) this.dropItem(item);
    this.queue = [];
    this.wake?.();
  }

  /** rv-33: settlement edits that never reached Telegram (off, a reload, a failure) go again. */
  resumeEdits(): void {
    for (const [key, entry] of Object.entries(this.outbox())) if (entry.edited === false && this.current(entry)) this.pushEdit(key);
  }

  /**
   * rv-72: what a stop or off drops from the queue, counted (and said later) unless it comes again by itself: a child's
   * question (the next reconcile offers it again while it is open), a budget warning (its sender keeps it unsent), the
   * drop summary (its count stays on disk) and edits (owed in the outbox). Everything else is counted.
   */
  private countUnsent(why: string): void {
    const unsent = this.queue.filter(Publisher.counts);
    if (!unsent.length) return;
    this.countDropped(unsent);
    logLine(this.o.dir, `topic ${why}: ${unsent.length} queued message(s) not sent, counted`);
  }

  /**
   * Waits until the queue is sent, or `ms` passed (a quit's window). rv-72 `slotBy`: meanwhile no send takes a chat slot
   * later than this (the quit keeps the slots after it for the summary and the close).
   */
  async flush(ms: number, slotBy?: number): Promise<void> {
    this.slotBy = slotBy;
    try {
      const until = Date.now() + ms;
      while ((this.queue.length || this.pumping) && Date.now() < until && !this.stopped) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      this.slotBy = undefined;
    }
  }

  /** The outbox on disk: every write is by key (rv-29), so it is read fresh, never cached. */
  private outbox(): Record<string, OutboxEntry> {
    return readJson<Record<string, OutboxEntry>>(this.file) ?? {};
  }

  /** Sets (or with undefined deletes) one key, keeping everything else on disk as it is; the oldest settled go past OUTBOX_MAX. */
  private write(key: string, entry: OutboxEntry | undefined): void {
    try {
      const all = this.outbox();
      if (entry) all[key] = entry;
      else delete all[key];
      const keys = Object.keys(all);
      if (keys.length > OUTBOX_MAX) {
        const settled = keys.filter((k) => !all[k].open).sort((a, b) => (all[a].at ?? 0) - (all[b].at ?? 0));
        for (const old of settled.slice(0, keys.length - OUTBOX_MAX)) delete all[old];
      }
      writePrivate(this.file, `${JSON.stringify(all, null, 2)}\n`);
    } catch (error) {
      this.o.onError("outbox", error);
    }
  }

  /** Open and unsettled: on its way, or sent and waiting. */
  private openKey(ref: string): string | undefined {
    for (const [key, entry] of this.pending) if (entry.ref === ref && !entry.resolution) return key;
    const sent = this.outbox();
    return Object.keys(sent).find((key) => sent[key].open && sent[key].ref === ref && this.current(sent[key]));
  }

  /** A fresh key: 6 random base-36 characters (any process, any reload: no counter to race on). */
  private newKey(): string {
    const taken = this.outbox();
    for (;;) {
      const key = randomBytes(5).readUIntBE(0, 5).toString(36).padStart(6, "0").slice(-6);
      if (!taken[key] && !this.pending.has(key)) return key;
    }
  }

  private ringWithButtons(kind: EntryKind, ref: string, text: string, keyboard: (key: string) => Button[][], options?: string[]): void {
    if (this.stopped) return;
    const key = this.newKey();
    let rows: Button[][];
    try {
      rows = keyboard(key);
    } catch (error) {
      return this.o.onError("keyboard", error);
    }
    const entry: Pending = { kind, ref, text, inFlight: false, cancel: new AbortController() };
    this.pending.set(key, entry);
    const notifyKind = NOTIFY_OF[kind as keyof typeof NOTIFY_OF] ?? "child-question";
    this.push({ ring: true, key, held: kind === "question", alerts: () => this.modeOf(notifyKind) === "ring", run: async () => {
      try {
        // MA-12: read as it goes: off since it was queued, it never goes (a question goes again once it isn't).
        const mode = this.modeOf(notifyKind);
        if (mode === "off") return;
        let sent: { message_id: number };
        try {
          // rv-72: on its way only once its request starts; settled while it waits for its chat slot, it never goes.
          sent = await this.send({ text, parse_mode: "HTML", disable_notification: mode !== "ring", reply_markup: { inline_keyboard: rows } }, undefined, { signal: entry.cancel.signal, started: () => (entry.inFlight = true) });
        } catch (error) {
          if (entry.cancel.signal.aborted && !entry.inFlight) return;
          throw error;
        }
        // Sent: now, and only now, it is in the outbox (rv-29), also when this publisher was stopped meanwhile. A dialog
        // of a stopped run waits for nothing (its question, though, is still the next publisher's to settle).
        if (this.stopped && kind !== "question" && !entry.resolution) entry.resolution = "✗ no longer waiting";
        this.write(key, { kind, ref, messageId: sent.message_id, text, open: !entry.resolution, ...(entry.resolution ? { resolution: entry.resolution, edited: false } : {}), at: Date.now(), thread: this.o.thread(), chat: this.o.chatId, ...(options?.length ? { options } : {}) });
        // Decided in the TUI while it was on its way: say so at once.
        if (entry.resolution && !this.stopped) this.pushEdit(key);
      } finally {
        // Failed or not, it is no longer on its way: a failed question goes again at the next reconcile.
        this.pending.delete(key);
      }
    } });
  }

  private resolveKey(key: string, whole: string): void {
    const resolution = cut(whole, RESOLUTION_MAX);
    const pending = this.pending.get(key);
    if (pending) {
      if (pending.inFlight) pending.resolution = resolution;
      else {
        this.pending.delete(key);
        this.queue = this.queue.filter((item) => item.key !== key);
        // rv-72: one waiting for its chat slot now never goes.
        pending.cancel.abort();
      }
      return;
    }
    const entry = this.outbox()[key];
    if (!entry?.open) return;
    this.write(key, { ...entry, open: false, resolution, edited: false });
    this.pushEdit(key);
  }

  /** The message as sent plus its resolution, without reply_markup: Telegram removes the keyboard. */
  private pushEdit(key: string): void {
    // Never dropped: an edit is as important as the message it settles. Read when it runs (the latest resolution), so
    // one queued (or running) edit per message is enough. Delivered, it is marked `edited`; otherwise it is owed still.
    if (this.editing.has(key) || this.queue.some((item) => item.edit === key)) return;
    this.push({ ring: true, edit: key, run: async () => {
      const entry = this.outbox()[key];
      // Never into another chat or a replaced topic (rv-35): the same message id there is some other message.
      if (!entry || entry.edited !== false || !this.current(entry)) return;
      this.editing.add(key);
      try {
        await this.call("editMessageText", { chat_id: this.o.chatId, message_id: entry.messageId, text: `${entry.text}\n\n${escapeHtml(entry.resolution ?? "")}`, parse_mode: "HTML" }).catch((error) => {
          if (!/not modified/i.test((error as Error).message)) throw error;
        });
        // Only if nothing newer came meanwhile (an amended answer): that one is owed still.
        const now = this.outbox()[key];
        if (now && now.resolution === entry.resolution) this.write(key, { ...now, edited: true });
      } finally {
        this.editing.delete(key);
      }
      // An amendment that came while this edit ran found it running and queued nothing: its edit goes now.
      const after = this.outbox()[key];
      if (after?.edited === false && after.resolution !== entry.resolution) this.pushEdit(key);
    } });
  }

  private async sendReply(markdown: string, asked: boolean): Promise<void> {
    const html = markdownToHtml(markdown);
    if ([...html].length > TEXT_MAX) return this.sendDocument(markdown, asked);
    // MA-3: the reply opens the Lead tab.
    const markup = this.app({ lead: true }).length ? { reply_markup: { inline_keyboard: this.app({ lead: true }) } } : {};
    const silent = this.modeOf("lead-reply", asked) !== "ring";
    try {
      await this.send({ text: html, parse_mode: "HTML", disable_notification: silent, ...markup });
    } catch (error) {
      if (!/can't parse entities/i.test((error as Error).message)) throw error;
      if ([...markdown].length > TEXT_MAX) return this.sendDocument(markdown, asked);
      await this.send({ text: markdown, disable_notification: silent, ...markup });
    }
  }

  private async sendDocument(markdown: string, asked: boolean): Promise<void> {
    await this.call(
      "sendDocument",
      { chat_id: this.o.chatId, message_thread_id: this.o.thread(), caption: cut(firstLine(markdown), CAPTION_MAX), disable_notification: this.modeOf("lead-reply", asked) !== "ring", ...(this.app({ lead: true }).length ? { reply_markup: { inline_keyboard: this.app({ lead: true }) } } : {}) },
      { file: { field: "document", name: "reply.md", content: markdown }, timeoutMs: 60_000 },
    );
  }

  /** Every call of this publisher: its chat-slot wait ends when it stops (TG-9), and stays inside a quit's flush (rv-72). */
  private call<T>(method: string, params: object, options: CallOptions = {}): Promise<T> {
    const signal = options.pace?.signal ? AbortSignal.any([options.pace.signal, this.halt.signal]) : this.halt.signal;
    const maxWaitMs = this.slotBy === undefined ? options.pace?.maxWaitMs : Math.max(0, this.slotBy - Date.now());
    return this.o.client.call<T>(method, params, { ...options, pace: { ...options.pace, signal, ...(maxWaitMs === undefined ? {} : { maxWaitMs }) } });
  }

  private send(params: Record<string, unknown>, signal?: AbortSignal, pace?: CallOptions["pace"]): Promise<{ message_id: number }> {
    return this.call<{ message_id: number }>("sendMessage", { chat_id: this.o.chatId, message_thread_id: this.o.thread(), ...params }, { ...(signal ? { signal } : {}), ...(pace ? { pace } : {}) });
  }

  private push(item: Item): void {
    if (this.stopped) return item.drop?.();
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

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** Counts dropped items (an edit or a held one never is). */
  private static counts = (item: Item) => item.edit === undefined && !item.held;

  /** rv-68: the unsaid drop count of this chat (another chat's, after a re-pair, is not this one's); TG-10 `rings`: of them, the alerting ones. */
  private dropped(): { count: number; rings: number } {
    const of = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0);
    try {
      const saved = readJson<{ count?: unknown; rings?: unknown; chat?: unknown }>(this.droppedFile);
      return saved?.chat === this.o.chatId ? { count: of(saved.count), rings: Math.min(of(saved.rings), of(saved.count)) } : { count: 0, rings: 0 };
    } catch {
      return { count: 0, rings: 0 };
    }
  }

  /** rv-73: dropped now: all of them in the count, in `rings` those that would ring now. */
  private countDropped(items: Item[]): void {
    if (items.length) this.addDropped(items.length, items.filter((item) => item.alerts?.() === true).length);
  }

  private addDropped(delta: number, rings: number): void {
    try {
      const now = this.dropped();
      writePrivate(this.droppedFile, `${JSON.stringify({ count: Math.max(0, now.count + delta), rings: Math.max(0, now.rings + rings), chat: this.o.chatId })}\n`);
    } catch (error) {
      this.o.onError("outbox", error);
    }
  }

  /**
   * TG-8: a long flood wait drops what nothing sends again at once, without a call, so nothing piles up to burst out
   * after it; the count is kept (rv-68: on disk). Edits, open questions, budget warnings and the summary are held and
   * go after it: the pump starts again at the gate's end by itself.
   */
  private holdForFlood(until: number): void {
    const dropped = this.queue.filter(Publisher.counts);
    this.queue = this.queue.filter((item) => !Publisher.counts(item));
    for (const item of dropped) {
      item.drop?.();
      if (item.key) this.pending.delete(item.key);
    }
    this.countDropped(dropped);
    this.o.onFlood?.();
    this.recoverAt(until);
  }

  /** rv-68: one restart at the gate's end (a later gate moves it): owed edits from disk, the summary, then the queue. */
  private recoverAt(until: number, summary = true): void {
    clearTimeout(this.recovery);
    this.recovery = setTimeout(() => {
      this.recovery = undefined;
      if (this.stopped) return;
      this.resumeEdits();
      if (summary) this.queueSummary();
      void this.pump();
    }, Math.max(10, until - Date.now() + 10));
    this.recovery.unref?.();
  }

  /**
   * TG-8: one silent line, before the next message, says how many were dropped. rv-68 (invariant 3): the count is
   * taken off only once Telegram took the line; a failed one leaves it for the next try (the next message, a reload).
   * TG-10: only when one of them would have rung when it was dropped (rv-73); else the count is logged and cleared, never said.
   */
  private queueSummary(): void {
    if (this.summaryQueued || this.stopped) return;
    const { count, rings } = this.dropped();
    if (!count) return;
    if (!rings) {
      this.addDropped(-count, 0);
      return logLine(this.o.dir, `topic: ${count} quiet message(s) were dropped (rate limits or a stop); logged, not said`);
    }
    this.summaryQueued = true;
    this.queue.unshift({ ring: true, held: true, summary: true, run: async () => {
      try {
        const { count, rings } = this.dropped();
        if (!rings) return;
        await this.send({ text: `⏸ ${count} message(s) not sent here (Telegram's rate limits, or flock stopped before they went): the TUI and the Mini App have them`, disable_notification: true });
        this.addDropped(-count, -rings);
        logLine(this.o.dir, `topic flood control: said ${count} message(s) dropped while paused`);
      } finally {
        this.summaryQueued = false;
      }
    } });
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.stopped) {
        // TG-8 / rv-68: the gate is read fresh and classified before each wait: a short one is waited out (and read
        // again after), a long one holds the queue; another process may set or extend it at any time.
        const flood = readFlood(this.o.dir);
        if (flood && flood.until - Date.now() > MAX_RETRY_AFTER_S * 1000) {
          this.holdForFlood(flood.until);
          break;
        }
        const wait = Math.max(this.lastSentAt + this.gapMs, flood?.until ?? 0) - Date.now();
        if (wait > 0) {
          await this.sleep(wait);
          continue;
        }
        const item = this.queue.shift();
        if (!item) break;
        // The summary of what was dropped goes first; one try per message, so a refused one never blocks the queue.
        if (!item.summary && !item.summed && !this.summaryQueued && this.dropped().count) {
          item.summed = true;
          this.queue.unshift(item);
          this.queueSummary();
          continue;
        }
        try {
          await item.run();
          this.o.onOk();
        } catch (error) {
          // rv-68: refused or failed for flood control: counted (unless held: it went back in the queue, or comes again).
          // TG-9: so is one the chat's pacing didn't send (no slot within its bound, or a stop aborted its wait).
          if (isPaced(error) && Publisher.counts(item)) this.countDropped([item]);
          if (isFlood(error)) {
            if (Publisher.counts(item)) this.countDropped([item]);
            const gate = readFlood(this.o.dir);
            if (gate) this.recoverAt(gate.until);
          }
          this.o.onError("send", error);
        }
        this.lastSentAt = Date.now();
      }
    } finally {
      this.pumping = false;
      this.wake = undefined;
    }
  }
}
