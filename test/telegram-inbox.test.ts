// TG-2: routing allowed updates into session inboxes (pi-extension/telegram/inbox.ts, poller.ts), the drop log and readInbox.
import "./helpers.ts";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { appendToInbox, closeTopic, readInbox, readTopics, registerTopic, UNROUTED } from "../pi-extension/telegram/inbox.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { Poller } from "../pi-extension/telegram/poller.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, groupMessage, privateMessage, topicMessage, until, type FakeBotApi } from "./telegram-fake.ts";

const mode = (path: string) => statSync(path).mode & 0o777;
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

describe("Telegram routing and inboxes (TG-2)", () => {
  let api: FakeBotApi;
  let dir: string;
  let poller: Poller | undefined;
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg2-")), "telegram");
    savePairing(dir, { userId: 42, chatId: 42, username: "hat", pairedAt: new Date().toISOString() });
    registerTopic(dir, 11, { sessionId: "s1", cwd: "/r/a", title: "ABC-1 · a", chatId: 42 });
    registerTopic(dir, 12, { sessionId: "s2", cwd: "/r/b", title: "ABC-2 · b", chatId: 42 });
    closeTopic(dir, 12);
  });
  afterEach(async () => {
    await poller?.stop();
    poller = undefined;
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  const run = () => (poller = new Poller({ client: createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }), sessionId: "lead", dir, timing: FAST }).start());
  const inbox = (name: string) => join(dir, "inbox", `${name}.jsonl`);

  it("routes: registerTopic opens, closeTopic closes, one 0600 file each (rv-35); an older topics.json still reads, a route file wins", () => {
    assert.deepEqual(readTopics(dir), {
      11: { sessionId: "s1", cwd: "/r/a", title: "ABC-1 · a", state: "open", chatId: 42 },
      12: { sessionId: "s2", cwd: "/r/b", title: "ABC-2 · b", state: "closed", chatId: 42 },
    });
    assert.equal(mode(join(dir, "topics", "11.json")), 0o600);
    assert.equal(mode(join(dir, "topics")), 0o700);
    writeFileSync(join(dir, "topics.json"), JSON.stringify({ 12: { sessionId: "old", cwd: "/r/o", title: "o", state: "open" }, 30: { sessionId: "legacy", cwd: "/r/l", title: "l", state: "open" } }));
    assert.equal(readTopics(dir)[12].state, "closed", "the route file wins");
    assert.equal(readTopics(dir)[30].sessionId, "legacy");
    closeTopic(dir, 30);
    assert.equal(readTopics(dir)[30].state, "closed");
  });

  it("routes by thread: open session, unknown and closed threads to _unrouted, no thread to the one session publishing (TG-2c); buttons by their message's thread", async () => {
    const button = { callback_query: { id: "cb1", from: { id: 42, is_bot: false, first_name: "Hat" }, data: "ok", message: { message_id: 7, chat: { id: 42, type: "private" }, message_thread_id: 11 } } };
    const reaction = { message_reaction: { chat: { id: 42, type: "private" }, message_id: 7, user: { id: 42 }, date: 1, old_reaction: [], new_reaction: [{ type: "emoji", emoji: "👍" }] } };
    api.push(topicMessage("to s1", 11));          // 1000 → s1
    api.push(topicMessage("unknown", 99));        // 1001 → unrouted
    api.push(topicMessage("closed 1", 12));       // 1002 → unrouted + reply
    api.push(topicMessage("closed 2", 12));       // 1003 → unrouted, no second reply
    api.push(button);                             // 1004 → s1
    api.push(privateMessage("no thread"));        // 1005 → s1, the one session publishing (TG-2c), and a reply in General
    registerTopic(dir, 11, { sessionId: "s1", cwd: "/r/a", title: "ABC-1 · a", chatId: 42, publishing: true, pid: process.pid, generalInput: true });
    api.push(reaction);                           // 1006 → unrouted (reactions carry no thread)
    run();
    await until(() => lines(inbox(UNROUTED)).length === 4, 3_000, "unrouted");
    assert.deepEqual(lines(inbox("s1")).map((update) => update.update_id), [1000, 1004, 1005]);
    assert.equal(lines(inbox("s1"))[2].flock_thread, 11);
    assert.equal(lines(inbox("s1"))[1].callback_query.data, "ok");
    assert.deepEqual(lines(inbox(UNROUTED)).map((update) => update.update_id), [1001, 1002, 1003, 1006]);
    assert.equal(existsSync(inbox("s2")), false, "a closed session gets nothing");
    await until(() => api.requests.some((req) => req.method === "sendMessage"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    await until(() => api.requests.filter((req) => req.method === "sendMessage").length === 2);
    assert.deepEqual(api.requests.filter((req) => req.method === "sendMessage").map((req) => req.params), [{ chat_id: 42, message_thread_id: 12, text: "session not running" }, { chat_id: 42, text: "→ sent to ABC-1 · a" }]);
    for (const file of [inbox("s1"), inbox(UNROUTED), join(dir, "offset.json")]) assert.equal(mode(file), 0o600, file);
    assert.equal(mode(join(dir, "inbox")), 0o700);
  });

  it("drops anyone but the paired user in the paired private chat: no reply, logged without message text", async () => {
    api.push(topicMessage("secret plans from eve", 11, { id: 66, username: "eve" }));
    api.push(groupMessage("secret group text"));
    api.push({ callback_query: { id: "x", from: { id: 66 }, data: "secret-data", message: { chat: { id: 42, type: "private" }, message_thread_id: 11 } } });
    api.push(topicMessage("hello", 11));
    run();
    await until(() => lines(inbox("s1")).length === 1);
    assert.deepEqual(lines(inbox("s1")).map((update) => update.update_id), [1003]);
    assert.equal(existsSync(inbox(UNROUTED)), false);
    assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 0);
    const log = readFileSync(join(dir, "telegram.log"), "utf8");
    assert.equal(mode(join(dir, "telegram.log")), 0o600);
    assert.match(log, /dropped message from=66 chat=private/);
    assert.match(log, /dropped message from=42 chat=supergroup/);
    assert.match(log, /dropped callback_query from=66 chat=private/);
    for (const text of ["secret", "eve", "hello", "plans"]) assert.ok(!log.includes(text), text);
  });

  it("the closed-thread reply is rate-limited per thread", async () => {
    api.push(topicMessage("a", 12));
    run();
    await until(() => api.requests.some((req) => req.method === "sendMessage"));
    api.push(topicMessage("b", 12));
    await until(() => lines(inbox(UNROUTED)).length === 2);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 1);
  });

  it("appendToInbox skips update_ids already written (at-least-once delivery)", () => {
    const u = (id: number) => ({ update_id: id, ...privateMessage(`m${id}`) });
    assert.equal(appendToInbox(dir, "s1", [u(1), u(2)]), 2);
    assert.equal(appendToInbox(dir, "s1", [u(2), u(3)]), 1);
    assert.deepEqual(lines(inbox("s1")).map((update) => update.update_id), [1, 2, 3]);
  });

  it("readInbox returns what is new since its cursor and advances it; a half-written line waits", () => {
    const u = (id: number) => ({ update_id: id, ...privateMessage(`m${id}`) });
    assert.deepEqual(readInbox("s1", dir), []);
    appendToInbox(dir, "s1", [u(1), u(2)]);
    assert.deepEqual(readInbox("s1", dir).map((update) => update.update_id), [1, 2]);
    assert.deepEqual(readInbox("s1", dir), []);
    appendToInbox(dir, "s1", [u(3)]);
    appendFileSync(inbox("s1"), '{"update_id":4,');
    assert.deepEqual(readInbox("s1", dir).map((update) => update.update_id), [3]);
    appendFileSync(inbox("s1"), '"message":{"text":"x"}}\n');
    assert.deepEqual(readInbox("s1", dir).map((update) => update.update_id), [4]);
    assert.equal(mode(join(dir, "inbox", "s1.cursor")), 0o600);
    assert.deepEqual(readInbox("s2", dir), [], "each session has its own cursor");
  });

  it("rv-26: an interrupted append (a partial last line) is cut before the replay: a clean inbox", () => {
    const u = (id: number) => ({ update_id: id, ...privateMessage(`m${id}`) });
    appendToInbox(dir, "s1", [u(1)]);
    appendFileSync(inbox("s1"), '{"update_id":2,"message":{"te');
    assert.equal(appendToInbox(dir, "s1", [u(2), u(3)]), 2);
    assert.deepEqual(lines(inbox("s1")).map((update) => update.update_id), [1, 2, 3]);
    assert.deepEqual(readInbox("s1", dir).map((update) => update.update_id), [1, 2, 3]);
  });

  it("rv-26: readInbox never throws on a bad line: skips it, moves past it, logs it without its text", () => {
    const u = (id: number) => ({ update_id: id, ...privateMessage(`m${id}`) });
    appendToInbox(dir, "s1", [u(1)]);
    appendFileSync(inbox("s1"), "{not json, secret words\n");
    assert.equal(appendToInbox(dir, "s1", [u(1), u(3)]), 1, "de-dup looks past the bad line");
    assert.deepEqual(readInbox("s1", dir).map((update) => update.update_id), [1, 3]);
    assert.deepEqual(readInbox("s1", dir), []);
    const log = readFileSync(join(dir, "telegram.log"), "utf8");
    assert.match(log, /skipped an unreadable line in inbox s1/);
    assert.ok(!log.includes("secret"));
  });

  it("rv-36: a route of another chat, or one without its chat (from before), routes nothing", async () => {
    registerTopic(dir, 21, { sessionId: "other-chat", cwd: "/r/o", title: "o", chatId: 99 });
    writeFileSync(join(dir, "topics.json"), JSON.stringify({ 22: { sessionId: "legacy", cwd: "/r/l", title: "l", state: "open" } }));
    api.push(topicMessage("into 21", 21));
    api.push(topicMessage("into 22", 22));
    run();
    await until(() => lines(inbox(UNROUTED)).length === 2);
    assert.equal(existsSync(inbox("other-chat")), false);
    assert.equal(existsSync(inbox("legacy")), false);
  });

  it("a session id that isn't a safe file name is never a path", async () => {
    registerTopic(dir, 13, { sessionId: "../../evil", cwd: "/r/c", title: "c", chatId: 42 });
    api.push(topicMessage("x", 13));
    run();
    await until(() => lines(inbox(UNROUTED)).length === 1);
    assert.equal(existsSync(join(dir, "..", "evil.jsonl")), false);
  });
});
