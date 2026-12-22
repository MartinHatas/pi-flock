// TG-3: a lead session's Telegram topic (pi-extension/telegram/topic.ts): opt-in lifecycle and the pinned status card,
// against the local fake Bot API; `/fl telegram on|off` and the session hooks (command.ts); the card text (panel.ts).
import { PACKAGE_VERSION, POLLER_PROTO } from "../pi-extension/telegram/poller.ts";
import "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { pairingDone, runTelegram, startTelegram, stopPairing, stopTelegram } from "../pi-extension/telegram/command.ts";
import { readTopics } from "../pi-extension/telegram/inbox.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { stopPoller } from "../pi-extension/telegram/poller.ts";
import { cardHtml, CARD_WIDTH, ICON_COLORS, iconColor, savedTopic, TOPIC_ENTRY, topicTitle, TopicSession, type TopicHost, type TopicState } from "../pi-extension/telegram/topic.ts";
import { setEmoji } from "../pi-extension/subagents/flair.ts";
import { renderFlockPanelLines, telegramCardLines } from "../pi-extension/subagents/panel.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, until, type FakeBotApi } from "./telegram-fake.ts";
import { at, flock, GOAL, NOW, PHASES } from "./quack-fixtures.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const EVERY = 300;
/** wo-3: a supergroup forum's chat id (negative): its topics can be closed and reopened; a private chat's can't. */
const FORUM = -1001234567890;

describe("Telegram topic and pinned card (TG-3)", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: Array<{ text: string; type?: string }>;
  let sessions: TopicSession[];
  const ui = { notify: (text: string, type?: "info" | "warning" | "error") => void notes.push({ text, type }) };
  const client = () => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN });
  /** A lead session's side of the topic: its card text can be changed; saves are recorded and read back. */
  function host(over: Partial<TopicHost> = {}) {
    const saves: TopicState[] = [];
    let card = ["╭─ 🦆 ● flock · no children ─╮", "no goal · 0 unread"];
    const value: TopicHost = {
      sessionId: "lead-1",
      cwd: "/r/api",
      ticket: () => "ABC-1",
      card: () => card,
      summary: () => "🏁 session ended · 1 child closed · 0 open · 0 unread · goal active",
      saved: () => saves.at(-1),
      save: (state) => void saves.push(state),
      ...over,
    };
    return { saves, host: value, setCard: (lines: string[]) => void (card = lines) };
  }
  const session = (h: TopicHost, everyMs = EVERY, chatId = 42) => {
    // A topic in chat 42 is registered only while chat 42 is the paired one (TG-2b).
    savePairing(dir, { userId: 42, chatId, pairedAt: "2026-12-11T00:00:00.000Z" });
    const created = new TopicSession({ client: client(), dir, chatId, host: h, notify: ui.notify, everyMs });
    sessions.push(created);
    return created;
  };
  const calls = (method: string) => api.requests.filter((req) => req.method === method);
  const edits = () => calls("editMessageText");

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg3-")), "telegram");
    notes = [];
    sessions = [];
  });
  afterEach(async () => {
    for (const item of sessions) item.stop();
    stopPairing();
    await pairingDone();
    await stopTelegram("reload");
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("title `<ticket> · <cwd basename>` (or the basename), at most 128 chars; icon colour from the allowed set, stable per cwd", () => {
    assert.equal(topicTitle("ABC-1", "/r/api"), "ABC-1 · api");
    assert.equal(topicTitle(undefined, "/r/api/"), "api");
    assert.equal(topicTitle("X".repeat(200), "/r/api").length, 128);
    assert.deepEqual(ICON_COLORS, [7322096, 16766590, 13338331, 9367192, 16749490, 16478047]);
    assert.ok(ICON_COLORS.includes(iconColor("/r/api")));
    assert.equal(iconColor("/r/api"), iconColor("/r/api"));
    assert.ok(new Set(["/a", "/b", "/c", "/d", "/e", "/f", "/g", "/h"].map(iconColor)).size > 1);
  });

  it("on: creates the topic, registers it, saves {threadId, enabled, cardId}, sends and pins the card silently; on again is idempotent", async () => {
    const h = host();
    const topic = session(h.host);
    assert.match(await topic.on(), /topic ABC-1 · api/);
    const [create] = calls("createForumTopic");
    assert.deepEqual(create.params, { chat_id: 42, name: "ABC-1 · api", icon_color: iconColor("/r/api") });
    const threadId = [...api.topics.keys()][0];
    const { attachment, ...route } = readTopics(dir)[threadId];
    // MA-18: the route says which code wrote it (setup lists leads on older code).
    assert.deepEqual(route, { sessionId: "lead-1", cwd: "/r/api", title: "ABC-1 · api", state: "open", chatId: 42, publishing: true, pid: process.pid, generalInput: true, proto: POLLER_PROTO, version: PACKAGE_VERSION });
    assert.match(String(attachment), /^[0-9a-f-]{36}$/);
    const saved = h.saves.at(-1)!;
    assert.equal(saved.threadId, threadId);
    assert.equal(saved.enabled, true);
    const card = api.messages.get(saved.cardId!)!;
    assert.equal(card.message_thread_id, threadId);
    assert.equal(card.parse_mode, "HTML");
    assert.equal(card.disable_notification, true);
    assert.equal(card.text, "<pre>╭─ 🦆 ● flock · no children ─╮\nno goal · 0 unread</pre>");
    assert.equal(card.pinned, true);
    assert.equal(calls("pinChatMessage")[0].params.disable_notification, true);
    assert.match(await topic.on(), /already/);
    assert.equal(calls("createForumTopic").length, 1);
    assert.equal(calls("sendMessage").length, 1);
  });

  it("resume (a supergroup forum): the saved topic is reused, reopened when closed; TG-10: no `↩ resumed` message", async () => {
    const h = host();
    const first = session(h.host, EVERY, FORUM);
    await first.on();
    await first.close();
    const threadId = h.saves.at(-1)!.threadId;
    assert.equal(api.topics.get(threadId)!.closed, true);
    const resumed = session({ ...h.host, saved: () => h.saves.at(-1) }, EVERY, FORUM);
    await resumed.on();
    assert.equal(calls("createForumTopic").length, 1);
    assert.equal(calls("reopenForumTopic").length, 1);
    assert.equal(api.topics.get(threadId)!.closed, false);
    assert.equal(readTopics(dir)[threadId].state, "open");
    assert.equal(calls("sendMessage").filter((req) => req.params.text === "↩ resumed").length, 0);
    // Open already (a /reload): no reopen.
    const again = session({ ...h.host, saved: () => h.saves.at(-1) }, EVERY, FORUM);
    await again.on();
    assert.equal(calls("reopenForumTopic").length, 1);
    assert.equal(calls("createForumTopic").length, 1);
  });

  it("a topic deleted in Telegram: on makes a new one", async () => {
    const h = host();
    const first = session(h.host);
    await first.on();
    first.stop();
    api.topics.clear();
    api.messages.clear();
    const resumed = session({ ...h.host, saved: () => h.saves.at(-1) });
    await resumed.on();
    assert.equal(calls("createForumTopic").length, 2);
    assert.notEqual(h.saves.at(-1)!.threadId, h.saves[0].threadId);
  });

  it("the card is edited only when its text changed, at most once per interval, and the last state always lands", async () => {
    const h = host();
    const topic = session(h.host);
    await topic.on();
    const cardId = h.saves.at(-1)!.cardId!;
    await sleep(EVERY * 2);
    assert.equal(edits().length, 0, "nothing changed: no edit");
    for (let i = 1; i <= 5; i++) {
      h.setCard([`state ${i}`]);
      await topic.refresh();
      await sleep(20);
    }
    await sleep(EVERY * 2);
    assert.ok(edits().length >= 1 && edits().length <= 2, `${edits().length} edits`);
    assert.equal(api.messages.get(cardId)!.text, "<pre>state 5</pre>", "the trailing edit carries the last state");
    const count = edits().length;
    await sleep(EVERY * 2);
    assert.equal(edits().length, count, "unchanged since: no more edits");
  });

  it("edits stay at least the interval apart", async () => {
    const h = host();
    const topic = session(h.host);
    await topic.on();
    const times: number[] = [];
    api.on("editMessageText", (params) => {
      times.push(Date.now());
      const message = api.messages.get(params.message_id)!;
      message.text = params.text;
      return { ok: true, result: true };
    });
    for (let i = 0; i < 20; i++) {
      h.setCard([`tick ${i}`]);
      await topic.refresh();
      await sleep(50);
    }
    await sleep(EVERY * 2);
    const gaps = times.slice(1).map((time, i) => time - times[i]);
    assert.ok(times.length >= 2);
    assert.ok(gaps.every((gap) => gap >= EVERY - 20), `gaps ${gaps}`);
  });

  it("'message is not modified' is ignored; a deleted card is sent again and pinned", async () => {
    const h = host();
    const topic = session(h.host);
    await topic.on();
    const first = h.saves.at(-1)!.cardId!;
    api.deleteMessage(first);
    h.setCard(["after delete"]);
    await topic.refresh();
    await until(() => h.saves.at(-1)!.cardId !== first, 3_000, "a new card");
    // The new card is saved unpinned before its pin (rv-35): wait for the pin, not only the save.
    await until(() => api.messages.get(h.saves.at(-1)!.cardId!)?.pinned === true, 3_000, "the new card pinned");
    const card = api.messages.get(h.saves.at(-1)!.cardId!)!;
    assert.equal(card.text, "<pre>after delete</pre>");
    assert.equal(card.pinned, true);
    assert.equal(notes.length, 0, "not an error for the user");
    // Not modified: the fake answers 400 for identical text; nothing breaks, no notice.
    api.on("editMessageText", () => ({ ok: false, error_code: 400, description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same" }));
    h.setCard(["same as before?"]);
    await sleep(EVERY + 50);
    await topic.refresh();
    await sleep(EVERY + 50);
    assert.equal(notes.length, 0);
  });

  it("the card is HTML-escaped inside <pre>, each line cut to 40 columns", () => {
    assert.equal(CARD_WIDTH, 40);
    const html = cardHtml(["a <b> & c", "x".repeat(60)]);
    assert.equal(html, `<pre>a &lt;b&gt; &amp; c\n${"x".repeat(39)}…</pre>`);
  });

  it("flock's card text: the panel at 40 columns with the goal and unread line, plain text, emoji allowed, every line ≤ 40", () => {
    setEmoji(true);
    try {
      const lines = at(() => telegramCardLines(flock(), PHASES, { flockOn: true, autoSpawn: false, goal: GOAL }));
      assert.ok(lines.length > 3);
      for (const line of lines) {
        assert.ok(!line.includes("\x1b"), JSON.stringify(line));
        assert.ok(visibleWidth(line) <= 40, `${visibleWidth(line)}: ${line}`);
      }
      assert.match(lines.at(-1)!, /goal active · 1\/1 checks · \d+ unread/);
      const off = telegramCardLines([], new Map(), { flockOn: false, autoSpawn: false });
      assert.match(off.join("\n"), /flock/);
      assert.match(off.at(-1)!, /no goal · \d+ unread/);
    } finally {
      setEmoji(false);
    }
  });

  it("off: no more edits, the card says `⏸ publishing off` once, topic and mapping stay, enabled:false saved", async () => {
    const h = host();
    const topic = session(h.host);
    await topic.on();
    const cardId = h.saves.at(-1)!.cardId!;
    await topic.off();
    assert.equal(h.saves.at(-1)!.enabled, false);
    assert.match(api.messages.get(cardId)!.text, /⏸ publishing off/);
    const count = edits().length;
    h.setCard(["changed after off"]);
    await topic.refresh();
    await sleep(EVERY * 3);
    assert.equal(edits().length, count);
    const threadId = h.saves.at(-1)!.threadId;
    assert.equal(readTopics(dir)[threadId].state, "open");
    assert.equal(api.topics.get(threadId)!.closed, false);
    await topic.off();
    assert.equal(edits().length, count, "off twice: once");
  });

  it("exit (a supergroup forum): the card's final state carries the summary (TG-10: no summary message), then the topic is closed (Telegram and topics.json)", async () => {
    const h = host();
    const topic = session(h.host, EVERY, FORUM);
    await topic.on();
    const { threadId, cardId } = h.saves.at(-1)!;
    await topic.close();
    assert.equal(calls("sendMessage").filter((req) => /session ended/.test(req.params.text)).length, 0);
    assert.match(api.messages.get(cardId!)!.text, /■ session ended\n🏁 session ended · 1 child closed\n0 open · 0 unread · goal active<\/pre>$/);
    assert.equal(api.topics.get(threadId)!.closed, true);
    assert.equal(readTopics(dir)[threadId].state, "closed");
  });

  it("Bot API errors never throw into the session: logged, redacted, one TUI notice per minute", async () => {
    const h = host();
    const topic = session(h.host);
    await topic.on();
    api.on("editMessageText", () => ({ ok: false, error_code: 500, description: `Internal ${FAKE_TOKEN}` }));
    for (let i = 0; i < 4; i++) {
      h.setCard([`err ${i}`]);
      await topic.refresh();
      await sleep(EVERY + 30);
    }
    assert.equal(notes.length, 1);
    assert.match(notes[0].text, /Telegram/);
    assert.ok(!notes[0].text.includes(FAKE_TOKEN));
    const log = readFileSync(join(dir, "telegram.log"), "utf8");
    assert.match(log, /editMessageText/);
    assert.ok(!log.includes(FAKE_TOKEN));
  });

  it("savedTopic reads this session's latest flock-telegram entry only (a fork starts without one)", () => {
    const entry = (session: string, data: object) => ({ type: "custom", customType: TOPIC_ENTRY, data: { v: 1, session, ...data } });
    const branch = [entry("s1", { threadId: 1, enabled: true, title: "a" }), { type: "message" }, entry("s1", { threadId: 1, enabled: false, cardId: 9, title: "a" })];
    assert.deepEqual(savedTopic(branch, "s1"), { threadId: 1, enabled: false, cardId: 9, title: "a" });
    assert.equal(savedTopic(branch, "fork-2"), undefined);
    assert.equal(savedTopic([], "s1"), undefined);
  });

  it("rv-27: the card is still: no spinner, waddle or seconds, so a working flock isn't edited on every tick", () => {
    const panel = { flockOn: true, autoSpawn: false, goal: GOAL };
    const atTime = <T>(time: number, run: () => T): T => {
      const real = Date.now;
      Date.now = () => time;
      try {
        return run();
      } finally {
        Date.now = real;
      }
    };
    // The screen moves between these two moments (a working child: spinner frame, elapsed seconds)...
    const screen = (time: number) => atTime(time, () => renderFlockPanelLines(flock(), 40, PHASES, panel).join("\n"));
    assert.notEqual(screen(NOW + 1_130), screen(NOW + 7_000));
    // ...the card doesn't, within the same minute.
    const card = (time: number) => atTime(time, () => telegramCardLines(flock(), PHASES, panel));
    assert.deepEqual(card(NOW + 1_130), card(NOW + 7_000));
    assert.deepEqual(card(NOW + 1_130), card(NOW + 59_990));
    assert.ok(card(NOW).every((line) => !/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)), "no spinner frame");
  });

  it("rv-27: overlapping on() calls share one start: one topic, one card, one timer", async () => {
    const h = host();
    const topic = session(h.host);
    const [a, b] = await Promise.all([topic.on(), topic.on()]);
    assert.equal(a, b);
    assert.equal(calls("createForumTopic").length, 1);
    assert.equal(calls("sendMessage").length, 1);
    topic.stop();
    const resumed = session({ ...h.host, saved: () => h.saves.at(-1) });
    await Promise.all([resumed.on(), resumed.on()]);
    assert.equal(calls("createForumTopic").length, 1, "one re-attach, the same topic");
    assert.equal(calls("sendMessage").length, 1, "TG-10: no `↩ resumed`");
    resumed.stop();
    const before = edits().length;
    h.setCard(["after stop"]);
    await sleep(EVERY * 3);
    assert.equal(edits().length, before, "no leaked timer edits after stop");
  });

  it("rv-27 / TG-10: a re-attach posts no `↩ resumed`; a deleted topic is still replaced", async () => {
    const h = host();
    const first = session(h.host);
    await first.on();
    first.stop();
    const quiet = session({ ...h.host, saved: () => h.saves.at(-1) });
    await quiet.on();
    assert.equal(calls("sendMessage").filter((req) => req.params.text === "↩ resumed").length, 0);
    assert.equal(calls("createForumTopic").length, 1);
    quiet.stop();
    api.topics.clear();
    api.messages.clear();
    const gone = session({ ...h.host, saved: () => h.saves.at(-1) });
    await gone.on();
    assert.equal(calls("createForumTopic").length, 2);
    const { threadId, cardId } = h.saves.at(-1)!;
    assert.equal(api.messages.get(cardId!)!.message_thread_id, threadId);
    assert.equal(readTopics(dir)[h.saves[0].threadId].state, "closed", "the old topic's mapping is closed");
    assert.equal(readTopics(dir)[threadId].state, "open");
  });

  it("rv-27: quit marks the topic closed locally before any Telegram call", async () => {
    const h = host();
    const topic = session(h.host);
    await topic.on();
    const { threadId } = h.saves.at(-1)!;
    let stateAtSend: string | undefined;
    // TG-10: the final card's edit is the quit's first Telegram call in a private chat (no summary message, no close).
    api.on("editMessageText", () => {
      stateAtSend ??= readTopics(dir)[threadId].state;
      return { ok: false, error_code: 502, description: "Bad Gateway" };
    });
    await topic.close();
    assert.equal(stateAtSend, "closed");
    assert.equal(readTopics(dir)[threadId].state, "closed");
  });

  describe("/fl telegram on|off and the session hooks", () => {
    const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
    const deps = (h: TopicHost) => ({ baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-1", timing: FAST, topic: h, cardEveryMs: EVERY });
    const said = () => notes.map((note) => note.text).join("\n");

    it("unpaired: on says to pair first, touches nothing", async () => {
      await runTelegram("on", ui, deps(host().host));
      assert.match(said(), /\/fl telegram pair/);
      assert.equal(api.requests.length, 0);
    });

    it("in a child pane (no topic host): lead sessions only", async () => {
      savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
      await runTelegram("on", ui, { ...deps(host().host), topic: undefined });
      assert.match(said(), /lead session/);
      assert.equal(calls("createForumTopic").length, 0);
    });

    it("on, status shows the topic, off; status after off", async () => {
      savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
      const h = host();
      await runTelegram("on", ui, deps(h.host));
      const threadId = h.saves.at(-1)!.threadId;
      assert.equal(calls("createForumTopic")[0].params.chat_id, 42);
      notes = [];
      await runTelegram("status", ui, deps(h.host));
      assert.match(said(), new RegExp(`topic +ABC-1 · api \\(#${threadId}\\) on`));
      await runTelegram("off", ui, deps(h.host));
      notes = [];
      await runTelegram("status", ui, deps(h.host));
      assert.match(said(), new RegExp(`topic +ABC-1 · api \\(#${threadId}\\) off`));
    });

    it("session start re-attaches a saved, enabled topic; never-on sessions touch no topic", async () => {
      savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
      await startTelegram(deps(host().host), ui);
      await sleep(200);
      for (const method of ["createForumTopic", "reopenForumTopic", "sendMessage", "pinChatMessage", "editMessageText"]) assert.equal(calls(method).length, 0, method);
      await stopTelegram("quit");
      const h = host();
      await runTelegram("on", ui, deps(h.host));
      await stopTelegram("reload");
      const threadId = h.saves.at(-1)!.threadId;
      assert.equal(calls("closeForumTopic").length, 0, "reload keeps the topic open");
      await startTelegram(deps(h.host), ui);
      await until(() => readTopics(dir)[threadId]?.publishing === true);
      assert.equal(calls("sendMessage").filter((req) => req.params.text === "↩ resumed").length, 0, "TG-10: quietly");
      assert.equal(calls("createForumTopic").length, 1);
      await stopTelegram("quit");
      // wo-3: a private chat's topic can't be closed in Telegram: closed here only.
      assert.equal(calls("closeForumTopic").length, 0, "no close in a private chat");
      assert.equal(api.topics.get(threadId)!.closed, false);
      assert.equal(readTopics(dir)[threadId].state, "closed");
    });

    describe("wo-3: topics in the bot's private chat can't be closed or reopened", () => {
      /** Telegram's answer to a close or reopen outside a supergroup forum. */
      const notForum = (params: any) => (params.chat_id > 0 ? { ok: false, error_code: 400, description: "Bad Request: the chat is not a supergroup forum" } : undefined);
      const like = (method: "closeForumTopic" | "reopenForumTopic", closed: boolean) => api.on(method, (params) => notForum(params) ?? (api.topics.get(params.message_thread_id)!.closed = closed, { ok: true, result: true }));
      beforeEach(() => {
        like("closeForumTopic", true);
        like("reopenForumTopic", false);
      });

      it("a quit edits the final card with the summary (TG-10: no summary message), closes the topic locally, and calls no closeForumTopic (nothing logged)", async () => {
        const h = host();
        const topic = session(h.host);
        await topic.on();
        const { threadId, cardId } = h.saves.at(-1)!;
        await topic.close();
        assert.ok(!calls("sendMessage").some((req) => /session ended/.test(req.params.text)), "no summary message");
        assert.match(api.messages.get(cardId!)!.text, /■ session ended\n🏁 session ended/);
        assert.equal(calls("closeForumTopic").length, 0);
        assert.equal(readTopics(dir)[threadId].state, "closed");
        assert.ok(!existsSync(join(dir, "telegram.log")) || !/closeForumTopic|supergroup/.test(readFileSync(join(dir, "telegram.log"), "utf8")));
        assert.deepEqual(notes, []);
      });

      it("a topic closed locally by a quit, then /reload: re-attached as it is, no reopenForumTopic, no warning", async () => {
        savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
        const h = host();
        await runTelegram("on", ui, deps(h.host));
        await stopTelegram("quit");
        const threadId = h.saves.at(-1)!.threadId;
        assert.equal(readTopics(dir)[threadId].state, "closed");
        notes = [];
        await startTelegram(deps(h.host), ui);
        await until(() => readTopics(dir)[threadId]?.state === "open", 3_000, "re-attached");
        await until(() => readTopics(dir)[threadId]?.publishing === true);
        assert.equal(calls("sendMessage").filter((req) => req.params.text === "↩ resumed").length, 0, "TG-10: quietly");
        assert.equal(calls("reopenForumTopic").length, 0);
        assert.equal(calls("createForumTopic").length, 1, "the same topic");
        assert.equal(h.saves.at(-1)!.enabled, true);
        assert.deepEqual(notes.filter((note) => note.type === "warning"), []);
      });

      it("a deleted topic is still found gone: a new one is made", async () => {
        savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
        const h = host();
        await runTelegram("on", ui, deps(h.host));
        await stopTelegram("quit");
        const { threadId, cardId } = h.saves.at(-1)!;
        // Deleted in Telegram: its messages (the card) go with it, so the card's edit finds it gone (TG-10: no `↩ resumed` probe).
        api.topics.delete(threadId);
        api.messages.delete(cardId!);
        await startTelegram(deps(h.host), ui);
        await until(() => calls("createForumTopic").length === 2, 3_000, "a new topic");
        assert.notEqual(h.saves.at(-1)!.threadId, threadId);
      });

      it("a supergroup forum: quit closes, resume reopens", async () => {
        const h = host();
        const first = session(h.host, EVERY, FORUM);
        await first.on();
        await first.close();
        const threadId = h.saves.at(-1)!.threadId;
        assert.equal(calls("closeForumTopic").length, 1);
        assert.equal(api.topics.get(threadId)!.closed, true);
        await session({ ...h.host, saved: () => h.saves.at(-1) }, EVERY, FORUM).on();
        assert.equal(calls("reopenForumTopic").length, 1);
        assert.equal(api.topics.get(threadId)!.closed, false);
      });

      it("a 400 \"not a supergroup forum\" from either call is taken as not modified: re-attached, nothing logged", async () => {
        api.on("closeForumTopic", () => notForum({ chat_id: 1 }));
        api.on("reopenForumTopic", () => notForum({ chat_id: 1 }));
        const h = host();
        const first = session(h.host, EVERY, FORUM);
        await first.on();
        await first.close();
        assert.equal(calls("closeForumTopic").length, 1);
        assert.match(await session({ ...h.host, saved: () => h.saves.at(-1) }, EVERY, FORUM).on(), /publishing again/);
        assert.equal(calls("reopenForumTopic").length, 1);
        assert.equal(calls("createForumTopic").length, 1, "re-attached, not replaced");
        assert.deepEqual(notes, []);
        assert.ok(!existsSync(join(dir, "telegram.log")) || !/closeForumTopic|reopenForumTopic|supergroup/.test(readFileSync(join(dir, "telegram.log"), "utf8")));
      });
    });

    it("rv-27 / TG-10: session start after a reload or a resume re-attaches quietly (no `↩ resumed`)", async () => {
      savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
      const h = host();
      await runTelegram("on", ui, deps(h.host));
      await stopTelegram("reload");
      await startTelegram(deps(h.host), ui);
      await until(() => readTopics(dir)[h.saves.at(-1)!.threadId]?.state === "open" && h.saves.length >= 2);
      await sleep(100);
      assert.equal(calls("sendMessage").filter((req) => req.params.text === "↩ resumed").length, 0);
      await stopTelegram("resume");
      const saves = h.saves.length;
      await startTelegram(deps(h.host), ui);
      await until(() => h.saves.length > saves && readTopics(dir)[h.saves.at(-1)!.threadId]?.publishing === true);
      await sleep(100);
      assert.equal(calls("sendMessage").filter((req) => req.params.text === "↩ resumed").length, 0);
    });

    it("a saved topic that is off stays off at session start", async () => {
      savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
      const h = host();
      await runTelegram("on", ui, deps(h.host));
      await runTelegram("off", ui, deps(h.host));
      await stopTelegram("reload");
      const before = api.requests.length;
      await startTelegram(deps(h.host), ui);
      await sleep(200);
      assert.equal(api.requests.slice(before).filter((req) => req.method !== "getUpdates").length, 0);
      assert.ok(existsSync(join(dir, "topics")));
    });
  });
});
