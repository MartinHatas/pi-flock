// MA-3: open the Mini App from any ringing Telegram message. Pi side: the focus URL (pi-extension/telegram/miniapp.ts
// focusAppUrl: https only, bounded, a gate's held report), the publisher's `📲 Open in app` row on every ringing kind
// and report lines (only with the Mini App configured), gone with the keyboard when settled. App side: `focus` parsed and
// validated (miniapp/web/model.ts), its routes, and where it lands (the card, the Lead tab, the report, or "already
// answered" when it settled).
import "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { focusAppUrl, FOCUS_URL_MAX, OPEN_IN_APP } from "../pi-extension/telegram/miniapp.ts";
import { Publisher } from "../pi-extension/telegram/publisher.ts";
import { SEND_ALL } from "./telegram-fake.ts";
import { focusFrom, focusOutcome, startRoutes, type NeedsCard } from "../miniapp/web/model.ts";
import { buildSnapshot } from "../pi-extension/subagents/miniapp-snapshot.ts";

const APP = "https://flock.example.com";
const T = 1_797_000_000_000;
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), "timed out");
};

/** A Bot API client that records calls and answers each send with a new message id. */
function client() {
  const calls: Array<{ method: string; params: any }> = [];
  let id = 100;
  return { calls, call: async (method: string, params: any) => (calls.push({ method, params }), { message_id: ++id }) } as any;
}
function publisher(app?: string) {
  const bot = client();
  const pub = new Publisher({
    client: bot, dir: mkdtempSync(join(tmpdir(), "ma3-")), chatId: 42, thread: () => 7, sessionId: "lead-1", gapMs: 0, onError: (what, error) => { throw new Error(`${what}: ${error}`); }, onOk: () => {},
    // TG-10: tests of what a sent message carries: every event line and reply goes.
    mode: (kind) => SEND_ALL.kinds[kind],
    ...(app ? { appUrl: (focus: Parameters<typeof focusAppUrl>[2]) => focusAppUrl(app, "lead-1", focus) } : {}),
  });
  return { bot, pub, sends: () => bot.calls.filter((call: any) => call.method === "sendMessage"), edits: () => bot.calls.filter((call: any) => call.method === "editMessageText") };
}
const lastRow = (call: any) => call.params.reply_markup?.inline_keyboard.at(-1);
const appRow = (url: string) => [{ text: OPEN_IN_APP, web_app: { url } }];

describe("MA-3 Open in app", () => {
  it("the focus URL: the session and what to show; a gate's held report; https only; over the limit, the session alone", () => {
    assert.equal(focusAppUrl(APP, "lead-1", { ref: "api/q-2" }), `${APP}/?session=lead-1&focus=api%2Fq-2`);
    assert.equal(focusAppUrl(APP, "lead-1", { lead: true }), `${APP}/?session=lead-1&focus=lead`);
    assert.equal(focusAppUrl(APP, "lead-1", { report: { child: "api", at: T } }), `${APP}/?session=lead-1&focus=report%3Aapi%3A${T}`);
    assert.equal(focusAppUrl(APP, "lead-1", { ref: "review-4", child: "api", at: T }), `${APP}/?session=lead-1&focus=review-4&view=report&child=api&eventAt=${T}`);
    assert.equal(focusAppUrl("http://flock.example.com", "lead-1", { lead: true }), undefined, "web_app buttons need https");
    const long = focusAppUrl(APP, "lead-1", { ref: `${"web team ".repeat(17)}/q-1` })!;
    assert.ok(long.length <= FOCUS_URL_MAX);
    assert.equal(focusAppUrl(APP, "lead-1", { ref: "x".repeat(600) }), `${APP}/?session=lead-1`, "too long: the session alone");
  });

  it("every ringing kind gets `📲 Open in app` (its own last row, the other buttons as they were), only with the Mini App configured", async () => {
    const { pub, sends } = publisher(APP);
    pub.questions([{ ref: "api/q-2", child: "api", question: "v1 or v2?", options: ["v1", "v2"], freeText: true }], () => "");
    pub.lead("lead/t1", { question: "Which DB?", options: ["pg"] });
    pub.ask("approval", "launch-2", "Launch scout?");
    pub.ask("gate", "review-4", "Review api?", { child: "api", reportAt: T });
    pub.ask("gate", "review-5", "Review web?");
    pub.reply("All **green**.");
    await until(() => sends().length === 6);
    const [question, lead, approval, gate, plainGate, reply] = sends();
    assert.deepEqual(lastRow(question), appRow(`${APP}/?session=lead-1&focus=api%2Fq-2`));
    assert.equal(question.params.reply_markup.inline_keyboard.length, 4, "v1, v2, ✍ reply, then the app");
    assert.deepEqual(lastRow(lead), appRow(`${APP}/?session=lead-1&focus=lead%2Ft1`));
    assert.deepEqual(lastRow(approval), appRow(`${APP}/?session=lead-1&focus=launch-2`));
    assert.equal(approval.params.reply_markup.inline_keyboard[0].length, 2, "✅ yes ❌ no untouched");
    assert.deepEqual(lastRow(gate), appRow(`${APP}/?session=lead-1&focus=review-4&view=report&child=api&eventAt=${T}`));
    assert.deepEqual(lastRow(plainGate), appRow(`${APP}/?session=lead-1&focus=review-5`));
    assert.deepEqual(reply.params.reply_markup, { inline_keyboard: [appRow(`${APP}/?session=lead-1&focus=lead`)] });
    for (const call of sends()) for (const row of call.params.reply_markup.inline_keyboard) assert.ok(row.length <= 8);

    const none = publisher();
    none.pub.ask("approval", "launch-2", "Launch scout?");
    none.pub.reply("All green.");
    await until(() => none.sends().length === 2);
    assert.deepEqual(none.sends()[0].params.reply_markup, { inline_keyboard: [[{ text: "✅ yes", callback_data: none.sends()[0].params.reply_markup.inline_keyboard[0][0].callback_data }, { text: "❌ no", callback_data: none.sends()[0].params.reply_markup.inline_keyboard[0][1].callback_data }]] });
    assert.equal(none.sends()[1].params.reply_markup, undefined);
  });

  it("settled in the TUI: the edit drops the whole keyboard, Open in app included", async () => {
    const { pub, sends, edits } = publisher(APP);
    pub.ask("approval", "launch-2", "Launch scout?");
    await until(() => sends().length === 1);
    pub.done("launch-2", "✓ answered in TUI: yes");
    await until(() => edits().length === 1);
    assert.equal(edits()[0].params.reply_markup, undefined);
  });

  it("silent lines don't get it, report lines do (focus=report:<child>:<eventAt>), and keep it when expanded", async () => {
    const { pub, sends, edits } = publisher(APP);
    pub.event("api ✓ reported done", "api", { ts: T, details: true, sha: "abc1234", report: true });
    pub.event("api ◆ review rv-1 OK", "api", { ts: T + 1, details: true });
    pub.event("api ← you: order 2", "api");
    await until(() => sends().length === 3);
    const [report, review, order] = sends();
    assert.deepEqual(lastRow(report), appRow(`${APP}/?session=lead-1&focus=report%3Aapi%3A${T}`));
    assert.equal(report.params.reply_markup.inline_keyboard[0].length, 2, "ⓘ details and 🧾 diff as they were");
    assert.equal(review.params.reply_markup.inline_keyboard.length, 1, "no app row");
    assert.equal(order.params.reply_markup, undefined);
    const key = Object.entries(JSON.parse(readFileSync((pub as any).file, "utf8")) as Record<string, any>).find(([, entry]) => entry.event === T)![0];
    pub.showEvent(key, "the whole report");
    await until(() => edits().length === 1);
    assert.deepEqual(lastRow(edits()[0]), appRow(`${APP}/?session=lead-1&focus=report%3Aapi%3A${T}`));
  });

  it("app: focus parsed and validated; a card opens Needs you, `lead` the Lead tab, a report its view", () => {
    assert.deepEqual(focusFrom("?session=s1&focus=api%2Fq-2"), { kind: "card", sessionId: "s1", ref: "api/q-2" });
    assert.deepEqual(focusFrom("?session=s1&focus=lead"), { kind: "lead", sessionId: "s1" });
    assert.deepEqual(focusFrom(`?session=s1&focus=report%3Aweb%20team%3A${T}`), { kind: "report", sessionId: "s1", child: "web team", at: T });
    for (const bad of ["?focus=lead", "?session=s1&focus=", "?session=s1&focus=report%3Aapi%3Anope", "?session=s1&focus=report%3A%3A12", `?session=s1&focus=${"x".repeat(200)}`, "?session=s1&focus=a%0Ab"]) assert.equal(focusFrom(bad), undefined, bad);
    assert.deepEqual(startRoutes("?session=s1&focus=api%2Fq-2"), [{ view: "tabs", tab: "needs" }]);
    assert.deepEqual(startRoutes("?session=s1&focus=lead"), [{ view: "tabs", tab: "sessions" }, { view: "session", id: "s1", seg: "lead" }]);
    assert.deepEqual(startRoutes(`?session=s1&focus=report%3Aapi%3A${T}`), [{ view: "tabs", tab: "sessions" }, { view: "session", id: "s1", seg: "children", auto: true }, { view: "report", id: "s1", child: "api", at: T }]);
    // A gate's link: the report view wins (its buttons decide the review), as other deep links.
    assert.deepEqual(startRoutes(`?session=s1&focus=review-4&view=report&child=api&eventAt=${T}`).at(-1), { view: "report", id: "s1", child: "api", at: T });
  });

  it("app: a card still waiting is the target; one already settled says how and opens its session", () => {
    const card = { key: "s1:api/q-2", sessionId: "s1", action: { ref: "api/q-2", kind: "answer" } } as unknown as NeedsCard;
    assert.deepEqual(focusOutcome({ kind: "card", sessionId: "s1", ref: "api/q-2" }, [card], undefined), { card: "s1:api/q-2" });
    const snapshot = { settled: [{ ref: "api/q-2", text: "✓ answered in TUI: v2" }] };
    assert.deepEqual(focusOutcome({ kind: "card", sessionId: "s1", ref: "api/q-2" }, [], snapshot), { toast: "already answered: answered in TUI: v2", session: "s1" });
    assert.deepEqual(focusOutcome({ kind: "card", sessionId: "s1", ref: "api/q-9" }, [], snapshot), { toast: "no longer waiting", session: "s1" });
    assert.equal(focusOutcome({ kind: "card", sessionId: "s1", ref: "api/q-2" }, [], undefined), undefined, "not loaded yet: wait");
  });

  it("the snapshot says how recent items settled (scrubbed), for the app's already-answered", () => {
    const snapshot = buildSnapshot({ sessionId: "s1", title: "t", cwd: "/x", now: T, panel: { flockOn: true, autoSpawn: false }, agents: [], phases: new Map(), events: [], unread: 0, waiting: [], settled: [["api/q-2", "✓ answered in TUI: v2 at /Users/me/secret/x.ts"]] });
    assert.deepEqual(snapshot.settled, [{ ref: "api/q-2", text: "✓ answered in TUI: v2 at …/x.ts" }]);
  });
});
