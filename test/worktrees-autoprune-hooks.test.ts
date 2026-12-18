// WT-1: flock.worktrees.autoPrune's config, and the lead's two triggers: the sweep at session_start (never on its
// path) and a closed child's own worktree. The merge detection and keep rules: worktrees-autoprune.test.ts.
import { createMockExtensionApi, createTestDir, fakeTmux, settle, until } from "./helpers.ts";
import { autoPruneDirs, branchExists, commitIn, git, repoWithOrigin } from "./worktree-fixtures.ts";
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

  let tmux: ReturnType<typeof fakeTmux>;
  before(() => { tmux = fakeTmux({ script: () => "exit 0" }); });
  after(() => { tmux.restore(); statusConfig.worktreesAutoPrune = false; });
  const lead = (cwd: string) => {
    const pi = createMockExtensionApi();
    (subagentsModule as any).default(pi.api);
    const ctx = { ...pi.lead.ctx, cwd };
    return { start: () => pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx), stop: () => Promise.all(pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx)) };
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
      reportWhenDone({ id: name, name, agent: "repo", task: "", surface: `%${name}`, sessionFile, exitFile, persistent: true, interactive: true, cwd, registryDir, startTime: Date.now() } as any);
    };
    close("reviewer", borrowed.cwd);
    close("api", wt.cwd, wt.base);
    await until(() => !existsSync(wt.path), "the closed child's worktree pruned");
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(existsSync(borrowed.path) && branchExists(repo, borrowed.branch));
    await session.stop();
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
