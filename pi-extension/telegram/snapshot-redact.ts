import type { Snapshot } from "../../miniapp/shared/snapshot.ts";

/**
 * TG-7 rv-40: what never leaves Pi in a Mini App snapshot. `redactText` cuts credentials and local paths out of one
 * text; `redactSnapshot` runs it over every string of a snapshot at serialization (the pusher), on top of the builder's
 * own pass, so a field the builder missed can't leak. Defence in depth: a false positive costs a word on the phone, a
 * miss costs a credential.
 *
 * - Assignments: `NAME=value`, `NAME: value`, `"name": "value"`, `--name value`, where NAME holds KEY, TOKEN, SECRET,
 *   PASSWORD, PASSWD, PWD, AUTH, CREDENTIAL, PRIVATE, SESSION, COOKIE or BEARER (any case): the value goes.
 * - Known shapes anywhere: `sk-…`, Stripe keys, `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`, `github_pat_`, `xox?-`, AWS key ids,
 *   JWTs, PEM private keys, Telegram bot tokens, `Bearer …`, URL credentials, 64+ hex, and long mixed-case base64-ish runs.
 * - Paths: `file://` URIs, Windows `C:\…`, and absolute or `~/` paths of two segments or more keep only their last
 *   segment (`…/name`); URLs, `/fl`-style commands and `1/2` stay.
 */

export const REDACTED = "‹redacted›";

/**
 * rv-56: text a terminal would interpret, made plain, its payloads gone with their sequences (Node's
 * stripVTControlCharacters leaves an OSC's text, a title or an OSC 52 clipboard payload): OSC (`ESC ]`, C1 `\x9d`) to
 * BEL or ST; DCS, SOS, PM and APC (`ESC P X ^ _`, C1 `\x90 \x98 \x9e \x9f`) to ST (one unterminated runs to the
 * line's end); CSI (`ESC [`, C1 `\x9b`); the other escapes; then every C0 and C1 control but tab and newline. Linear.
 */
const STRING_SEQUENCE = /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?/g;
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?/g;
const ESCAPE = /\x1b[ -/]*[0-~]?/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
export const stripTerminal = (text: string) => text.replace(STRING_SEQUENCE, "").replace(CSI, "").replace(ESCAPE, "").replace(CONTROLS, "");
const NAMES = "KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|AUTH|CREDENTIAL|PRIVATE|SESSION|COOKIE|BEARER";
const NAME = String.raw`[A-Za-z0-9_.-]*(?:${NAMES})[A-Za-z0-9_.-]*`;
/** rv-56: an identifier run, and a secret word within one (searched lazily, inside the run only). */
const RUN = "[A-Za-z0-9_.-]+";
const NAME_IN_RUN = String.raw`[A-Za-z0-9_.-]*?(?:${NAMES})`;
/**
 * A value: quoted (to its closing quote, escapes such as `\"`, `\'` and `\\` included, or to the end when cut), else
 * up to a separator; an auth scheme goes with it.
 */
const VALUE = String.raw`(?:(?:Bearer|Basic|Digest|Token)\s+)?(?:"(?:[^"\\]|\\[\s\S]?)*"?|'(?:[^'\\]|\\[\s\S]?)*'?|[^\s,;&)}\]]+)`;

/**
 * rv-44: code that only says where a secret comes from (`getToken()`, `process.env.API_TOKEN`, `config.token`) is no
 * secret: a call (the match stops at its `(`) or a dotted identifier path, with no random-looking part, stays.
 */
const codeRef = (value: string) =>
  /^[A-Za-z_$][\w$]*(?:(?:\.[A-Za-z_$][\w$]*)+\(?|\()$/.test(value) && !value.split(/[.(]/).some((part) => part.length >= 16 && looksRandom(part));
const quoted = (value: string) => (codeRef(value) ? value : /^["']/.test(value) ? `${value[0]}${REDACTED}${value[0]}` : REDACTED);
const lastSegment = (path: string, separator: RegExp) => `…/${path.split(separator).filter(Boolean).at(-1) ?? ""}`;
/** Long enough, and upper, lower and digits all in it: a key, not a word or a branch name. */
const looksRandom = (run: string) => /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);

const RULES: Array<[RegExp, string | ((match: string, ...groups: string[]) => string)]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, `${REDACTED} private key`],
  // scheme://user:pass@host
  // rv-56: one try per scheme-like run (none just before it), not one per word boundary: linear.
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  // rv-56: linear: one try per identifier run (it starts after none), the run taken whole (a lookahead and its
  // backreference: no backtracking into it), a secret word somewhere in it; was quadratic on a long run of letters.
  [new RegExp(String.raw`(?<![A-Za-z0-9_.-])(["']?)(?=${NAME_IN_RUN})(?=(${RUN}))\2\1(\s*[:=]\s*)(${VALUE})`, "gi"), (_match, quote, name, sep, value) => `${quote}${name}${quote}${sep}${quoted(value)}`],
  [new RegExp(String.raw`(?<![\w-])(--?${NAME})\s+(?!-)(${VALUE})`, "gi"), (_match, flag, value) => `${flag} ${quoted(value)}`],
  [/\bBearer\s+[^\s,;]+/gi, `Bearer ${REDACTED}`],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\b[rsp]k_(?:live|test)_[A-Za-z0-9]{6,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{8,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{8,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*){0,2}/g, REDACTED],
  [/\bbot\d+(?::|%3A)[\w-]+/gi, `bot${REDACTED}`],
  [/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\b[0-9a-f]{64,}\b/gi, REDACTED],
  [/[A-Za-z0-9+/_=]{32,}/g, (run) => (looksRandom(run) ? REDACTED : run)],
  [/\bfile:\/\/[^\s"'<>]*/gi, (uri) => lastSegment(uri.replace(/^file:\/\//i, ""), /[\\/]/)],
  [/(?<![\w.])[A-Za-z]:\\[^\s"'<>|]*/g, (path) => lastSegment(path.slice(2), /\\/)],
  // Not after a word, a dot or a slash: a URL's path and `a/b` stay; `error:/Users/…` and `cwd=/…` don't.
  [/(?<![\w.~/-])(?:~|\/[^\s/'"`<>()[\]{}]+)(?:\/[^\s/'"`<>()[\]{}]*)+/g, (path) => lastSegment(path, /\//)],
];

/** `text` without credentials or local paths. */
export function redactText(text: string): string {
  let out = text;
  for (const [rule, replacement] of RULES) out = out.replace(rule, replacement as string);
  return out;
}

/**
 * rv-45: `text` without the known secrets (by value, as the door cuts them) and credentials, then cut at `max`
 * characters: a cut never leaves part of either behind.
 */
export function redactThenCut(text: string, secrets: readonly (string | undefined)[] = [], max = Infinity): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 8) out = out.split(secret).join(REDACTED);
  out = redactText(out);
  return out.length <= max ? out : `${out.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** rv-45: a body's size as the relay gets it: serialized, through the door with the same secrets (UTF-8 bytes). */
export const relayBytes = (value: unknown, secrets: readonly (string | undefined)[] = []) => Buffer.byteLength(redactForRelay(JSON.stringify(value), secrets));

/** Keys whose strings are Pi's own ids, sent as they are: the relay keys on `sessionId`, the app sends `ref` back. */
const KEEP_KEYS = new Set(["sessionId", "ref"]);

/**
 * rv-43: the one door to the relay. Every string in a JSON body Pi sends (a snapshot, an action's result, any field
 * to come) is redacted like a snapshot's, the known secrets cut out by value first; only `sessionId` and `ref` keep
 * their value. A body that isn't JSON is redacted as one text.
 */
export function redactForRelay(body: string, secrets: readonly (string | undefined)[] = []): string {
  let text = body;
  for (const secret of secrets) if (secret && secret.length >= 8) text = text.split(secret).join(REDACTED);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return redactText(text);
  }
  const walk = (item: unknown, key?: string): unknown => {
    if (typeof item === "string") return key && KEEP_KEYS.has(key) ? item : redactText(item);
    if (Array.isArray(item)) return item.map((entry) => walk(entry));
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([name, entry]) => [name, walk(entry, name)]));
    return item;
  };
  return JSON.stringify(walk(value));
}

/**
 * Every string in `snapshot` redacted; only `sessionId` (the relay keys on it) and M2's action `ref`s (an outbox ref the
 * app sends back: `<child>/<q-N>`, `lead/<toolCallId>`, `launch-<n>`, `review-<n>`) stay as they are: Pi made them.
 */
export function redactSnapshot(snapshot: Snapshot): Snapshot {
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return key === "ref" ? value : redactText(value);
    if (Array.isArray(value)) return value.map((item) => walk(item));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item, name)]));
    return value;
  };
  return { ...(walk(snapshot) as Snapshot), sessionId: snapshot.sessionId };
}
