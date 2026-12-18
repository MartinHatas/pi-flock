// WT-1: flock.worktrees.autoPrune's config, and the lead's two triggers: the sweep at session_start (never on its
// path) and a closed child's own worktree. The merge detection and keep rules: worktrees-autoprune.test.ts.
import { createMockExtensionApi, createTestDir, dashboardHost, dashboardUi, fakeTmux, settle, until } from "./helpers.ts";
import { autoPruneDirs, branchExists, commitIn, fakeCli, git, repoWithOrigin } from "./worktree-fixtures.ts";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { flockEvents } from "../pi-extension/subagents/events.ts";
import { statusConfig } from "../pi-extension/subagents/state.ts";
import { parseStatusConfig } from "../pi-extension/subagents/status.ts";
import { registerName } from "../pi-extension/subagents/session.ts";
import { reportWhenDone } from "../pi-extension/subagents/watch.ts";
import { createIntentWorktree } from "../pi-extension/subagents/worktree.ts";

const dirs = autoPruneDirs;

describe("WT-1 config and the lead's hooks", () => {
  it("flock.worktrees.autoPrune: off by default, a boolean, no other keys", () => {
    const base = { status: { enabled: true } };
    assert.equal(parseStatusConfig(base).worktreesAutoPrune, false);
    assert.equal(parseStatusConfig({ ...base, flock: { worktrees: { autoPrune: true } } }).worktreesAutoPrune, true);
    assert.throws(() => parseStatusConfig({ ...base, flock: { worktrees: { autoPrune: "yes" } } }), /flock.worktrees.autoPrune must be a boolean/);
    assert.throws(() => parseStatusConfig({ ...base, flock: { worktrees: { prune: true } } }), /flock.worktrees has unsupported key\(s\): prune/);
    const example = JSON.parse(readFileSync(new URL("../config.json.example", import.meta.url), "utf8"));
    assert.equal(parseStatusConfig(example).worktreesAutoPrune, false);
  });

  it("rv-71 P1: the Worktrees tab's prune says a removal whose ref stayed, never just \"Pruned\"", async () => {
    const { runFlock } = await import("../pi-extension/subagents/flock-command.ts");
    const worktree = { path: "/r/.worktrees/a-1", branch: "pi-intent/a-1", root: "/r", target: "main", merged: true, dirty: undefined, live: false, signal: "ancestor", tip: "f".repeat(40) };
    const notes: Array<[string, string]> = [];
    const ctx = { ui: { confirm: async () => true, notify: (text: string, level: string) => notes.push([text, level]), custom: dashboardUi([["p"], []]) } } as any;
    const host = {
      ...dashboardHost(),
      state: () => ({ children: [], flockOn: true, autoSpawn: false }),
      worktrees: () => [worktree],
      pruneWorktree: (_: unknown, _wt: unknown, opts: { steps: string[] }) => {
        opts.steps.push("checkout removed", `ref kept: git refused to delete it at ${"f".repeat(40)}`, "config kept with the ref");
        return undefined;
      },
    } as any;
    await runFlock("worktrees", ctx, host);
    assert.deepEqual(notes, [[`Pruned 1 worktree.\nRemoved, but left behind:\npi-intent/a-1: ref kept: git refused to delete it at ${"f".repeat(40)}, config kept with the ref`, "warning"]]);
  });

  let tmux: ReturnType<typeof fakeTmux>;
  before(() => { tmux = fakeTmux({ script: () => "exit 0" }); });
  after(() => { tmux.restore(); statusConfig.worktreesAutoPrune = false; });
  const lead = (cwd: string) => {
    const pi = createMockExtensionApi();
    (subagentsModule as any).default(pi.api);
    const ctx = { ...pi.lead.ctx, cwd };
    return { api: pi.api, start: () => pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx), stop: () => Promise.all(pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx)) };
  };
  const mergedWorktree = (name: string) => {
    const { repo } = repoWithOrigin();
    const wt = createIntentWorktree(repo, name);
    commitIn(wt.path, "a");
    git(repo, "merge", "-q", "--ff-only", wt.branch);
    return { repo, wt };
  };

  it("off: session_start prunes nothing and says nothing", async () => {
    statusConfig.worktreesAutoPrune = false;
    const { repo, wt } = mergedWorktree("off");
    const session = lead(repo);
    session.start();
    const feed = flockEvents().length;
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(existsSync(wt.path) && branchExists(repo, wt.branch));
    assert.equal(flockEvents().length, feed);
    await session.stop();
  });

  it("on: session_start returns before the sweep does anything; the sweep then prunes and writes one Feed line", async () => {
    statusConfig.worktreesAutoPrune = true;
    const { repo, wt } = mergedWorktree("on");
    const session = lead(repo);
    const started = Date.now();
    session.start();
    const took = Date.now() - started;
    const feed = flockEvents().length;
    assert.ok(existsSync(wt.path), "still there when session_start returns");
    await until(() => !existsSync(wt.path), "the sweep pruned it");
    await until(() => flockEvents().length > feed, "its Feed line");
    const lines = flockEvents().slice(feed);
    assert.equal(lines.length, 1);
    assert.match(lines[0].text, new RegExp(`auto-pruned 1 worktree: …/${basename(wt.path)} \\(ancestor\\)`));
    assert.ok(took < 1_000, `session_start took ${took} ms`);
    await session.stop();
  });

  it("on: a closed child's own worktree is pruned, alone; one it only borrowed (no base in the registry) is not", async () => {
    statusConfig.worktreesAutoPrune = true;
    const { repo, wt } = mergedWorktree("closing");
    const borrowed = createIntentWorktree(repo, "borrowed");
    commitIn(borrowed.path, "b");
    git(repo, "merge", "-q", "--no-ff", "--no-edit", borrowed.branch);
    const away = createTestDir("pi-flock-lead-cwd-");
    dirs.push(away);
    // The lead runs elsewhere: its own sweep finds no repo.
    const session = lead(away);
    session.start();
    const registryDir = join(away, "artifacts");
    const close = (name: string, cwd: string, base?: string) => {
      const sessionFile = join(away, `${name}.jsonl`);
      registerName(registryDir, name, { sessionFile, sessionId: null, ...(base ? { base } : {}) });
      const exitFile = join(away, `${name}.exit`);
      writeFileSync(exitFile, "0");
      reportWhenDone({ id: name, name, agent: "repo", task: "", surface: `%${name}`, sessionFile, exitFile, persistent: true, interactive: true, cwd, registryDir, startTime: Date.now() } as any, session.api);
    };
    close("reviewer", borrowed.cwd);
    close("api", wt.cwd, wt.base);
    await until(() => !existsSync(wt.path), "the closed child's worktree pruned");
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(existsSync(borrowed.path) && branchExists(repo, borrowed.branch));
    await session.stop();
  });

  it("rv-71 P1: a lead whose cwd is in a merged worktree never auto-prunes that one", async () => {
    statusConfig.worktreesAutoPrune = true;
    const { repo, wt } = mergedWorktree("lead-cwd");
    const other = createIntentWorktree(repo, "other");
    commitIn(other.path, "o");
    git(repo, "merge", "-q", "--no-ff", "--no-edit", other.branch);
    const session = lead(wt.cwd);
    session.start();
    await until(() => !existsSync(other.path), "the sweep ran (and pruned the other one)");
    assert.ok(existsSync(wt.path) && branchExists(repo, wt.branch));
    await session.stop();
  });

  it("rv-71 P2: session_shutdown aborts a running sweep on entry, before any wait: its hanging glab is killed in the same tick", async (t) => {
    statusConfig.worktreesAutoPrune = true;
    const { dir, repo } = repoWithOrigin();
    git(repo, "remote", "set-url", "origin", "https://gitlab.example.invalid/group/repo.git");
    const wt = createIntentWorktree(repo, "hang");
    commitIn(wt.path, "a");
    const pidFile = join(dir, "glab.pid");
    const glab = fakeCli("glab", `echo $$ > '${pidFile}'; exec sleep 30`);
    t.after(glab.restore);
    const session = lead(repo);
    session.start();
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "glab running");
    const pid = readFileSync(pidFile, "utf8").trim();
    const stopping = session.stop();
    let state = "";
    try { state = execFileSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" }).trim(); } catch {} // Gone already.
    assert.ok(state === "" || state.startsWith("Z"), `glab still ${state}`);
    await stopping;
    assert.ok(existsSync(wt.path));
  });

  it("on, nothing to prune: no Feed line", async () => {
    statusConfig.worktreesAutoPrune = true;
    const { repo } = repoWithOrigin();
    const wt = createIntentWorktree(repo, "unmerged");
    commitIn(wt.path, "a");
    const session = lead(repo);
    session.start();
    const feed = flockEvents().length;
    // The sweep's fetch is skipped (no upstream) and no CLI serves the local origin: it ends quickly.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.ok(existsSync(wt.path));
    assert.equal(flockEvents().length, feed);
    await session.stop();
  });
});
