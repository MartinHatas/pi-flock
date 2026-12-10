// Flock-made worktrees: the close note (UX-9) and `/flock worktrees` pruning (item 19), against a real temp git repo.
import { createTestDir, createMockExtensionApi, dashboardHost, dashboardUi, fakeTmux, testApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { completionMessage, leftBehindOf } from "../pi-extension/subagents/watch.ts";
import { registerName } from "../pi-extension/subagents/session.ts";
import { canonicalDir } from "../pi-extension/subagents/agents.ts";
import { setTranscriptMode } from "../pi-extension/subagents/transcript.ts";
import { statusConfig as transcriptConfig } from "../pi-extension/subagents/state.ts";

const DOWN = "\x1b[B";

// These tests check the full boxes: transcript full, also in each session they start. The compact lines: transcript.test.ts.
before(() => {
  transcriptConfig.flockDefaults.transcript = "full";
  setTranscriptMode("full");
});

describe("flock worktrees (UX-9, item 19)", async () => {
  const { branchError, createIntentWorktree, flockWorktrees, flockWorktreeAt, flockWorktreeRoot, pruneFlockWorktree } = await import("../pi-extension/subagents/worktree.ts");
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

  describe("named branches (JB-1)", () => {
    it("creates the worktree on the given branch, with the usual directory, and refuses bad names before creating anything", async () => {
      const made = createIntentWorktree(repo, "API work", { branch: "feat/ABC-1234" });
      assert.equal(made.branch, "feat/ABC-1234");
      assert.equal(git(made.path, "branch", "--show-current"), "feat/ABC-1234");
      assert.match(made.path, /\/\.worktrees\/api-work-[0-9a-f]{8}$/, "the directory comes from the name, not the branch");
      assert.equal(made.base, git(repo, "rev-parse", "HEAD"));

      // An unborn branch in another worktree: checked out there, but not a local branch yet.
      const orphanDir = join(dir, "orphan");
      git(repo, "worktree", "add", "-q", "--detach", orphanDir);
      git(orphanDir, "checkout", "-q", "--orphan", "fix/ABC-9");
      const pattern = /^(feat|fix|refactor|test|docs|ci|chore)\/[A-Z][A-Z0-9]+-[0-9]+$/;
      git(repo, "branch", "chore/ABC-7");
      const before = git(repo, "worktree", "list", "--porcelain");
      const branches = git(repo, "branch", "--list");
      const excluded = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
      const refusals: Array<[string, RegExp | undefined, RegExp]> = [
        ["feat/bad..name", undefined, /^"feat\/bad\.\.name" is not a valid Git branch name\.$/],
        ["@{-1}", undefined, /is not a valid Git branch name/],
        ["feat/ABC-1234", undefined, /^Branch feat\/ABC-1234 is already checked out in \S+api-work-/],
        ["main", undefined, /^Branch main is already checked out in /],
        ["fix/ABC-9", undefined, new RegExp(`^Branch fix/ABC-9 is already checked out in ${canonicalDir(orphanDir)}\\.$`)],
        ["feat/abc-1", pattern, /^"feat\/abc-1" does not match the configured worktrees\.branchPattern \^\(feat\|fix/],
        ["chore/ABC-7", undefined, /^Branch chore\/ABC-7 already exists\.$/],
      ];
      for (const [branch, re, error] of refusals) {
        assert.match(branchError(branch, repo, re)!, error, branch);
        assert.throws(() => createIntentWorktree(repo, "refused", { branch, pattern: re }), (thrown: Error) => error.test(thrown.message.replace(/ No worktree created\.$/, "")) && thrown.message.endsWith("No worktree created."), branch);
      }
      assert.equal(git(repo, "worktree", "list", "--porcelain"), before, "no worktree created");
      assert.equal(git(repo, "branch", "--list"), branches, "no branch created");
      assert.equal(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), excluded);
      assert.equal(branchError("fix/ABC-10", repo, pattern), undefined);
      assert.equal(branchError("feat/abc", undefined, pattern)?.startsWith('"feat/abc" does not match'), true, "no checkout: name and pattern only");
      assert.equal(branchError("chore/ABC-7", undefined), undefined, "no checkout: no branch lookup");
      git(repo, "worktree", "remove", "--force", orphanDir);
      git(repo, "branch", "-D", "chore/ABC-7");
    });

    it("lists and prunes pi-intent and named-branch worktrees alike, never a user's own worktree", async () => {
      const named = createIntentWorktree(repo, "named", { branch: "fix/ABC-55" });
      writeFileSync(join(named.path, "named.txt"), "named");
      git(named.path, "add", ".");
      git(named.path, "commit", "-qm", "named");
      git(repo, "merge", "-q", "--ff-only", named.branch);
      const generated = worktree("generated", true);
      // The user's own worktrees: one under .worktrees/ without flock's mark, one elsewhere on a pi-intent-like name.
      const ownInside = join(repo, ".worktrees", "mine");
      git(repo, "worktree", "add", "-q", "-b", "feat/MINE-1", ownInside);
      const ownOutside = join(dir, "elsewhere");
      git(repo, "worktree", "add", "-q", "-b", "pi-intent/not-flock", ownOutside);

      const listed = flockWorktrees([repo]).map((wt) => wt.branch);
      assert.ok(listed.includes(named.branch) && listed.includes(generated.branch), listed.join(", "));
      assert.ok(!listed.includes("feat/MINE-1") && !listed.includes("pi-intent/not-flock"), listed.join(", "));
      assert.equal(flockWorktreeAt(named.cwd)?.branch, named.branch);
      assert.equal(flockWorktreeAt(ownInside), undefined);
      assert.equal(flockWorktreeAt(ownOutside), undefined);
      assert.equal(flockWorktreeRoot(named.cwd), canonicalDir(repo));
      assert.equal(flockWorktreeRoot(ownInside), undefined);

      const confirms: string[] = [];
      const ctx = { ui: { confirm: async (_: string, message: string) => { confirms.push(message); return true; }, notify() {}, custom: dashboardUi([["p"]]) } } as any;
      const host = { ...dashboardHost(), state: () => ({ children: [], flockOn: true, autoSpawn: false }), worktrees: () => flockWorktrees([repo]), pruneWorktree: (_: unknown, wt: any) => pruneFlockWorktree(wt) } as any;
      await runFlock("worktrees", ctx, host);
      assert.match(confirms[0], /✓ prune  \S+ · fix\/ABC-55 · merged into main · clean · no child running/);
      assert.doesNotMatch(confirms[0], /MINE-1|not-flock/);
      for (const gone of [named, generated]) {
        assert.equal(existsSync(gone.path), false, gone.branch);
        assert.equal(branchExists(repo, gone.branch), false, gone.branch);
      }
      for (const [path, branch] of [[ownInside, "feat/MINE-1"], [ownOutside, "pi-intent/not-flock"]]) {
        assert.ok(existsSync(path) && branchExists(repo, branch), branch);
        git(repo, "worktree", "remove", path);
        git(repo, "branch", "-D", branch);
      }
    });

    it("rv-16 P1-1: a flock worktree switched to another branch is not flock's: listed as such, never pruned, also when it switches after the list", async () => {
      const { worktreeLine } = await import("../pi-extension/subagents/flock-command.ts");
      const switched = createIntentWorktree(repo, "switched", { branch: "feat/ABC-301" });
      git(switched.path, "switch", "-q", "-c", "feat/PERSONAL-1");
      const generated = createIntentWorktree(repo, "generated-switch");
      git(generated.path, "switch", "-q", "-c", "feat/PERSONAL-2");
      const late = createIntentWorktree(repo, "late", { branch: "feat/ABC-302" });

      const byPath = Object.fromEntries(flockWorktrees([repo]).map((wt) => [wt.path, wt]));
      for (const [made, branch] of [[switched, "feat/PERSONAL-1"], [generated, "feat/PERSONAL-2"]] as const) {
        const listed = byPath[made.path];
        assert.equal(listed?.branch, branch, made.path);
        assert.match(worktreeLine(listed), new RegExp(`^• keep {3}\\S+ · ${branch} · not flock's \\(branch changed\\) · no child running$`));
        assert.equal(flockWorktreeAt(made.cwd), undefined, "not flock's for left-behind lines and merge checks");
        assert.equal(flockWorktreeRoot(made.cwd), undefined);
      }
      const stale = byPath[late.path];
      assert.equal(stale.branch, "feat/ABC-302");
      git(late.path, "switch", "-q", "-c", "feat/PERSONAL-3");
      assert.match(pruneFlockWorktree(stale)!, /^not flock's \(branch changed to feat\/PERSONAL-3\)$/);

      // DX-7: Enter on a not-flock's row says why it stays and asks nothing; p never prunes one.
      const screens: string[][] = [];
      const order = flockWorktrees([repo]).map((wt) => wt.path);
      const keys = [switched, generated, late].map((made) => [...Array(order.indexOf(made.path)).fill(DOWN), "\r"]);
      const ctx = { ui: { confirm: async () => true, notify() {}, custom: dashboardUi([...keys, ["p"]], screens, 220) } } as any;
      const host = { ...dashboardHost(), state: () => ({ children: [], flockOn: true, autoSpawn: false }), worktrees: () => flockWorktrees([repo]), pruneWorktree: (_: unknown, wt: any) => pruneFlockWorktree(wt) } as any;
      for (let i = 0; i <= keys.length; i++) await runFlock("worktrees", ctx, host);
      for (const [i, branch] of ["feat/PERSONAL-1", "feat/PERSONAL-2", "feat/PERSONAL-3"].entries()) {
        assert.match(screens[i].join("\n"), new RegExp(`${branch} stays: not flock's \\(branch changed\\)`), screens[i].join("\n"));
      }
      for (const [made, branch] of [[switched, "feat/PERSONAL-1"], [generated, "feat/PERSONAL-2"], [late, "feat/PERSONAL-3"]] as const) {
        assert.ok(existsSync(made.path) && branchExists(repo, branch), branch);
        git(repo, "worktree", "remove", made.path);
        git(repo, "branch", "-D", branch, made.branch);
      }
    });

    it("RG-1c: only the creator of a named-branch worktree lists it as left behind", () => {
      const made = createIntentWorktree(repo, "owned", { branch: "refactor/ABC-77" });
      const registryDir = join(dir, "named-artifacts");
      registerName(registryDir, "api", { sessionFile: join(dir, "api.jsonl"), sessionId: null, base: made.base });
      registerName(registryDir, "helper", { sessionFile: join(dir, "helper.jsonl"), sessionId: null });
      assert.equal(leftBehindOf({ name: "api", cwd: made.cwd, registryDir })[0], `Left behind: worktree ${made.path} on branch refactor/ABC-77 (merged into main · clean).`);
      assert.deepEqual(leftBehindOf({ name: "helper", cwd: made.cwd, registryDir }), []);
    });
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
