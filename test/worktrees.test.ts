// Flock worktrees (UX-9, item 19): listing, pruning and keeping them. Named branches: worktrees-branches.test.ts; left-behind lines: worktrees-left-behind.test.ts.
import { dashboardHost, dashboardUi, fakeTmux, testApi } from "./helpers.ts";
import { branchExists, git, worktreeRepo } from "./worktree-fixtures.ts";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runningSubagents } from "../pi-extension/subagents/state.ts";

const DOWN = "\x1b[B";

describe("flock worktrees (UX-9, item 19)", async () => {
  const { createIntentWorktree, flockWorktrees, pruneFlockWorktree } = await import("../pi-extension/subagents/worktree.ts");
  const { runFlock } = await import("../pi-extension/subagents/flock-command.ts");
  const { at, worktree } = worktreeRepo();
  let dir = "";
  let repo = "";
  before(() => ({ dir, repo } = at));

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
      [[true, undefined, false], [true, "uncommitted changes", false], [true, undefined, true], [false, undefined, false]],
    );
    assert.equal(states[merged.branch].target, "main");

    const calls: string[] = [];
    const confirms: string[] = [];
    const keys: string[][] = [["p"], []];
    const screens: string[][] = [];
    const ctx = { ui: {
      confirm: async (title: string, message: string) => { calls.push(`confirm:${title}`); confirms.push(message); return true; },
      notify: (text: string) => { calls.push(`notify:${text}`); },
      custom: dashboardUi(keys, screens, 200, calls),
    } } as any;
    const host = {
      ...dashboardHost(),
      state: () => ({ children: [], flockOn: true, autoSpawn: false }),
      worktrees: () => flockWorktrees([repo], live),
      pruneWorktree: (_: unknown, wt: any) => pruneFlockWorktree(wt, live),
    } as any;
    // DX-7: /flock worktrees opens the dashboard's Worktrees tab; p prunes every merged, clean one after one confirmation.
    await runFlock("worktrees", ctx, host);

    assert.deepEqual(calls, ["dashboard", "confirm:Prune 1 merged, clean worktree?", "notify:Pruned 1 worktree and its branch.", "dashboard"]);
    assert.match(screens[0].join("\n"), /Worktrees · 4 · 1 to prune/);
    assert.match(screens[1].join("\n"), /Worktrees · 3 · 0 to prune/, "DX-9: back on the tab, read again after the prune");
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

    // Nothing left to prune: p and Enter say why, no confirmation.
    calls.length = 0;
    keys.push(["p"], ["\r"], [DOWN, "\r"]);
    for (let i = 0; i < 3; i++) await runFlock("worktrees", ctx, host);
    assert.deepEqual(calls, ["dashboard", "dashboard", "dashboard"]);
    assert.match(screens[2].join("\n"), /Nothing to prune: every worktree is unmerged, dirty, running or not flock's\./);
    assert.match(screens[3].join("\n"), /pi-intent\/dirty-\S+ stays: not clean: uncommitted changes/);
    assert.match(screens[4].join("\n"), /pi-intent\/running-\S+ stays: a child is running in it/);

    // The prune checks again: a stale "merged, clean" snapshot never deletes unmerged, dirty or running work.
    for (const kept of [dirty, running, unmerged]) {
      const stale = { ...states[kept.branch], merged: true, dirty: undefined, live: false };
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
    const runningMap = runningSubagents as Map<string, any>;
    runningMap.set("own-child", { id: "own-child", name: "own", cwd: own.cwd });
    try {
      const live = testApi.liveChildCwds();
      assert.deepEqual(tmux.calls(), ["list-panes -a -F #{@pi-child-state}"], "the whole server, not the lead's window");
      const states = Object.fromEntries(flockWorktrees([repo], live).map((wt) => [wt.branch, wt]));
      assert.deepEqual([elsewhere, own, free].map(({ branch }) => [states[branch].merged, states[branch].dirty, states[branch].live]), [[true, undefined, true], [true, undefined, true], [true, undefined, false]]);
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

  it("keeps worktrees with ignored files or a node_modules that is not a symlink; prunes one whose only extra is a node_modules symlink (A1-01, UX2-01)", async () => {
    // Untracked `node_modules` entries, before main ignores anything.
    const file = worktree("nm-file", true);
    writeFileSync(join(file.path, "node_modules"), "a real file");
    const folder = worktree("nm-dir", true);
    mkdirSync(join(folder.path, "node_modules"));
    writeFileSync(join(folder.path, "node_modules", "kept.txt"), "a real directory");
    // Main ignores scratch/ and node_modules from here on, as most repos do.
    const ignoring = createIntentWorktree(repo, "ignoring");
    writeFileSync(join(ignoring.path, ".gitignore"), "scratch/\nnode_modules\n");
    git(ignoring.path, "add", ".gitignore");
    git(ignoring.path, "commit", "-qm", "ignore");
    git(repo, "merge", "-q", "--ff-only", ignoring.branch);
    const ignored = worktree("ignored", true);
    mkdirSync(join(ignored.path, "scratch"));
    writeFileSync(join(ignored.path, "scratch", "local-notes"), "mine");
    const ignoredFile = worktree("nm-ignored-file", true);
    writeFileSync(join(ignoredFile.path, "node_modules"), "a real file, ignored");
    // An ignored node_modules link: pruned, its target untouched.
    mkdirSync(join(dir, "deps-ignored"));
    writeFileSync(join(dir, "deps-ignored", "pkg.js"), "dependency");
    symlinkSync(join(dir, "deps-ignored"), join(ignoring.path, "node_modules"));

    const states = Object.fromEntries(flockWorktrees([repo]).map((wt) => [wt.branch, wt]));
    const kept = { [file.branch]: "node_modules is not a symlink", [folder.branch]: "node_modules is not a symlink", [ignored.branch]: "ignored files", [ignoredFile.branch]: "node_modules is not a symlink" };
    for (const [branch, reason] of Object.entries(kept)) {
      assert.equal(states[branch].dirty, reason, branch);
      assert.equal(states[branch].merged, true, branch);
    }
    assert.equal(states[ignoring.branch].dirty, undefined);

    // The list names the reason.
    const notes: string[] = [];
    const ctx = { ui: { confirm: async () => true, notify: (text: string) => { notes.push(text); }, custom: dashboardUi([["p"]]) } } as any;
    const host = { ...dashboardHost(), state: () => ({ children: [], flockOn: true, autoSpawn: false }), worktrees: () => flockWorktrees([repo]), pruneWorktree: (_: unknown, wt: any) => pruneFlockWorktree(wt) } as any;
    const { worktreeLine } = await import("../pi-extension/subagents/flock-command.ts");
    assert.match(worktreeLine(states[ignored.branch]), /^• keep .* · merged into main · ignored files · no child running$/);
    assert.match(worktreeLine(states[file.branch]), /^• keep .* · merged into main · node_modules is not a symlink · no child running$/);
    await runFlock("worktrees", ctx, host);

    // Stale "clean" snapshots are checked again at prune time.
    for (const branch of Object.keys(kept)) {
      assert.match(pruneFlockWorktree({ ...states[branch], dirty: undefined })!, /^not clean: /, branch);
    }
    assert.equal(readFileSync(join(file.path, "node_modules"), "utf8"), "a real file");
    assert.equal(readFileSync(join(folder.path, "node_modules", "kept.txt"), "utf8"), "a real directory");
    assert.equal(readFileSync(join(ignored.path, "scratch", "local-notes"), "utf8"), "mine");
    assert.equal(readFileSync(join(ignoredFile.path, "node_modules"), "utf8"), "a real file, ignored");
    for (const branch of Object.keys(kept)) assert.ok(branchExists(repo, branch), branch);

    assert.equal(existsSync(ignoring.path), false);
    assert.equal(branchExists(repo, ignoring.branch), false);
    assert.equal(readFileSync(join(dir, "deps-ignored", "pkg.js"), "utf8"), "dependency", "the link target is untouched");
  });
});
