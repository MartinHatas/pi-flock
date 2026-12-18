// rv-60 (MA-14 review): the budget is checked where a solo lead spends (its turn settling) and when the limit changes; a
// warning counts as sent only once Telegram took it; a fork's copied usage is its parent's; a midnight DST skips is the
// day's first instant; a warm check is cheap (no history copy, no re-read); unpriced per period; the relay's guard.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { periodStarts, type SnapshotCost } from "../miniapp/shared/cost.ts";
import { createRelay } from "../miniapp/relay/server.ts";
import { BudgetAlerts, costRow, entryCosts, LeadCosts, ringBudget } from "../pi-extension/subagents/cost.ts";
import { getArtifactDir } from "../pi-extension/subagents/launch.ts";
import { nameRegistryPath } from "../pi-extension/subagents/session.ts";
import { usageView } from "../miniapp/web/model.ts";
import { BOT_ID, initData, publicKey, snapshot as fixtureSnapshot, T0, USER } from "./miniapp-fixtures.ts";
import { until } from "./telegram-fake.ts";

const assistant = (at: number, cost: number | undefined, tokens = 1000) => ({ type: "message", id: `e${at}${Math.random()}`, parentId: null, timestamp: new Date(at).toISOString(), message: { role: "assistant", content: [], usage: { input: tokens, output: 10, totalTokens: tokens + 10, ...(cost === undefined ? {} : { cost: { total: cost } }) }, timestamp: at } });

/** A lead in the mock Pi, with its own session manager (entries, count, id, header) and the budget's Telegram send replaced. */
async function lead(opts: { sessionId?: string; header?: { timestamp: string; parentSession?: string }; entries?: any[] } = {}) {
  const pi = createMockExtensionApi();
  let active = ["subagent"];
  pi.api.getActiveTools = () => active;
  pi.api.setActiveTools = (tools: string[]) => { active = tools; };
  const entries: any[] = opts.entries ?? [];
  pi.api.appendEntry = (customType: string, data: any) => void entries.push({ type: "custom", customType, data, id: `c${entries.length}`, parentId: null, timestamp: new Date().toISOString() });
  const index = await import("../pi-extension/subagents/index.ts");
  index.default(pi.api);
  const sessionManager = {
    getSessionId: () => opts.sessionId ?? "s-1", getEntries: () => [...entries], getEntryCount: () => entries.length, getBranch: () => [...entries],
    getHeader: () => (opts.header ? { type: "session", id: opts.sessionId ?? "s-1", cwd: "/r", ...opts.header } : null), getSessionDir: () => undefined, getLeafId: () => null,
  };
  const notes: string[] = [];
  const ctx: any = { ...pi.lead.ctx, sessionManager, hasUI: true, ui: { ...pi.lead.ctx.ui, notify: (text: string) => void notes.push(text), confirm: async () => true, setWidget() {}, setStatus() {} } };
  pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  const sent: string[] = [];
  let send: (text: string) => Promise<boolean> | undefined = async (text) => (sent.push(text), true);
  index.__test__.setBudgetSend((text) => send(text));
  const remote = index.__test__.telegramRemote()!(ctx);
  const alerts = () => entries.filter((entry) => entry.customType === "flock-budget-alert").map((entry) => entry.data.key);
  return { pi, index, ctx, entries, sent, notes, remote, alerts, setSend: (next: typeof send) => void (send = next), done: () => pi.fire("session_shutdown", { reason: "reload" }) };
}
const today = () => periodStarts(Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone).dayKey;

describe("rv-60 1: checked where the money is spent", () => {
  it("a solo lead (no panel tick): its turn settles past the limit, the warning goes", async () => {
    const s = await lead();
    assert.equal(s.remote.budget!({ daily: 5 }).status, "done");
    assert.deepEqual(s.sent, [], "nothing spent yet");
    s.entries.push(assistant(Date.now() - 1_000, 6));
    s.pi.fire("agent_settled", { type: "agent_settled" }, s.ctx);
    await until(() => s.sent.length === 1);
    assert.match(s.sent[0], /^🛑 Budget: today's \$5\.00 is spent \(\$6\.00\)/);
    await until(() => s.alerts().length === 2);
    assert.deepEqual(s.alerts(), [`daily:${today()}:80`, `daily:${today()}:100`]);
    s.done();
  });

  it("a budget set below what is spent warns at once", async () => {
    // Its own session id: the lead's cost ledger is per session (test 1's `s-1` ledger is not this session's).
    const s = await lead({ sessionId: "s-1b", entries: [assistant(Date.now() - 1_000, 4.2)] });
    assert.equal(s.remote.budget!({ daily: 5 }).status, "done");
    await until(() => s.sent.length === 1);
    assert.match(s.sent[0], /^💸 Budget: 80 % of today's \$5\.00 spent \(\$4\.20\)/);
    s.done();
  });
});

describe("rv-60 2: spent only once sent", () => {
  it("nothing publishes: not spent (the TUI hears it once); publishing: sent and kept; a failed send stays due", async () => {
    const s = await lead({ sessionId: "s-2", entries: [assistant(Date.now() - 1_000, 6)] });
    s.setSend(() => undefined);
    s.remote.budget!({ daily: 5 });
    await s.index.__test__.checkBudget(s.ctx);
    await s.index.__test__.checkBudget(s.ctx);
    assert.deepEqual(s.alerts(), [], "not consumed");
    assert.equal(s.notes.filter((note) => note.startsWith("🛑 Budget")).length, 1, "the TUI once");
    s.setSend(async () => false);
    await s.index.__test__.checkBudget(s.ctx);
    assert.deepEqual(s.alerts(), [], "a failed send isn't consumed either");
    s.setSend(async (text) => (s.sent.push(text), true));
    await s.index.__test__.checkBudget(s.ctx);
    assert.equal(s.sent.length, 1);
    assert.deepEqual(s.alerts(), [`daily:${today()}:80`, `daily:${today()}:100`]);
    await s.index.__test__.checkBudget(s.ctx);
    assert.equal(s.sent.length, 1, "once");
    s.done();
  });

  it("a send on its way isn't due again; its result decides", async () => {
    const alerts = new BudgetAlerts([]);
    const cost: SnapshotCost = { lead: { today: 9, week: 9 }, children: [], total: { today: 9, week: 9 }, currency: "USD", tz: "UTC", budget: { daily: 10 } };
    const starts = periodStarts(Date.parse("2026-12-16T09:00:00Z"), "UTC");
    let finish!: (ok: boolean) => void;
    const kept: string[] = [];
    const first = ringBudget(alerts, cost, starts, { text: () => "x", send: () => new Promise((resolve) => (finish = resolve)), persist: (key) => void kept.push(key) });
    assert.deepEqual(alerts.due(cost, starts), [], "on its way");
    finish(false);
    await first;
    assert.equal(alerts.due(cost, starts).length, 1, "failed: due again");
    assert.deepEqual(kept, []);
  });
});

describe("rv-60 3: a fork's copied usage is its parent's", () => {
  it("Pi's own fork: the parent's $10 isn't the fork's; what the fork spends is", () => {
    const dir = mkdtempSync(join(tmpdir(), "rv60-fork-"));
    try {
      const parent = SessionManager.create(dir, dir);
      parent.appendMessage({ role: "user", content: "hi", timestamp: Date.now() } as any);
      parent.appendMessage({ role: "assistant", content: [{ type: "text", text: "yo" }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 10 } }, stopReason: "stop", timestamp: Date.now(), api: "x", provider: "x", model: "x" } as any);
      const starts = periodStarts(Date.now(), "UTC");
      assert.equal(new LeadCosts().update(parent as any).row(starts).today, 10);
      const fork = SessionManager.forkFrom(parent.getSessionFile()!, dir, dir);
      const costs = new LeadCosts();
      assert.deepEqual(costs.update(fork as any).row(starts), { today: 0, week: 0 }, "copied: the parent's");
      fork.appendMessage({ role: "assistant", content: [{ type: "text", text: "more" }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } }, stopReason: "stop", timestamp: Date.now() + 5, api: "x", provider: "x", model: "x" } as any);
      assert.equal(costs.update(fork as any).row(starts).today, 0.5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the fork's budget check: no spend, no warning", async () => {
    const forkedAt = Date.now() - 500;
    const s = await lead({ sessionId: "fork-1", header: { timestamp: new Date(forkedAt).toISOString(), parentSession: "/p/parent.jsonl" }, entries: [assistant(forkedAt - 10_000, 10)] });
    s.remote.budget!({ daily: 9 });
    await s.index.__test__.checkBudget(s.ctx);
    assert.equal(s.index.__test__.costFor(s.ctx).total.today, 0);
    assert.deepEqual(s.sent, []);
    s.done();
  });
});

describe("rv-60 4: a midnight DST skips", () => {
  it("America/Havana 2026-03-08 (00:00 → 01:00): the day begins at the change, 05:00Z; Saturday 23:30 is Saturday's", () => {
    const sunday = periodStarts(Date.parse("2026-03-08T12:00:00Z"), "America/Havana");
    assert.equal(sunday.day, Date.parse("2026-03-08T05:00:00Z"));
    assert.equal(sunday.dayKey, "2026-03-08");
    const saturdayLate = Date.parse("2026-03-08T04:30:00Z"); // 23:30 CST
    assert.equal(periodStarts(saturdayLate, "America/Havana").dayKey, "2026-03-07");
    assert.deepEqual(costRow(entryCosts([assistant(saturdayLate, 3)]), sunday), { today: 0, week: 3 }, "Saturday's spend stays Saturday's (and the week's)");
    // The week that began Monday 2026-03-02 00:00 CST.
    assert.equal(sunday.week, Date.parse("2026-03-02T05:00:00Z"));
  });
});

describe("rv-60 5: a warm check is cheap", () => {
  it("5000 lead entries and 30 closed children of 2 MB: warm < 5 ms, no history copy, no re-read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rv60-perf-"));
    try {
      const now = Date.now();
      const entries = Array.from({ length: 5000 }, (_, i) => (i % 2 ? assistant(now - i * 60_000, 0.01) : { type: "message", id: `u${i}`, parentId: null, timestamp: new Date(now - i * 60_000).toISOString(), message: { role: "user", content: "x".repeat(200) } }));
      const registry: Record<string, unknown> = {};
      const filler = JSON.stringify({ type: "message", id: "f", parentId: null, timestamp: new Date(now).toISOString(), message: { role: "user", content: "y".repeat(1000) } });
      const priced = JSON.stringify(assistant(now - 1_000, 0.02));
      for (let i = 0; i < 30; i++) {
        const lines: string[] = [];
        let size = 0;
        while (size < 2 * 1024 * 1024) {
          const line = lines.length % 10 ? filler : priced;
          lines.push(line);
          size += line.length + 1;
        }
        const file = join(dir, `child-${i}.jsonl`);
        writeFileSync(file, `${lines.join("\n")}\n`);
        registry[`child-${i}`] = { sessionFile: file, sessionId: null };
      }
      const artifacts = getArtifactDir(dir, "s-perf");
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(nameRegistryPath(artifacts), JSON.stringify(registry));
      const s = await lead({ sessionId: "s-perf", entries });
      let copies = 0;
      const getEntries = s.ctx.sessionManager.getEntries;
      s.ctx.sessionManager.getEntries = () => (copies++, getEntries());
      s.ctx.sessionManager.getSessionDir = () => dir;
      // Cold: kicks off the children's catch-up (off this path), then it settles.
      const cold = s.index.__test__.costFor(s.ctx);
      assert.ok(cold.children.length === 30);
      await s.index.__test__.childCostsIdle();
      const full = s.index.__test__.costFor(s.ctx);
      assert.ok(full.children.every((child) => child.today > 0), "every file read");
      const reads = s.index.__test__.childCosts().bytesRead;
      copies = 0;
      const times: number[] = [];
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        s.index.__test__.costFor(s.ctx);
        times.push(performance.now() - start);
      }
      await s.index.__test__.childCostsIdle();
      times.sort((a, b) => a - b);
      assert.ok(times[10] < 5, `warm median ${times[10].toFixed(2)} ms`);
      if (process.env.SHOW_TIMES) console.log(`warm median ${times[10].toFixed(3)} ms, max ${times.at(-1)!.toFixed(3)} ms`);
      assert.equal(copies, 0, "no copy of the lead's history while nothing was appended");
      assert.equal(s.index.__test__.childCosts().bytesRead, reads, "no file read again");
      s.done();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rv-60 6: unpriced per period", () => {
  it("yesterday's unpriced turn leaves today's amount as it is", () => {
    const now = Date.parse("2026-12-16T09:00:00Z");
    const starts = periodStarts(now, "UTC");
    const row = costRow(entryCosts([assistant(Date.parse("2026-12-15T09:00:00Z"), undefined), assistant(now - 1_000, 1.5)]), starts);
    assert.deepEqual(row, { today: 1.5, week: 1.5, unpriced: true });
    const view = usageView({ lead: row, children: [], total: row, currency: "USD", tz: "UTC" })!;
    assert.equal(view.today, "$1.50");
    assert.equal(view.week, "≥ $1.50");
    assert.equal(view.rows[0].today, "$1.50");
  });
});

describe("rv-60 7: the relay's list takes finite totals only", () => {
  it("a total past the double's range (Infinity) isn't listed", async () => {
    const SECRET = "s3cr3t-relay-token";
    const relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => T0, log: () => {}, sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
      const body = JSON.stringify(fixtureSnapshot("lead-1", { cost: { lead: { today: 1, week: 1 }, children: [], total: { today: 1, week: 1 }, currency: "USD", tz: "UTC" } as any })).replace('"total":{"today":1,', '"total":{"today":1e400,');
      assert.match(body, /1e400/);
      const put = await fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body });
      assert.equal(put.status, 204);
      const list = await (await fetch(`${base}/api/v1/app/sessions`, { headers: { "x-telegram-init-data": initData({ authDate: Math.floor(T0 / 1000) - 60 }) } })).json();
      assert.equal(list[0].cost, undefined);
    } finally {
      await relay.close();
    }
  });
});
