// MA-14: cost and usage. Pi's own accounting (the usage Pi records per assistant message, as its footer sums it) for the
// lead and every child session it still has, today and this week in the operator's zone; a budget (config, or the
// app's `budget` action, audited as a setting) that rings once per period at 80 % and 100 % (MA-12 kind `budget`,
// never off); the app's Usage card, Sessions chip, Settings › Budget and banner.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { actionOf, actionProblem, type QueuedAction } from "../miniapp/shared/snapshot.ts";
import { budgetAlert, budgetLevel, periodStarts, type SnapshotCost } from "../miniapp/shared/cost.ts";
import { DEFAULT_NOTIFY, notifyChangeProblem, parseNotify } from "../miniapp/shared/notify.ts";
import { BudgetAlerts, buildCost, costRow, entryCosts, ringBudget, SessionFileCosts } from "../pi-extension/subagents/cost.ts";
import { runAction, type ActionHost } from "../pi-extension/telegram/miniapp-actions.ts";
import type { RemoteActions } from "../pi-extension/telegram/consumer.ts";
import type { AuditInput } from "../pi-extension/telegram/remote-audit.ts";
import { Publisher } from "../pi-extension/telegram/publisher.ts";
import { parseStatusConfig } from "../pi-extension/subagents/status.ts";
import { budgetBanner, budgetView, formatUsd, sessionCards, usageView } from "../miniapp/web/model.ts";

const ID = "abcdefgh-1";
const USER = 42;
const action = (body: Record<string, unknown>): QueuedAction => ({ id: "00000000-0000-4000-8000-000000000001", userId: USER, queuedAt: 0, ...body } as QueuedAction);
const assistant = (at: number, cost: number | undefined, tokens = 1000) => ({ type: "message", timestamp: new Date(at).toISOString(), message: { role: "assistant", content: [], usage: { input: tokens, output: 10, totalTokens: tokens + 10, ...(cost === undefined ? {} : { cost: { total: cost } }) }, timestamp: at } });
const PRAGUE = "Europe/Prague";

describe("MA-14: today and this week in the operator's zone", () => {
  it("today from local midnight, the week from Monday 00:00 local; DST days too", () => {
    // Wed 2026-12-16 10:00 in Prague (UTC+1): today from 2026-12-15T23:00Z, the week from Mon 2026-12-13T23:00Z.
    const now = Date.parse("2026-12-16T09:00:00Z");
    const starts = periodStarts(now, PRAGUE);
    assert.equal(starts.day, Date.parse("2026-12-15T23:00:00Z"));
    assert.equal(starts.week, Date.parse("2026-12-13T23:00:00Z"));
    assert.equal(starts.dayKey, "2026-12-16");
    assert.equal(starts.weekKey, "2026-12-14");
    // Just after local midnight: a new day (UTC still says the 15th).
    assert.equal(periodStarts(Date.parse("2026-12-15T23:30:00Z"), PRAGUE).dayKey, "2026-12-16");
    assert.equal(periodStarts(Date.parse("2026-12-15T23:30:00Z"), "UTC").dayKey, "2026-12-15");
    // Sunday is still the week that began Monday; Monday starts a new one.
    assert.equal(periodStarts(Date.parse("2026-12-20T20:00:00Z"), PRAGUE).weekKey, "2026-12-14");
    assert.equal(periodStarts(Date.parse("2026-12-20T23:10:00Z"), PRAGUE).weekKey, "2026-12-21");
    // The spring change (2026-03-29, Prague to UTC+2): that day began at 23:00Z the day before.
    assert.equal(periodStarts(Date.parse("2026-03-29T12:00:00Z"), PRAGUE).day, Date.parse("2026-03-28T23:00:00Z"));
    assert.equal(periodStarts(Date.parse("2026-03-30T12:00:00Z"), PRAGUE).day, Date.parse("2026-03-29T22:00:00Z"));
  });

  it("entries as Pi's footer counts them; a model without pricing is unpriced, never a guess", () => {
    const now = Date.parse("2026-12-16T09:00:00Z");
    const starts = periodStarts(now, PRAGUE);
    const entries = [
      assistant(Date.parse("2026-12-10T10:00:00Z"), 5), // last week
      assistant(Date.parse("2026-12-14T10:00:00Z"), 1.25), // this week
      assistant(Date.parse("2026-12-15T22:59:00Z"), 0.5), // yesterday, local
      assistant(Date.parse("2026-12-15T23:01:00Z"), 0.75), // today, local
      { type: "usage", timestamp: "2026-12-16T08:00:00.000Z", usage: { cost: { total: 0.1 } } },
      { type: "message", timestamp: "2026-12-16T08:30:00.000Z", message: { role: "user", content: "hi" } },
    ];
    const row = costRow(entryCosts(entries), starts);
    assert.deepEqual(row, { today: 0.85, week: 2.6 });
    const unpriced = costRow(entryCosts([...entries, assistant(Date.parse("2026-12-16T08:40:00Z"), undefined)]), starts);
    assert.deepEqual(unpriced, { today: 0.85, week: 2.6, unpriced: true, unpricedToday: true });
    assert.deepEqual(costRow(entryCosts([assistant(Date.parse("2026-12-16T08:40:00Z"), 0)]), starts), { today: 0, week: 0, unpriced: true, unpricedToday: true }, "tokens at $0: no price known");
    assert.deepEqual(costRow(entryCosts([assistant(Date.parse("2026-12-10T08:40:00Z"), undefined)]), starts), { today: 0, week: 0 }, "unpriced last week: not this week's");
  });

  it("a child's session file read as it grows (only the new lines); closed ones count while their file exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma14-"));
    try {
      const file = join(dir, "api.jsonl");
      const now = Date.parse("2026-12-16T09:00:00Z");
      writeFileSync(file, `${JSON.stringify({ type: "session", id: "x" })}\n${JSON.stringify(assistant(now - 60_000, 0.2))}\n`);
      const files = new SessionFileCosts();
      const starts = periodStarts(now, PRAGUE);
      const today = async () => { files.ledger(file); await files.idle(); return files.ledger(file).row(starts).today; };
      assert.equal(await today(), 0.2);
      appendFileSync(file, `${JSON.stringify(assistant(now - 30_000, 0.3))}\n{"type":"message","mess`);
      assert.equal(await today(), 0.5, "a partial line waits");
      appendFileSync(file, `age":{"role":"assistant","content":[],"usage":{"input":1,"cost":{"total":0.5}},"timestamp":${now}},"timestamp":"${new Date(now).toISOString()}"}\n`);
      assert.equal(await today(), 1);
      files.ledger(join(dir, "gone.jsonl"));
      await files.idle();
      assert.deepEqual(files.ledger(join(dir, "gone.jsonl")).row(starts), { today: 0, week: 0 }, "no file: nothing");
      const cost = buildCost({
        lead: entryCosts([assistant(now - 1_000, 1)]), contextPct: 42, now, tz: PRAGUE,
        children: [{ name: "api", ledger: files.ledger(file) }, { name: "db", items: [] }, { name: "web", items: entryCosts([assistant(now - 2_000, 2)]) }],
        budget: { daily: 5 },
      });
      assert.deepEqual(cost.lead, { today: 1, week: 1, contextPct: 42 });
      assert.deepEqual(cost.children.map((child) => [child.name, child.today]), [["web", 2], ["api", 1], ["db", 0]], "by cost");
      assert.deepEqual(cost.total, { today: 4, week: 4 });
      assert.equal(cost.currency, "USD");
      assert.equal(cost.tz, PRAGUE);
      assert.deepEqual(cost.budget, { daily: 5 });
      assert.deepEqual(cost.alert, { period: "daily", level: 80, spent: 4, limit: 5 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MA-14: the budget", () => {
  it("levels and the alert shown: the highest crossed, the week before the day on a tie", () => {
    assert.equal(budgetLevel(7.9, 10), 0);
    assert.equal(budgetLevel(8, 10), 80);
    assert.equal(budgetLevel(10, 10), 100);
    assert.equal(budgetLevel(10, undefined), 0);
    assert.deepEqual(budgetAlert({ today: 9, week: 30 }, { daily: 10, weekly: 50 }), { period: "daily", level: 80, spent: 9, limit: 10 });
    assert.deepEqual(budgetAlert({ today: 11, week: 45 }, { daily: 10, weekly: 50 }), { period: "daily", level: 100, spent: 11, limit: 10 });
    assert.deepEqual(budgetAlert({ today: 11, week: 55 }, { daily: 10, weekly: 50 }), { period: "weekly", level: 100, spent: 55, limit: 50 });
    assert.equal(budgetAlert({ today: 1, week: 1 }, {}), undefined);
  });

  it("80 % and 100 % ring once each per period; a jump past both sends the 100 % only; a new day starts over", async () => {
    const fired: string[] = [];
    const alerts = new BudgetAlerts([]);
    const sent: string[] = [];
    const ring = async (cost: SnapshotCost, starts: ReturnType<typeof periodStarts>) => {
      const before = sent.length;
      await ringBudget(alerts, cost, starts, { text: (alert) => `${alert.period}:${alert.level}`, send: async (text) => (sent.push(text), true), persist: (key) => void fired.push(key) });
      return sent.slice(before).map((text) => text.split(":"));
    };
    const cost = (today: number, week: number): SnapshotCost => ({ lead: { today, week }, children: [], total: { today, week }, currency: "USD", tz: "UTC", budget: { daily: 10, weekly: 100 } });
    const day1 = periodStarts(Date.parse("2026-12-16T09:00:00Z"), "UTC");
    assert.deepEqual(await ring(cost(5, 5), day1), []);
    assert.deepEqual(await ring(cost(8.5, 8.5), day1), [["daily", "80"]]);
    assert.deepEqual(await ring(cost(9, 9), day1), [], "once");
    assert.deepEqual(await ring(cost(10.5, 10.5), day1), [["daily", "100"]]);
    assert.deepEqual(await ring(cost(12, 12), day1), []);
    const day2 = periodStarts(Date.parse("2026-12-17T09:00:00Z"), "UTC");
    assert.deepEqual(await ring(cost(11, 85), day2), [["daily", "100"], ["weekly", "80"]], "a jump past both: 100 % only");
    assert.deepEqual(fired, ["daily:2026-12-16:80", "daily:2026-12-16:100", "daily:2026-12-17:80", "daily:2026-12-17:100", "weekly:2026-12-14:80"]);
    // What was fired is kept (a session entry): a reload doesn't ring again.
    assert.deepEqual(new BudgetAlerts(fired).due(cost(11, 85), day2), []);
  });

  it("MA-12: a new kind `budget`, ring by default, never off", () => {
    assert.equal(DEFAULT_NOTIFY.kinds.budget, "ring");
    assert.match(notifyChangeProblem({ type: "budget", mode: "off" })!, /never off/);
    assert.equal(notifyChangeProblem({ type: "budget", mode: "silent" }), undefined);
    assert.equal(parseNotify({ v: 2, kinds: { budget: "off" } })!.kinds.budget, "ring");
  });

  it("the publisher sends it as the budget kind says: ring, silent (quiet hours), never off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma14-pub-"));
    const calls: any[] = [];
    let id = 1;
    let mode: "ring" | "silent" | "off" = "ring";
    try {
      const pub = new Publisher({ client: { call: async (method: string, params: any) => (calls.push({ method, params }), { message_id: ++id }) } as any, dir, chatId: 42, thread: () => 7, sessionId: "lead-1", gapMs: 0, onError: () => {}, onOk: () => {}, mode: (kind) => (kind === "budget" ? mode : "ring") });
      pub.budget("💸 80 % of today's $10.00");
      mode = "silent";
      pub.budget("🛑 today's $10.00 is spent");
      mode = "off";
      pub.budget("still goes");
      await pub.flush(2_000);
      assert.deepEqual(calls.map((call) => [call.params.text, call.params.disable_notification]), [["💸 80 % of today's $10.00", false], ["🛑 today's $10.00 is spent", true], ["still goes", true]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("config flock.telegram.miniApp.budget: positive numbers", () => {
    assert.deepEqual(parseStatusConfig({ status: { enabled: true }, flock: { telegram: { miniApp: { budget: { daily: 20, weekly: 100 } } } } }).telegramMiniAppBudget, { daily: 20, weekly: 100 });
    assert.deepEqual(parseStatusConfig({ status: { enabled: true } }).telegramMiniAppBudget, {});
    assert.throws(() => parseStatusConfig({ status: { enabled: true }, flock: { telegram: { miniApp: { budget: { daily: -1 } } } } }), /flock.telegram.miniApp.budget.daily must be a positive number/);
    assert.throws(() => parseStatusConfig({ status: { enabled: true }, flock: { telegram: { miniApp: { budget: { monthly: 5 } } } } }), /monthly/);
  });
});

describe("MA-14: the budget action", () => {
  it("relay: daily and/or weekly, each a positive number or null; only those go on", () => {
    assert.equal(actionProblem({ id: ID, kind: "budget", daily: 20 }), undefined);
    assert.equal(actionProblem({ id: ID, kind: "budget", daily: null, weekly: 100.5 }), undefined);
    assert.deepEqual(actionOf({ id: ID, kind: "budget", weekly: null, extra: 1 }), { id: ID, kind: "budget", weekly: null });
    for (const body of [{}, { daily: 0 }, { daily: -5 }, { daily: "20" }, { weekly: Infinity }, { daily: 2_000_000 }, { daily: true }]) {
      assert.match(actionProblem({ id: ID, kind: "budget", ...body }) ?? "", /budget takes daily and\/or weekly/, JSON.stringify(body));
    }
  });

  it("Pi: saved in the session, over the config; audited as a setting `budget daily=… weekly=…`", async () => {
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (tools: string[]) => { active = tools; };
    const entries: Array<[string, any]> = [];
    pi.api.appendEntry = (type: string, data: any) => void entries.push([type, data]);
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    const ctx: any = { ...pi.lead.ctx, sessionManager: { ...pi.lead.ctx.sessionManager, getSessionId: () => "s-1" }, hasUI: true, ui: { ...pi.lead.ctx.ui, notify() {}, confirm: async () => true, setWidget() {}, setStatus() {} } };
    const remote = index.__test__.telegramRemote()!(ctx);
    assert.deepEqual(remote.budget!({ daily: 20 }), { status: "done", message: "✓ budget: daily $20.00, weekly none" });
    assert.deepEqual(remote.budget!({ daily: 20 }), { status: "already", message: "the budget is already daily $20.00, weekly none" });
    assert.deepEqual(remote.budget!({ weekly: 100, daily: null }), { status: "done", message: "✓ budget: daily none, weekly $100.00" });
    assert.deepEqual(entries.filter(([type]) => type === "flock-budget").at(-1)![1], { v: 1, session: "s-1", daily: null, weekly: 100 });
    assert.deepEqual(index.__test__.miniAppSnapshot()!(ctx).cost!.budget, { weekly: 100 });
    assert.equal(remote.budget!({ daily: -1 }).status, "rejected");
    pi.fire("session_shutdown", { reason: "reload" });

    const audits: AuditInput[] = [];
    const host: ActionHost = {
      remote: { steer: () => {}, order: () => undefined, answer: () => "unknown", stop: () => ({ status: "done", message: "" }), status: () => "", children: () => "", goal: () => "", detail: () => undefined, diff: async () => ({ error: "" }), audit: (entry) => void audits.push(entry), budget: () => ({ status: "done", message: "✓" }) } as RemoteActions,
      pairedUserId: () => USER, live: () => true, choices: () => undefined, settled: () => undefined,
    };
    await runAction(action({ kind: "budget", daily: 20, weekly: null }), host);
    await runAction(action({ kind: "budget", weekly: 50 }), host);
    assert.deepEqual(audits.map((entry) => [entry.action, entry.target, entry.result]), [["setting", "budget daily=20 weekly=none", "done"], ["setting", "budget weekly=50", "done"]]);
  });
});

describe("MA-14: the app", () => {
  const cost: SnapshotCost = {
    lead: { today: 1.2, week: 6.5, contextPct: 42 }, currency: "USD", tz: PRAGUE,
    children: [{ name: "api", today: 0.8, week: 4 }, { name: "web", today: 0.004, week: 2, unpriced: true }, { name: "db", today: 0, week: 0 }],
    total: { today: 2.004, week: 12.5, unpriced: true, unpricedToday: true }, budget: { daily: 2.5, weekly: 50 }, alert: { period: "daily", level: 80, spent: 2.004, limit: 2.5 },
  };

  it("money: cents, under a cent, unknown", () => {
    assert.equal(formatUsd(1.2), "$1.20");
    assert.equal(formatUsd(1234.5), "$1,234.50");
    assert.equal(formatUsd(0.004), "<$0.01");
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(0, true), "unknown");
    assert.equal(formatUsd(1.2, true), "≥ $1.20");
  });

  it("the Usage card: today and week, the lead and children by cost with a bar, the unpriced note", () => {
    const view = usageView(cost)!;
    assert.equal(view.today, "≥ $2.00");
    assert.equal(view.week, "≥ $12.50");
    assert.deepEqual(view.rows.map((row) => [row.name, row.today, row.week, row.pct]), [["Lead", "$1.20", "$6.50", 100], ["api", "$0.80", "$4.00", 62], ["web", "<$0.01", "≥ $2.00", 31], ["db", "$0.00", "$0.00", 0]]);
    assert.match(view.note!, /no price/);
    assert.equal(usageView({ ...cost, children: [], total: { today: 0, week: 0 }, lead: { today: 0, week: 0 } })!.note, undefined);
    assert.equal(usageView(undefined), undefined);
  });

  it("the banner: 80 % warns, 100 % is over", () => {
    assert.deepEqual(budgetBanner(cost), { tone: "warn", text: "⚠️ 80 % of today's budget: $2.00 of $2.50" });
    assert.deepEqual(budgetBanner({ ...cost, alert: { period: "weekly", level: 100, spent: 51, limit: 50 } }), { tone: "over", text: "🛑 Over this week's budget: $51.00 of $50.00" });
    assert.equal(budgetBanner({ ...cost, alert: undefined }), undefined);
  });

  it("Settings › Budget: the values as Pi applies them; a session list chip with today's total", () => {
    assert.deepEqual(budgetView(cost), { daily: "2.5", weekly: "50" });
    assert.deepEqual(budgetView({ ...cost, budget: undefined }), { daily: "", weekly: "" });
    const cards = sessionCards([{ sessionId: "s1", title: "t", updatedAt: 0, online: true, needsYou: 0, counts: { children: 0, working: 0, asking: 0, reported: 0, done: 0, failed: 0 }, cost: { today: 2.004, week: 12.5 } }], 0);
    assert.equal(cards[0].cost, "$2.00 today");
  });
});
