// Flock-made worktrees: the close note (UX-9) and `/flock worktrees` pruning (item 19), against a real temp git repo.
import { createTestDir, createMockExtensionApi, fakeTmux, testApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

describe("flock worktrees (UX-9, item 19)", async () => {
  const { createIntentWorktree, flockWorktrees, flockWorktreeAt, pruneFlockWorktree, cleanupCommand } = await import("../pi-extension/subagents/worktree.ts");
  const { runFlock } = await import("../pi-extension/subagents/flock-command.ts");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const branchExists = (repo: string, branch: string) => git(repo, "branch", "--list", branch) !== "";
  let dir = "";
  let repo = "";
  /** A worktree with one commit; `merge` fast-forwards main onto it. */
  const worktree = (name: string, merge: boolean) => {
    const made = createIntentWorktree(repo, name);
    writeFileSync(join(made.path, `${name}.txt`), name);
    git(made.path, "add", ".");
    git(made.path, "commit", "-qm", name);
    if (merge) git(repo, "merge", "-q", "--ff-only", made.branch);
    return made;
  };

  before(() => {
    dir = createTestDir("pi-flock-worktrees-");
    repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "seed\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-qm", "seed");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("prunes only the merged, clean worktree of a closed child, after one confirmation", async () => {
    const merged = worktree("merged", true);
    // The usual node_modules link: removed first, and not counted as a change.
    mkdirSync(join(dir, "deps"), { recursive: true });
    symlinkSync(join(dir, "deps"), join(merged.path, "node_modules"));
    const dirty = worktree("dirty", true);
    writeFileSync(join(dirty.path, "scratch.txt"), "not committed");
    const running = worktree("running", true);
    const unmerged = worktree("unmerged", false);
    const live = [join(running.path, "sub")];

    const states = Object.fromEntries(flockWorktrees([repo], live).map((wt) => [wt.branch, wt]));
    assert.deepEqual(
      [merged, dirty, running, unmerged].map(({ branch }) => [states[branch].merged, states[branch].dirty, states[branch].live]),
      [[true, false, false], [true, true, false], [true, false, true], [false, false, false]],
    );
    assert.equal(states[merged.branch].target, "main");

    const calls: string[] = [];
    const confirms: string[] = [];
    const ctx = { ui: {
      confirm: async (title: string, message: string) => { calls.push(`confirm:${title}`); confirms.push(message); return true; },
      notify: (text: string) => { calls.push(`notify:${text}`); },
    } } as any;
    const host = {
      state: () => ({ children: [], flockOn: true, autoApprove: false }),
      worktrees: () => flockWorktrees([repo], live),
      pruneWorktree: (_: unknown, wt: any) => pruneFlockWorktree(wt, live),
    } as any;
    await runFlock("worktrees", ctx, host);

    assert.deepEqual(calls, ["confirm:Prune 1 merged, clean worktree?", "notify:Pruned 1 worktree and its branch."]);
    assert.match(confirms[0], new RegExp(`✓ prune  \\S*\\.worktrees/${merged.branch.slice("pi-intent/".length)} · ${merged.branch} · merged into main · clean · no child running`));
    assert.match(confirms[0], /• keep {3}\S+ · pi-intent\/dirty-\S+ · merged into main · uncommitted changes · no child running/);
    assert.match(confirms[0], /• keep {3}\S+ · pi-intent\/running-\S+ · merged into main · clean · child running/);
    assert.match(confirms[0], /• keep {3}\S+ · pi-intent\/unmerged-\S+ · not merged into main · clean · no child running/);
    assert.match(confirms[0], /node_modules link, then runs git worktree remove and git branch -d/);

    assert.equal(existsSync(merged.path), false);
    assert.equal(branchExists(repo, merged.branch), false);
    assert.ok(existsSync(join(dir, "deps")), "the link target is untouched");
    for (const kept of [dirty, running, unmerged]) {
      assert.ok(existsSync(kept.path), kept.branch);
      assert.ok(branchExists(repo, kept.branch), kept.branch);
    }

    // Nothing left to prune: a list, no confirmation.
    calls.length = 0;
    await runFlock("worktrees", ctx, host);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^notify:Flock worktrees · nothing to prune \(unmerged, dirty or running\):\n/);

    // The prune checks again: a stale "merged, clean" snapshot never deletes unmerged, dirty or running work.
    for (const kept of [dirty, running, unmerged]) {
      const stale = { ...states[kept.branch], merged: true, dirty: false, live: false };
      assert.match(pruneFlockWorktree(stale, live)!, /uncommitted changes|running|not merged/);
      assert.ok(existsSync(kept.path) && branchExists(repo, kept.branch), kept.branch);
    }
  });

  it("keeps worktrees of running children of any lead: child panes anywhere on the tmux server, and this session's own", async () => {
    // Fresh worktrees: clean, no new commits, so merged. Only liveness keeps them.
    const elsewhere = createIntentWorktree(repo, "other-lead");
    const own = createIntentWorktree(repo, "own-child");
    const free = createIntentWorktree(repo, "free");
    const pane = JSON.stringify({ owner: "another-lead", name: "api", cwd: join(elsewhere.path, "sub") });
    const tmux = fakeTmux({ script: (LOG_ARGS) => `${LOG_ARGS}\n[ "$1" = list-panes ] && printf '%s\\n' '' 'not json' '${pane}'\nexit 0` });
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.set("own-child", { id: "own-child", name: "own", cwd: own.cwd });
    try {
      const live = testApi.liveChildCwds();
      assert.deepEqual(tmux.calls(), ["list-panes -a -F #{@pi-child-state}"], "the whole server, not the lead's window");
      const states = Object.fromEntries(flockWorktrees([repo], live).map((wt) => [wt.branch, wt]));
      assert.deepEqual([elsewhere, own, free].map(({ branch }) => [states[branch].merged, states[branch].dirty, states[branch].live]), [[true, false, true], [true, false, true], [true, false, false]]);
      for (const kept of [elsewhere, own]) {
        assert.equal(pruneFlockWorktree(states[kept.branch], live), "a child is running in it");
        assert.equal(pruneFlockWorktree({ ...states[kept.branch], live: false }, testApi.liveChildCwds()), "a child is running in it", "checked again at prune time");
        assert.ok(existsSync(kept.path) && branchExists(repo, kept.branch), kept.branch);
      }
      assert.equal(pruneFlockWorktree(states[free.branch], live), undefined);
      assert.equal(existsSync(free.path), false);

      // No tmux server: no panes. Any other tmux failure throws instead of reporting none.
      tmux.write(() => `echo "no server running on /tmp/tmux-0/default" >&2; exit 1`);
      assert.deepEqual(testApi.liveChildCwds(), [own.cwd]);
      tmux.write(() => `echo "lost server" >&2; exit 1`);
      assert.throws(() => testApi.liveChildCwds(), /lost server/);
    } finally {
      runningMap.delete("own-child");
      tmux.restore();
    }
  });

  it("names the worktree, branch, state and cleanup command in the close note and the close confirmation", async () => {
    const made = worktree("closing", false);
    const sessionFile = join(dir, "closing.jsonl");
    const result = { name: "api", task: "", summary: "", sessionFile, exitCode: 0, elapsed: 90 };
    const final = testApi.completionMessage({ name: "api", agent: "repo", task: "", sessionFile, persistent: true, cwd: made.cwd }, result);
    const command = cleanupCommand(flockWorktreeAt(made.cwd)!);
    assert.equal(final.message.content, [
      'Sub-agent "api" closed by the user',
      "",
      `Left behind: worktree ${made.path} on branch ${made.branch} (not merged into main · clean).`,
      `Clean up: ${command}`,
      "Git refuses this until the branch is merged and the worktree is clean.",
    ].join("\n"));
    const root = realpathSync(repo);
    assert.equal(command, `rm -f ${made.path}/node_modules && git -C ${root} worktree remove ${made.path} && git -C ${root} branch -d ${made.branch}`);
    assert.equal(final.options.triggerTurn, false);
    assert.deepEqual(final.message.details.leftBehind, final.message.content.split("\n").slice(2));
    // The card shows the lines, so the command can be copied.
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const { renderer } = registeredMessageRenderers.find((entry: any) => entry.name === "subagent_result");
    (await import("@earendil-works/pi-coding-agent")).initTheme();
    const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };
    const card = renderer(final.message, { expanded: false }, theme).render(1000).join("\n");
    assert.ok(card.includes(`Clean up: ${command}`));

    // A child outside a flock worktree gets no lines.
    const plain = testApi.completionMessage({ name: "api", agent: "repo", task: "", sessionFile, persistent: true, cwd: repo }, result);
    assert.equal(plain.message.content, 'Sub-agent "api" closed by the user');

    // The close confirmation lists the same lines.
    const confirms: string[] = [];
    const ctx = { ui: { confirm: async (_: string, message: string) => { confirms.push(message); return false; }, notify() {} } } as any;
    const host = { state: () => ({ children: [{ name: "api", label: "api" }], flockOn: true, autoApprove: false }), leftBehind: () => final.message.details.leftBehind } as any;
    await runFlock("close api", ctx, host);
    assert.equal(confirms[0], ["Kills the pane; the close is reported like any other.", ...final.message.details.leftBehind].join("\n"));
  });
});
