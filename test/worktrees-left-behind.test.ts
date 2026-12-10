// The worktree a closed child leaves behind: its close note, card and confirmation (UX-9, RG-1c). Split from worktrees.test.ts.
import { createMockExtensionApi } from "./helpers.ts";
import { worktreeRepo } from "./worktree-fixtures.ts";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { completionMessage, leftBehindOf } from "../pi-extension/subagents/watch.ts";
import { registerName } from "../pi-extension/subagents/session.ts";
import { setTranscriptMode } from "../pi-extension/subagents/transcript.ts";
import { statusConfig as transcriptConfig } from "../pi-extension/subagents/state.ts";

// These tests check the full boxes: transcript full, also in each session they start. The compact lines: transcript.test.ts.
before(() => {
  transcriptConfig.flockDefaults.transcript = "full";
  setTranscriptMode("full");
});

describe("flock worktrees (UX-9, item 19)", async () => {
  const { runFlock } = await import("../pi-extension/subagents/flock-command.ts");
  const { at, worktree } = worktreeRepo();
  let dir = "";
  let repo = "";
  before(() => ({ dir, repo } = at));

  it("names the worktree, branch and state in the close note and the close confirmation, and points to /flock worktrees", async () => {
    const made = worktree("closing", false);
    const sessionFile = join(dir, "closing.jsonl");
    const registryDir = join(dir, "closing-artifacts");
    registerName(registryDir, "api", { sessionFile, sessionId: null, base: made.base }); // api created it
    const result = { name: "api", task: "", summary: "", sessionFile, exitCode: 0, elapsed: 90 };
    const final = completionMessage({ name: "api", agent: "repo", task: "", sessionFile, persistent: true, cwd: made.cwd, registryDir }, result);
    const cleanUp = "Clean up: /flock worktrees (dashboard w) prunes it once the branch is merged and the worktree is clean.";
    assert.equal(final.message.content, [
      'Sub-agent "api" closed by the user',
      "",
      `Left behind: worktree ${made.path} on branch ${made.branch} (not merged into main · clean).`,
      cleanUp,
    ].join("\n"));
    // No copy-paste shell command: `rm -f …/node_modules` would delete a regular file of that name too (UX2-01).
    assert.doesNotMatch(final.message.content, /\brm\b|git -C|worktree remove/);
    assert.equal(final.options.triggerTurn, false);
    assert.deepEqual(final.message.details.leftBehind, final.message.content.split("\n").slice(2));
    // The card shows the lines.
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "subagent_result");
    (await import("@earendil-works/pi-coding-agent")).initTheme();
    const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };
    const card = renderer(final.message, { expanded: false }, theme).render(1000).join("\n");
    assert.ok(card.includes(cleanUp));

    // `/flock autoclose` keeps the same left-behind lines under its own first line.
    const auto = completionMessage({ name: "api", agent: "repo", task: "", sessionFile, persistent: true, cwd: made.cwd, registryDir, autoClosed: true }, result);
    assert.equal(auto.message.content, ['Auto-closed "api": reported done.', "", ...final.message.details.leftBehind].join("\n"));
    const autoCard = renderer(auto.message, { expanded: false }, theme).render(1000).join("\n");
    assert.match(autoCard, /api \(repo\) — auto-closed: reported done · 1m 30s/);
    assert.ok(autoCard.includes(cleanUp));

    // A child outside a flock worktree gets no lines.
    const plain = completionMessage({ name: "api", agent: "repo", task: "", sessionFile, persistent: true, cwd: repo, registryDir }, result);
    assert.equal(plain.message.content, 'Sub-agent "api" closed by the user');

    // The close confirmation lists the same lines.
    const confirms: string[] = [];
    const ctx = { ui: { confirm: async (_: string, message: string) => { confirms.push(message); return false; }, notify() {} } } as any;
    const host = { state: () => ({ children: [{ name: "api", label: "api" }], flockOn: true, autoSpawn: false }), leftBehind: () => final.message.details.leftBehind } as any;
    await runFlock("close api", ctx, host);
    assert.equal(confirms[0], ["Kills the pane; the close is reported like any other.", ...final.message.details.leftBehind].join("\n"));
  });

  it("RG-1c: only the child that created the worktree lists it as left behind; a reviewer or child that borrowed it via cwd does not", async () => {
    const made = worktree("borrowed", false);
    const registryDir = join(dir, "borrowed-artifacts");
    const at = (name: string) => join(dir, `${name}.jsonl`);
    registerName(registryDir, "api", { sessionFile: at("api"), sessionId: null, base: made.base });
    registerName(registryDir, "review-api", { sessionFile: at("review-api"), sessionId: null });
    registerName(registryDir, "helper", { sessionFile: at("helper"), sessionId: null });
    const close = (running: any) => completionMessage({ task: "", cwd: made.cwd, registryDir, sessionFile: at(running.name), ...running }, { name: running.name, task: "", summary: "VERDICT: PASS", sessionFile: at(running.name), exitCode: 0, elapsed: 5 });
    const owner = close({ name: "api", agent: "repo", persistent: true });
    assert.match(owner.message.content, new RegExp(`Left behind: worktree ${made.path} on branch ${made.branch}`));
    assert.deepEqual(leftBehindOf({ name: "api", cwd: made.cwd, registryDir }), owner.message.details.leftBehind, "the close confirmation lists the same");
    const reviewer = close({ name: "review-api", agent: "reviewer", review: { id: "rv-1", child: "api", sha: "abc" } });
    assert.doesNotMatch(reviewer.message.content, /Left behind|Clean up/);
    assert.equal(reviewer.message.details.leftBehind, undefined);
    const borrower = close({ name: "helper", agent: "repo", persistent: true });
    assert.doesNotMatch(borrower.message.content, /Left behind|Clean up/);
    assert.deepEqual(leftBehindOf({ name: "helper", cwd: made.cwd, registryDir }), []);
  });
});
