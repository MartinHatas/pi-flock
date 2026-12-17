import { createHash, timingSafeEqual, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACTION_EXPIRE_MS, ACTION_ID, actionOf, BUILD_ID, actionProblem, ARTIFACT_MAX_BYTES, ARTIFACT_TTL_MS, ARTIFACTS_TOTAL_BYTES, RESULT_STATUSES, SESSION_ID, SNAPSHOT_MAX_BYTES, snapshotCounts, snapshotProblem,
  type ActionEvent, type ActionStatus, type QueuedAction, type SessionEvent, type SessionSummary, type Snapshot,
} from "../shared/snapshot.ts";
import { ACTION_MAX_AGE_SEC, CLOSE_GOAL_MAX_AGE_SEC, verifyInitData } from "./initdata.ts";
const isGoalComplete = (body: unknown) => !!body && typeof body === "object" && (body as { kind?: unknown }).kind === "goal" && (body as { op?: unknown }).op === "complete";

/**
 * TG-7: the relay between Pi (behind a filter that only lets it call out) and the Mini App on the phone. Pi PUTs
 * snapshots with a bearer secret; the app reads them with its Telegram initData. In memory only. docs/miniapp.md.
 * M2: the app POSTs actions (fresh initData only), Pi long-polls them and posts each result, which reaches the app over
 * SSE (`event: action`) or `GET …/actions/:id`. M3: Pi PUTs artifacts (a diff, a report, a timeline) a `fetch` asked for;
 * the app GETs them; in memory, 10 min, 20 MB in all.
 */

export const ONLINE_MS = 90_000;
export const EXPIRE_MS = 24 * 60 * 60_000;
const SWEEP_MS = 10_000;
/** SSE comment lines keep idle proxies from closing the stream. */
const KEEPALIVE_MS = 25_000;
/** A stream ends after this; the app reconnects (and its initData is checked again). */
const STREAM_MAX_MS = 30 * 60_000;
const STREAMS_PER_USER = 4;
const PUT_PER_SEC = 2;
/** wo-4: an app user's GETs: a bucket of 30 (opening the app is a burst), refilled 10 a second. */
const GET_BURST = 30;
const GET_PER_SEC = 10;
/** M2: an action Pi hasn't taken (or answered) by then expires (shared/snapshot.ts). */
export { ACTION_EXPIRE_MS };
/** A settled action stays this long for `GET …/actions/:id` and for its id's idempotency. */
const ACTION_KEEP_MS = 10 * 60_000;
const ACTIONS_PER_MIN = 30;
/** MA-19 rv-67: an app user's removals (Remove, Clear offline): a bucket of their own, never the actions'. */
const REMOVALS_PER_MIN = 10;
/** Pi's long poll: `wait` seconds at most. */
const WAIT_MAX_SEC = 30;
/** MA-8: a launch request's task is up to 8000 characters (32 KB of UTF-8 at most). */
const ACTION_BODY_MAX = 40 * 1024;

/** Only self, plus Telegram's script; Telegram Web embeds the app in a frame. */
export const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://web.telegram.org",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export type RelayOptions = {
  /** sha256 (hex) of Pi's bearer secret: FLOCK_RELAY_SECRET_SHA256. */
  secretSha256: string;
  /** FLOCK_BOT_ID. */
  botId: string;
  /** FLOCK_ALLOWED_USER_ID. */
  allowedUserId: number;
  /** The built web app (index.html, app.js, app.css); `miniapp/dist/web` by default. */
  webDir?: string;
  /** Tests only: their own Ed25519 key instead of Telegram's. */
  publicKey?: KeyObject;
  now?: () => number;
  log?: (line: string) => void;
  sweepMs?: number;
  keepaliveMs?: number;
  /** MA-7: its version for the app (`relay.version`); the build's id by default. */
  version?: string;
};

type Stored = { raw: string; snapshot: Snapshot; receivedAt: number; online: boolean };
type Action = { action: QueuedAction; status: ActionStatus; message?: string; at: number };
/** Not settled yet: queued, taken by Pi, or (M3) an artifact being built. */
const pending = (status: ActionStatus) => status === "queued" || status === "picked" || status === "building";
type Static = { type: string; body: Buffer; etag: string };

const DEFAULT_WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "web");
const sha256 = (text: string) => createHash("sha256").update(text).digest();

/** At most `max` hits per key in any `windowMs`. */
function rateLimit(max: number, windowMs = 1_000) {
  const hits = new Map<string, number[]>();
  return {
    allow(key: string, now: number): boolean {
      const recent = (hits.get(key) ?? []).filter((at) => now - at < windowMs);
      const ok = recent.length < max;
      if (ok) recent.push(now);
      hits.set(key, recent);
      return ok;
    },
    prune(now: number) {
      for (const [key, list] of hits) if (list.every((at) => now - at >= windowMs)) hits.delete(key);
    },
  };
}

/** wo-4: a token bucket per key: `burst` at once, `perSec` more each second; a refused one's wait is under 1 s. */
function tokenBucket(burst: number, perSec: number) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const level = (key: string, now: number) => {
    const bucket = buckets.get(key);
    return bucket ? Math.min(burst, bucket.tokens + ((now - bucket.at) * perSec) / 1_000) : burst;
  };
  return {
    allow(key: string, now: number): boolean {
      const tokens = level(key, now);
      const ok = tokens >= 1;
      buckets.set(key, { tokens: ok ? tokens - 1 : tokens, at: now });
      return ok;
    },
    prune(now: number) {
      for (const key of [...buckets.keys()]) if (level(key, now) >= burst) buckets.delete(key);
    },
  };
}

function loadWeb(dir: string, log: (line: string) => void): Map<string, Static> {
  const files = new Map<string, Static>();
  for (const [path, name, type] of [["/", "index.html", "text/html; charset=utf-8"], ["/app.js", "app.js", "text/javascript; charset=utf-8"], ["/app.css", "app.css", "text/css; charset=utf-8"]]) {
    try {
      const body = readFileSync(join(dir, name));
      files.set(path, { type, body, etag: `"${createHash("sha1").update(body).digest("base64url")}"` });
    } catch {
      log(`web app file missing: ${name} (build it: npm run build:miniapp)`);
    }
  }
  return files;
}

export function createRelay(options: RelayOptions): { server: Server; sweep(): void; close(): Promise<void> } {
  const { botId, allowedUserId, publicKey, now = Date.now, log = (line) => console.log(line), version = BUILD_ID } = options;
  const expected = Buffer.from(options.secretSha256, "hex");
  if (!/^[0-9a-f]{64}$/i.test(options.secretSha256) || expected.length !== 32) throw new Error("FLOCK_RELAY_SECRET_SHA256 must be 64 hex characters");
  if (!/^\d+$/.test(botId)) throw new Error("FLOCK_BOT_ID must be the bot's numeric id");
  if (!Number.isSafeInteger(allowedUserId) || allowedUserId <= 0) throw new Error("FLOCK_ALLOWED_USER_ID must be a Telegram user id");
  const web = loadWeb(options.webDir ?? DEFAULT_WEB_DIR, log);
  const sessions = new Map<string, Stored>();
  const streams = new Set<{ res: ServerResponse; user: number }>();
  const putLimit = rateLimit(PUT_PER_SEC);
  const getLimit = tokenBucket(GET_BURST, GET_PER_SEC);
  const actLimit = rateLimit(ACTIONS_PER_MIN, 60_000);
  const removeLimit = rateLimit(REMOVALS_PER_MIN, 60_000);
  /** M3: artifacts by `<sessionId>/<artifactId>`, oldest first (Map order), and their total size. */
  const artifacts = new Map<string, { body: string; size: number; at: number }>();
  let artifactBytes = 0;
  const dropArtifact = (key: string) => {
    const found = artifacts.get(key);
    if (!found) return;
    artifacts.delete(key);
    artifactBytes -= found.size;
  };
  const dropArtifacts = (sessionId: string) => {
    for (const key of [...artifacts.keys()]) if (key.startsWith(`${sessionId}/`)) dropArtifact(key);
  };
  /** An artifact past its 10 min is gone at once, sweep or not. */
  const artifactOf = (key: string) => {
    const found = artifacts.get(key);
    if (found && now() - found.at > ARTIFACT_TTL_MS) dropArtifact(key);
    return artifacts.get(key);
  };
  /** M2: per session, its actions by id (insertion order is queue order), and Pi's waiting long poll. */
  const actions = new Map<string, Map<string, Action>>();
  const waiters = new Map<string, Set<(taken: QueuedAction[]) => void>>();

  /** Constant time: both sides are sha256 digests, whatever the header held. */
  const piAllowed = (req: IncomingMessage) => {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    return timingSafeEqual(sha256(token), expected);
  };
  const appUser = (req: IncomingMessage, maxAgeSec?: number) => {
    const header = req.headers["x-telegram-init-data"];
    return verifyInitData(typeof header === "string" ? header : undefined, { botId, allowedUserId, ...(publicKey ? { publicKey } : {}), now: now(), ...(maxAgeSec ? { maxAgeSec } : {}) });
  };
  const emit = (event: SessionEvent) => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const { res } of streams) res.write(line);
  };
  /** M2: an action's state, to every stream (a named event: an M1 app reads it as a refresh of that session). */
  const actionEvent = (sessionId: string, entry: Action): ActionEvent => ({ sessionId, id: entry.action.id, status: entry.status, ...(entry.message ? { message: entry.message } : {}) });
  const emitAction = (sessionId: string, entry: Action) => {
    const line = `event: action\ndata: ${JSON.stringify(actionEvent(sessionId, entry))}\n\n`;
    for (const { res } of streams) res.write(line);
  };
  /** rv-43: an action past its 2 min expires now, whenever it is looked at, not only at the next sweep. */
  const expireIfDue = (sessionId: string, entry: Action, at = now()) => {
    if (!pending(entry.status) || at - entry.at <= ACTION_EXPIRE_MS) return;
    entry.message = entry.status === "queued" ? "Pi didn't take it within 2 min" : "Pi didn't answer within 2 min";
    entry.status = "expired";
    emitAction(sessionId, entry);
  };
  /** Every queued action of `sessionId` still in time, now picked, with its age (rv-43: an expired one never goes). */
  const take = (sessionId: string): QueuedAction[] => {
    const taken: QueuedAction[] = [];
    const at = now();
    for (const entry of actions.get(sessionId)?.values() ?? []) {
      expireIfDue(sessionId, entry, at);
      if (entry.status !== "queued") continue;
      entry.status = "picked";
      taken.push({ ...entry.action, ageMs: at - entry.at });
    }
    return taken;
  };
  /** A waiting long poll takes what was just queued. */
  const wake = (sessionId: string) => {
    const waiting = waiters.get(sessionId);
    const first = waiting?.values().next().value;
    if (!first) return;
    const taken = take(sessionId);
    if (taken.length) first(taken);
  };
  const dropActions = (sessionId: string) => {
    for (const entry of actions.get(sessionId)?.values() ?? []) {
      if (!pending(entry.status)) continue;
      entry.status = "expired";
      entry.message = "the session ended";
      emitAction(sessionId, entry);
    }
    actions.delete(sessionId);
  };
  // MA-7: when it last heard from that Pi (keepalives included), how long ago, and which relay says so.
  const stamp = (stored: Stored, at: number) => ({ receivedAt: stored.receivedAt, ageMs: Math.max(0, at - stored.receivedAt), relay: { version } });
  const summary = (id: string, stored: Stored, at: number): SessionSummary => ({
    sessionId: id, title: stored.snapshot.title, updatedAt: stored.snapshot.updatedAt, online: at - stored.receivedAt <= ONLINE_MS,
    needsYou: stored.snapshot.needsYou.length, counts: snapshotCounts(stored.snapshot), unread: stored.snapshot.unread,
    // MA-14: the total, when the snapshot has a well-formed one (never trusted to be there).
    // rv-60: finite only (a JSON number past the double's range reads as Infinity, and goes out as null).
    ...((total) => (total && Number.isFinite(total.today) && Number.isFinite(total.week) ? { cost: { today: total.today, week: total.week } } : {}))(stored.snapshot.cost?.total), ...stamp(stored, at),
  });

  /** A session gone, and what goes with it (its actions, artifacts); the app hears `removed`. The 24 h sweep, MA-19's Remove. */
  const drop = (id: string, stored: Stored) => {
    sessions.delete(id);
    dropActions(id);
    dropArtifacts(id);
    emit({ sessionId: id, updatedAt: stored.snapshot.updatedAt, removed: true });
  };

  const sweep = () => {
    const at = now();
    for (const [id, stored] of sessions) {
      if (at - stored.receivedAt > EXPIRE_MS) drop(id, stored);
      else if (stored.online && at - stored.receivedAt > ONLINE_MS) {
        stored.online = false;
        emit({ sessionId: id, updatedAt: stored.snapshot.updatedAt, online: false });
      }
    }
    for (const [sessionId, list] of actions) {
      for (const [id, entry] of list) {
        expireIfDue(sessionId, entry, at);
        if (at - entry.at > ACTION_KEEP_MS) list.delete(id);
      }
    }
    for (const [key, artifact] of artifacts) if (at - artifact.at > ARTIFACT_TTL_MS) dropArtifact(key);
    putLimit.prune(at);
    getLimit.prune(at);
    actLimit.prune(at);
    removeLimit.prune(at);
  };

  const json = (res: ServerResponse, status: number, body: unknown) =>
    void res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
  const empty = (res: ServerResponse, status: number, headers: Record<string, string> = {}) => void res.writeHead(status, { "cache-control": "no-store", ...headers }).end();

  /**
   * The body, or undefined over `max`. rv-44: a declared length over it is refused before a byte is read, a chunked
   * body stops being read at the limit; either way the caller answers 413 with `tooLarge`, which closes the connection
   * (the rest is never read). Callers check auth first.
   */
  /** The body, or `undefined` past `max`: a declared length over it is never read, a streamed one stops at it (rv-44). */
  async function readBody(req: IncomingMessage, max = SNAPSHOT_MAX_BYTES): Promise<string | undefined> {
    if (Number(req.headers["content-length"] ?? 0) > max) return undefined;
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const onData = (chunk: Buffer) => {
        size += chunk.length;
        if (size <= max) return void chunks.push(chunk);
        // Paused, not destroyed: the socket must stay up to carry the 413 (tooLarge closes it).
        req.pause();
        req.off("data", onData);
        resolve(undefined);
      };
      req.on("data", onData);
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }
  /**
   * 413, and the connection closed with it: what is left of the body is never read. A client still sending may see a
   * reset before it reads the 413 (TCP's way with unread data).
   */
  const tooLarge = (req: IncomingMessage, res: ServerResponse) => {
    const socket = req.socket;
    res.on("finish", () => socket?.destroy());
    empty(res, 413, { connection: "close" });
  };

  async function piSession(req: IncomingMessage, res: ServerResponse, id: string) {
    if (!piAllowed(req)) return empty(res, 401);
    if (req.method === "DELETE") {
      const stored = sessions.get(id);
      if (sessions.delete(id)) emit({ sessionId: id, updatedAt: stored!.snapshot.updatedAt, removed: true });
      dropActions(id);
      dropArtifacts(id);
      return empty(res, 204);
    }
    if (req.method !== "PUT") return empty(res, 405, { allow: "PUT, DELETE" });
    if (!putLimit.allow(id, now())) return empty(res, 429, { "retry-after": "1" });
    const body = await readBody(req);
    if (body === undefined) return tooLarge(req, res);
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(body);
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }
    const problem = snapshotProblem(snapshot, id);
    if (problem) return json(res, 400, { error: problem });
    // MA-7: the relay's own stamp goes on the way out; one sent in (it isn't Pi's to say) is dropped.
    const { receivedAt: _receivedAt, ageMs: _ageMs, relay: _relay, ...sent } = snapshot as Snapshot;
    const raw = JSON.stringify(sent);
    const previous = sessions.get(id);
    const receivedAt = now();
    sessions.set(id, { raw, snapshot: sent as Snapshot, receivedAt, online: true });
    // A keepalive (the same body) only keeps it online, and fresher: a light event, nothing to fetch (MA-7).
    // rv-51: online by its last PUT's time (the sweep's flag can lag): Pi back after the 90 s mark is a change.
    const keepalive = previous?.raw === raw && receivedAt - previous.receivedAt <= ONLINE_MS;
    emit({ sessionId: id, updatedAt: sent.updatedAt, receivedAt, ...(keepalive ? { keepalive: true as const } : {}) });
    empty(res, 204);
  }

  function events(res: ServerResponse, user: number) {
    if ([...streams].filter((stream) => stream.user === user).length >= STREAMS_PER_USER) return empty(res, 429, { "retry-after": "5" });
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
    res.write("retry: 3000\n: ok\n\n");
    const stream = { res, user };
    streams.add(stream);
    const keepalive = setInterval(() => res.write(": keepalive\n\n"), options.keepaliveMs ?? KEEPALIVE_MS);
    const end = setTimeout(() => res.end(), STREAM_MAX_MS);
    res.on("close", () => {
      streams.delete(stream);
      clearInterval(keepalive);
      clearTimeout(end);
    });
  }

  const parse = (body: string): unknown => {
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  };

  /** M2, Pi: `GET …/actions?wait=<s>` (its long poll) and `POST …/actions/:id/result`. */
  async function piActions(req: IncomingMessage, res: ServerResponse, sessionId: string, actionId?: string) {
    if (!piAllowed(req)) return empty(res, 401);
    if (actionId === undefined) {
      if (req.method !== "GET") return empty(res, 405, { allow: "GET" });
      const wait = Math.min(WAIT_MAX_SEC, Math.max(0, Number(new URL(req.url ?? "/", "http://relay").searchParams.get("wait") ?? 0) || 0));
      const taken = take(sessionId);
      if (taken.length || wait === 0) return json(res, 200, { actions: taken });
      let list = waiters.get(sessionId);
      if (!list) waiters.set(sessionId, (list = new Set()));
      const done = (found: QueuedAction[]) => {
        clearTimeout(timer);
        list!.delete(done);
        if (!res.writableEnded) json(res, 200, { actions: found });
      };
      const timer = setTimeout(() => done([]), wait * 1000);
      list.add(done);
      res.on("close", () => {
        clearTimeout(timer);
        list!.delete(done);
      });
      return;
    }
    if (req.method !== "POST") return empty(res, 405, { allow: "POST" });
    const entry = actions.get(sessionId)?.get(actionId);
    if (!entry) return json(res, 404, { error: "not found" });
    expireIfDue(sessionId, entry);
    const text = await readBody(req, ACTION_BODY_MAX);
    if (text === undefined) return tooLarge(req, res);
    const body = parse(text);
    const status = (body as { status?: unknown } | undefined)?.status;
    const message = (body as { message?: unknown } | undefined)?.message;
    const progress = status === "building";
    if ((!RESULT_STATUSES.includes(status as never) && !progress) || (message !== undefined && typeof message !== "string")) return json(res, 400, { error: "status must be building, done, already, rejected or error; message a string" });
    // The first result counts (a retry of the same result is fine); `building` is progress, before it.
    if (pending(entry.status) && !(progress && entry.status === "building")) {
      entry.status = status as ActionStatus;
      if (typeof message === "string" && message) entry.message = message.slice(0, 500);
      else delete entry.message;
      emitAction(sessionId, entry);
    }
    empty(res, 204);
  }

  /** M3, Pi: `PUT …/artifacts/:artifactId`, JSON, at most 1 MB; the oldest go when all of them pass 20 MB. */
  async function piArtifact(req: IncomingMessage, res: ServerResponse, sessionId: string, artifactId: string) {
    if (!piAllowed(req)) return empty(res, 401);
    if (req.method !== "PUT") return empty(res, 405, { allow: "PUT" });
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return empty(res, 415);
    // rv-44: a late upload (the session was deleted at quit) never brings it back.
    if (!sessions.has(sessionId)) return json(res, 404, { error: "not found" });
    const body = await readBody(req, ARTIFACT_MAX_BYTES);
    if (body === undefined) return tooLarge(req, res);
    if (parse(body) === undefined) return json(res, 400, { error: "invalid JSON" });
    const key = `${sessionId}/${artifactId}`;
    dropArtifact(key);
    const size = Buffer.byteLength(body);
    for (const oldest of artifacts.keys()) {
      if (artifactBytes + size <= ARTIFACTS_TOTAL_BYTES) break;
      dropArtifact(oldest);
    }
    artifacts.set(key, { body, size, at: now() });
    artifactBytes += size;
    empty(res, 204);
  }

  /** M3, app: `GET …/artifacts/:artifactId` (initData, 24 h). */
  function appArtifact(req: IncomingMessage, res: ServerResponse, sessionId: string, artifactId: string) {
    const user = appUser(req);
    if (user === undefined) return empty(res, 401);
    if (req.method !== "GET") return empty(res, 405, { allow: "GET" });
    if (!getLimit.allow(String(user), now())) return empty(res, 429, { "retry-after": "1" });
    const found = artifactOf(`${sessionId}/${artifactId}`);
    if (!found) return json(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(found.body);
  }

  /** M2, app: `POST …/sessions/:id/actions` (fresh initData) and `GET …/actions/:id`. */
  async function appActions(req: IncomingMessage, res: ServerResponse, sessionId: string, actionId?: string) {
    if (actionId !== undefined) {
      const user = appUser(req);
      if (user === undefined) return empty(res, 401);
      if (req.method !== "GET") return empty(res, 405, { allow: "GET" });
      if (!getLimit.allow(String(user), now())) return empty(res, 429, { "retry-after": "1" });
      const entry = actions.get(sessionId)?.get(actionId);
      if (entry) expireIfDue(sessionId, entry);
      return entry ? json(res, 200, actionEvent(sessionId, entry)) : json(res, 404, { error: "not found" });
    }
    const user = appUser(req, ACTION_MAX_AGE_SEC);
    if (user === undefined) return empty(res, 401);
    if (req.method !== "POST") return empty(res, 405, { allow: "POST" });
    if (!actLimit.allow(String(user), now())) return empty(res, 429, { "retry-after": "10" });
    const stored = sessions.get(sessionId);
    if (!stored) return json(res, 404, { error: "not found" });
    if (now() - stored.receivedAt > ONLINE_MS) return json(res, 409, { error: "the session is offline" });
    // rv-54: its last snapshot said publishing ended (telegram off): nobody takes actions there.
    if (stored.snapshot.accepting === false) return json(res, 409, { error: "this session stopped publishing" });
    const raw = await readBody(req, ACTION_BODY_MAX);
    if (raw === undefined) return tooLarge(req, res);
    const body = parse(raw);
    const problem = actionProblem(body);
    if (problem) return json(res, 400, { error: problem });
    // rv-55: closing the goal takes the operator, just now: a sign-in at most 10 min old (Telegram's signed auth_date).
    if (isGoalComplete(body) && appUser(req, CLOSE_GOAL_MAX_AGE_SEC) === undefined) return json(res, 401, { error: "sign in again" });
    const request = actionOf(body as Record<string, unknown>);
    let list = actions.get(sessionId);
    if (!list) actions.set(sessionId, (list = new Map()));
    const known = list.get(request.id);
    if (known) expireIfDue(sessionId, known);
    if (known) return json(res, 202, { id: request.id, status: known.status, ...(known.message ? { message: known.message } : {}) });
    list.set(request.id, { action: { ...request, userId: user, queuedAt: now() }, status: "queued", at: now() });
    wake(sessionId);
    json(res, 202, { id: request.id, status: "queued" });
  }

  /**
   * MA-19, app: `DELETE …/sessions/:id` (`id`) and `POST …/sessions/clear-offline`: offline sessions only, by the relay's
   * clock now (the app's list may be stale: 409 for one back online). Synchronous from the check to the removal: a PUT
   * can't come in between.
   */
  function appForget(req: IncomingMessage, res: ServerResponse, id?: string) {
    const user = appUser(req);
    if (user === undefined) return empty(res, 401);
    if (!removeLimit.allow(String(user), now())) return empty(res, 429, { "retry-after": "10" });
    const at = now();
    const offline = (stored: Stored) => at - stored.receivedAt > ONLINE_MS;
    if (id === undefined) {
      const removed = [...sessions].filter(([, stored]) => offline(stored));
      for (const [gone, stored] of removed) drop(gone, stored);
      return json(res, 200, { removed: removed.map(([gone]) => gone) });
    }
    const stored = sessions.get(id);
    if (!stored) return json(res, 404, { error: "not found" });
    if (!offline(stored)) return json(res, 409, { error: "the session is online" });
    drop(id, stored);
    empty(res, 204);
  }

  /** rv-67: a method the route doesn't take: 405 with all it takes, after auth (401 first, as everywhere). */
  function appNotAllowed(req: IncomingMessage, res: ServerResponse, allow: string) {
    if (appUser(req) === undefined) return empty(res, 401);
    empty(res, 405, { allow });
  }

  async function app(req: IncomingMessage, res: ServerResponse, rest: string) {
    const user = appUser(req);
    if (user === undefined) return empty(res, 401);
    if (req.method !== "GET") return empty(res, 405, { allow: "GET" });
    if (!getLimit.allow(String(user), now())) return empty(res, 429, { "retry-after": "1" });
    if (rest === "events") return events(res, user);
    if (rest === "sessions") {
      const at = now();
      return json(res, 200, [...sessions].map(([id, stored]) => summary(id, stored, at)).sort((a, b) => b.updatedAt - a.updatedAt));
    }
    const id = decodeURIComponent(rest.slice("sessions/".length));
    const stored = sessions.get(id);
    if (!stored) return json(res, 404, { error: "not found" });
    // MA-7: the stamp first, then the snapshot as Pi sent it (an object: spliced, not parsed again).
    const head = JSON.stringify(stamp(stored, now())).slice(0, -1);
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(`${head},${stored.raw.slice(1)}`);
  }

  function staticFile(req: IncomingMessage, res: ServerResponse, path: string) {
    const file = web.get(path === "/index.html" ? "/" : path);
    if (!file) return json(res, 404, { error: "not found" });
    if (req.method !== "GET" && req.method !== "HEAD") return empty(res, 405, { allow: "GET, HEAD" });
    const headers = { "content-type": file.type, "cache-control": "no-cache", etag: file.etag };
    if (req.headers["if-none-match"] === file.etag) return void res.writeHead(304, headers).end();
    res.writeHead(200, { ...headers, "content-length": String(file.body.length) }).end(req.method === "HEAD" ? undefined : file.body);
  }

  /** The path's template for the log: never the session id, a query, a header or a body. */
  function route(path: string): { template: string; run: (req: IncomingMessage, res: ServerResponse) => unknown } {
    if (path === "/healthz") return { template: "/healthz", run: (_req, res) => void res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).end("ok\n") };
    const artifact = /^\/api\/v1\/(pi|app)\/sessions\/([^/]+)\/artifacts\/([^/]+)$/.exec(path);
    if (artifact) {
      const [side, id, artifactId] = [artifact[1], decodeURIComponent(artifact[2]), decodeURIComponent(artifact[3])];
      const valid = SESSION_ID.test(id) && ACTION_ID.test(artifactId);
      return {
        template: `/api/v1/${side}/sessions/:sessionId/artifacts/:artifactId`,
        run: (req, res) => (!valid ? json(res, 404, { error: "not found" }) : side === "pi" ? piArtifact(req, res, id, artifactId) : appArtifact(req, res, id, artifactId)),
      };
    }
    const piAct = /^\/api\/v1\/pi\/sessions\/([^/]+)\/actions(?:\/([^/]+)\/result)?$/.exec(path);
    if (piAct) {
      const [id, actionId] = [decodeURIComponent(piAct[1]), piAct[2] === undefined ? undefined : decodeURIComponent(piAct[2])];
      const valid = SESSION_ID.test(id) && (actionId === undefined || ACTION_ID.test(actionId));
      return { template: `/api/v1/pi/sessions/:sessionId/actions${actionId === undefined ? "" : "/:actionId/result"}`, run: (req, res) => (valid ? piActions(req, res, id, actionId) : json(res, 404, { error: "not found" })) };
    }
    const appAct = /^\/api\/v1\/app\/sessions\/([^/]+)\/actions(?:\/([^/]+))?$/.exec(path);
    if (appAct) {
      const [id, actionId] = [decodeURIComponent(appAct[1]), appAct[2] === undefined ? undefined : decodeURIComponent(appAct[2])];
      const valid = SESSION_ID.test(id) && (actionId === undefined || ACTION_ID.test(actionId));
      return { template: `/api/v1/app/sessions/:sessionId/actions${actionId === undefined ? "" : "/:actionId"}`, run: (req, res) => (valid ? appActions(req, res, id, actionId) : json(res, 404, { error: "not found" })) };
    }
    const pi = /^\/api\/v1\/pi\/sessions\/([^/]+)$/.exec(path);
    if (pi) {
      const id = decodeURIComponent(pi[1]);
      return { template: "/api/v1/pi/sessions/:sessionId", run: (req, res) => (SESSION_ID.test(id) ? piSession(req, res, id) : json(res, 404, { error: "not found" })) };
    }
    if (path === "/api/v1/app/sessions") return { template: path, run: (req, res) => app(req, res, "sessions") };
    if (path === "/api/v1/app/events") return { template: path, run: (req, res) => app(req, res, "events") };
    const one = /^\/api\/v1\/app\/sessions\/([^/]+)$/.exec(path);
    // MA-19: POST is clear-offline's (no session takes a POST here), DELETE removes one; a session so named still reads.
    if (one && SESSION_ID.test(decodeURIComponent(one[1]))) {
      const clear = one[1] === "clear-offline";
      return {
        template: clear ? "/api/v1/app/sessions/clear-offline" : "/api/v1/app/sessions/:sessionId",
        run: (req, res) => (req.method === "GET" ? app(req, res, `sessions/${one[1]}`) : req.method === "DELETE" ? appForget(req, res, decodeURIComponent(one[1]))
          : req.method === "POST" && clear ? appForget(req, res) : appNotAllowed(req, res, clear ? "GET, DELETE, POST" : "GET, DELETE")),
      };
    }
    if (web.has(path) || path === "/index.html") return { template: path, run: (req, res) => staticFile(req, res, path) };
    return { template: "*", run: (_req, res) => json(res, 404, { error: "not found" }) };
  }

  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    let path = "/";
    try {
      path = new URL(req.url ?? "/", "http://relay").pathname;
    } catch {}
    let found: ReturnType<typeof route>;
    try {
      found = route(path);
    } catch {
      found = { template: "*", run: (_req, out) => json(out, 400, { error: "bad path" }) };
    }
    const started = now();
    res.on("close", () => log(`${new Date().toISOString()} ${req.method} ${found.template} ${res.statusCode} ${now() - started}ms`));
    Promise.resolve(found.run(req, res)).catch(() => {
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
    });
  });
  const timer = setInterval(sweep, options.sweepMs ?? SWEEP_MS);
  timer.unref();
  return {
    server,
    sweep,
    close: () => new Promise<void>((resolve) => {
      clearInterval(timer);
      for (const { res } of streams) res.end();
      for (const list of waiters.values()) for (const done of [...list]) done([]);
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}
