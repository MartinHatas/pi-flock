// TG-4: flock's events in the session's Telegram topic (pi-extension/telegram/publisher.ts via command.ts `telegramOut`):
// ringing questions, approvals, review-gate decisions and turn-end replies with their keyboards; silent one-liners;
// long replies as files; one paced, bounded queue per topic; local resolution edits. Plus rv-28's two P2s.
import "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { pairingDone, runTelegram, stopPairing, stopTelegram, telegramIndicator, telegramOut, type TelegramDeps } from "../pi-extension/telegram/command.ts";
import { telegramFailed, telegramFailing, telegramOk } from "../pi-extension/telegram/health.ts";
import { markdownToHtml } from "../pi-extension/telegram/markdown.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { Poller, readLock, stopPoller } from "../pi-extension/telegram/poller.ts";
import type { TopicHost, TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, until, type FakeBotApi } from "./telegram-fake.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const mode = (path: string) => statSync(path).mode & 0o777;

describe("TG-4: what the topic gets", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: string[];
  const ui = { notify: (text: string) => void notes.push(text) };
  const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
  function host(sessionId = "lead-1"): TopicHost {
    const saves: TopicState[] = [];
    return { sessionId, cwd: "/r/api", ticket: () => "ABC-1", card: () => ["card"], summary: () => "🏁 bye", saved: () => saves.at(-1), save: (state) => void saves.push(state) };
  }
  let topicHost: TopicHost;
  const deps = (extra: Partial<TelegramDeps> = {}): TelegramDeps => ({ baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-1", timing: FAST, topic: topicHost, cardEveryMs: 60_000, publish: { gapMs: 20 }, ...extra });
  /** What reached the topic after `on` (the card and its pin aside). */
  const sent = () => api.requests.filter((req) => (req.method === "sendMessage" || req.method === "sendDocument") && !/^<pre>/.test(req.params.text ?? ""));
  const edits = () => api.requests.filter((req) => req.method === "editMessageText" && !/^<pre>/.test(req.params.text ?? ""));
  const outbox = () => JSON.parse(readFileSync(join(dir, "outbox", "lead-1.json"), "utf8"));
  const on = async (extra: Partial<TelegramDeps> = {}) => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-12T00:00:00.000Z" });
    await runTelegram("on", ui, deps(extra));
    assert.equal(telegramIndicator(dir), "on");
  };

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg4-")), "telegram");
    notes = [];
    topicHost = host();
    telegramOk("topic");
    telegramOk("poller");
  });
  afterEach(async () => {
    stopPairing();
    await pairingDone();
    await stopTelegram("reload");
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("a child's question to YOU rings, one button per option and ✍ reply; once per question; answered in the TUI edits it and drops the keyboard", async () => {
    await on();
    const question = { ref: "api/q-2", child: "api", question: "Ship v1 or v2?", options: ["v1", "v2"], freeText: true };
    telegramOut.questions([question], () => "unused");
    await until(() => sent().length === 1);
    const [message] = sent();
    const key = Object.keys(outbox())[0];
    assert.equal(message.params.text, "❓ api: Ship v1 or v2?");
    assert.equal(message.params.disable_notification, false);
    assert.equal(message.params.message_thread_id, [...api.topics.keys()][0]);
    assert.deepEqual(message.params.reply_markup, { inline_keyboard: [
      [{ text: "v1", callback_data: `q:${key}:0` }],
      [{ text: "v2", callback_data: `q:${key}:1` }],
      [{ text: "✍ reply", callback_data: `q:${key}:reply` }],
    ] });
    const entry = outbox()[key];
    assert.deepEqual([entry.kind, entry.ref, entry.open], ["question", "api/q-2", true]);
    assert.equal(typeof entry.messageId, "number");
    assert.equal(mode(join(dir, "outbox", "lead-1.json")), 0o600);
    telegramOut.questions([question], () => "unused");
    await sleep(100);
    assert.equal(sent().length, 1, "already sent: not again");
    telegramOut.questions([], (ref) => (ref === "api/q-2" ? "✓ answered in TUI: v2" : "?"));
    await until(() => edits().length === 1);
    const [edit] = edits();
    assert.equal(edit.params.message_id, entry.messageId);
    assert.equal(edit.params.text, "❓ api: Ship v1 or v2?\n\n✓ answered in TUI: v2");
    assert.equal(edit.params.reply_markup, undefined, "no reply_markup: the keyboard goes");
    assert.equal(outbox()[key].open, false);
  });

  it("at most 8 options, each label at most 40 characters; callback_data stays within 64 bytes whatever the ids", async () => {
    await on();
    const long = "x".repeat(300);
    telegramOut.questions([{ ref: `${long}/q-${long}`, child: long, question: "pick", options: Array.from({ length: 12 }, (_, i) => `${i} ${"option ".repeat(20)}`), freeText: false }], () => "");
    await until(() => sent().length === 1);
    const keyboard = sent()[0].params.reply_markup.inline_keyboard.flat();
    assert.equal(keyboard.length, 8, "8 options, no reply button without free text");
    for (const button of keyboard) {
      assert.ok([...button.text].length <= 40, button.text);
      assert.ok(Buffer.byteLength(button.callback_data) <= 64, button.callback_data);
    }
  });

  it("a launch approval rings with ✅ yes / ❌ no; approved in the TUI edits it", async () => {
    await on();
    telegramOut.ask("approval", "launch-1", "🛂 Launch api (repo)?");
    await until(() => sent().length === 1);
    const key = Object.keys(outbox())[0];
    assert.equal(sent()[0].params.disable_notification, false);
    assert.deepEqual(sent()[0].params.reply_markup, { inline_keyboard: [[{ text: "✅ yes", callback_data: `a:${key}:y` }, { text: "❌ no", callback_data: `a:${key}:n` }]] });
    telegramOut.done("launch-1", "✓ approved in TUI");
    await until(() => edits().length === 1);
    assert.equal(edits()[0].params.text, "🛂 Launch api (repo)?\n\n✓ approved in TUI");
  });

  it("a review-gate decision rings with review / skip / leave to me", async () => {
    await on();
    telegramOut.ask("gate", "review-3", "🙋 Review api · wo-2?");
    await until(() => sent().length === 1);
    const key = Object.keys(outbox())[0];
    assert.deepEqual(sent()[0].params.reply_markup.inline_keyboard, [[
      { text: "🦉 review", callback_data: `g:${key}:review` },
      { text: "⏭ skip", callback_data: `g:${key}:skip` },
      { text: "🙋 leave to me", callback_data: `g:${key}:user` },
    ]]);
    assert.equal(outbox()[key].kind, "gate");
  });

  it("resolved before it went out: never sent", async () => {
    await on({ publish: { gapMs: 300 } });
    telegramOut.event("first");
    telegramOut.ask("approval", "launch-9", "🛂 Launch web?");
    telegramOut.done("launch-9", "✓ approved in TUI");
    await sleep(800);
    assert.deepEqual(sent().map((req) => req.params.text), ["first"]);
  });

  it("the lead's reply at the end of a turn rings, as Telegram HTML; rejected HTML goes again as plain text", async () => {
    await on();
    telegramOut.reply("**Done**: see `api` <now>");
    await until(() => sent().length === 1);
    assert.deepEqual([sent()[0].params.text, sent()[0].params.parse_mode, sent()[0].params.disable_notification], ["<b>Done</b>: see <code>api</code> &lt;now&gt;", "HTML", false]);
    let first = true;
    api.on("sendMessage", (params) => {
      if (first && params.parse_mode === "HTML") {
        first = false;
        return { ok: false, error_code: 400, description: "Bad Request: can't parse entities: unsupported start tag" };
      }
      return { ok: true, result: { message_id: 7000, chat: { id: params.chat_id } } };
    });
    telegramOut.reply("**odd** reply");
    await until(() => sent().length === 3);
    assert.deepEqual([sent()[2].params.text, sent()[2].params.parse_mode], ["**odd** reply", undefined]);
  });

  it("over 4096 characters: a .md document with the first line as its caption", async () => {
    await on();
    const long = `# Summary of the run\n\n${"word ".repeat(1500)}`;
    telegramOut.reply(long);
    await until(() => sent().length === 1);
    const [doc] = sent();
    assert.equal(doc.method, "sendDocument");
    assert.equal(doc.params.caption, "Summary of the run");
    assert.equal(doc.params.disable_notification, "false");
    assert.equal(doc.params.document.name, "reply.md");
    assert.equal(doc.params.document.content, long);
  });

  it("flock events: silent one-liners", async () => {
    await on();
    telegramOut.event("api ✓ reported done on order 3 · feat/x@abc1234");
    await until(() => sent().length === 1);
    assert.deepEqual([sent()[0].params.text, sent()[0].params.disable_notification, sent()[0].params.parse_mode], ["api ✓ reported done on order 3 · feat/x@abc1234", true, undefined]);
  });

  it("one queue: sends at least the gap apart, in order", async () => {
    await on({ publish: { gapMs: 200 } });
    const times: number[] = [];
    api.on("sendMessage", (params) => {
      times.push(Date.now());
      return { ok: true, result: { message_id: 7000 + times.length, chat: { id: params.chat_id } } };
    });
    for (const text of ["a", "b", "c"]) telegramOut.event(text);
    await until(() => times.length === 3, 3_000);
    assert.deepEqual(sent().map((req) => req.params.text), ["a", "b", "c"]);
    assert.ok(times[1] - times[0] >= 190 && times[2] - times[1] >= 190, `${times[1] - times[0]}, ${times[2] - times[1]}`);
  });

  it("bounded: when full the oldest silent items go first, ringing ones never; the drop is logged", async () => {
    await on({ publish: { gapMs: 0, max: 5 } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    api.on("sendMessage", async (params) => {
      if (++calls === 1) await gate;
      return { ok: true, result: { message_id: 7000 + calls, chat: { id: params.chat_id } } };
    });
    telegramOut.event("blocker");
    await until(() => calls === 1);
    for (let i = 0; i < 4; i++) telegramOut.event(`silent ${i}`);
    for (let i = 0; i < 3; i++) telegramOut.ask("approval", `launch-${i}`, `ring ${i}`);
    for (let i = 4; i < 6; i++) telegramOut.event(`silent ${i}`);
    release();
    await until(() => sent().length >= 6, 3_000);
    await sleep(200);
    const texts = sent().map((req) => req.params.text);
    for (let i = 0; i < 3; i++) assert.ok(texts.includes(`ring ${i}`), `ring ${i} kept`);
    assert.ok(texts.length <= 6, texts.join(" | "));
    assert.ok(!texts.includes("silent 0"), "the oldest silent one went first");
    assert.match(readFileSync(join(dir, "telegram.log"), "utf8"), /dropped \d+ silent/);
  });

  it("nothing is sent while off, unpaired, or in a child pane", async () => {
    telegramOut.event("unpaired");
    telegramOut.ask("approval", "launch-1", "x");
    await on();
    await runTelegram("off", ui, deps());
    telegramOut.event("off");
    telegramOut.questions([{ ref: "api/q-1", child: "api", question: "?", options: [], freeText: true }], () => "");
    telegramOut.reply("off reply");
    await sleep(200);
    assert.equal(sent().length, 0);
    await runTelegram("on", ui, deps());
    process.env.PI_SUBAGENT_SESSION = "/tmp/child.jsonl";
    try {
      telegramOut.event("child");
      await sleep(200);
      assert.equal(sent().filter((req) => req.params.text === "child").length, 0);
    } finally {
      delete process.env.PI_SUBAGENT_SESSION;
    }
  });

  it("quit flushes what is queued before the topic closes; reload drops it", async () => {
    await on({ publish: { gapMs: 100 } });
    for (const text of ["q1", "q2", "q3"]) telegramOut.event(text);
    await stopTelegram("quit");
    const order = api.requests.map((req) => (req.method === "sendMessage" ? req.params.text : req.method));
    assert.ok(order.indexOf("q3") >= 0 && order.indexOf("q3") < order.indexOf("closeForumTopic"), order.join(" | "));
    topicHost = host("lead-2");
    await on({ sessionId: "lead-2", publish: { gapMs: 300 } });
    for (const text of ["r1", "r2", "r3"]) telegramOut.event(text);
    await stopTelegram("reload");
    await sleep(800);
    assert.ok(!sent().some((req) => req.params.text === "r3"), "dropped on reload");
  });

  it("errors are redacted, set the health flag and never throw", async () => {
    await on();
    api.on("sendMessage", () => ({ ok: false, error_code: 500, description: `boom ${FAKE_TOKEN}` }));
    telegramOut.event("fails");
    await until(() => telegramFailing(), 3_000, "health flag");
    assert.equal(telegramIndicator(dir), "error");
    assert.ok(!readFileSync(join(dir, "telegram.log"), "utf8").includes(FAKE_TOKEN));
    assert.ok(notes.every((note) => !note.includes(FAKE_TOKEN)));
  });
});

describe("TG-4: Markdown to Telegram HTML", () => {
  it("bold, italic, code, pre, links; everything else escaped", () => {
    assert.equal(markdownToHtml("**b** and __b__, *i* and _i_"), "<b>b</b> and <b>b</b>, <i>i</i> and <i>i</i>");
    assert.equal(markdownToHtml("`a < b` & [site](https://x.dev/a?b=1&c=2)"), `<code>a &lt; b</code> &amp; <a href="https://x.dev/a?b=1&amp;c=2">site</a>`);
    assert.equal(markdownToHtml("```ts\nconst a = 1 < 2;\n```\n## Head"), `<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>\n<b>Head</b>`);
    assert.equal(markdownToHtml("no **formatting** inside `**code**`"), "no <b>formatting</b> inside <code>**code**</code>");
    assert.equal(markdownToHtml("snake_case_name and 2*3*4"), "snake_case_name and 2*3*4");
    assert.equal(markdownToHtml("<script>alert(1)</script>"), "&lt;script&gt;alert(1)&lt;/script&gt;");
    assert.equal(markdownToHtml("[x](javascript:alert(1))"), "[x](javascript:alert(1))", "only http(s) links");
  });
});

describe("rv-28 P2s", () => {
  let api: FakeBotApi;
  let dir: string;
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg4-")), "telegram");
    telegramOk("topic");
    telegramOk("poller");
  });
  afterEach(async () => {
    await stopTelegram("reload");
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("1: two `on` in the same tick share one topic session: one topic, one card", async () => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-12T00:00:00.000Z" });
    const saves: TopicState[] = [];
    const topic: TopicHost = { sessionId: "lead-1", cwd: "/r/api", ticket: () => undefined, card: () => ["card"], summary: () => "", saved: () => saves.at(-1), save: (state) => void saves.push(state) };
    let lookups = 0;
    const token = async () => {
      lookups++;
      await sleep(30);
      return { source: "keychain" as const, token: FAKE_TOKEN };
    };
    const deps = { baseUrl: api.baseUrl, dir, token, sessionId: "lead-1", timing: FAST, topic, cardEveryMs: 60_000 };
    const ui = { notify: () => {} };
    await Promise.all([runTelegram("on", ui, deps), runTelegram("on", ui, deps)]);
    assert.equal(lookups, 1);
    assert.equal(api.requests.filter((req) => req.method === "createForumTopic").length, 1);
    assert.equal(api.requests.filter((req) => req.method === "pinChatMessage").length, 1);
  });

  it("2: a poller that lost the lock (or stopped) clears its failure: the switch doesn't stay red", async () => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-12T00:00:00.000Z" });
    let calls = 0;
    api.on("getUpdates", async () => {
      if (++calls === 1) return { status: 502, text: "bad gateway" };
      // The next poll hangs; meanwhile another poller takes the lock, and the heartbeat sees it.
      const lock = readLock(dir)!;
      writeFileSync(join(dir, "poller.lock"), JSON.stringify({ ...lock, sessionId: "b", instance: "other", generation: (lock.generation ?? 0) + 1, heartbeatAt: Date.now() }));
      return "hang";
    });
    const poller = new Poller({ client: createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }), sessionId: "a", dir, timing: FAST }).start();
    await until(() => calls >= 1 && telegramFailing(), 3_000, "failed");
    // The lock goes to another poller before a good poll: lose() must clear it.
    await until(() => calls >= 2 && !poller.isOwner, 3_000, "lost");
    assert.equal(telegramFailing(), false);
    telegramFailed("poller");
    await poller.stop();
    assert.equal(telegramFailing(), false, "stop clears it too");
    assert.ok(existsSync(join(dir, "poller.lock")));
  });
});
