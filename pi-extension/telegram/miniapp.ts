import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ACTION_EXPIRE_MS, snapshotKey, type ActionResultStatus, type QueuedAction, type Snapshot } from "../../miniapp/shared/snapshot.ts";
import { baseUrlProblem, debugLogsRequests, redact } from "./client.ts";
import { telegramFailed, telegramOk } from "./health.ts";
import { redactForRelay } from "./snapshot-redact.ts";
import type { ExecFile } from "./token.ts";

/**
 * TG-7: the Pi side of the Mini App (docs/miniapp.md). While a lead publishes to its topic and `flock.telegram.miniApp.url`
 * is set, its Snapshot goes to the relay: `PUT /api/v1/pi/sessions/:id` with the relay secret as bearer, at most one
 * per `everyMs` (2 s) and only on change, with a trailing push for a change inside the wait, plus a keepalive of the
 * same body every `keepaliveMs` (30 s) so the relay keeps it online (90 s); `DELETE` at quit. Errors are logged
 * (redacted), set the `telegram` switch's error colour, and never throw.
 *
 * M2: with `actions`, the pusher also long-polls the relay for the app's actions (`GET …/actions?wait=25`) while it
 * runs, runs each (miniapp-actions.ts), posts its result and pushes the snapshot at once. Off, a reload, a quit or a
 * lost pairing stop it (`stop()`), aborting the poll under way.
 */

export const RELAY_SECRET_SERVICE = "pi-flock-relay";
export const RELAY_SECRET_ENV = "PI_FLOCK_RELAY_SECRET";
export const RELAY_SECRET_HELP = `No relay secret: /fl telegram relay-secret makes one (Keychain service ${RELAY_SECRET_SERVICE}), or set ${RELAY_SECRET_ENV}.`;
const PUSH_EVERY_MS = 2_000;
const KEEPALIVE_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** A quit's DELETE: one try, inside the quit's 8 s. */
const DELETE_TIMEOUT_MS = 2_000;
/** rv-49: a quit's whole budget (the lead waits 8 s at most), and what of it is kept for the DELETE. */
const QUIT_MS = 6_000;
const DELETE_RESERVE_MS = 2_000;
/** M2: the relay holds Pi's action poll this long (s); the request gives it 10 s more. */
const ACTIONS_WAIT_SEC = 25;
const ACTIONS_BACKOFF_MAX_MS = 30_000;
/** M3: an artifact's upload (up to 1 MB). */
const ARTIFACT_TIMEOUT_MS = 30_000;
/** rv-43: an action runs only while this much of its 2 min is left (the relay expires it at 2 min). */
const ACTION_RUN_MARGIN_MS = 5_000;

const execFileText: ExecFile = (file, args) =>
  new Promise((resolve, reject) => execFile(file, args, { timeout: 10_000, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout))));

/** Runs a program without a shell, `input` on its stdin (a secret never goes on the command line). */
export type ExecInput = (file: string, args: string[], input: string) => Promise<string>;
const execInput: ExecInput = (file, args, input) =>
  new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: 10_000, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin?.end(input);
  });

export type SecretDeps = { exec?: ExecFile; env?: NodeJS.ProcessEnv };
let cachedSecret: string | undefined;
/** The relay secret: Keychain first, then the env var; never from config. Cached once found. */
export async function relaySecret({ exec = execFileText, env = process.env }: SecretDeps = {}): Promise<string | undefined> {
  if (cachedSecret) return cachedSecret;
  try {
    cachedSecret = (await exec("security", ["find-generic-password", "-s", RELAY_SECRET_SERVICE, "-w"])).trim() || undefined;
  } catch {
    // Not stored, not macOS, or the Keychain said no: the env var is next.
  }
  cachedSecret ??= env[RELAY_SECRET_ENV]?.trim() || undefined;
  return cachedSecret;
}
export const forgetRelaySecret = () => void (cachedSecret = undefined);

/** The hash the relay checks the bearer against: sha256 (hex) of the secret's UTF-8. */
export const secretHash = (secret: string) => createHash("sha256").update(secret).digest("hex");

/**
 * `/fl telegram relay-secret`: 32 random bytes (hex) into the Keychain, replacing any earlier one; returns what to show,
 * which is only the hash. `security -i` reads its command from stdin, so the secret is never in a process's arguments.
 */
export async function newRelaySecret({ exec = execInput, user = process.env.USER ?? "pi-flock" }: { exec?: ExecInput; user?: string } = {}): Promise<string> {
  const secret = randomBytes(32).toString("hex");
  if (!/^[\w.@-]+$/.test(user)) user = "pi-flock";
  await exec("security", ["-i"], `add-generic-password -a ${user} -s ${RELAY_SECRET_SERVICE} -U -w ${secret}\n`);
  cachedSecret = secret;
  return [
    `Relay secret stored in the Keychain (${RELAY_SECRET_SERVICE}); any earlier one is replaced.`,
    "Set this on the relay (a hash, not the secret), then restart it:",
    `  FLOCK_RELAY_SECRET_SHA256=${secretHash(secret)}`,
  ].join("\n");
}

/** The pushed URL's host for status lines. */
export const urlHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Where the card's `📊 dashboard` button opens: the app at this session. */
export const sessionAppUrl = (url: string, sessionId: string) => `${url}/?session=${encodeURIComponent(sessionId)}`;
/** The paired chat's menu button: the app's session list. */
export const menuButton = (url: string) => ({ type: "web_app", text: "Flock", web_app: { url: `${url}/` } });
/**
 * MA-3: what a ringing message opens in the app: a needs-you item by its ref (a gate's held report too, when known: the
 * report view decides it), the Lead tab, or a report.
 */
export type AppFocus = { ref: string; child?: string; at?: number; commit?: string } | { lead: true } | { report: { child: string; at: number } };
export const OPEN_IN_APP = "📲 Open in app";
/** A button's URL stays under this; a longer focus falls back to the session alone. */
export const FOCUS_URL_MAX = 512;
/**
 * MA-3: the `📲 Open in app` button's URL (`<url>/?session=<id>&focus=…`), or none: web_app buttons need https (a
 * loopback relay for tests has none). Telegram allows web_app inline buttons in private chats with the bot, topics
 * included (the pinned card's has one), so no t.me/startapp fallback is needed.
 */
export function focusAppUrl(url: string, sessionId: string, focus: AppFocus): string | undefined {
  if (!/^https:\/\//i.test(url)) return undefined;
  const params = new URLSearchParams({ session: sessionId });
  if ("lead" in focus) params.set("focus", "lead");
  else if ("report" in focus) params.set("focus", `report:${focus.report.child}:${focus.report.at}`);
  else {
    params.set("focus", focus.ref);
    if (focus.child && focus.at) {
      params.set("view", "report");
      params.set("child", focus.child);
      params.set("eventAt", String(focus.at));
      // rv-47: settled by the time it is opened, the app finds that commit's delivered report.
      if (focus.commit) params.set("commit", focus.commit);
    }
  }
  const full = `${url}/?${params.toString().replace(/\+/g, "%20")}`;
  return full.length <= FOCUS_URL_MAX ? full : sessionAppUrl(url, sessionId);
}

/** The pinned card's keyboard: one web_app button (private chats allow them). */
export const cardKeyboard = (url: string, sessionId: string) => ({ inline_keyboard: [[{ text: "📊 dashboard", web_app: { url: sessionAppUrl(url, sessionId) } }]] });

const STOPPED = { status: "rejected" as const, message: "this session stopped publishing to Telegram" };
const EXPIRED = { status: "rejected" as const, message: "expired: it waited over 2 min before Pi could run it" };
/** An action's outcome; M3 `artifact`: uploaded first, then the action is answered `done` with its id. */
/** MA-9 `after`/rv-54 `final`: an action that ends publishing: its last snapshot (patched by `final`) lands before `after` runs. */
type Outcome = { status: ActionResultStatus; message: string; artifact?: object; after?: () => void; final?: (snapshot: Snapshot) => Snapshot };

export type PusherOptions = {
  /** `flock.telegram.miniApp.url`, no trailing slash. */
  url: string;
  sessionId: string;
  /** Publishing now (TG-3 `on`): nothing goes otherwise. */
  active: () => boolean;
  /** rv-47 `secrets`: the door's own, for the builder to redact with before its cuts. */
  build: (secrets: readonly string[]) => Snapshot | undefined;
  secret?: () => Promise<string | undefined>;
  fetch?: typeof globalThis.fetch;
  /** telegram.log, redacted already. */
  log?: (line: string) => void;
  /** Known secrets (the bot token) cut out of every body by value, at the door with everything else (redactForRelay). */
  secrets?: () => readonly (string | undefined)[];
  everyMs?: number;
  keepaliveMs?: number;
  /** rv-49: a quit's budget and the part of it kept for the DELETE (tests shorten them). */
  quitMs?: number;
  deleteReserveMs?: number;
  /** M2: runs the app's actions (miniapp-actions.ts runAction, bound to this session); none: read-only. */
  /** rv-45 `secrets`: the door's own (the relay secret and `secrets`), for an artifact's redaction before its cuts. */
  /** `refused` (rv-50): one Pi turned down before running it (past its deadline, publishing stopped): on the record, never run. */
  actions?: { run(action: QueuedAction, signal?: AbortSignal, secrets?: readonly string[]): Outcome | Promise<Outcome>; refused?(action: QueuedAction, outcome: Outcome): Outcome | Promise<Outcome>; waitSec?: number };
};

export class MiniAppPusher {
  private readonly o: PusherOptions;
  private readonly everyMs: number;
  private lastKey?: string;
  private lastBody?: string;
  private lastAt = 0;
  private pushing = false;
  private trailing?: ReturnType<typeof setTimeout>;
  private keepalive?: ReturnType<typeof setInterval>;
  private failedWith?: string;
  /** When the relay last took a push (ms), for `/fl telegram status`. */
  lastPushAt?: number;
  /** The last failure, redacted; cleared by a success. */
  lastError?: string;
  private pushedOnce = false;
  /** M2: aborts the action poll under way; set while it runs. */
  private polling?: AbortController;
  /** wo-18: bumped by stop(): a push started before it never goes out after it. */
  private generation = 0;
  /**
   * rv-49: the PUT under way, if any (a skipped flush never replaces it): a quit waits for it, aborting it in time to
   * keep the DELETE's share of the deadline.
   */
  private put?: { done: Promise<void>; abort: AbortController };
  /** rv-49: the relay secret last used: a quit never looks it up anew (that has no deadline). */
  private secretCache?: string;

  constructor(options: PusherOptions) {
    this.o = options;
    this.everyMs = options.everyMs ?? PUSH_EVERY_MS;
  }

  get host(): string {
    return urlHost(this.o.url);
  }

  /** Publishing started: push now, then keep it online. */
  start(): void {
    clearInterval(this.keepalive);
    this.keepalive = setInterval(() => this.push(true), this.o.keepaliveMs ?? KEEPALIVE_MS);
    this.keepalive.unref?.();
    this.changed();
    if (this.o.actions && !this.polling) void this.pollActions((this.polling = new AbortController()));
  }

  /** Off, a reload, a changed pairing: no more pushes (the relay shows it offline after 90 s), no more actions. */
  stop(): void {
    this.generation++;
    clearInterval(this.keepalive);
    clearTimeout(this.trailing);
    this.keepalive = this.trailing = undefined;
    this.polling?.abort();
    this.polling = undefined;
  }

  /** M2: after an action, the snapshot goes now (the app shows the outcome), past the throttle's wait. */
  pushNow(): void {
    clearTimeout(this.trailing);
    this.trailing = undefined;
    this.lastAt = 0;
    this.changed();
  }

  /**
   * M2: the app's actions, one long poll at a time, while this poller isn't stopped and the session publishes. Each is
   * run and its result posted; one taken after publishing stopped is refused, never run. Failures back off to 30 s.
   */
  private async pollActions(abort: AbortController): Promise<void> {
    const { signal } = abort;
    const wait = this.o.actions!.waitSec ?? ACTIONS_WAIT_SEC;
    let backoff = 1_000;
    let readOnly = false;
    while (!signal.aborted && this.o.active()) {
      try {
        const reply = await this.request("GET", `/actions?wait=${wait}`, undefined, (wait + 10) * 1000, signal);
        backoff = 1_000;
        if (readOnly) this.o.log?.("miniapp the relay takes actions again");
        readOnly = false;
        const receivedAt = Date.now();
        const actions = ((reply ? JSON.parse(reply) : {}) as { actions?: QueuedAction[] }).actions ?? [];
        for (const action of actions) {
          // rv-43: its deadline on this clock (the relay's age at hand-out, never its clock), checked before each one.
          const late = Date.now() > receivedAt + ACTION_EXPIRE_MS - (action.ageMs ?? 0) - ACTION_RUN_MARGIN_MS;
          const stopped = () => signal.aborted || !this.o.active();
          // M3: a fetch says it is building (the app shows it) before the build, which may take a while.
          if (!late && !stopped() && action.kind === "fetch") await this.result(action.id, { status: "building", message: "" });
          // rv-44: checked again after each wait: a quit during the progress POST or the build runs and uploads nothing.
          const refusal = late ? EXPIRED : stopped() ? STOPPED : undefined;
          let outcome: Outcome = refusal ? await (this.o.actions!.refused?.(action, refusal) ?? refusal) : await this.o.actions!.run(action, signal, await this.doorSecrets());
          if (outcome.artifact) outcome = stopped() ? STOPPED : await this.upload(outcome.artifact, signal);
          const acked = await this.result(action.id, outcome);
          if (outcome.status === "done" && action.kind !== "fetch" && !signal.aborted) {
            if (!outcome.after) this.pushNow();
            // rv-54: one that ends publishing (telegram off) runs only once the app has its result, and its last snapshot
            // (after the change, taking no actions) has landed or the deadline passed; not acked: nothing changes.
            else if (acked) {
              await this.finalPush(outcome.final);
              try {
                outcome.after();
              } catch (error) {
                this.o.log?.(`miniapp action after failed: ${(error as Error).message}`);
              }
            } else this.o.log?.("miniapp an action's result wasn't taken: its change is not made");
          }
        }
      } catch (error) {
        if (signal.aborted) break;
        // An M1 relay has no actions: the app stays read-only, and that is no failure. Traefik answers 404 too while the
        // relay restarts (no route until it is healthy): asked again, backing off, so the actions come back with it.
        if (/answered HTTP 404\b/.test((error as Error).message)) {
          if (!readOnly) this.o.log?.("miniapp the relay takes no actions (an M1 relay, or restarting): read-only until it does");
          readOnly = true;
        } else this.fail(`action poll failed: ${(error as Error).message}`);
        await new Promise((resolve) => setTimeout(resolve, backoff).unref?.());
        backoff = Math.min(backoff * 2, ACTIONS_BACKOFF_MAX_MS);
      }
    }
    if (this.polling === abort) this.polling = undefined;
  }

  /** Something may have changed: push now, or at the end of the wait. */
  changed(): void {
    if (!this.o.active() || this.trailing) return;
    const wait = this.lastAt + this.everyMs - Date.now();
    if (wait > 0 || this.pushing) {
      this.trailing = setTimeout(() => {
        this.trailing = undefined;
        this.changed();
      }, Math.max(wait, 50));
      this.trailing.unref?.();
      return;
    }
    this.push(false);
  }

  private push(keepalive: boolean): void {
    void this.flush(keepalive);
  }

  /**
   * Builds the snapshot and pushes it when it differs from what the relay last took. `keepalive`: an unchanged one goes
   * again (the same body); rv-40: a changed one (a failed push included) goes fresh, never the stale body.
   */
  private async flush(keepalive: boolean): Promise<void> {
    if (!this.o.active() || this.pushing) return;
    let body: string;
    let key: string;
    const generation = this.generation;
    const secrets = await this.doorSecrets();
    // Read while another flush may have started (only one at a time), or the pusher stopped (a quit: nothing after it).
    if (!this.o.active() || this.pushing || generation !== this.generation) return;
    try {
      const snapshot = this.o.build(secrets);
      if (!snapshot) return;
      key = snapshotKey(snapshot);
      if (key === this.lastKey) {
        if (!keepalive || !this.lastBody) return;
        body = this.lastBody;
      } else {
        // Redacted at the door (request), with every other body.
        body = JSON.stringify(snapshot);
      }
    } catch (error) {
      return this.fail(`snapshot failed: ${(error as Error).message}`);
    }
    this.pushing = true;
    this.lastAt = Date.now();
    const abort = new AbortController();
    const sending = this.request("PUT", "", body, REQUEST_TIMEOUT_MS, abort.signal);
    // The PUT itself, tracked until it settles (a quit waits for it, or aborts it).
    const put = { done: sending.then(() => undefined, () => undefined), abort };
    this.put = put;
    void put.done.then(() => {
      if (this.put === put) this.put = undefined;
    });
    try {
      await sending;
      this.lastKey = key;
      this.lastBody = body;
      this.lastPushAt = Date.now();
      this.pushedOnce = true;
      this.ok();
    } catch (error) {
      // Aborted by a quit: not a failure to show.
      if (!abort.signal.aborted) this.fail(`push failed: ${(error as Error).message}`);
    } finally {
      this.pushing = false;
    }
  }

  /** An action's result (or M3 progress), best effort: a failure is logged and lights the switch. */
  /** Whether the relay took it (rv-54: an action that ends publishing waits on this). */
  private async result(actionId: string, outcome: { status: string; message: string }): Promise<boolean> {
    return this.request("POST", `/actions/${encodeURIComponent(actionId)}/result`, JSON.stringify({ status: outcome.status, message: outcome.message }), REQUEST_TIMEOUT_MS)
      .then(() => true, (error) => (this.fail(`action result failed: ${(error as Error).message}`), false));
  }

  /**
   * rv-54: the last snapshot before publishing ends, within one deadline (QUIT_MS): the PUT on its way lands first (or
   * is aborted when the deadline comes), then one PUT of the snapshot as it is now, `patch`ed to the state the change
   * leads to. No other push meanwhile.
   */
  private async finalPush(patch?: (snapshot: Snapshot) => Snapshot): Promise<void> {
    const deadline = Date.now() + (this.o.quitMs ?? QUIT_MS);
    const left = () => Math.max(1, deadline - Date.now());
    const wait = (done: Promise<void>) => new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), left());
      void done.then(() => (clearTimeout(timer), resolve(true)));
    });
    const put = this.put;
    if (put && !(await wait(put.done))) {
      put.abort.abort();
      await put.done;
    }
    this.pushing = true;
    try {
      const secrets = await this.doorSecrets();
      const built = this.o.build(secrets);
      if (!built) return;
      const snapshot = patch ? patch(built) : built;
      await this.request("PUT", "", JSON.stringify(snapshot), left(), undefined, true);
      this.lastKey = snapshotKey(snapshot);
      this.lastPushAt = Date.now();
    } catch (error) {
      this.fail(`final push failed: ${(error as Error).message}`);
    } finally {
      this.pushing = false;
    }
  }

  /** M3: an artifact to the relay (redacted at the door, as every body); `done` with its id, or why it couldn't go. */
  private async upload(artifact: object, signal: AbortSignal): Promise<Outcome> {
    const id = randomUUID();
    try {
      // rv-44: a quit aborts it under way (the relay refuses one that lands after the session is gone).
      await this.request("PUT", `/artifacts/${id}`, JSON.stringify(artifact), ARTIFACT_TIMEOUT_MS, signal);
      return { status: "done", message: id };
    } catch (error) {
      const message = (error as Error).message;
      return { status: "error", message: /HTTP 413/.test(message) ? "the artifact is over 1 MB" : `upload failed: ${message}` };
    }
  }

  /** A real quit: stop, then DELETE this session from the relay (one try, at most 2 s) if it was ever pushed. */
  /**
   * rv-49: within one deadline (QUIT_MS, the lead waits 8 s): a push not sent yet is dropped (stop()); one on its way is
   * waited for until the DELETE's share is all that is left, then aborted; the DELETE goes with the secret already in
   * hand. Left open: a PUT whose body had reached the relay when it was aborted may still be applied, before the DELETE.
   */
  async remove(): Promise<void> {
    const started = Date.now();
    const quitMs = this.o.quitMs ?? QUIT_MS;
    const reserve = this.o.deleteReserveMs ?? DELETE_RESERVE_MS;
    this.stop();
    const put = this.put;
    let aborted = false;
    if (put) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([put.done.then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), quitMs - reserve)))]);
      clearTimeout(timer);
      if (!settled) {
        put.abort.abort();
        aborted = true;
        await put.done;
      }
    }
    // An aborted PUT may have landed all the same: DELETE.
    if (!this.pushedOnce && !aborted) return;
    try {
      await this.request("DELETE", "", undefined, Math.max(1, Math.min(DELETE_TIMEOUT_MS, quitMs - (Date.now() - started))), undefined, true);
    } catch (error) {
      this.fail(`delete failed: ${(error as Error).message}`);
    }
  }

  /** rv-45: what the door cuts out by value: the relay secret and the configured secrets (the bot token). */
  private async doorSecrets(secret?: string): Promise<string[]> {
    const relay = secret ?? (await (this.o.secret ?? relaySecret)().catch(() => undefined));
    return [relay, ...(this.o.secrets?.() ?? [])].filter((item): item is string => !!item);
  }

  /** One call to `<url>/api/v1/pi/sessions/<id><path>`: the reply's text on 200, "" on 204, else it throws (redacted). */
  /** `cachedSecret` (rv-49, a quit): the secret already in hand only, never a lookup (which has no deadline). */
  private async request(method: "PUT" | "DELETE" | "GET" | "POST", path: string, body: string | undefined, timeoutMs: number, signal?: AbortSignal, cachedSecret = false): Promise<string> {
    const { url, sessionId, fetch = globalThis.fetch } = this.o;
    const problem = baseUrlProblem(url);
    if (problem) throw new Error(`flock.telegram.miniApp.url ${problem}`);
    // Node would log the request, the bearer included.
    if (debugLogsRequests()) throw new Error("refused while NODE_DEBUG logs undici/fetch requests");
    const secret = cachedSecret ? this.secretCache : await (this.o.secret ?? relaySecret)();
    if (!secret) throw new Error(RELAY_SECRET_HELP);
    this.secretCache = secret;
    // rv-43: nothing reaches the relay unredacted: snapshots, results, whatever comes next.
    if (body) body = redactForRelay(body, await this.doorSecrets(secret));
    let status: number;
    let text = "";
    try {
      const response = await fetch(`${url}/api/v1/pi/sessions/${encodeURIComponent(sessionId)}${path}`, {
        method,
        headers: { authorization: `Bearer ${secret}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body } : {}),
        // The bearer never follows a redirect elsewhere.
        redirect: "error",
        signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      if (status === 200) text = await response.text();
      else await response.body?.cancel();
    } catch (error) {
      throw new Error(redact(`${urlHost(url)} unreachable: ${(error as Error).message}`, secret));
    }
    if (status === 200 || status === 204) return text;
    throw new Error(`${urlHost(url)} answered HTTP ${status}${status === 401 ? " (does FLOCK_RELAY_SECRET_SHA256 match the secret? /fl telegram relay-secret)" : ""}`);
  }

  private ok(): void {
    this.lastError = this.failedWith = undefined;
    telegramOk("miniapp");
  }

  private fail(message: string): void {
    this.lastError = message;
    telegramFailed("miniapp");
    // Logged once per distinct failure, not on every retry.
    if (message !== this.failedWith) this.o.log?.(`miniapp ${message}`);
    this.failedWith = message;
  }
}
