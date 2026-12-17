/**
 * MA-18: `/fl telegram setup` (docs/telegram.md#quick-setup): each step of a Telegram and Mini App setup, checked live,
 * with ✓ / ✗ / ! / – and, when it isn't right, the exact fix. Read-only (rv-63: the relay too): the only writes are the offered ones
 * (setMySettings, pair, relay-secret, on), which the command runs after a confirm. The token and the relay secret are
 * never in what it says (redacted: `<token>`, `<secret>`). `--json`: the same result for machines.
 */
import { randomBytes } from "node:crypto";
import { baseUrlProblem, createBotClient, redact } from "./client.ts";
import { readTopics } from "./inbox.ts";
import { floodText, readFlood } from "./flood.ts";
import { secretHash, urlHost } from "./miniapp.ts";
import { readPairing } from "./pairing.ts";
import { lockIsFree, PACKAGE_VERSION, POLLER_PROTO, POLLER_TIMING, protoOf, readLock } from "./poller.ts";
import type { Token } from "./token.ts";

export type SetupState = "ok" | "fail" | "warn" | "skip";
export type SetupOffer = "setMySettings" | "pair" | "relaySecret" | "on";
export type SetupId = "token" | "baseUrl" | "botSettings" | "pairing" | "poller" | "miniAppUrl" | "relaySecret" | "relayAuth" | "publishing" | "otherLeads";
export type SetupStep = { n: number; id: SetupId; title: string; state: SetupState; detail: string; fix?: string; offer?: SetupOffer };
export const SETUP_STEPS: ReadonlyArray<{ id: SetupId; title: string }> = [
  { id: "token", title: "Token" }, { id: "baseUrl", title: "Base URL" }, { id: "botSettings", title: "Bot settings" }, { id: "pairing", title: "Pairing" },
  { id: "poller", title: "Poller" }, { id: "miniAppUrl", title: "Mini App URL" }, { id: "relaySecret", title: "Relay secret" }, { id: "relayAuth", title: "Relay auth" },
  { id: "publishing", title: "Publishing" }, { id: "otherLeads", title: "Other leads" },
];
/** What setMySettings sets: topics in the bot's private chats, the bot opens them, no groups. */
export const BOT_SETTINGS = { has_topics_enabled: true, has_topic_sidebar: true, allows_users_to_create_topics: false, can_join_groups: false };
export const TOKEN_FIX = 'Store it in the Keychain (it prompts, so it stays out of your history): security add-generic-password -a "$USER" -s pi-flock-telegram -U -w   (or set PI_FLOCK_TELEGRAM_TOKEN)';

export type SetupDeps = {
  baseUrl: string;
  dir: string;
  sessionId: string;
  /** Where config.json is read, and whether it is there (a missing one falls back to the example: no Mini App URL). */
  configPath?: string;
  configFound?: boolean;
  token: () => Promise<Token>;
  miniAppUrl?: string;
  relaySecret: () => Promise<string | undefined>;
  /** This session's switch (a lead's); undefined in a child pane. */
  publishing?: () => "on" | "off" | "error" | undefined;
  lead: boolean;
  fetch?: typeof globalThis.fetch;
  pidAlive?: (pid: number) => boolean;
  timeoutMs?: number;
};

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
const loopback = (url: string) => /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(url);

/** Every step, in order (one that can't run yet is skipped with why). */
export async function checkSetup(deps: SetupDeps): Promise<SetupStep[]> {
  const out: SetupStep[] = [];
  const add = (id: SetupId, state: SetupState, detail: string, extra: { fix?: string; offer?: SetupOffer } = {}) => {
    const n = SETUP_STEPS.findIndex((item) => item.id === id) + 1;
    out.push({ n, id, title: SETUP_STEPS[n - 1].title, state, detail, ...extra });
  };
  const doFetch = deps.fetch ?? globalThis.fetch;
  const timeout = deps.timeoutMs ?? 10_000;
  const config = deps.configPath ?? "config.json";

  // 1. The token.
  const found = await deps.token().catch(() => ({ source: "none" as const, help: "the Keychain refused" }));
  const token = found.source === "none" ? undefined : found.token;
  if (token) add("token", "ok", found.source);
  else add("token", "fail", "none (Keychain, then PI_FLOCK_TELEGRAM_TOKEN)", { fix: TOKEN_FIX });

  // 2. The base URL, and the bot behind it (getMe).
  let me: { username?: string; has_topics_enabled?: boolean; can_join_groups?: boolean } | undefined;
  const host = urlHost(deps.baseUrl);
  const problem = baseUrlProblem(deps.baseUrl);
  const flood = readFlood(deps.dir);
  if (problem) add("baseUrl", "fail", `${deps.baseUrl}: ${problem}`, { fix: `Set flock.telegram.baseUrl in ${config} to an https URL (your proxy, or https://api.telegram.org).` });
  else if (!token) add("baseUrl", "skip", `${host} · no token to ask with`);
  // TG-8: no getMe during a flood wait: any call before it ends may make Telegram's ban longer.
  else if (flood) add("baseUrl", "warn", `${host} · ${floodText(flood)} (a 429 on ${flood.method}); not asked until then`, { fix: "Wait: flock makes no Bot API call until then (any call may extend the ban); the latest card and topic name go after it." });
  else {
    try {
      me = await createBotClient({ baseUrl: deps.baseUrl, token, timeoutMs: timeout, dir: deps.dir }).call("getMe");
      add("baseUrl", "ok", `@${me!.username} via ${host}`);
    } catch (error) {
      const why = redact((error as Error).message, token);
      const html = /not a Bot API reply|HTTP 403/.test(why);
      add("baseUrl", "fail", why, {
        fix: html
          ? `${host} answered with a page, not the Bot API: a network filter (Cato, a captive portal) blocks Telegram here. Set flock.telegram.baseUrl in ${config} to your proxy (docs/telegram.md#3-the-base-url-optional), then /reload.`
          : /HTTP 5\d\d/.test(why) ? `The proxy at ${host} failed (a 502 is often IPv6 or TLS between it and Telegram): check its logs and its upstream.` : `Check that ${host} is reachable from this machine and is a Bot API (or its proxy); a 401 means the token is wrong.`,
      });
    }
  }

  // 3. The bot's settings (topics in its private chats, no groups).
  if (!me) add("botSettings", "skip", "no bot to check (step 2)");
  else if (me.has_topics_enabled === undefined) add("botSettings", "warn", "getMe doesn't say (an older Bot API): set them once anyway", { offer: "setMySettings", fix: "setMySettings with has_topics_enabled, allows_users_to_create_topics false, can_join_groups false (docs/telegram.md#1-a-bot-with-topics-in-private-chats)." });
  else if (me.has_topics_enabled && me.can_join_groups === false) add("botSettings", "ok", "topics on · no groups");
  else add("botSettings", "fail", [me.has_topics_enabled ? "topics on" : "topics off", me.can_join_groups ? "can join groups" : "no groups"].join(" · "),
    { offer: "setMySettings", fix: "setMySettings: topics in private chats, the bot opens them, no groups (offered below)." });

  // 4. Pairing.
  const pairing = readPairing(deps.dir);
  if (pairing) add("pairing", "ok", `user ${pairing.userId}${pairing.username ? ` (@${pairing.username})` : ""}`);
  else add("pairing", "fail", "not paired", { offer: "pair", fix: "/fl telegram pair, then send /pair <code> to the bot in a private chat." });

  // 5. The poller: who holds the lock, with which code.
  const routes = readTopics(deps.dir);
  const cwdOf = (sessionId: string) => Object.values(routes).find((route) => route.sessionId === sessionId)?.cwd;
  const lock = readLock(deps.dir);
  if (!lock || lockIsFree(lock, POLLER_TIMING.staleMs)) add("poller", pairing ? "warn" : "skip", pairing ? "none running (a publishing lead polls: step 9)" : "none (not paired)");
  else {
    const where = cwdOf(lock.sessionId);
    const said = `session ${lock.sessionId}${where ? ` in ${where}` : ""} (pid ${lock.pid}) · proto ${protoOf(lock)}${lock.version ? ` · v${lock.version}` : ""}`;
    if (protoOf(lock) === POLLER_PROTO) add("poller", "ok", said);
    else add("poller", "fail", said, { fix: protoOf(lock) < POLLER_PROTO ? `It runs older code than this session (proto ${POLLER_PROTO} · v${PACKAGE_VERSION}): /reload the lead in ${where ?? `session ${lock.sessionId}`}.` : "It runs newer code than this session: /reload this one." });
  }

  // 6. The Mini App URL and the relay's /healthz.
  const appUrl = deps.miniAppUrl;
  let relayUp = false;
  if (!appUrl) add("miniAppUrl", "fail", "flock.telegram.miniApp.url not set", { fix: deps.configFound === false ? `${config} is missing (the example is read instead): create it with flock.telegram.miniApp.url (https), then /reload.` : `Set flock.telegram.miniApp.url in ${config} to the relay's https URL, then /reload.` });
  else if (!/^https:\/\//.test(appUrl) && !loopback(appUrl)) add("miniAppUrl", "fail", `${appUrl}: not https`, { fix: `flock.telegram.miniApp.url in ${config} must be https (the relay secret goes with every push).` });
  else {
    try {
      const response = await doFetch(`${appUrl}/healthz`, { signal: AbortSignal.timeout(timeout), cache: "no-store" });
      relayUp = response.status === 200;
      if (relayUp) add("miniAppUrl", "ok", `${urlHost(appUrl)} · /healthz 200`);
      else add("miniAppUrl", "fail", `${urlHost(appUrl)} · /healthz ${response.status}`, { fix: response.status >= 500 ? `The proxy in front of the relay answered ${response.status}: is the relay running, and can the proxy reach it (IPv6/TLS to its upstream)?` : "Is this the relay's URL? Its /healthz answers 200." });
    } catch (error) {
      add("miniAppUrl", "fail", `${urlHost(appUrl)} · /healthz: ${(error as Error).name === "TimeoutError" ? "no answer" : "unreachable"}`, { fix: `Nothing answered at ${urlHost(appUrl)}/healthz: start the relay (docs/miniapp.md#deploy), and check its DNS and proxy.` });
    }
  }

  // 7. The relay secret.
  const secret = appUrl ? await deps.relaySecret().catch(() => undefined) : undefined;
  if (!appUrl) add("relaySecret", "skip", "no Mini App (step 6)");
  else if (secret) add("relaySecret", "ok", "found (Keychain or PI_FLOCK_RELAY_SECRET)");
  else add("relaySecret", "fail", "none", { offer: "relaySecret", fix: "/fl telegram relay-secret makes one and shows the FLOCK_RELAY_SECRET_SHA256 for the relay (offered below)." });

  // 8. Relay auth (rv-63: a read, nothing published): an empty actions poll of a random session with the real bearer.
  // The relay checks the bearer before anything else on that route; a session it doesn't know just has no actions.
  const clean = (text: string) => redact(secret ? text.split(secret).join("<secret>") : text, token);
  if (!appUrl || !secret || !relayUp) add("relayAuth", "skip", !appUrl ? "no Mini App (step 6)" : !secret ? "no secret (step 7)" : "the relay isn't up (step 6)");
  else {
    const id = `setup-check-${randomBytes(8).toString("hex")}`;
    try {
      const poll = await doFetch(`${appUrl}/api/v1/pi/sessions/${id}/actions?wait=0`, { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(timeout), cache: "no-store" });
      if (poll.status === 200) add("relayAuth", "ok", "read-only: GET 200 (the relay takes this Pi's secret)");
      else if (poll.status === 401) add("relayAuth", "fail", "GET 401: the relay doesn't take this Pi's secret", { fix: `Set the relay's env to this Pi's hash and restart it: FLOCK_RELAY_SECRET_SHA256=${secretHash(secret)}` });
      else add("relayAuth", "fail", `GET ${poll.status}`, { fix: "An older relay, or a proxy rewriting the request: redeploy the relay (docs/miniapp.md#deploy)." });
    } catch (error) {
      add("relayAuth", "fail", clean(`GET failed: ${(error as Error).message}`), { fix: "The relay stopped answering between the checks: run it again." });
    }
  }

  // 9. Publishing (this lead's topic).
  const switchNow = deps.publishing?.();
  if (!deps.lead) add("publishing", "skip", "not a lead session here (only leads publish)");
  else if (switchNow === "on") add("publishing", "ok", "on");
  else if (switchNow === "error") add("publishing", "warn", "on, but the last Telegram call failed (telegram.log)", { fix: "/fl telegram status says why; telegram.log has the details." });
  else add("publishing", pairing ? "fail" : "skip", switchNow ? "off" : "not set up", pairing ? { offer: "on", fix: "/fl telegram on publishes this session to its topic (offered below)." } : {});

  // 10. Other leads: routes of sessions that publish with older code, or whose process is gone. rv-63: like
  // publishingTopics, a route without `publishing` (older code: it doesn't say) counts; only an explicit off doesn't.
  const alive = deps.pidAlive ?? pidAlive;
  const others = Object.values(routes).filter((route) => route.state === "open" && route.publishing !== false && route.sessionId !== deps.sessionId);
  const stale = others.flatMap((route) => {
    const proto = route.proto;
    const who = `${route.cwd} (${route.sessionId}${route.pid ? `, pid ${route.pid}` : ""})`;
    if (route.pid && !alive(route.pid)) return [`${who}: gone (its process ended; the route closes when that lead quits, or /fl telegram off there)`];
    if (route.publishing === undefined) return [`${who}: an older pi-flock: its route doesn't say whether it publishes: /reload it, or /fl telegram off there`];
    if (proto === undefined || proto < POLLER_PROTO) return [`${who}: an older pi-flock (${proto !== undefined ? `proto ${proto}` : "its route has no version"}): /reload it`];
    return [];
  });
  if (!others.length) add("otherLeads", "ok", "none publishing");
  else if (!stale.length) add("otherLeads", "ok", `${others.length} on this code`);
  else add("otherLeads", "warn", stale.join("; "), { fix: "/reload each of them (their topics stay)." });

  return out.map((item) => ({ ...item, detail: clean(item.detail), ...(item.fix ? { fix: clean(item.fix) } : {}) }));
}

const MARK: Record<SetupState, string> = { ok: "✓", fail: "✗", warn: "!", skip: "–" };
/** The compact table: one line a step, its fix under it. */
export function setupTable(steps: readonly SetupStep[]): string {
  const width = Math.max(...steps.map((item) => item.title.length));
  const counts = setupJson(steps).summary;
  return [
    `Telegram setup · ${counts.ok} ✓ · ${counts.fail} ✗ · ${counts.warn} ! · ${counts.skip} –`,
    ...steps.flatMap((item) => [
      ` ${MARK[item.state]} ${String(item.n).padStart(2)} ${item.title.padEnd(width)}  ${item.detail}`,
      ...(item.fix && item.state !== "ok" ? [`        → ${item.fix}`] : []),
    ]),
  ].join("\n");
}
/** `--json`: `{ v: 1, steps, summary }`. */
export function setupJson(steps: readonly SetupStep[]): { v: 1; steps: SetupStep[]; summary: Record<SetupState, number> } {
  const summary: Record<SetupState, number> = { ok: 0, fail: 0, warn: 0, skip: 0 };
  for (const item of steps) summary[item.state]++;
  return { v: 1, steps: steps.map((item) => ({ ...item })), summary };
}
