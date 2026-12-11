import { createBotClient, redact } from "./client.ts";
import { clearPairing, newPairCode, PAIR_CODE_TTL_MS, readPairing, TELEGRAM_DIR, waitForPair, type Pairing } from "./pairing.ts";
import { getToken, type Token } from "./token.ts";

/**
 * TG-1: `/fl telegram status|pair|revoke`, the one door between flock and the bot (docs/telegram.md). Nothing here runs
 * until one of them is typed.
 */

export const TELEGRAM_SUBCOMMANDS = [
  { name: "status", description: "Base URL, token source, bot and pairing" },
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
};

/** The running pair long poll: one at a time, a new pair or a revoke stops it. */
let active: { abort: AbortController; done: Promise<void> } | undefined;
/** Settles when the running pair poll ends (at once when none runs). */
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

export async function runTelegram(args: string, ui: TelegramUi, deps: TelegramDeps): Promise<void> {
  const sub = args.trim() || "status";
  if (sub === "status") return status(ui, deps);
  if (sub === "pair") return pair(ui, deps);
  if (sub === "revoke") return revoke(ui, deps);
  ui.notify(`Unknown: /fl telegram ${sub}. Use /fl telegram status|pair|revoke.`, "warning");
}

async function status(ui: TelegramUi, { baseUrl, dir = TELEGRAM_DIR, token = getToken }: TelegramDeps): Promise<void> {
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
    ...(found.help ? ["", found.help] : []),
  ].join("\n"), found.source === "none" || bot.startsWith("✗") ? "warning" : "info");
}

/**
 * One attempt at a time: it is tracked before any setup, a new one first stops the old one and waits for it to end, so
 * two getUpdates never overlap; a stopped attempt shows nothing more. Returns once the code is shown (or it gave up).
 */
async function pair(ui: TelegramUi, { baseUrl, dir = TELEGRAM_DIR, token = getToken }: TelegramDeps): Promise<void> {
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
    const code = newPairCode();
    ui.notify(`Telegram pairing: send /pair ${code.code} to @${username} in a private chat within ${PAIR_CODE_TTL_MS / 60_000} min. The code works once.`, "info");
    shown();
    const result = await waitForPair(client, code, { dir, signal });
    if (signal.aborted) return;
    if (result.status === "paired") {
      ui.notify(`Paired with Telegram ${who(result.pairing)}: only this user, in this private chat, reaches flock.`, "info");
      if (result.replyError) ui.notify(`Telegram: paired, but the reply in the chat failed: ${redact(result.replyError, secret)}`, "warning");
    } else if (result.status === "expired") ui.notify("Telegram pairing code expired. /fl telegram pair for a new one.", "warning");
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

function revoke(ui: TelegramUi, { dir = TELEGRAM_DIR }: TelegramDeps): void {
  stopPairing();
  const pairing = readPairing(dir);
  clearPairing(dir);
  ui.notify(pairing ? `Telegram pairing revoked: ${who(pairing)} no longer reaches flock.` : "Telegram: not paired, nothing to revoke.", "info");
}
