// TG-6: Telegram extras. The topic's name shows the session's state; event lines have a details button (expand,
// collapse, a file when long) and reports a diff button (git diff from the child's checkout); the glyphs are scan-safe.
import "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { openTopicSession, type TelegramDeps } from "../pi-extension/telegram/command.ts";

import type { RemoteActions } from "../pi-extension/telegram/consumer.ts";
import { appendToInbox } from "../pi-extension/telegram/inbox.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { TopicSession, type TopicHost, type TopicState } from "../pi-extension/telegram/topic.ts";
import { DETAILS_LABEL, DIFF_LABEL, LESS_LABEL } from "../pi-extension/telegram/publisher.ts";
import { reportDiff } from "../pi-extension/subagents/report-diff.ts";
import { messageEvent } from "../pi-extension/subagents/events.ts";
import { childCheckout, eventExtras, topicStateFor } from "../pi-extension/subagents/telegram-bridge.ts";
import { registerNameOrThrow, writeSubagentLoadout } from "../pi-extension/subagents/session.ts";
import { telegramFailing, telegramOk } from "../pi-extension/telegram/health.ts";
import { telegramOut } from "../pi-extension/telegram/command.ts";
import { createMockExtensionApi } from "./helpers.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, SEND_ALL, until, type FakeBotApi } from "./telegram-fake.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const host = (): TopicHost => {
  const saves: TopicState[] = [];
  return { sessionId: "lead-1", cwd: "/r/api", ticket: () => "ABC-1", card: () => ["card"], summary: () => "bye", saved: () => saves.at(-1), save: (state) => void saves.push(state), notify: () => SEND_ALL /* TG-10: tests of the sending itself */ };
};

describe("TG-6: the topic's name shows the state", () => {
  let api: FakeBotApi;
  let dir: string;
  let topic: TopicSession;
  const renames = () => api.requests.filter((req) => req.method === "editForumTopic").map((req) => req.params.name);
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg6-")), "telegram");
    // wo-3: a supergroup forum (only there is a topic closed in Telegram, which the quit's ordering checks).
    savePairing(dir, { userId: 42, chatId: -1001234567890, pairedAt: new Date().toISOString() });
    topic = new TopicSession({ client: createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }), dir, chatId: -1001234567890, host: host(), notify: () => {}, everyMs: 60_000, nameEveryMs: 300 });
  });
  afterEach(async () => {
    telegramOk("topic");
    topic.stop();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("the state's emoji before the title: on change only, at most once per interval, the last state always lands", async () => {
    topic.setState("🙋");
    await sleep(100);
    assert.deepEqual(renames(), [], "not publishing: nothing");
    await topic.on();
    topic.setState("🙋");
    await until(() => renames().length === 1);
    assert.deepEqual(renames(), ["🙋 ABC-1 · api"]);
    topic.setState("🦆");
    topic.setState("🏁");
    await sleep(100);
    assert.equal(renames().length, 1, "inside the interval: waits");
    await until(() => renames().length === 2, 30_000, "the trailing rename");
    assert.deepEqual(renames(), ["🙋 ABC-1 · api", "🏁 ABC-1 · api"]);
    topic.setState("🏁");
    await sleep(500);
    assert.equal(renames().length, 2, "unchanged: no rename");
    topic.setState("");
    await until(() => renames().length === 3);
    assert.equal(renames()[2], "ABC-1 · api", "idle: no emoji");
  });

  it("off and quit put the plain title back", async () => {
    await topic.on();
    topic.setState("🦆");
    await until(() => renames().length === 1);
    await topic.off();
    assert.equal(renames().at(-1), "ABC-1 · api");
    await topic.on();
    topic.setState("🙋");
    await until(() => renames().at(-1) === "🙋 ABC-1 · api", 30_000);
    await topic.close();
    const order = api.requests.map((req) => req.method);
    assert.equal(renames().at(-1), "ABC-1 · api");
    // rv-72: the close beats the cosmetics: the title goes back after it, in what is left of the quit's window.
    assert.ok(order.includes("closeForumTopic") && order.indexOf("closeForumTopic") < order.lastIndexOf("editForumTopic"), "renamed back after it closes");
  });

  it("rv-38: a quit while a rename hangs: renames stop at once, the plain title goes in its own bounded slot (rv-72: after the close)", async () => {
    let edits = 0;
    api.on("editForumTopic", (params) => (++edits === 1 ? "hang" : (api.topics.get(params.message_thread_id)!.name = params.name, { ok: true, result: true })));
    await topic.on();
    topic.setState("🦆");
    await until(() => renames().length === 1);
    const started = Date.now();
    await topic.close();
    assert.ok(Date.now() - started < 4_000, `closed in ${Date.now() - started} ms`);
    assert.deepEqual(renames(), ["🦆 ABC-1 · api", "ABC-1 · api"]);
    const order = api.requests.map((req) => req.method);
    assert.ok(order.includes("closeForumTopic") && order.indexOf("closeForumTopic") < order.lastIndexOf("editForumTopic"), "rv-72: the close first");
    topic.setState("🙋");
    await sleep(500);
    assert.equal(renames().length, 2, "no rename after the quit");
  });

  it("rv-38: the restore is one try: a 429 doesn't eat the quit's budget", async () => {
    let edits = 0;
    api.on("editForumTopic", () => (++edits === 1 ? { ok: true, result: true } : { ok: false, error_code: 429, description: "Too Many Requests: retry after 6", parameters: { retry_after: 6 } }));
    await topic.on();
    topic.setState("🦆");
    await until(() => edits === 1);
    await sleep(50);
    const started = Date.now();
    await topic.close();
    assert.ok(Date.now() - started < 3_000, `closed in ${Date.now() - started} ms`);
    assert.equal(edits, 2, "one try");
  });

  it("rv-38: a rename that fails turns the switch red; not modified (an already right title) or a success clears it", async () => {
    telegramOk("topic");
    let edits = 0;
    api.on("editForumTopic", () => (++edits === 1 ? { ok: false, error_code: 400, description: "Bad Request: something broke" } : { ok: false, error_code: 400, description: "Bad Request: TOPIC_NOT_MODIFIED" }));
    await topic.on();
    topic.setState("🦆");
    await until(() => telegramFailing(), 30_000, "red");
    await until(() => edits === 2, 30_000, "the retry");
    await until(() => !telegramFailing(), 30_000, "cleared by not modified");
    topic.setState("🦆");
    await sleep(500);
    assert.equal(edits, 2, "shown now: no retry");
  });

  it("TG-6b: off stops publishing before its first wait: an event during the title's restore isn't sent", async () => {
    await topic.on();
    topic.setState("🦆");
    await until(() => renames().length === 1);
    api.on("editForumTopic", async () => (await sleep(800), { ok: true, result: true }));
    const off = topic.off();
    assert.equal(topic.publishing, false, "off at once");
    assert.equal(topic.out, undefined);
    await off;
    assert.ok(api.requests.some((req) => req.method === "editMessageText" && /publishing off/.test(req.params.text ?? "")), "the final card still goes");
  });

  it("which state: needs you, then children working, then ready to close or done, else none", () => {
    assert.equal(topicStateFor({ needsYou: true, phases: ["working"] }), "🙋");
    assert.equal(topicStateFor({ needsYou: false, phases: ["done", "working"] }), "🦆");
    assert.equal(topicStateFor({ needsYou: false, phases: ["done", "ready"] }), "🏁");
    assert.equal(topicStateFor({ needsYou: false, phases: ["ready", "reported"] }), "");
    assert.equal(topicStateFor({ needsYou: false, phases: [] }), "");
  });
});

describe("TG-6: details and diff buttons", () => {
  let api: FakeBotApi;
  let dir: string;
  let session: TopicSession;
  let thread: number;
  let nextId: number;
  let details: Map<number, string>;
  let diffs: string[];
  let diffResult: Awaited<ReturnType<RemoteActions["diff"]>>;
  let diffDelayMs: number;
  let signals: AbortSignal[];
  const actions: RemoteActions = {
    steer: () => {}, order: () => undefined, answer: () => "unknown", stop: () => ({ status: "done" as const, message: "" }), status: () => "", children: () => "", goal: () => "",
    detail: (_child, ts) => details.get(ts),
    diff: async (child, sha, signal) => {
      diffs.push(`${child}@${sha}`);
      signals.push(signal);
      await sleep(diffDelayMs);
      return diffResult;
    },
  };
  const outbox = (): Record<string, any> => {
    try {
      return JSON.parse(readFileSync(join(dir, "outbox", "lead-1.json"), "utf8"));
    } catch {
      return {};
    }
  };
  const press = (data: string, extra: { messageId?: number; chat?: number } = {}) => {
    const id = nextId++;
    const messageId = extra.messageId ?? outbox()[data.split(":")[1]]?.messageId ?? 1;
    return { update_id: id, callback_query: { id: `cb-${id}`, from: { id: 42 }, data, message: { message_id: messageId, chat: { id: extra.chat ?? 42, type: "private" }, message_thread_id: thread } } };
  };
  const deliver = (...updates: object[]) => appendToInbox(dir, "lead-1", updates as any);
  const alerts = () => api.requests.filter((req) => req.method === "answerCallbackQuery").map((req) => `${req.params.show_alert ? "alert " : ""}${req.params.text}`);
  const eventKey = () => Object.keys(outbox()).find((key) => outbox()[key].kind === "event")!;
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg6-")), "telegram");
    details = new Map([[1000, "Status: done\nChanges: odds v2\nBranch/commit: feat/x@abc1234"]]);
    diffs = [];
    diffDelayMs = 0;
    signals = [];
    diffResult = { stat: " src/a.ts | 2 +-\n 1 file changed", diff: "diff --git a/src/a.ts b/src/a.ts\n-old\n+new\n" };
    nextId = 9000;
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: new Date().toISOString() });
    const topic = host();
    const deps: TelegramDeps = { baseUrl: api.baseUrl, dir, token: async () => ({ source: "keychain" as const, token: FAKE_TOKEN }), sessionId: "lead-1", timing: FAST, topic, cardEveryMs: 60_000, publish: { gapMs: 10 }, remote: actions, inboxEveryMs: 30 };
    session = (await openTopicSession(deps, { notify: () => {} })) as TopicSession;
    await session.on();
    thread = topic.saved()!.threadId;
  });
  afterEach(async () => {
    session.stop();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  const sendReport = async () => {
    session.out!.event("api ✓ reported done on order 3 · feat/x@abc1234", "api", { ts: 1000, details: true, sha: "abc1234" });
    await until(() => !!eventKey());
    return eventKey();
  };

  it("a report line carries ⓘ details and 🧾 diff; details expands it in place, ▴ less collapses it", async () => {
    const key = await sendReport();
    const sent = api.requests.find((req) => req.method === "sendMessage" && /reported done/.test(req.params.text))!;
    assert.deepEqual(sent.params.reply_markup, { inline_keyboard: [[{ text: "ⓘ details", callback_data: `d:${key}` }, { text: "🧾 diff", callback_data: `f:${key}` }]] });
    deliver(press(`d:${key}`));
    await until(() => api.requests.some((req) => req.method === "editMessageText" && /Changes: odds v2/.test(req.params.text)));
    const expanded = api.requests.filter((req) => req.method === "editMessageText").at(-1)!;
    assert.equal(expanded.params.text, "api ✓ reported done on order 3 · feat/x@abc1234\n\nStatus: done\nChanges: odds v2\nBranch/commit: feat/x@abc1234");
    assert.deepEqual(expanded.params.reply_markup, { inline_keyboard: [[{ text: "▴ less", callback_data: `d:${key}:less` }, { text: "🧾 diff", callback_data: `f:${key}` }]] });
    deliver(press(`d:${key}:less`));
    await until(() => api.requests.filter((req) => req.method === "editMessageText").length === 2);
    const collapsed = api.requests.filter((req) => req.method === "editMessageText").at(-1)!;
    assert.equal(collapsed.params.text, "api ✓ reported done on order 3 · feat/x@abc1234");
    assert.equal(collapsed.params.reply_markup.inline_keyboard[0][0].text, "ⓘ details");
  });

  it("details over 4096 characters go as a .md file; the line stays", async () => {
    details.set(1000, "x".repeat(5000));
    const key = await sendReport();
    deliver(press(`d:${key}`));
    await until(() => api.requests.some((req) => req.method === "sendDocument"));
    const doc = api.requests.find((req) => req.method === "sendDocument")!;
    assert.equal(doc.params.document.name, "api-details.md");
    assert.equal(doc.params.document.content, "x".repeat(5000));
    assert.equal(doc.params.disable_notification, "true");
    assert.equal(api.requests.filter((req) => req.method === "editMessageText").length, 0);
  });

  it("wrong message, wrong chat, an unknown key or a detail gone: `no longer available`", async () => {
    const key = await sendReport();
    deliver(press(`d:${key}`, { messageId: 1 }), press(`d:${key}`, { chat: 99 }), press("d:zzzzzz"));
    await until(() => alerts().length === 3);
    details.clear();
    deliver(press(`d:${key}`));
    await until(() => alerts().length === 4);
    assert.deepEqual(alerts(), ["alert no longer available", "alert no longer available", "alert no longer available", "alert no longer available"]);
    assert.equal(api.requests.filter((req) => req.method === "editMessageText").length, 0);
  });

  it("rv-38: off while the press's answer is slow: no file goes; off while git runs: git is aborted", async () => {
    const key = await sendReport();
    api.on("answerCallbackQuery", async () => (await sleep(600), { ok: true, result: true }));
    deliver(press(`f:${key}`));
    await until(() => api.requests.some((req) => req.method === "answerCallbackQuery"));
    const documents = () => api.requests.filter((req) => req.method === "sendDocument").length;
    await session.off();
    await sleep(1_000);
    assert.equal(documents(), 0, "TG-6b: no upload for a press cancelled while its answer was pending");
    await session.on();
    diffDelayMs = 5_000;
    deliver(press(`f:${key}`));
    await until(() => signals.length === 2);
    assert.equal(signals[1].aborted, false);
    await session.off();
    assert.equal(signals[1].aborted, true, "git aborted");
  });

  it("TG-6b: the upload waits for the press's answer; a 429 retry is aborted by off", async () => {
    const key = await sendReport();
    let answered = 0;
    api.on("answerCallbackQuery", async () => (await sleep(400), (answered = Date.now()), { ok: true, result: true }));
    let uploads = 0;
    api.on("sendDocument", () => (++uploads === 1 ? { ok: false, error_code: 429, description: "Too Many Requests: retry after 2", parameters: { retry_after: 2 } } : { ok: true, result: { message_id: 7777 } }));
    deliver(press(`f:${key}`));
    await until(() => uploads === 1, 30_000, "the first upload");
    const upload = api.requests.find((req) => req.method === "sendDocument")!;
    assert.ok(answered > 0 && upload.at! >= answered, "uploaded after the answer completed");
    await session.off();
    await sleep(2_500);
    assert.equal(uploads, 1, "no retry after off");
  });

  it("🧾 diff sends the stat as caption and the diff as a .diff file; a stat-only note over the cap; a reason when it can't", async () => {
    const key = await sendReport();
    deliver(press(`f:${key}`));
    await until(() => api.requests.some((req) => req.method === "sendDocument"));
    assert.deepEqual(diffs, ["api@abc1234"]);
    const doc = api.requests.find((req) => req.method === "sendDocument")!;
    assert.equal(doc.params.caption.replace(/\r\n/g, "\n"), " src/a.ts | 2 +-\n 1 file changed", "multipart fields come with CRLF");
    assert.equal(doc.params.document.name, "api-abc1234.diff");
    assert.match(doc.params.document.content, /^diff --git/);
    diffResult = { stat: " big | 9999 +", note: "the diff is over 1 MB: the stat only" };
    deliver(press(`f:${key}`));
    await until(() => api.requests.some((req) => req.method === "sendMessage" && /the stat only/.test(req.params.text ?? "")));
    diffResult = { error: "abc1234 isn't a commit in /r/api" };
    deliver(press(`f:${key}`));
    await until(() => alerts().some((alert) => /isn't a commit/.test(alert)));
  });
});

describe("TG-6: which event lines get buttons", () => {
  it("reports, verdicts, failures and closes with more than their line; a report's diff only with its sha", () => {
    const base = { v: 1 as const, ts: 7, level: "info" as const, child: "api" };
    const full = "abc1234def5678abc1234def5678abc1234def56";
    assert.deepEqual(eventExtras({ ...base, kind: "report", text: "api ✓ reported done on order 3 · feat/x@abc1234", detail: "Status: done", commit: full }), { ts: 7, details: true, sha: full, report: true }, "MA-3: a report line opens its report");
    // TG-6b: never a sha scraped from the line: a branch can hold `@<hex>`, and the line shortens the commit.
    assert.deepEqual(eventExtras({ ...base, kind: "report", text: "api ✓ reported done · fix/v@beef123", detail: "Status: done" }), { ts: 7, details: true, report: true });
    assert.deepEqual(eventExtras({ ...base, kind: "report", text: "api ✓ reported done · fix/v@beef123x@cafe1234", detail: "Status: done", commit: "cafe1234" }), { ts: 7, details: true, sha: "cafe1234", report: true });
    assert.equal(eventExtras({ ...base, kind: "report", text: "x", detail: "Status: done", commit: "--output=/tmp/x" })?.sha, undefined, "a commit that isn't hex");
    // The report event carries the parsed commit, whole.
    const event = messageEvent({ customType: "subagent_report", content: `Sub-agent "api": reported:\n\nStatus: done`, details: { name: "api", fields: { status: "done", branch: "fix/v@beef123", commit: full } } } as any);
    assert.equal(event?.commit, full);
    assert.match(event!.text, /@abc1234$/);
    assert.deepEqual(eventExtras({ ...base, kind: "report", text: "api ✓ reported done", detail: "Status: done" }), { ts: 7, details: true, report: true });
    assert.deepEqual(eventExtras({ ...base, kind: "review", text: "api 🦉 changes requested", detail: "P1: x" }), { ts: 7, details: true });
    assert.equal(eventExtras({ ...base, kind: "close", text: "api ○ closed by you", detail: "api ○ closed by you" }), undefined, "nothing more than its line");
    assert.equal(eventExtras({ ...base, kind: "order", text: "→ api", detail: "do it" }), undefined);
    assert.equal(eventExtras({ ...base, child: undefined, kind: "report", text: "x@abc1234", detail: "y" }), undefined);
  });
});

describe("rv-38: a solo lead's own question", () => {
  it("shows 🙋 in the topic's name while it waits, with no child and no panel tick", async () => {
    const pi = createMockExtensionApi();
    const { default: extension } = await import("../pi-extension/subagents/index.ts");
    const states: string[] = [];
    const saved = { topicState: telegramOut.topicState, lead: telegramOut.lead, done: telegramOut.done };
    telegramOut.topicState = (state: string) => void states.push(state);
    telegramOut.lead = () => {};
    telegramOut.done = () => {};
    try {
      extension(pi.api);
      pi.fire("tool_execution_start", { toolName: "ask_user_question", toolCallId: "c9", args: { question: "Ship?" } });
      assert.equal(states.at(-1), "🙋");
      pi.fire("tool_execution_end", { toolName: "ask_user_question", toolCallId: "c9", result: { details: { status: "cancelled" } } });
      assert.equal(states.at(-1), "");
    } finally {
      Object.assign(telegramOut, saved);
      pi.fire("session_shutdown", { reason: "reload" });
    }
  });
});

describe("TG-6: the glyphs pass the QO-1 scan", () => {
  it("button labels and topic states: no VS16 or ZWJ, every pictograph one Emoji_Presentation code point", () => {
    for (const text of [DETAILS_LABEL, LESS_LABEL, DIFF_LABEL, "🙋", "🦆", "🏁"]) {
      assert.doesNotMatch(text, /[\uFE0E\uFE0F\u200D]/u, text);
      for (const [char] of text.matchAll(/\p{Extended_Pictographic}/gu)) assert.match(char, /^\p{Emoji_Presentation}$/u, text);
    }
  });
});

describe("TG-6: reportDiff (git, no shell)", () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "flock-tg6-git-"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@t");
    git("config", "user.name", "t");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-qm", "one");
    git("checkout", "-qb", "feat/x");
    writeFileSync(join(repo, "a.txt"), "two\n");
    writeFileSync(join(repo, "b.txt"), "new file\n");
    git("add", "a.txt", "b.txt");
    git("commit", "-qm", "two");
    writeFileSync(join(repo, "untracked.txt"), "never in a diff\n");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("the diff from the merge-base with the default branch, committed files only", async () => {
    const sha = git("rev-parse", "--short", "HEAD");
    const result = await reportDiff(repo, sha);
    assert.ok(!("error" in result));
    assert.match(result.stat, /a\.txt \| 2 \+-/);
    assert.match(result.stat, /2 files changed/);
    assert.match(result.diff!, /^diff --git a\/a\.txt b\/a\.txt/m);
    assert.match(result.diff!, /\+new file/);
    assert.doesNotMatch(result.diff!, /untracked/);
  });

  it("rv-38: no textconv or external diff runs, from config or the environment; an aborted press stops git", async () => {
    const marker = join(repo, "..", `${repo.split("/").pop()}-ran`);
    writeFileSync(join(repo, ".gitattributes"), "*.txt diff=evil\n");
    git("config", "diff.evil.textconv", `touch ${marker}; cat`);
    git("config", "diff.external", `sh -c 'touch ${marker}'`);
    const saved = process.env.GIT_EXTERNAL_DIFF;
    process.env.GIT_EXTERNAL_DIFF = `/bin/sh -c 'touch ${marker}'`;
    try {
      const result = await reportDiff(repo, git("rev-parse", "HEAD"));
      assert.ok(!("error" in result), JSON.stringify(result));
      assert.match(result.diff!, /\+two/);
    } finally {
      if (saved === undefined) delete process.env.GIT_EXTERNAL_DIFF;
      else process.env.GIT_EXTERNAL_DIFF = saved;
    }
    assert.equal(existsSync(marker), false, "a converter ran");
    rmSync(marker, { force: true });
    const aborted = await reportDiff(repo, git("rev-parse", "HEAD"), { signal: AbortSignal.abort() });
    assert.match((aborted as { error: string }).error, /aborted/);
  });

  it("rv-38: a closed child's diff comes from its own checkout (its saved loadout), not the lead's", async () => {
    const registry = mkdtempSync(join(tmpdir(), "flock-tg6-reg-"));
    try {
      const sessionFile = join(registry, "api.jsonl");
      writeSubagentLoadout(sessionFile, { agent: null, toolAllowlist: null, model: null, cwd: repo } as any);
      registerNameOrThrow(registry, "api", { sessionFile, sessionId: null });
      assert.equal(childCheckout("api", registry), repo);
      assert.equal(childCheckout("nobody", registry), undefined);
      assert.equal(childCheckout("api", undefined), undefined);
    } finally {
      rmSync(registry, { recursive: true, force: true });
    }
  });

  it("over the cap: the stat only and a note; an unknown sha or a missing checkout: the reason", async () => {
    const sha = git("rev-parse", "HEAD");
    const capped = await reportDiff(repo, sha, { maxBytes: 20 });
    assert.ok(!("error" in capped));
    assert.equal(capped.diff, undefined);
    assert.match(capped.note!, /over/);
    const unknown = await reportDiff(repo, "deadbee");
    assert.match((unknown as { error: string }).error, /deadbee isn't a commit/);
    const bad = await reportDiff(repo, "--output=/tmp/x");
    assert.match((bad as { error: string }).error, /isn't a commit/);
    const gone = await reportDiff(join(repo, "nope"), sha);
    assert.match((gone as { error: string }).error, /checkout .* is gone/);
  });
});
