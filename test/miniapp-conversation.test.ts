// MA-1: the lead conversation for the Mini App (pi-extension/subagents/miniapp-conversation.ts): user messages (with
// where they came from) and the lead's final text per turn, from the session branch; no tool calls, no thinking, no
// intermediate assistant text; redacted, then cut; the snapshot's last 3 and the on-demand artifact (20, 64 KB).
import "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conversationArtifact, conversationItems, MESSAGE_SOURCE_ENTRY, sourceMarker } from "../pi-extension/subagents/miniapp-conversation.ts";
import { buildArtifact } from "../pi-extension/subagents/miniapp-artifacts.ts";
import { buildSnapshot } from "../pi-extension/subagents/miniapp-snapshot.ts";
import { runAction, type ActionHost } from "../pi-extension/telegram/miniapp-actions.ts";
import { redactForRelay } from "../pi-extension/telegram/snapshot-redact.ts";
import { actionOf, actionProblem, snapshotProblem, CONVERSATION_MAX_BYTES, type QueuedAction } from "../miniapp/shared/snapshot.ts";
import { FAKE } from "./fake-secrets.ts";

const T = Date.UTC(2026, 11, 14, 9, 0);
let n = 0;
const entry = (message: Record<string, unknown>) => ({ type: "message", id: `e${++n}`, parentId: null, timestamp: new Date(message.timestamp as number).toISOString(), message });
const user = (at: number, content: unknown) => entry({ role: "user", content, timestamp: at });
const lead = (at: number, content: unknown[], stopReason = "stop") => entry({ role: "assistant", content, stopReason, timestamp: at, api: "x", provider: "x", model: "x", usage: {} });
const marker = (text: string, source: "tui" | "telegram" | "miniapp") => ({ type: "custom", id: `e${++n}`, parentId: null, timestamp: "", customType: MESSAGE_SOURCE_ENTRY, data: sourceMarker(text, source) });
const text = (value: string) => ({ type: "text", text: value });

/** One turn of each kind: typed in the TUI, from Telegram (steered mid-run), from the app; tools and thinking between. */
function branch() {
  return [
    marker("look at the api tests", "tui"),
    user(T, "look at the api tests"),
    lead(T + 1_000, [{ type: "thinking", thinking: "SECRET PLAN" }, text("Checking the tests first."), { type: "toolCall", id: "t1", name: "bash", arguments: { command: "cat ~/.env" } }], "toolUse"),
    entry({ role: "toolResult", toolCallId: "t1", toolName: "bash", content: [text("API_KEY=abcdefghijklmnop")], isError: false, timestamp: T + 2_000 }),
    marker("also run lint", "telegram"),
    user(T + 3_000, [text("also run lint")]),
    lead(T + 4_000, [{ type: "thinking", thinking: "hmm" }, text("Tests pass; lint is clean.")]),
    { type: "custom", id: "c1", parentId: null, timestamp: "", customType: "flock-event", data: {} },
    entry({ role: "custom", customType: "orchestrator_info", content: "[orchestrator info] api reported", display: true, timestamp: T + 5_000 }),
    marker("ship it", "miniapp"),
    user(T + 6_000, "ship it"),
    lead(T + 7_000, [text(`Done. Token was OPENAI_API_KEY=${FAKE.openai}`)]),
  ];
}

describe("lead conversation (MA-1)", () => {
  it("items: user messages with their source, the lead's final text per turn; no tool calls, thinking or intermediate text", () => {
    const items = conversationItems(branch() as any);
    assert.deepEqual(items.map((item) => [item.role, item.source ?? "", item.text.slice(0, 26)]), [
      ["user", "tui", "look at the api tests"],
      ["user", "telegram", "also run lint"],
      ["lead", "", "Tests pass; lint is clean."],
      ["user", "miniapp", "ship it"],
      ["lead", "", "Done. Token was OPENAI_API"],
    ]);
    assert.deepEqual(items.map((item) => item.at), [T, T + 3_000, T + 4_000, T + 6_000, T + 7_000]);
    const all = JSON.stringify(items);
    for (const hidden of ["SECRET PLAN", "Checking the tests", "cat ~/.env", "abcdefghijklmnop", "orchestrator info"]) assert.ok(!all.includes(hidden), hidden);
  });

  it("a marker labels only the message it was made for, once: the same text again, unmarked, isn't the operator's", () => {
    const items = conversationItems([marker("hi", "telegram"), user(T, "hi"), user(T + 1, "hi"), marker("hi", "tui"), user(T + 2, "hi")] as any);
    assert.deepEqual(items.map((item) => [item.source, item.at]), [["telegram", T], ["tui", T + 2]]);
  });

  it("rv-45 1: only what the operator typed or sent leaves Pi: skill and template expansions, flock's prompts and injected messages don't", () => {
    const skill = "---\nname: deploy\n---\n# Deploy\nRun ./scripts/deploy.sh with PROD_DB_URL from ~/.secrets";
    const items = conversationItems([
      marker("check the logs", "tui"), user(T, "check the logs"),
      // `/skill:deploy now` as typed; Pi stores SKILL.md's contents.
      marker("/skill:deploy now", "tui"), user(T + 1, `<skill name="deploy">\n${skill}\n</skill>\n\nnow`),
      marker("/review api", "tui"), user(T + 2, "You are a code reviewer. Review the api diff in detail…"),
      user(T + 3, 'Use subagent with agent: "repo", name: "api", task: "Goal: x"'),
      user(T + 4, "[injected by an extension] context"),
      marker("ship it", "telegram"), user(T + 5, "ship it"),
      marker("and tag it", "miniapp"), user(T + 6, [text("and tag it"), { type: "image", data: "x", mimeType: "image/png" }]),
    ] as any);
    assert.deepEqual(items.map((item) => [item.source, item.text]), [["tui", "check the logs"], ["telegram", "ship it"], ["miniapp", "and tag it"]]);
    assert.ok(!JSON.stringify(items).includes("deploy.sh"));
  });

  it("rv-45 2: only a completed reply goes: aborted and failed attempts don't, a retried one shows once, an omitted one never", () => {
    const failed = lead(T + 1, [text("Half an ans")], "error");
    const omitted = lead(T + 4, [text("too long for the context")]);
    const items = conversationItems([
      marker("go", "tui"), user(T, "go"),
      failed, lead(T + 2, [text("The whole answer.")]),
      marker("again", "tui"), user(T + 3, "again"), lead(T + 3, [text("Partial befo")], "aborted"),
      omitted, { type: "context_edit", id: "x1", parentId: null, timestamp: "", targetId: omitted.id, replacement: null },
      lead(T + 5, [text("Length cut")], "length"),
      lead(T + 6, [text("Final.")]),
    ] as any);
    assert.deepEqual(items.map((item) => item.text), ["go", "The whole answer.", "again", "Final."]);
  });

  it("rv-45 1: the lead marks what is typed in the TUI (Pi's `input`, before expansion), never what an extension sends", async () => {
    const { createMockExtensionApi } = await import("./helpers.ts");
    const subagents = (await import("../pi-extension/subagents/index.ts")).default;
    const pi = createMockExtensionApi();
    const entries: Array<[string, unknown]> = [];
    pi.api.appendEntry = (type: string, data: unknown) => void entries.push([type, data]);
    subagents(pi.api);
    pi.startSession();
    await Promise.all(pi.fire("input", { type: "input", text: "/skill:deploy now", source: "interactive" }, pi.lead.ctx));
    await Promise.all(pi.fire("input", { type: "input", text: "Use subagent with agent: x", source: "extension" }, pi.lead.ctx));
    await Promise.all(pi.fire("input", { type: "input", text: "via rpc", source: "rpc" }, pi.lead.ctx));
    assert.deepEqual(entries.filter(([type]) => type === MESSAGE_SOURCE_ENTRY).map(([, data]) => data), [sourceMarker("/skill:deploy now", "tui")]);
    pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, pi.lead.ctx);
  });

  it("snapshot: lead.recent is the last 3, oldest first, redacted, then cut at 1500 (multi-line kept); valid for the relay", () => {
    const long = `${"word ".repeat(298)}OPENAI_API_KEY=${FAKE.openai}`;
    const items = [...conversationItems(branch() as any), { at: T + 8_000, role: "user" as const, source: "tui" as const, text: `line one\nline two\x1b[31m red\x1b[0m\n${long}` }];
    const snapshot = buildSnapshot({
      sessionId: "lead-1", title: "t", cwd: "/x", now: T + 9_000, panel: { flockOn: true, autoSpawn: false }, agents: [], phases: new Map(), events: [], unread: 0, waiting: [],
      busy: false, conversation: items,
    });
    assert.equal(snapshotProblem(snapshot, "lead-1"), undefined);
    const recent = snapshot.lead!.recent!;
    assert.deepEqual(recent.map((item) => [item.role, item.source ?? "", item.at]), [["user", "miniapp", T + 6_000], ["lead", "", T + 7_000], ["user", "tui", T + 8_000]]);
    assert.match(recent[1].text, /OPENAI_API_KEY=‹redacted›/);
    assert.ok(!JSON.stringify(recent).includes(FAKE.openai.slice(0, 12)));
    assert.match(recent[2].text, /^line one\nline two red\n/, "newlines kept, ANSI gone");
    assert.ok(recent[2].text.length <= 1500, String(recent[2].text.length));
    assert.deepEqual([recent[0].cut, recent[2].cut], [undefined, true], "rv-45 5: a cut preview says so");
    assert.ok(!recent[2].text.includes(FAKE.openai.slice(0, 8)), "redacted before the cut: no half key");
    assert.equal(buildSnapshot({ sessionId: "lead-1", title: "t", cwd: "/x", now: T, panel: { flockOn: true, autoSpawn: false }, agents: [], phases: new Map(), events: [], unread: 0, waiting: [], busy: true }).lead!.recent, undefined, "none: no field");
  });

  it("artifact: the last 20 items, earlier ones paged by `before`, each cut at 8000 after redaction, a secret redacted", () => {
    const many = Array.from({ length: 30 }, (_, i) => (i % 2 ? [lead(T + i * 1_000, [text(`reply ${i}`)])] : [marker(`ask ${i}`, "tui"), user(T + i * 1_000, `ask ${i}`)])).flat();
    const latest = conversationArtifact([...many, lead(T + 40_000, [text(`${"x".repeat(9_000)} password=hunter2-long-one`)])] as any);
    assert.equal(latest.kind, "conversation");
    assert.equal(latest.items.length, 20);
    assert.equal(latest.truncated, true, "earlier ones exist");
    assert.equal(latest.items[0].text, "reply 11");
    assert.ok(latest.items.at(-1)!.text.length <= 8_000);
    const earlier = conversationArtifact(many as any, { before: T + 11_000 });
    assert.deepEqual(earlier.items.map((item) => item.text), Array.from({ length: 11 }, (_, i) => (i % 2 ? `reply ${i}` : `ask ${i}`)));
    assert.equal(earlier.truncated, undefined, "nothing before it");
    const secret = conversationArtifact(branch() as any);
    assert.ok(!redactForRelay(JSON.stringify(secret)).includes(FAKE.openai.slice(0, 12)));
    assert.ok(!JSON.stringify(secret).includes(FAKE.openai.slice(0, 12)), "redacted by the builder too");
  });

  it("artifact: at most 64 KB serialized, as the relay gets it: the oldest go first", () => {
    const big = Array.from({ length: 20 }, (_, i) => lead(T + i, [text(`${i} ${"é".repeat(7_900)}`)]));
    const built = conversationArtifact(big as any);
    assert.ok(Buffer.byteLength(redactForRelay(JSON.stringify(built))) <= CONVERSATION_MAX_BYTES);
    assert.ok(built.items.length < 20 && built.items.length > 0);
    assert.equal(built.truncated, true);
    assert.match(built.items.at(-1)!.text, /^19 /, "the newest kept");
  });

  it("fetch `conversation`: no child; the relay's check and shape; Pi builds it from the branch", async () => {
    assert.equal(actionProblem({ id: "abcdefgh-1", kind: "fetch", what: "conversation" }), undefined);
    assert.equal(actionProblem({ id: "abcdefgh-1", kind: "fetch", what: "conversation", eventAt: T }), undefined);
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "fetch", what: "conversation", eventAt: -1 }) ?? "", /eventAt/);
    assert.deepEqual(actionOf({ id: "abcdefgh-1", kind: "fetch", what: "conversation", child: "api", commit: "abc1234", eventAt: T }), { id: "abcdefgh-1", kind: "fetch", what: "conversation", eventAt: T });
    assert.match(actionProblem({ id: "abcdefgh-1", kind: "fetch", what: "log", child: "api" }) ?? "", /what must be/);
    const src = { events: [], known: () => false, checkout: () => undefined, reviews: () => [], orders: () => undefined, branch: () => branch() as any };
    const built = await buildArtifact({ what: "conversation" }, src);
    assert.ok("artifact" in built && built.artifact.kind === "conversation" && built.artifact.items.length === 5);
    const paged = await buildArtifact({ what: "conversation", eventAt: T + 4_000 }, src);
    assert.ok("artifact" in paged && paged.artifact.kind === "conversation" && paged.artifact.items.length === 2);
    const host: ActionHost = {
      remote: {} as any, pairedUserId: () => 42, live: () => true, choices: () => undefined, settled: () => undefined,
      artifact: async (spec) => ({ error: `asked ${JSON.stringify(spec)}` }),
    };
    const outcome = await runAction({ id: "abcdefgh-1", kind: "fetch", what: "conversation", eventAt: T, userId: 42, queuedAt: 0 } as QueuedAction, host);
    assert.deepEqual(outcome, { status: "rejected", message: `asked {"what":"conversation","eventAt":${T}}` });
  });

  it("rv-45 3: the upload's own secrets are cut before the 8000 cut, and the body as sent stays within 64 KB", async () => {
    const secret = "plainsecretvalue-xyz";
    const branch = [lead(T, [text(`${"x".repeat(7_992)}${secret}`)]), ...Array.from({ length: 19 }, (_, i) => lead(T + i + 1, [text(`${i} ${"qzvwmkpd ".repeat(880)}`)]))];
    const src = { events: [], known: () => false, checkout: () => undefined, reviews: () => [], orders: () => undefined, branch: () => branch as any };
    const built = await buildArtifact({ what: "conversation" }, src, { secrets: [secret, "qzvwmkpd"] });
    const items = (built as any).artifact;
    const sent = redactForRelay(JSON.stringify(items), [secret, "qzvwmkpd"]);
    assert.ok(!sent.includes(secret.slice(0, 6)), "no prefix left at the cut");
    assert.ok(Buffer.byteLength(sent) <= CONVERSATION_MAX_BYTES, String(Buffer.byteLength(sent)));
  });

  it("a steer from the app or Telegram says where it came from (the marker), the TUI's path unchanged", () => {
    const steered: unknown[][] = [];
    const host: ActionHost = {
      remote: { steer: (...args: unknown[]) => void steered.push(args) } as any, pairedUserId: () => 42, live: () => true, choices: () => undefined, settled: () => undefined,
    };
    runAction({ id: "abcdefgh-1", kind: "steer", text: " ship it ", userId: 42, queuedAt: 0 } as QueuedAction, host);
    assert.deepEqual(steered, [["ship it", "Mini App"]]);
    assert.deepEqual(sourceMarker(" ship it\n", "miniapp"), sourceMarker("ship it", "miniapp"), "trimmed");
    assert.notDeepEqual(sourceMarker("ship it", "miniapp"), sourceMarker("ship it!", "miniapp"));
    assert.ok(!JSON.stringify(sourceMarker("ship it", "miniapp")).includes("ship"), "a digest, not the text again");
  });
});
