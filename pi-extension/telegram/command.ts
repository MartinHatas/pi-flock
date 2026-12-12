import { createBotClient, redact } from "./client.ts";
import { clearPairing, clearPendingPair, newPairCode, PAIR_CODE_TTL_MS, readPairing, readPendingPair, TELEGRAM_DIR, writePendingPair, type Pairing } from "./pairing.ts";
import { lockIsStale, pollWanted, POLLER_TIMING, readLock, startPoller, stopPoller, type PollerTiming } from "./poller.ts";
import { getToken, type Token } from "./token.ts";

/**
 * TG-1: `/fl telegram status|pair|revoke`, the one door between flock and the bot (docs/telegram.md). TG-2: a lead
 * session's shared poller starts here (`startTelegram`) when it is paired or a pair is pending, and nothing runs otherwise.
 */

export const TELEGRAM_SUBCOMMANDS = [
  { name: "status", description: "Base URL, token source, bot, pairing and poller" },
  { name: "pair", description: "Show a one-time code to send to the bot as /pair <code>" },
  { name: "revoke", description: "Forget the paired Telegram user" },
] as const;

export type TelegramUi = { notify(message: string, type?: "info" | "warning" | "error"): void };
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

export async function runTelegram(args: string, ui: TelegramUi, deps: TelegramDeps): Promise<void> {
  const sub = args.trim() || "status";
  if (sub === "status") return status(ui, deps);
  if (sub === "pair") return pair(ui, deps);
  if (sub === "revoke") return revoke(ui, deps);
  ui.notify(`Unknown: /fl telegram ${sub}. Use /fl telegram status|pair|revoke.`, "warning");
}

/** Session start (lead only): this session's poller, when paired or a pair is pending. Reads no token otherwise. */
export async function startTelegram(deps: TelegramDeps, ui: TelegramUi): Promise<void> {
  const dir = deps.dir ?? TELEGRAM_DIR;
  if (process.env.PI_SUBAGENT_SESSION || !pollWanted(dir)) return;
  const found = await (deps.token ?? getToken)();
  if (found.source === "none") return;
  startPoller({ client: createBotClient({ baseUrl: deps.baseUrl, token: found.token }), sessionId: sessionOf(deps), dir, notify: (text, type) => ui.notify(text, type), timing: deps.timing });
}

/** Session shutdown: the pair attempt (its pending pair goes) and the poller (its lock goes). */
export async function stopTelegram(): Promise<void> {
  stopPairing();
  // stopPoller lets go of this process's poller at once, so a session starting next (a reload) gets a new one.
  await Promise.all([pairingDone(), stopPoller()]);
}

function pollerLine({ dir = TELEGRAM_DIR, timing, ...deps }: TelegramDeps): string {
  const lock = readLock(dir);
  if (!lock || lockIsStale(lock, timing?.staleMs ?? POLLER_TIMING.staleMs)) return "none";
  const owner = lock.pid === process.pid && lock.sessionId === sessionOf(deps) ? "this session" : `session ${lock.sessionId} (pid ${lock.pid})`;
  return `${owner}${lock.lastPollAt ? ` · last poll ${Math.round((Date.now() - lock.lastPollAt) / 1000)} s ago` : ""}`;
}

async function status(ui: TelegramUi, deps: TelegramDeps): Promise<void> {
  const { baseUrl, dir = TELEGRAM_DIR, token = getToken } = deps;
  const found = await token();
  let bot = "– (no token)";
  if (found.source !== "none") {
    try {
      bot = `@${(await createBotClient({ baseUrl, token: found.token }).call<{ username: string }>("getMe")).username}`;
    } catch (error) {
      bot = `✗ ${redact((error as Error).message, found.token)}`;
    }
  }
  const pairing = readPairing(dir);
  ui.notify([
    "Telegram",
    `  base URL  ${host(baseUrl)}`,
    `  token     ${found.source}`,
    `  bot       ${bot}`,
    `  paired    ${pairing ? `yes · ${who(pairing)}` : "no · /fl telegram pair"}`,
    `  poller    ${pollerLine(deps)}`,
    ...(found.help ? ["", found.help] : []),
  ].join("\n"), found.source === "none" || bot.startsWith("✗") ? "warning" : "info");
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
    const client = createBotClient({ baseUrl, token: found.token });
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
        if (pairing && Date.parse(pairing.pairedAt) >= started) ui.notify(`Paired with Telegram ${who(pairing)}: only this user, in this private chat, reaches flock.`, "info");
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
  // Pending first: a poller that just wrote a pairing for it sees the pending pair gone and undoes it.
  clearPendingPair(dir);
  const pairing = readPairing(dir);
  clearPairing(dir);
  await stopPoller();
  ui.notify(pairing ? `Telegram pairing revoked: ${who(pairing)} no longer reaches flock.` : "Telegram: not paired, nothing to revoke.", "info");
}
