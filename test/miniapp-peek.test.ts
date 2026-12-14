// MA-11: live child activity and Peek. The snapshot's `children[].activity` from the activity file (redacted, plain,
// capped; pushes still throttled); a `pane` fetch: the child's last ~60 pane lines, captured on request, redacted with
// the door's secrets, ≤ 32 KB, refused when it can't or mustn't; the app's activity line and Peek states.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { actionOf, actionProblem } from "../miniapp/shared/snapshot.ts";
import { buildSnapshot, snapshotActivity } from "../pi-extension/subagents/miniapp-snapshot.ts";
import { PANE_BUDGET_BYTES, paneArgs, paneArtifact, panePeek } from "../pi-extension/subagents/miniapp-pane.ts";
import { relayBytes } from "../pi-extension/telegram/snapshot-redact.ts";
import { MiniAppPusher } from "../pi-extension/telegram/miniapp.ts";
import { parseStatusConfig } from "../pi-extension/subagents/status.ts";
import { activityLine, peekView } from "../miniapp/web/model.ts";
import { at, flock, NOW, PHASES } from "./quack-fixtures.ts";
import { snapshot as fixtureSnapshot } from "./miniapp-fixtures.ts";
import { FAKE } from "./fake-secrets.ts";
import { until } from "./telegram-fake.ts";

const activity = (over: Record<string, unknown> = {}) => ({ version: 1, runningChildId: "x", updatedAt: NOW, sequence: 1, latestEvent: "tool_execution_start", phase: "active", agentActive: true, turnActive: true, providerActive: false, toolActive: false, ...over }) as any;

describe("MA-11: the snapshot's activity", () => {
  it("a tool and since it started; a line of what it writes (plain, redacted, ≤ 200); idle since; none without activity", () => {
    assert.deepEqual(snapshotActivity(activity({ toolActive: true, toolName: "bash", toolStartedAt: NOW - 42_000, activeScope: "tool" })), { tool: "bash", since: NOW - 42_000 });
    const writing = snapshotActivity(activity({ activeScope: "streaming", activeSince: NOW - 5_000, lastText: `${"x ".repeat(200)}\x1b[31mDone\x1b[0m: wrote /Users/mahatas/secret-repo/src/x.ts with token=${FAKE.github}` }), ["my-own-secret-value"])!;
    assert.equal(writing.since, NOW - 5_000);
    assert.ok(writing.line!.length <= 200, String(writing.line!.length));
    assert.ok(!writing.line!.includes("\x1b") && !writing.line!.includes(FAKE.github) && !writing.line!.includes("/Users/mahatas"), writing.line);
    assert.match(writing.line!, /^…[x ]+Done: wrote …\/x\.ts with token=‹redacted›$/);
    assert.deepEqual(snapshotActivity(activity({ phase: "waiting", agentActive: false, turnActive: false, waitingSince: NOW - 180_000 })), { since: NOW - 180_000 });
    assert.equal(snapshotActivity(undefined), undefined);
    // In the built snapshot, per child.
    const agents = flock();
    agents[0] = { ...agents[0], activity: activity({ toolActive: true, toolName: "edit", toolStartedAt: NOW - 1_000 }) };
    const built = at(() => buildSnapshot({ sessionId: "lead-1", title: "t", cwd: "/r", now: NOW, panel: { flockOn: true, autoSpawn: false }, agents, phases: PHASES, events: [], unread: 0, waiting: [] }));
    assert.deepEqual(built.children.find((child) => child.name === agents[0].name)!.activity, { tool: "edit", since: NOW - 1_000 });
  });

  it("the throttle holds: rapid activity changes push at most once per 2 s", async () => {
    const puts: number[] = [];
    let n = 0;
    const fetch = (async (_url: string, init?: RequestInit) => (init?.method === "PUT" && puts.push(Date.now()), new Response(null, { status: 204 }))) as unknown as typeof globalThis.fetch;
    const pusher = new MiniAppPusher({ url: "http://127.0.0.1:9", sessionId: "lead-1", active: () => true, build: () => fixtureSnapshot("lead-1", { children: [{ name: "api", profile: "repo", state: "working", label: "working", elapsedSec: 1, questions: [], reviews: [], activity: { line: `line ${n++}` } } as any] }), secret: async () => "relay-secret-for-tests-0123456789", fetch, everyMs: 300, keepaliveMs: 60_000 });
    const started = Date.now();
    pusher.start();
    const timer = setInterval(() => pusher.changed(), 10);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    clearInterval(timer);
    pusher.stop();
    // everyMs 300 here (2 s in Pi): over ~1 s of changes every 10 ms, at most ~1000/300 + 1 pushes.
    assert.ok(puts.length >= 2 && puts.length <= Math.ceil((Date.now() - started) / 300) + 1, `${puts.length} PUTs`);
    for (let i = 1; i < puts.length; i++) assert.ok(puts[i] - puts[i - 1] >= 250, `${puts[i] - puts[i - 1]} ms apart`);
  });
});

describe("MA-11: the pane artifact", () => {
  it("captured with tmux capture-pane -p -J -S -60 -t <pane> (execFile args)", () => {
    assert.deepEqual(paneArgs("%12"), ["capture-pane", "-p", "-J", "-S", "-60", "-t", "%12"]);
  });

  it("plain, redacted with the door's secrets, ≤ 32 KB (oldest lines go first)", () => {
    const text = [`\x1b[32m$ npm test\x1b[0m`, `export GITHUB_TOKEN=${FAKE.github}`, "the bot token is BOTSECRETVALUE123", ...FAKE.privateKey.split("\n"), "ok 12 tests", "", ""].join("\n");
    const artifact = paneArtifact("api", text, NOW, ["BOTSECRETVALUE123"]);
    const body = JSON.stringify(artifact);
    assert.equal(artifact.kind, "pane");
    assert.equal(artifact.child, "api");
    assert.equal(artifact.at, NOW);
    assert.ok(!body.includes(FAKE.github) && !body.includes("BOTSECRETVALUE123") && !body.includes("b3BlbnNzaC1rZXktdjEAAAAABG5vbmU") && !body.includes("\\u001b"), body);
    assert.equal(artifact.lines[0], "$ npm test");
    assert.equal(artifact.lines.at(-1), "ok 12 tests", "trailing blank lines dropped");
    const big = paneArtifact("api", Array.from({ length: 60 }, (_, i) => `${i}:${"y".repeat(2000)}`).join("\n"), NOW, []);
    assert.ok(relayBytes(big, []) <= PANE_BUDGET_BYTES, String(relayBytes(big, [])));
    assert.equal(big.truncated, true);
    assert.match(big.lines.at(-1)!, /^59:/, "the newest lines stay");
  });

  it("refused when the child isn't running or has no pane, flock is off, publishing is off, or Peek is switched off; else captured", async () => {
    const calls: string[][] = [];
    const capture = async (args: string[]) => (calls.push(args), "hello\nworld\n");
    const base = { peek: true, flockOn: true, publishing: true, child: "api", running: { surface: "%7" }, secrets: [] };
    assert.deepEqual(await panePeek({ ...base, running: undefined }, capture), { error: "api isn't running: nothing to peek at" });
    assert.deepEqual(await panePeek({ ...base, running: { surface: "" } }, capture), { error: "api has no pane" });
    assert.deepEqual(await panePeek({ ...base, flockOn: false }, capture), { error: "flock is off in this session" });
    assert.deepEqual(await panePeek({ ...base, publishing: false }, capture), { error: "publishing is off: turn it on in the TUI with /fl telegram on" });
    assert.deepEqual(await panePeek({ ...base, peek: false }, capture), { error: "Peek is off on this Pi (flock.telegram.miniApp.peek)" });
    assert.equal(calls.length, 0, "never captured for a refusal");
    const ok = await panePeek(base, capture, () => NOW);
    assert.deepEqual(ok, { artifact: { kind: "pane", child: "api", at: NOW, lines: ["hello", "world"] } });
    assert.deepEqual(calls, [paneArgs("%7")]);
    assert.deepEqual(await panePeek(base, async () => { throw new Error("can't find pane: %7"); }), { error: "the pane can't be read: can't find pane: %7" });
  });

  it("the config switch: on by default; off turns Peek off in Pi and in the snapshot's capability", async () => {
    const parse = (miniApp: unknown) => parseStatusConfig({ status: { enabled: true }, flock: { telegram: { miniApp } } });
    assert.equal(parse({}).telegramMiniAppPeek, true);
    assert.equal(parse({ peek: false }).telegramMiniAppPeek, false);
    assert.throws(() => parse({ peek: "no" }), /flock\.telegram\.miniApp\.peek must be true or false/);
    const pi = createMockExtensionApi();
    pi.api.getActiveTools = () => ["subagent"];
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    pi.startSession();
    assert.equal(index.__test__.miniAppSnapshot()!(pi.lead.ctx as any).peek, true, "on by default, where the app may act");
    pi.fire("session_shutdown", { reason: "reload" });
  });

  it("the relay takes a `pane` fetch for a child, nothing else", () => {
    assert.equal(actionProblem({ id: "abcdefgh-1", kind: "fetch", what: "pane", child: "api" }), undefined);
    assert.deepEqual(actionOf({ id: "abcdefgh-1", kind: "fetch", what: "pane", child: "api", commit: "abc1234" }), { id: "abcdefgh-1", kind: "fetch", what: "pane", child: "api" });
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "fetch", what: "pane" })!, /child is required/);
  });
});

describe("MA-11: the app", () => {
  it("the activity line: running a tool, writing, idle; elapsed counted here", () => {
    assert.deepEqual(activityLine({ tool: "bash", since: NOW - 42_000 }, NOW), { text: "Running bash", since: NOW - 42_000, elapsed: "42 s" });
    assert.deepEqual(activityLine({ line: "Writing the odds parser", since: NOW - 3_000 }, NOW), { text: "Writing · Writing the odds parser", since: NOW - 3_000, elapsed: "3 s" });
    assert.deepEqual(activityLine({ since: NOW - 180_000 }, NOW), { text: "idle", since: NOW - 180_000, elapsed: "3 min" });
    assert.equal(activityLine(undefined, NOW), undefined);
  });

  it("Peek: loading, failed with why, shown with captured N s ago; only offered where the snapshot says so", () => {
    assert.deepEqual(peekView(undefined, undefined, NOW), { state: "loading" });
    assert.deepEqual(peekView(undefined, "api isn't running: nothing to peek at", NOW), { state: "error", text: "api isn't running: nothing to peek at" });
    const shown = peekView({ kind: "pane", child: "api", at: NOW - 12_000, lines: ["a", "b"] }, undefined, NOW);
    assert.deepEqual(shown, { state: "shown", lines: ["a", "b"], captured: "captured 12 s ago", truncated: false, banner: "May contain sensitive output: redacted, not stored." });
  });
});
