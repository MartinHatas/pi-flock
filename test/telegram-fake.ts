// TG-1: a local fake Telegram Bot API for the telegram tests. `/bot<TOKEN>/<method>` with a JSON body, like api.telegram.org.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { FAKE } from "./fake-secrets.ts";
import { DEFAULT_NOTIFY, type NotifySettings } from "../miniapp/shared/notify.ts";

/** Not a real token: shaped like one, so redaction is tested on the real format. */
export const FAKE_TOKEN = FAKE.telegramTest;

export type FakeRequest = { token: string; method: string; params: any; contentType?: string; at?: number; closed?: number };
/** A method's handler: the JSON reply body, or a raw `{ status, text, headers? }` reply, or never (`"hang"`). */
type Reply = object | { status: number; text: string; headers?: Record<string, string> } | "hang";
export type FakeBotApi = {
  baseUrl: string;
  requests: FakeRequest[];
  /** Override a method; the default getMe / getUpdates / sendMessage stay otherwise. */
  on(method: string, handler: (params: any, req: FakeRequest) => Reply | Promise<Reply>): void;
  /** Queue an update for getUpdates; `update_id` is assigned in order. */
  push(update: object): void;
  /** The highest offset getUpdates was called with: every update below it is confirmed. */
  confirmedOffset(): number;
  /** The most getUpdates requests open at once (a closed connection counts as done): one poller means 1. */
  maxPolls(): number;
  /** Delay the offset confirmation (getUpdates with timeout 0) by this many ms. */
  slowConfirm(ms: number): void;
  /** getUpdates with nothing new holds up to min(timeout, ms) before it answers []; 100 ms by default (fast tests). */
  hold(ms: number): void;
  /** getUpdates requests open now. */
  polls(): number;
  /** TG-3: forum topics by thread id, and the messages sent or edited (by message_id). */
  topics: Map<number, { name: string; icon_color?: number; closed: boolean }>;
  messages: Map<number, { chat_id: number; message_thread_id?: number; text: string; pinned?: boolean; disable_notification?: boolean; parse_mode?: string }>;
  /** The user deletes a message (the pinned card, say). */
  deleteMessage(id: number): void;
  /** The next `n` getUpdates calls get 409 Conflict, as when another poller uses the token. */
  conflict(n: number): void;
  close(): Promise<void>;
};

export const privateMessage = (text: string, from = { id: 42, username: "hat" }, chatId = from.id) =>
  ({ message: { message_id: 1, date: Math.floor(Date.now() / 1000), text, from: { is_bot: false, first_name: "Hat", ...from }, chat: { id: chatId, type: "private" } } });

/** A private message in a topic (`message_thread_id`). */
export const topicMessage = (text: string, threadId: number, from = { id: 42, username: "hat" }) => {
  const update = privateMessage(text, from);
  return { message: { ...update.message, message_thread_id: threadId, is_topic_message: true } };
};

export const groupMessage = (text: string, from = { id: 42, username: "hat" }) =>
  ({ message: { message_id: 1, date: Math.floor(Date.now() / 1000), text, from: { is_bot: false, first_name: "Hat", ...from }, chat: { id: -100123, type: "supergroup", title: "g" } } });

/** JSON, or (TG-4's sendDocument) multipart form data: fields as strings, a file as `{ name, content }`. */
async function parseBody(body: Buffer, contentType: string | undefined): Promise<any> {
  if (!body.length) return {};
  if (!contentType?.startsWith("multipart/form-data")) return JSON.parse(body.toString("utf8"));
  const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
  const params: Record<string, unknown> = {};
  for (const [key, value] of form) params[key] = typeof value === "string" ? value : { name: (value as File).name, content: await (value as File).text() };
  return params;
}

/** Telegram's HTML: b, i, u, s, code, pre and a only, balanced, entities written out. */
function badHtml(text: string): boolean {
  const stack: string[] = [];
  for (const [tag, close, name] of text.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (!["b", "i", "u", "s", "code", "pre", "a"].includes(name)) return true;
    if (close) {
      if (stack.pop() !== name) return true;
    } else stack.push(name);
    void tag;
  }
  return stack.length > 0 || /&(?![a-z]+;|#\d+;)/.test(text) || /<(?![a-z/])/.test(text);
}

export async function fakeBotApi(): Promise<FakeBotApi> {
  const requests: FakeRequest[] = [];
  const updates: Array<{ update_id: number }> = [];
  let nextId = 1000;
  let confirmed = 0;
  let polls = 0;
  let maxPolls = 0;
  let confirmDelay = 0;
  let conflicts = 0;
  let holdMs = 100;
  const topics: FakeBotApi["topics"] = new Map();
  const messages: FakeBotApi["messages"] = new Map();
  let nextThread = 100;
  let nextMessage = 5000;
  const bad = (description: string) => ({ ok: false, error_code: 400, description: `Bad Request: ${description}` });
  const handlers = new Map<string, (params: any, req: FakeRequest) => Reply | Promise<Reply>>();
  const ok = (result: unknown) => ({ ok: true, result });
  handlers.set("getMe", () => ok({ id: 777, is_bot: true, first_name: "flock", username: "flock27_bot" }));
  handlers.set("sendMessage", (params) => {
    const thread = params.message_thread_id;
    // Threads from 100 up are the fake's own topics: gone from `topics`, they were deleted.
    if (thread !== undefined && thread >= 100 && !topics.has(thread)) return bad("message thread not found");
    if (thread !== undefined && topics.get(thread)?.closed) return bad("TOPIC_CLOSED");
    if (params.parse_mode === "HTML" && badHtml(params.text)) return bad("can't parse entities: unsupported start tag");
    if ([...(params.text ?? "")].length > 4096) return bad("message is too long");
    const message_id = nextMessage++;
    messages.set(message_id, { chat_id: params.chat_id, message_thread_id: params.message_thread_id, text: params.text, disable_notification: params.disable_notification, parse_mode: params.parse_mode });
    return ok({ message_id, chat: { id: params.chat_id, type: "private" }, text: params.text });
  });
  handlers.set("sendDocument", (params) => {
    const message_id = nextMessage++;
    messages.set(message_id, { chat_id: Number(params.chat_id), message_thread_id: params.message_thread_id ? Number(params.message_thread_id) : undefined, text: params.caption ?? "" });
    return ok({ message_id, chat: { id: Number(params.chat_id), type: "private" } });
  });
  handlers.set("createForumTopic", (params) => {
    if (!params.name || params.name.length > 128) return bad("TOPIC_NAME_INVALID");
    const id = nextThread++;
    topics.set(id, { name: params.name, icon_color: params.icon_color, closed: false });
    return ok({ message_thread_id: id, name: params.name, icon_color: params.icon_color ?? 7322096 });
  });
  for (const [method, closed] of [["closeForumTopic", true], ["reopenForumTopic", false]] as const) {
    handlers.set(method, (params) => {
      const topic = topics.get(params.message_thread_id);
      if (!topic) return bad("TOPIC_ID_INVALID");
      if (topic.closed === closed) return bad("TOPIC_NOT_MODIFIED");
      topic.closed = closed;
      return ok(true);
    });
  }
  // TG-5: reactions and button answers, recorded in `requests` like everything else.
  handlers.set("editForumTopic", (params) => {
    const topic = topics.get(params.message_thread_id);
    if (!topic) return bad("TOPIC_ID_INVALID");
    if (topic.name === params.name) return bad("TOPIC_NOT_MODIFIED");
    topic.name = params.name;
    return ok(true);
  });
  handlers.set("setMessageReaction", () => ok(true));
  handlers.set("answerCallbackQuery", () => ok(true));
  handlers.set("pinChatMessage", (params) => {
    const message = messages.get(params.message_id);
    if (!message) return bad("message to pin not found");
    message.pinned = true;
    return ok(true);
  });
  handlers.set("editMessageText", (params) => {
    const message = messages.get(params.message_id);
    if (!message) return bad("message to edit not found");
    if (message.text === params.text) return bad("message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message");
    message.text = params.text;
    message.parse_mode = params.parse_mode;
    return ok({ message_id: params.message_id, text: params.text });
  });
  handlers.set("getUpdates", async (params) => {
    if (conflicts > 0) {
      conflicts--;
      return { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running" };
    }
    const offset = params.offset ?? 0;
    if (!params.timeout && confirmDelay) await new Promise((resolve) => setTimeout(resolve, confirmDelay));
    confirmed = Math.max(confirmed, offset);
    // A long poll, held by the clock like Telegram's: answers by `timeout` s, capped by holdMs (100 ms keeps tests fast).
    for (const started = Date.now(); ;) {
      const found = updates.filter((update) => update.update_id >= offset).slice(0, params.limit ?? 100);
      if (found.length || Date.now() - started >= Math.min((params.timeout ?? 0) * 1000, holdMs) - 20) return ok(found);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const match = req.url?.match(/^\/bot([^/]+)\/(\w+)$/);
    const chunks: Buffer[] = [];
    // rv-55: a client that goes mid-body (a stopped session aborting its call) ends the read with "aborted": that is the
    // client's choice, not the fake's failure (it was an unhandled rejection at teardown).
    try {
      for await (const chunk of req) chunks.push(chunk as Buffer);
    } catch {
      return void res.destroy();
    }
    const body = Buffer.concat(chunks);
    if (!match) return void res.writeHead(404).end("not found");
    const contentType = req.headers["content-type"];
    const request: FakeRequest = { token: decodeURIComponent(match[1]), method: match[2], params: await parseBody(body, contentType), contentType };
    requests.push(request);
    // wo-9: when it arrived and when it was answered (or its client went), for assertions on recorded events.
    request.at = Date.now();
    res.on("close", () => (request.closed = Date.now()));
    if (request.method === "getUpdates") {
      maxPolls = Math.max(maxPolls, ++polls);
      res.on("close", () => polls--);
    }
    const handler = handlers.get(request.method);
    const reply: Reply = handler ? await handler(request.params, request) : { ok: false, error_code: 404, description: "Not Found: method not found" };
    if (reply === "hang") return;
    if ("status" in reply && "text" in reply) return void res.writeHead(reply.status as number, { "content-type": "text/html", ...(reply as any).headers }).end(reply.text);
    res.writeHead("ok" in reply && reply.ok === false ? (reply as any).error_code ?? 400 : 200, { "content-type": "application/json" }).end(JSON.stringify(reply));
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    on: (method, handler) => void handlers.set(method, handler),
    push: (update) => void updates.push({ update_id: nextId++, ...update }),
    confirmedOffset: () => confirmed,
    maxPolls: () => maxPolls,
    slowConfirm: (ms) => void (confirmDelay = ms),
    conflict: (n) => void (conflicts = n),
    hold: (ms) => void (holdMs = ms),
    topics,
    messages,
    deleteMessage: (id) => void messages.delete(id),
    polls: () => polls,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

/**
 * Poller timings for tests: fast heartbeats and checks; staleMs well above any heartbeat lag a loaded machine shows (a
 * stale owner would be taken over and its successor wait out a 25 s deadline: tests that need a short stale set their own).
 */
/** TG-10: the modes from before it (an event line silent, every lead reply rings), for tests of the sending itself. */
export const SEND_ALL: NotifySettings = { kinds: { ...DEFAULT_NOTIFY.kinds, "lead-reply": "ring", events: "silent" }, quiet: null };

export const FAST = { heartbeatMs: 50, staleMs: 3_000, checkMs: 50, conflictMs: 150, backoffMs: 10, maxBackoffMs: 100, pollSeconds: 25, pollMarginMs: 200, minPollMs: 50, commitStaleMs: 300, closedReplyMs: 600_000 };

/** wo-9: no wait gives up before this; a met condition returns at once, so it costs nothing when the machine is fast. */
const UNTIL_FLOOR_MS = 30_000;

/** Waits until `check` holds; fails after `ms`, never sooner than UNTIL_FLOOR_MS. */
export async function until(check: () => boolean, ms = UNTIL_FLOOR_MS, what = "condition") {
  const limit = Math.max(ms, UNTIL_FLOOR_MS);
  for (const started = Date.now(); !check(); await new Promise((resolve) => setTimeout(resolve, 10))) {
    if (Date.now() - started > limit) throw new Error(`timed out waiting for ${what}`);
  }
}
