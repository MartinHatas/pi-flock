import { inQuiet, NOTIFY_KINDS } from "../../miniapp/shared/notify.ts";
import { BOT_SETTINGS, checkSetup, setupJson, setupTable, type SetupOffer } from "./setup.ts";
import { createBotClient, redact } from "./client.ts";
import { clearPairing, clearPendingPair, newPairCode, PAIR_CODE_TTL_MS, PairingBinding, readPairing, readPendingPair, TELEGRAM_DIR, writePendingPair, type Pairing } from "./pairing.ts";
import { lockIsFree, PACKAGE_VERSION, POLLER_PROTO, pollWanted, POLLER_TIMING, protoOf, readLock, startPoller, stopPoller, type PollerTiming } from "./poller.ts";
import { getToken, tokenKnown, type Token } from "./token.ts";
import { telegramChanged, telegramFailing } from "./health.ts";
import type { TelegramSwitch } from "../subagents/palette.ts";
import { TopicSession, type TopicHost } from "./topic.ts";
import type { RemoteActions } from "./consumer.ts";
import type { AskKind, EventExtras, LeadQuestion, OpenQuestion } from "./publisher.ts";
import { logLine } from "./files.ts";
import { floodText, readFlood } from "./flood.ts";
import { MiniAppPusher, newRelaySecret, relaySecret, urlHost, type ExecInput } from "./miniapp.ts";
import { runAction, type ActionHost } from "./miniapp-actions.ts";
import { readLine } from "./remote-audit.ts";

/**
 * TG-1: `/fl telegram status|pair|revoke`, the one door between flock and the bot (docs/telegram.md). TG-2: a lead
 * session's shared poller starts here (`startTelegram`) when it is paired or a pair is pending, and nothing runs otherwise.
 * TG-3: `on|off` publish this session to its own topic (topic.ts); a saved, enabled topic re-attaches at session start.
 */

export const TELEGRAM_SUBCOMMANDS = [
  { name: "status", description: "Base URL, token source, bot, pairing and poller" },
  { name: "pair", description: "Show a one-time code to send to the bot as /pair <code>" },
  { name: "revoke", description: "Forget the paired Telegram user" },
  { name: "on", description: "Publish this session to its own topic, with a pinned status card" },
  { name: "off", description: "Stop publishing; the topic stays" },
  { name: "setup", description: "Check every step of the Telegram and Mini App setup, with the fix for each (--json for machines)" },
  { name: "notify", description: "What rings: ring, silent, asked or off per kind, and quiet hours (changed in the Mini App)" },
  { name: "relay-secret", description: "Make the Mini App relay's secret (Keychain) and show its hash for the relay" },
] as const;

/** MA-18 `confirm`: the TUI's own (setup offers its few writes behind one). */
export type TelegramUi = { notify(message: string, type?: "info" | "warning" | "error"): void; confirm?(title: string, message: string): Promise<boolean> };
export type TelegramDeps = {
  /** config.json `flock.telegram.baseUrl`, trailing slash stripped. */
  baseUrl: string;
  /** Where pairing.json lives; `~/.pi/flock/telegram` by default. */
  dir?: string;
  token?: () => Promise<Token>;
  /** This lead session (the poller lock names it). */
  sessionId?: string;
  timing?: Partial<PollerTiming>;
  /** How often a pair attempt looks for its result. */
  watchMs?: number;
  codeTtlMs?: number;
  /** TG-3: this lead session's side of its topic; undefined in a child pane. */
  topic?: TopicHost;
  /** How often the pinned card may be edited. */
  cardEveryMs?: number;
  /** TG-4: the send queue's spacing and bound (tests). */
  publish?: { gapMs?: number; max?: number };
  /** TG-5: what the topic's input does (index.ts, lead only). */
  remote?: RemoteActions;
  /** TG-5: how often the inbox is read while publishing (tests). */
  inboxEveryMs?: number;
  /**
   * TG-7: config.json `flock.telegram.miniApp.url` (no trailing slash) and, for tests, the relay secret, fetch and
   * timing; `relaySecretExec` stands in for the Keychain write of `relay-secret`.
   */
  miniApp?: { url: string; secret?: () => Promise<string | undefined>; fetch?: typeof globalThis.fetch; everyMs?: number; keepaliveMs?: number; actionsWaitSec?: number };
  relaySecretExec?: ExecInput;
  /** MA-18: where config.json is read, and whether it exists (setup names a missing one). */
  configPath?: string;
  configFound?: boolean;
};

/** This lead session's topic, once on or saved. */
let topicSession: TopicSession | undefined;
/** The topicFor() making it, while it reads the token. */
let topicStarting: Promise<TopicSession | string> | undefined;

/** TG-4: this session's publisher while it publishes; never in a child pane. */
const out = () => (process.env.PI_SUBAGENT_SESSION ? undefined : topicSession?.out);
/** rv-29: its publisher publishing or off (not after a reload): settling a message is an edit, not news. */
const edits = () => (process.env.PI_SUBAGENT_SESSION ? undefined : topicSession?.edits);
/**
 * TG-4: flock → its Telegram topic. Every call is a no-op unless this lead session publishes (`/fl telegram on`); none
 * throws. `questions` reconciles the child questions to you (new ones ring, settled ones are edited); `ask`/`done`
 * a launch approval or a review-gate decision and its outcome in the TUI; `reply` the lead's text at the end of a turn;
 * `event` a silent one-liner.
 */
export const telegramOut = {
  // While off, settled questions are still edited; nothing new rings.
  questions: (open: OpenQuestion[], settled: (ref: string) => string) => edits()?.questions(open, settled, !!out()),
  ask: (kind: AskKind, ref: string, text: string, about?: { child?: string; reportAt?: number; commit?: string }) => out()?.ask(kind, ref, text, about),
  /** rv-29: the lead's own question (ask_user_question). */
  lead: (ref: string, question: LeadQuestion) => out()?.lead(ref, question),
  done: (ref: string, resolution: string) => edits()?.done(ref, resolution),
  /** TG-10 `asked`: the turn's input came from Telegram or the Mini App. */
  reply: (markdown: string, asked = false) => out()?.reply(markdown, asked),
  event: (text: string, child?: string, extras?: EventExtras) => out()?.event(text, child, extras),
  /** MA-14: a budget warning (rings as the `budget` kind says; never off). */
  budget: (text: string) => out()?.budget(text),
  /** TG-6: the session's state in its topic's name (publishing only; throttled there). */
  topicState: (state: string) => (process.env.PI_SUBAGENT_SESSION ? undefined : topicSession?.setState(state)),
  /** TG-7: the flock may have changed: the Mini App's snapshot goes to the relay (publishing and configured only; throttled there). */
  snapshot: () => (process.env.PI_SUBAGENT_SESSION ? undefined : topicSession?.miniApp?.changed()),
};

/** The running pair attempt: one at a time, a new pair or a revoke stops it. */
let active: { abort: AbortController; done: Promise<void> } | undefined;
/** Settles when the running pair attempt ends (at once when none runs). */
export const pairingDone = () => active?.done ?? Promise.resolve();
export const stopPairing = () => active?.abort.abort();

const who = (pairing: Pairing) => `user ${pairing.userId}${pairing.username ? ` (@${pairing.username})` : ""}`;
const host = (baseUrl: string) => {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
};
const sessionOf = (deps: TelegramDeps) => deps.sessionId ?? `pid-${process.pid}`;
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => {
    clearTimeout(timer);
    resolve();
  }, { once: true });
});

/**
 * TG-3b: the `telegram` switch: `on` while this session publishes (`error` when the last Telegram call failed), `off`
 * when paired or a token is known but it doesn't, undefined (not shown) without Telegram and in child panes.
 */
export function telegramIndicator(dir = TELEGRAM_DIR): TelegramSwitch | undefined {
  if (process.env.PI_SUBAGENT_SESSION) return undefined;
  // rv-68: the shared flood gate too, whichever lead or process opened it.
  if (topicSession?.publishing) return telegramFailing() || readFlood(dir) ? "error" : "on";
  return readPairing(dir) || tokenKnown() ? "off" : undefined;
}

export async function runTelegram(args: string, ui: TelegramUi, deps: TelegramDeps): Promise<void> {
  // TG-3b: `status.` is `status`.
  const sub = args.trim().replace(/[.,!]+$/, "").trim() || "status";
  if (sub === "status") return status(ui, deps);
  if (sub === "pair") return pair(ui, deps);
  if (sub === "revoke") return revoke(ui, deps);
  if (sub === "on") return topicOn(ui, deps);
  if (sub === "off") return topicOff(ui);
  if (sub === "relay-secret") return relaySecretCommand(ui, deps);
  if (sub === "notify") return notifyStatus(ui, deps);
  if (sub === "setup" || sub.startsWith("setup ")) return setup(ui, deps, /--json\b/.test(sub));
  ui.notify(`Unknown: /fl telegram ${sub}. Use /fl telegram status|pair|revoke|on|off|notify|relay-secret.`, "warning");
}

/**
 * MA-18: `/fl telegram setup`: every step checked (setup.ts), the table, then the writes it offers (setMySettings, pair,
 * relay-secret, on), each only after the TUI's confirm. `--json`: the result only, nothing offered.
 */
async function setup(ui: TelegramUi, deps: TelegramDeps, json: boolean): Promise<void> {
  const dir = deps.dir ?? TELEGRAM_DIR;
  const token = deps.token ?? getToken;
  const steps = await checkSetup({
    baseUrl: deps.baseUrl, dir, sessionId: sessionOf(deps), ...(deps.configPath ? { configPath: deps.configPath } : {}), ...(deps.configFound !== undefined ? { configFound: deps.configFound } : {}),
    token, ...(deps.miniApp ? { miniAppUrl: deps.miniApp.url } : {}), relaySecret: deps.miniApp?.secret ?? (() => relaySecret()),
    ...(deps.topic ? { publishing: () => telegramIndicator(dir) } : {}), lead: !!deps.topic, ...(deps.miniApp?.fetch ? { fetch: deps.miniApp.fetch } : {}),
  });
  if (json) return ui.notify(JSON.stringify(setupJson(steps)), "info");
  const failing = steps.some((item) => item.state === "fail");
  ui.notify(setupTable(steps), failing ? "warning" : "info");
  const offers: Record<SetupOffer, { title: string; message: string; run: () => Promise<void> }> = {
    setMySettings: {
      title: "Run setMySettings on the bot?", message: "Topics in its private chats, opened by the bot (not by users), and no groups.",
      run: async () => {
        const found = await token();
        if (found.source === "none") return;
        await createBotClient({ baseUrl: deps.baseUrl, token: found.token, dir }).call("setMySettings", BOT_SETTINGS);
        ui.notify("✓ bot settings set (topics on, no groups)", "info");
      },
    },
    pair: { title: "Start pairing now?", message: "Shows a one-time code to send to the bot as /pair <code>.", run: () => pair(ui, deps) },
    relaySecret: { title: "Make a relay secret?", message: "A new secret in the Keychain (any earlier one replaced); its hash goes on the relay.", run: () => relaySecretCommand(ui, deps) },
    on: { title: "Publish this session now?", message: "/fl telegram on: this session's topic, with its pinned card.", run: () => topicOn(ui, deps) },
  };
  let ran = false;
  for (const item of steps) {
    if (!item.offer || item.state === "ok") continue;
    const offer = offers[item.offer];
    if (!ui.confirm || !(await ui.confirm(offer.title, offer.message))) continue;
    try {
      await offer.run();
      ran = true;
    } catch (error) {
      ui.notify(`${item.title}: ${redact((error as Error).message)}`, "error");
    }
  }
  if (ran) ui.notify("Run /fl telegram setup again to check.", "info");
}

/** MA-12: what rings for this session (changed in the Mini App: Settings › Notifications). */
function notifyStatus(ui: TelegramUi, deps: TelegramDeps): void {
  const settings = deps.topic?.notify?.();
  if (!settings) return ui.notify("Notification settings are for lead sessions only.", "warning");
  const quiet = settings.quiet;
  ui.notify([
    "🔔 Telegram notifications (this session): ring, silent, asked (the lead's reply: only to what you asked from Telegram or the Mini App), or off (not sent; the Mini App still shows it)",
    ...NOTIFY_KINDS.map((kind) => `  ${kind.padEnd(15)} ${settings.kinds[kind]}`),
    quiet ? `  quiet hours ${quiet.start}–${quiet.end} ${quiet.tz}${inQuiet(quiet, Date.now()) ? " (now: a ring is silent)" : ""}` : "  quiet hours none",
    "Change them in the Mini App: Settings › Notifications.",
  ].join("\n"), "info");
}

/** This session's TopicSession in the paired chat, or why there is none. */
async function topicFor(deps: TelegramDeps, ui: TelegramUi): Promise<TopicSession | string> {
  if (!deps.topic) return "Telegram topics are for lead sessions only.";
  const dir = deps.dir ?? TELEGRAM_DIR;
  const pairing = readPairing(dir);
  if (!pairing) return "Telegram isn't paired yet: /fl telegram pair first, then /fl telegram on.";
  if (topicSession) return topicSession;
  // rv-28: a second caller in the same tick waits for the first one's session instead of making its own.
  topicStarting ??= openTopicSession(deps, ui).then((made) => (typeof made === "string" ? made : (topicSession = made))).finally(() => (topicStarting = undefined));
  return topicStarting;
}

/**
 * A lead's TopicSession bound to the current pairing (rv-33): its client checks pairing.json before every call, a
 * retry too; once the pairing is gone or another, the session stops for good and says so once. Exported so a test can
 * run two leads in one process.
 */
export async function openTopicSession(deps: TelegramDeps, ui: TelegramUi): Promise<TopicSession | string> {
  if (!deps.topic) return "Telegram topics are for lead sessions only.";
  const dir = deps.dir ?? TELEGRAM_DIR;
  const pairing = readPairing(dir);
  if (!pairing) return "Telegram isn't paired yet: /fl telegram pair first, then /fl telegram on.";
  const found = await (deps.token ?? getToken)();
  if (found.source === "none") return `No Telegram bot token. ${found.help}`;
  const binding = new PairingBinding(dir, pairing);
  const client = createBotClient({ baseUrl: deps.baseUrl, token: found.token, guard: () => binding.assert(), dir });
  const host = deps.topic;
  const app = deps.miniApp;
  /** M2: what the app's actions run against: the topic's own RemoteActions and fences (lead sessions with input only). */
  const actionHost = (secrets?: readonly string[]): ActionHost => ({
    remote: deps.remote!, pairedUserId: () => pairing.userId, live: () => session.publishing && binding.holds(),
    choices: (ref) => host.choices?.(ref), settled: (ref) => host.settled?.(ref), answered: (ref, resolution) => session.edits?.done(ref, resolution),
    // MA-6: a fetch is a read: telegram.log only (never the relay, never its content).
    read: (kind, target, result) => logLine(dir, readLine("miniapp", kind, target, result)),
    // rv-45: built with the door's own secrets, so nothing is cut before they are gone.
    ...(host.artifact ? { artifact: (spec, abort) => host.artifact!(spec, abort, secrets) } : {}),
  });
  // TG-7: the relay pusher runs while this session publishes; the bot token is cut out of what it sends and logs.
  const miniApp = app && host.snapshot ? {
    url: app.url,
    pusher: new MiniAppPusher({
      url: app.url, sessionId: host.sessionId, active: () => session.publishing, build: (secrets) => host.snapshot!(secrets), secret: app.secret, fetch: app.fetch,
      everyMs: app.everyMs, keepaliveMs: app.keepaliveMs, log: (line) => logLine(dir, redact(line, found.token)), secrets: () => [found.token],
      // M2: the app's actions, through the topic's own RemoteActions and fences (lead sessions with input only).
      ...(deps.remote ? { actions: { waitSec: app.actionsWaitSec, run: (action, signal, secrets) => runAction(action, actionHost(secrets), signal),
        // rv-50: one Pi turned down before it ran (its deadline, publishing stopped): on the record all the same.
        refused: (action, outcome) => runAction(action, actionHost(), undefined, { status: outcome.status, message: outcome.message }) } } : {}),
    }),
  } : undefined;
  const session: TopicSession = new TopicSession({ client, dir, chatId: pairing.chatId, host, notify: (text, type) => ui.notify(text, type), everyMs: deps.cardEveryMs, publish: deps.publish, binding, remote: deps.remote, inboxEveryMs: deps.inboxEveryMs, miniApp });
  sessionTokens.set(session, found);
  binding.onLost(() => {
    // Gone for good: a later `on` makes a new session under the new pairing (another chat gets another topic).
    if (topicSession === session) topicSession = undefined;
    ui.notify("Telegram pairing changed: publishing stopped", "warning");
    telegramChanged();
  });
  return session;
}

async function topicOn(ui: TelegramUi, deps: TelegramDeps): Promise<void> {
  const topic = await topicFor(deps, ui);
  if (typeof topic === "string") return ui.notify(topic, "warning");
  try {
    ui.notify(await topic.on(), "info");
    // TG-5b: a publishing lead is always a poller candidate (one started before the pairing had none), so its topic's
    // input keeps coming when the lead that polls now goes away. Idempotent: a running poller is kept.
    if (topic.publishing) await joinPoller(deps, ui, sessionTokens.get(topic));
  } catch (error) {
    ui.notify(`Telegram on failed: ${redact((error as Error).message)}`, "error");
  }
}

/** The token each topic session was opened with: its poller candidate uses the same one. */
const sessionTokens = new WeakMap<TopicSession, Token>();

/** This lead's poller candidate, when there is a reason to poll and none runs in this process yet. */
async function joinPoller(deps: TelegramDeps, ui: TelegramUi, token?: Token): Promise<void> {
  const dir = deps.dir ?? TELEGRAM_DIR;
  if (process.env.PI_SUBAGENT_SESSION || !pollWanted(dir)) return;
  const found = token ?? (await (deps.token ?? getToken)());
  if (found.source === "none") return;
  startPoller({ client: createBotClient({ baseUrl: deps.baseUrl, token: found.token, dir }), sessionId: sessionOf(deps), dir, notify: (text, type) => ui.notify(text, type), timing: deps.timing });
}

async function topicOff(ui: TelegramUi): Promise<void> {
  if (!topicSession?.topic) return ui.notify("Telegram: this session has no topic. /fl telegram on to start one.", "info");
  ui.notify(await topicSession.off(), "info");
}

/** Session start (lead only): this session's poller, when paired or a pair is pending. Reads no token otherwise. */
export async function startTelegram(deps: TelegramDeps, ui: TelegramUi): Promise<void> {
  const dir = deps.dir ?? TELEGRAM_DIR;
  if (process.env.PI_SUBAGENT_SESSION || !pollWanted(dir)) return;
  const found = await (deps.token ?? getToken)();
  if (found.source === "none") return;
  await joinPoller(deps, ui, found);
  // TG-3: a saved topic is this session's again (a quit closes it even while off); an enabled one publishes at once.
  if (!deps.topic?.saved()) return;
  const topic = await topicFor({ ...deps, token: async () => found }, ui);
  if (typeof topic !== "string" && topic.topic?.enabled) {
    // Quietly, reload or resume (TG-10: no `↩ resumed`; the topic's name and card show it).
    await topic.on().catch((error) => ui.notify(`Telegram topic not re-attached: ${redact((error as Error).message)}`, "warning"));
    // TG-3b: the switch turns green once it publishes.
    telegramChanged();
  }
}

/**
 * Session shutdown: the pair attempt (its pending pair goes) and the poller (its lock goes). TG-3: only `quit` closes
 * the topic (summary, final card, closeForumTopic); reload, new, resume and fork leave it open for the next start.
 */
export async function stopTelegram(reason?: string): Promise<void> {
  stopPairing();
  const topic = topicSession;
  topicSession = undefined;
  // stopPoller lets go of this process's poller at once, so a session starting next (a reload) gets a new one.
  const stopping = Promise.all([pairingDone(), stopPoller()]);
  if (reason === "quit") await topic?.close();
  else topic?.stop();
  await stopping;
}

function pollerLine({ dir = TELEGRAM_DIR, timing, ...deps }: TelegramDeps): string {
  const lock = readLock(dir);
  if (!lock || lockIsFree(lock, timing?.staleMs ?? POLLER_TIMING.staleMs)) return "none";
  const owner = lock.pid === process.pid && lock.sessionId === sessionOf(deps) ? "this session" : `session ${lock.sessionId} (pid ${lock.pid})`;
  // TG-2c: its code version; another than this session's routes by other rules.
  const proto = protoOf(lock);
  const version = `proto ${proto}${lock.version ? ` · v${lock.version}` : ""}`;
  const differs = proto === POLLER_PROTO ? "" : `\n            ⚠ differs from this session's (proto ${POLLER_PROTO} · v${PACKAGE_VERSION}): ${proto < POLLER_PROTO ? "it is older; /reload it" : "/reload this session"}`;
  return `${owner} · ${version}${lock.lastPollAt ? ` · last poll ${Math.round((Date.now() - lock.lastPollAt) / 1000)} s ago` : ""}${differs}`;
}

/** TG-7: `flock.hat.monster · last push 3 s ago`, or why nothing goes. */
function miniAppLine(deps: TelegramDeps): string {
  if (!deps.miniApp) return "off · set flock.telegram.miniApp.url in config.json";
  const pusher = topicSession?.miniApp;
  const host = urlHost(deps.miniApp.url);
  if (!pusher || !topicSession?.publishing) return `${host} · not pushing (this session doesn't publish: /fl telegram on)`;
  if (pusher.lastError) return `${host} · ✗ ${pusher.lastError}`;
  return `${host} · ${pusher.lastPushAt ? `last push ${Math.round((Date.now() - pusher.lastPushAt) / 1000)} s ago` : "no push yet"}`;
}

/** TG-7: `/fl telegram relay-secret`: a new secret in the Keychain; only its hash is shown. */
async function relaySecretCommand(ui: TelegramUi, deps: TelegramDeps): Promise<void> {
  try {
    ui.notify(await newRelaySecret(deps.relaySecretExec ? { exec: deps.relaySecretExec } : {}), "info");
  } catch {
    // The error could quote the command, secret included: never shown.
    ui.notify("Telegram relay-secret: the Keychain refused it (macOS `security`). Set PI_FLOCK_RELAY_SECRET yourself instead (`openssl rand -hex 32`); the relay's FLOCK_RELAY_SECRET_SHA256 is its sha256: `printf %s \"$PI_FLOCK_RELAY_SECRET\" | shasum -a 256`.", "error");
  }
}

function topicLine(host: TopicHost): string {
  const topic = topicSession?.topic ?? host.saved();
  const unrouted = topicSession?.unrouted;
  const lost = unrouted ? ` · ⚠ ${unrouted} unrouted since attach (telegram.log)` : "";
  return topic ? `${topic.title} (#${topic.threadId}) ${topic.enabled ? "on" : "off"}${lost}` : "none · /fl telegram on";
}

async function status(ui: TelegramUi, deps: TelegramDeps): Promise<void> {
  const { baseUrl, dir = TELEGRAM_DIR, token = getToken } = deps;
  const found = await token();
  let bot = "– (no token)";
  if (found.source !== "none") {
    try {
      bot = `@${(await createBotClient({ baseUrl, token: found.token, dir }).call<{ username: string }>("getMe")).username}`;
    } catch (error) {
      bot = `✗ ${redact((error as Error).message, found.token)}`;
    }
  }
  const pairing = readPairing(dir);
  const flood = readFlood(dir);
  ui.notify([
    "Telegram",
    `  base URL  ${host(baseUrl)}`,
    `  token     ${found.source}`,
    `  bot       ${bot}`,
    `  paired    ${pairing ? `yes · ${who(pairing)}` : "no · /fl telegram pair"}`,
    `  poller    ${pollerLine(deps)}`,
    // TG-8: the shared flood gate, while it holds.
    ...(flood ? [`  flood     ${floodText(flood)} · a 429 on ${flood.method}`] : []),
    ...(deps.topic ? [`  topic     ${topicLine(deps.topic)}`, `  mini app  ${miniAppLine(deps)}`] : []),
    ...(found.help ? ["", found.help] : []),
  ].join("\n"), found.source === "none" || bot.startsWith("✗") || flood ? "warning" : "info");
}

/**
 * TG-2: the shared poller reads the code. Pair writes `pair-pending.json` (the code's hash), makes sure a poller runs,
 * shows the code and watches for the result. One attempt at a time: tracked before any setup, a new one stops the old
 * one and waits for it to end. A stopped attempt deletes its pending pair and shows nothing more.
 */
async function pair(ui: TelegramUi, deps: TelegramDeps): Promise<void> {
  const { baseUrl, dir = TELEGRAM_DIR, token = getToken, watchMs = 500 } = deps;
  const previous = active;
  const abort = new AbortController();
  const { signal } = abort;
  let shown!: () => void;
  const codeShown = new Promise<void>((resolve) => (shown = resolve));
  let secret: string | undefined;
  const attempt = async () => {
    previous?.abort.abort();
    await previous?.done;
    const found = await token();
    if (signal.aborted) return;
    if (found.source === "none") return ui.notify(`No Telegram bot token. ${found.help}`, "warning");
    secret = found.token;
    const client = createBotClient({ baseUrl, token: found.token, dir });
    const { username } = await client.call<{ username: string }>("getMe", {}, { signal });
    if (signal.aborted) return;
    const code = newPairCode(Date.now(), deps.codeTtlMs ?? PAIR_CODE_TTL_MS);
    const pending = writePendingPair(dir, code);
    const started = Date.now();
    try {
      startPoller({ client, sessionId: sessionOf(deps), dir, notify: (text, type) => ui.notify(text, type), timing: deps.timing });
      ui.notify(`Telegram pairing: send /pair ${code.code} to @${username} in a private chat within ${Math.round((code.expiresAt - started) / 60_000)} min. The code works once.`, "info");
      shown();
      for (;;) {
        await sleep(watchMs, signal);
        if (signal.aborted) return;
        if (readPendingPair(dir)?.codeHash === pending.codeHash) {
          if (Date.now() < pending.expiresAt) continue;
          ui.notify("Telegram pairing code expired. /fl telegram pair for a new one.", "warning");
          return;
        }
        // Gone: the poller paired on it, or a revoke or a newer pair removed it.
        const pairing = readPairing(dir);
        if (pairing && Date.parse(pairing.pairedAt) >= started) {
          ui.notify(`Paired with Telegram ${who(pairing)}: only this user, in this private chat, reaches flock.`, "info");
          telegramChanged();
        }
        return;
      }
    } finally {
      clearPendingPair(dir, pending.codeHash);
    }
  };
  const done = attempt()
    .catch((error) => {
      if (!signal.aborted) ui.notify(`Telegram pairing stopped: ${redact((error as Error).message, secret)}`, "error");
    })
    .finally(() => {
      shown();
      if (active?.abort === abort) active = undefined;
    });
  active = { abort, done };
  await codeShown;
}

async function revoke(ui: TelegramUi, { dir = TELEGRAM_DIR }: TelegramDeps): Promise<void> {
  stopPairing();
  // The chat is no longer ours to write to: stop publishing (the saved topic stays for a new pairing).
  topicSession?.stop();
  topicSession = undefined;
  // Pending first: a poller that just wrote a pairing for it sees the pending pair gone and undoes it.
  clearPendingPair(dir);
  const pairing = readPairing(dir);
  clearPairing(dir);
  await stopPoller();
  ui.notify(pairing ? `Telegram pairing revoked: ${who(pairing)} no longer reaches flock.` : "Telegram: not paired, nothing to revoke.", "info");
}
