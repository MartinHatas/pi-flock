// MA-2: a diff-comments order on the Pi side: through the topic's RemoteActions (index.ts, as the app's `order`), the
// order event keeps `meta: {from: "diff", comments, commit}` and its line says "from diff, N comments", as the child's
// timeline does; a closed child refuses it, and the lead fallback (a steer) goes as a user message.
import { until } from "./helpers.ts";
import { setup } from "./review-cap-fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffOrderBody, leadFallback } from "../miniapp/shared/diff-order.ts";
import { flockEvents } from "../pi-extension/subagents/events.ts";
import { buildArtifact } from "../pi-extension/subagents/miniapp-artifacts.ts";
import { runAction } from "../pi-extension/telegram/miniapp-actions.ts";
import type { QueuedAction, TimelineArtifact } from "../miniapp/shared/snapshot.ts";

const SHA = "4f2a9c1e88d0b1a2c3d4e5f60718293a4b5c6d7e";

describe("MA-2: a diff-comments order on the Pi side", () => {
  it("goes to the child through RemoteActions; its event keeps meta and reads `from diff, N comments`; the timeline shows it", async () => {
    const t = setup("off" as any);
    const index = await import("../pi-extension/subagents/index.ts");
    const notes: string[] = [];
    const remote = index.__test__.telegramRemote()!({ isIdle: () => true, abort: () => {}, ui: { notify: (text: string) => notes.push(text) }, sessionManager: t.lead.ctx.sessionManager, cwd: t.cwd } as any);
    const body = (diffOrderBody({ branch: "feat/TG-7", commit: SHA, comments: [{ file: "src/a.ts", line: 3, t: "+", quote: "x", note: "y" }, { file: "src/a.ts", line: 9, t: "-", quote: "z", note: "w" }] }) as { text: string }).text;
    const host = { remote, pairedUserId: () => 42, live: () => true, choices: () => undefined, settled: () => undefined };
    const outcome = runAction({ id: "abcdefgh-1", kind: "order", child: "api", text: body, userId: 42, queuedAt: 0 } as QueuedAction, host);
    assert.deepEqual(outcome, { status: "done", message: "✓ order sent to api" });
    await until(() => flockEvents().some((event) => event.kind === "order" && event.child === "api" && !!event.meta), "the order event");
    const event = flockEvents().findLast((item) => item.kind === "order" && item.child === "api")!;
    assert.deepEqual(event.meta, { from: "diff", comments: 2, commit: SHA });
    assert.match(event.text, /^api ← you: order \S+ \(from diff, 2 comments\)$/);
    const timeline = await buildArtifact({ what: "timeline", child: "api" }, { events: flockEvents(), known: () => true, checkout: () => undefined, reviews: () => [], orders: () => undefined });
    const item = (timeline as { artifact: TimelineArtifact }).artifact.items.findLast((entry) => entry.kind === "order")!;
    assert.match(item.title, /\(from diff, 2 comments\)/);
    assert.deepEqual(item.meta, { from: "diff", comments: 2, commit: SHA });
    // A plain order from the app keeps its own line and no meta.
    runAction({ id: "abcdefgh-2", kind: "order", child: "api", text: "Run the tests", userId: 42, queuedAt: 0 } as QueuedAction, host);
    await until(() => flockEvents().findLast((item) => item.kind === "order")?.text.includes("Run the tests") ?? false, "the plain order");
    assert.equal(flockEvents().findLast((item) => item.kind === "order")!.meta, undefined);
  });

  it("a closed child refuses it; the fallback goes to the lead as a steer, the same body after its prefix", async () => {
    const t = setup("off" as any);
    const index = await import("../pi-extension/subagents/index.ts");
    const remote = index.__test__.telegramRemote()!({ isIdle: () => true, abort: () => {}, ui: { notify: () => {} }, sessionManager: t.lead.ctx.sessionManager, cwd: t.cwd } as any);
    const host = { remote, pairedUserId: () => 42, live: () => true, choices: () => undefined, settled: () => undefined };
    const body = (diffOrderBody({ branch: "feat/TG-7", commit: SHA, comments: [{ file: "src/a.ts", line: 3, t: "+", quote: "x", note: "y" }] }) as { text: string }).text;
    assert.deepEqual(runAction({ id: "abcdefgh-3", kind: "order", child: "gone", text: body, userId: 42, queuedAt: 0 } as QueuedAction, host), { status: "rejected", message: "gone isn't running: nothing sent." });
    assert.deepEqual(runAction({ id: "abcdefgh-4", kind: "steer", text: leadFallback("gone", body), userId: 42, queuedAt: 0 } as QueuedAction, host), { status: "done", message: "✓ sent to the lead" });
    assert.deepEqual(t.sentUserMessages, [leadFallback("gone", body)]);
  });
});
