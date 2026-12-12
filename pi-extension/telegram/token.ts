import { execFile } from "node:child_process";

/**
 * TG-1: the bot token, from the macOS Keychain (service `pi-flock-telegram`), else `PI_FLOCK_TELEGRAM_TOKEN`; never from
 * config. Kept in memory only, and never printed: callers show `source`, not `token`.
 */

export const TOKEN_SERVICE = "pi-flock-telegram";
export const TOKEN_ENV = "PI_FLOCK_TELEGRAM_TOKEN";
export const TOKEN_HELP = [
  "Store it in the macOS Keychain (it prompts for the token):",
  `  security add-generic-password -a "$USER" -s ${TOKEN_SERVICE} -U -w`,
  `or set ${TOKEN_ENV} in the environment pi starts in.`,
].join("\n");

export type TokenSource = "keychain" | "env" | "none";
export type Token = { source: "keychain" | "env"; token: string; help?: undefined } | { source: "none"; token?: undefined; help: string };
/** Runs a program without a shell and returns its stdout. */
export type ExecFile = (file: string, args: string[]) => Promise<string>;
export type TokenDeps = { exec?: ExecFile; env?: NodeJS.ProcessEnv };

const execFileText: ExecFile = (file, args) =>
  new Promise((resolve, reject) => execFile(file, args, { timeout: 10_000, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout))));

/** Keychain first, then the env var; `none` carries how to store one. */
export async function loadToken({ exec = execFileText, env = process.env }: TokenDeps = {}): Promise<Token> {
  try {
    const token = (await exec("security", ["find-generic-password", "-s", TOKEN_SERVICE, "-w"])).trim();
    if (token) return { source: "keychain", token };
  } catch {
    // Not stored, not macOS, or the Keychain said no: the env var is next.
  }
  const token = env[TOKEN_ENV]?.trim();
  return token ? { source: "env", token } : { source: "none", help: TOKEN_HELP };
}

let cached: Token | undefined;
/** loadToken once per process; `none` is not cached, so a token stored later is found on the next command. */
export async function getToken(deps?: TokenDeps): Promise<Token> {
  if (cached) return cached;
  const token = await loadToken(deps);
  if (token.source !== "none") cached = token;
  return token;
}
export const forgetToken = () => void (cached = undefined);
/** TG-3b: a token this process already knows (found earlier, or in the environment); never runs the Keychain. */
export const tokenKnown = () => !!cached || !!process.env[TOKEN_ENV]?.trim();
