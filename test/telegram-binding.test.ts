// TG-4 rv-33: a topic is bound to the pairing it was made under (revoke or re-pair in any lead stops every other lead's
// publishing, retries included); a replaced topic gets its open questions again; settlement edits survive off and reload.
import "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openTopicSession, runTelegram, startTelegram, stopTelegram, telegramIndicator, telegramOut, type TelegramDeps } from "../pi-extension/telegram/command.ts";
import { telegramOk } from "../pi-extension/telegram/health.ts";
import { clearPairing, savePairing } from "../pi-extension/telegram/pairing.ts";
import { stopPoller } from "../pi-extension/telegram/poller.ts";
import type { TopicHost, TopicSession, TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, until, type FakeBotApi } from "./telegram-fake.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("TG-4 rv-33", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: string[];
  let sessions: TopicSession[];
  const ui = { notify: (text: string) => void notes.push(text) };
  const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
  const host = (sessionId: string): TopicHost & { saves: TopicState[]; card: string[] } => {
    const saves: TopicState[] = [];
    const self: any = { sessionId, cwd: `/r/${sessionId}`, ticket: () => undefined, summary: () => "bye", saved: () => saves.at(-1), save: (state: TopicState) => void saves.push(state), saves, lines: ["card"] };
    self.card = () => self.lines;
    return self;
  };
  let leadA: ReturnType<typeof host>;
  const deps = (topic: TopicHost, extra: Partial<TelegramDeps> = {}): TelegramDeps => ({ baseUrl: api.baseUrl, dir, token: keychain, sessionId: topic.sessionId, timing: FAST, topic, cardEveryMs: 60_000, publish: { gapMs: 20 }, ...extra });
  const pair = (chatId = 42) => savePairing(dir, { userId: 42, chatId, pairedAt: new Date().toISOString() });
  const inThread = (thread: number) => api.requests.filter((req) => Number(req.params.message_thread_id) === thread || (req.method === "editMessageText" && api.messages.get(req.params.message_id)?.message_thread_id === thread));
  const outbox = (sessionId: string): Record<string, any> => {
    try {
      return JSON.parse(readFileSync(join(dir, "outbox", `${sessionId}.json`), "utf8"));
    } catch {
      return {};
    }
  };
  const question = { ref: "api/q-2", child: "api", question: "Ship v1 or v2?", options: ["v1", "v2"], freeText: true };
  const keyboards = () => api.requests.filter((req) => req.method === "sendMessage" && req.params.reply_markup);
  const edits = () => api.requests.filter((req) => req.method === "editMessageText" && !/^<pre>/.test(req.params.text ?? ""));

  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg433-")), "telegram");
    notes = [];
    sessions = [];
    leadA = host("lead-a");
    telegramOk("topic");
  });
  afterEach(async () => {
    for (const session of sessions) session.stop();
    await stopTelegram("reload");
    await stopPoller();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  /** A second lead in this process: its own session, client and binding, as another pi process would have. */
  const otherLead = async (sessionId = "lead-b") => {
    const topic = host(sessionId);
    const session = await openTopicSession(deps(topic), ui);
    assert.ok(typeof session !== "string", String(session));
    sessions.push(session as TopicSession);
    await (session as TopicSession).on();
    return { topic, session: session as TopicSession };
  };

  describe("P0: a topic is bound to its pairing", () => {
    it("revoked in one lead: the other lead sends nothing more (card, events, questions), its switch drops, one notice", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA));
      const b = await otherLead();
      const thread = b.topic.saves.at(-1)!.threadId;
      assert.ok(b.session.publishing);
      const before = inThread(thread).length;
      await runTelegram("revoke", ui, deps(leadA));
      b.topic.lines = ["changed after revoke"];
      await b.session.refresh();
      b.session.out?.event("after revoke");
      b.session.edits?.questions([question], () => "");
      await sleep(300);
      assert.equal(inThread(thread).length, before, "nothing more to the revoked chat");
      assert.equal(b.session.publishing, false);
      assert.equal(notes.filter((note) => note === "Telegram pairing changed: publishing stopped").length, 1);
      assert.equal(telegramIndicator(dir), undefined, "lead A: no pairing, no switch");
    });

    it("a retry already waiting (429) is not sent once the pairing is gone", async () => {
      pair();
      const b = await otherLead();
      const thread = b.topic.saves.at(-1)!.threadId;
      let attempts = 0;
      api.on("sendMessage", (params) => {
        if (params.text !== "retried") return { ok: true, result: { message_id: 9100 + api.requests.length, chat: { id: params.chat_id } } };
        attempts++;
        return { ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } };
      });
      b.session.out!.event("retried");
      await until(() => attempts === 1);
      clearPairing(dir);
      await sleep(1_500);
      assert.equal(attempts, 1, "the retry never went");
      assert.equal(b.session.publishing, false);
      assert.ok(inThread(thread).every((req) => req.params.text !== "retried" || attempts === 1));
    });

    it("re-paired to another chat: nothing resumes in the old one", async () => {
      pair(42);
      const b = await otherLead();
      const thread = b.topic.saves.at(-1)!.threadId;
      const before = inThread(thread).length;
      pair(99);
      b.session.out?.event("to the old chat?");
      b.topic.lines = ["new card"];
      await b.session.refresh();
      await sleep(300);
      assert.equal(inThread(thread).length, before);
      assert.equal(b.session.publishing, false);
      assert.ok(api.requests.every((req) => req.params.chat_id === undefined || Number(req.params.chat_id) === 42 || req.method === "getMe"));
    });
  });

  describe("P3: a replaced topic", () => {
    it("gets its open questions again; the old thread's entry is closed without an edit", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA));
      telegramOut.questions([question], () => "");
      await until(() => keyboards().length === 1);
      const oldThread = leadA.saves.at(-1)!.threadId;
      await until(() => Object.values(outbox("lead-a")).some((entry) => entry.thread === oldThread));
      // The topic is deleted in Telegram; `on` after `off` makes a new one.
      await runTelegram("off", ui, deps(leadA));
      api.topics.delete(oldThread);
      await runTelegram("on", ui, deps(leadA));
      const newThread = leadA.saves.at(-1)!.threadId;
      assert.notEqual(newThread, oldThread);
      telegramOut.questions([question], () => "");
      await until(() => keyboards().length === 2, 30_000, "sent again in the new topic");
      assert.equal(Number(keyboards()[1].params.message_thread_id), newThread);
      const old = Object.values(outbox("lead-a")).find((entry) => entry.thread === oldThread)!;
      assert.deepEqual([old.open, old.resolution], [false, "✗ topic replaced"]);
      assert.equal(edits().length, 0, "no edit into a deleted topic");
    });
  });

  describe("P4: settlement edits survive off and reload", () => {
    it("an edit queued when publishing goes off is still delivered", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA, { publish: { gapMs: 400 } }));
      telegramOut.ask("approval", "launch-1", "🛂 Launch api?");
      await until(() => Object.keys(outbox("lead-a")).length === 1);
      telegramOut.event("in between");
      telegramOut.done("launch-1", "✓ approved in TUI");
      await runTelegram("off", ui, deps(leadA));
      await until(() => edits().length === 1, 30_000, "the edit");
      const entry = Object.values(outbox("lead-a"))[0];
      assert.deepEqual([entry.open, entry.edited], [false, true]);
    });

    it("a saved topic that is off still edits a settled question after a reload", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA));
      telegramOut.questions([question], () => "");
      await until(() => Object.keys(outbox("lead-a")).length === 1);
      await runTelegram("off", ui, deps(leadA));
      await stopTelegram("reload");
      await startTelegram(deps(leadA), ui, "reload");
      telegramOut.questions([], () => "✓ answered in TUI: v2");
      await until(() => edits().length === 1, 30_000, "edited while off, after the reload");
      assert.match(edits()[0].params.text, /✓ answered in TUI: v2$/);
    });

    it("an edit a reload dropped is sent by the next run", async () => {
      pair();
      await runTelegram("on", ui, deps(leadA, { publish: { gapMs: 2_000 } }));
      telegramOut.ask("approval", "launch-1", "🛂 Launch api?");
      await until(() => Object.keys(outbox("lead-a")).length === 1);
      telegramOut.done("launch-1", "✓ approved in TUI");
      assert.equal(Object.values(outbox("lead-a"))[0].edited, false);
      await stopTelegram("reload");
      await startTelegram(deps(leadA, { publish: { gapMs: 20 } }), ui, "reload");
      await until(() => edits().length === 1, 30_000, "the next run's edit");
      assert.match(edits()[0].params.text, /✓ approved in TUI$/);
    });
  });
});
