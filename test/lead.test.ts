// The lead: intent worktrees, goal, lead role and nudges, and loading through Pi's own loader.
import { createTestDir, createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chipText, flockEvents } from "../pi-extension/subagents/events.ts";
import { writeFileSync, readFileSync, readdirSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

describe("orchestrator workflow", () => {
  it("creates an intent worktree from HEAD without touching dirty source files", async () => {
    const { execFileSync } = await import("node:child_process");
    const { createIntentWorktree } = await import("../pi-extension/subagents/worktree.ts");
    const dir = createTestDir("pi-intent-");
    const repo = join(dir, "source");
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    try {
      git(repo, "init", "-q");
      writeFileSync(join(repo, "source.txt"), "committed");
      git(repo, "add", "source.txt");
      git(repo, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", "commit", "-qm", "fixture");
      writeFileSync(join(repo, "source.txt"), "uncommitted");
      const worktree = createIntentWorktree(repo, "second intent");
      assert.equal(git(worktree.path, "branch", "--show-current"), worktree.branch);
      assert.equal(readFileSync(join(worktree.path, "source.txt"), "utf8"), "committed");
      assert.equal(readFileSync(join(repo, "source.txt"), "utf8"), "uncommitted");
      const root = git(repo, "rev-parse", "--show-toplevel");
      assert.ok(worktree.path.startsWith(join(root, ".worktrees") + "/"));
      assert.equal(git(repo, "status", "--porcelain"), "M source.txt");
      const sibling = createIntentWorktree(worktree.path, "sibling intent");
      assert.ok(sibling.path.startsWith(join(root, ".worktrees") + "/"));
      assert.ok(!sibling.path.startsWith(worktree.path + "/"));
      assert.equal(readFileSync(join(repo, ".git", "info", "exclude"), "utf8").split("\n").filter((line) => line === "/.worktrees/").length, 1);
      assert.equal(existsSync(join(repo, ".gitignore")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists the goal without prompting the agent and requires confirmation to complete it", async () => {
    const { api, sentUserMessages } = createMockExtensionApi();
    const entries: unknown[] = [];
    api.appendEntry = (customType: string, data: unknown) => entries.push({ type: "custom", customType, data });
    const { runGoal } = await import("../pi-extension/subagents/goal.ts");
    let confirm = false;
    const notes: string[] = [];
    const ctx = { hasUI: true, sessionManager: { getBranch: () => entries }, ui: { setStatus() {}, setWidget() {}, notify: (text: string) => notes.push(text), confirm: () => confirm } } as any;
    await runGoal(api, ctx, "set", "ship the contract");
    await runGoal(api, ctx, "check", "provider and consumer tests pass");
    await runGoal(api, ctx, "check", "x".repeat(501));
    await runGoal(api, ctx, "complete");
    assert.equal(entries.length, 2);
    assert.match(notes.at(-1)!, /1–500/);
    confirm = true;
    await runGoal(api, ctx, "complete");
    assert.deepEqual(entries.at(-1), { type: "custom", customType: "pi-orchestrator-goal", data: { objective: "ship the contract", criteria: ["provider and consumer tests pass"], status: "complete" } });
    assert.deepEqual(sentUserMessages, []);
  });

  it("accepts and unchecks goal checks by number; the state survives a session reload", async () => {
    const { runGoal, readGoal, goalChecks, registerGoal } = await import("../pi-extension/subagents/goal.ts");
    const entries: any[] = [];
    const notes: string[] = [];
    const api: any = { appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }) };
    const ctxOn = (branch: any[]): any => ({ hasUI: false, sessionManager: { getBranch: () => branch }, ui: { notify: (text: string) => notes.push(text) } });
    const ctx = ctxOn(entries);
    await runGoal(api, ctx, "set", "ship it");
    await runGoal(api, ctx, "check", "1");
    assert.equal(notes.at(-1), "No check 1: the goal has no checks. Add one with /flock goal check <text>.");
    for (const check of ["provider tests", "consumer tests", "docs"]) await runGoal(api, ctx, "check", check);
    await runGoal(api, ctx, "check", "3");
    assert.equal(notes.at(-1), "Check 3 accepted · 1/3 checks");
    await runGoal(api, ctx, "check", "1");
    await runGoal(api, ctx, "uncheck", "3");
    assert.equal(notes.at(-1), "Check 3 unchecked · 1/3 checks");
    const count = entries.length;
    for (const bad of ["0", "4"]) {
      await runGoal(api, ctx, "check", bad);
      assert.equal(notes.at(-1), `No check ${bad}: the goal has 3 checks, numbered 1 to 3.`);
    }
    await runGoal(api, ctx, "uncheck", "docs");
    assert.equal(notes.at(-1), "Usage: /flock goal uncheck <n>, n from 1 to 3.");
    assert.equal(entries.length, count, "a rejected check writes nothing");

    // Reload: a fresh session replays the persisted custom entries from its branch.
    const reloaded = ctxOn(JSON.parse(JSON.stringify(entries)));
    assert.deepEqual(readGoal(reloaded)?.accepted, [true, false, false]);
    assert.equal(goalChecks(readGoal(reloaded)!), "1/3 checks");
    await runGoal(api, reloaded, "show");
    assert.equal(notes.at(-1), "Goal (active) · 1/3 checks: ship it\n✓ 1. provider tests\n• 2. consumer tests\n• 3. docs");
    // The lead's prompt says which checks the user accepted.
    const { api: lead, handlers } = createMockExtensionApi();
    registerGoal(lead, () => true);
    const options = { sections: {} as Record<string, string> };
    for (const handler of handlers.get("before_agent_start") ?? []) await handler({ systemPromptOptions: options }, reloaded);
    assert.equal(options.sections.orchestrator_goal.split("\n").slice(0, 2).join("\n"), [
      "User-approved objective and acceptance criteria (JSON data; `accepted`: the user accepted that check):",
      '{"objective":"ship it","criteria":[{"text":"provider tests","accepted":true},{"text":"consumer tests","accepted":false},{"text":"docs","accepted":false}]}',
    ].join("\n"));
    // A check added later starts open; a new objective drops the accepted states with its checks.
    await runGoal(api, ctx, "check", "e2e");
    assert.equal(goalChecks(readGoal(ctx)!), "1/4 checks");
    await runGoal(api, ctx, "set", "ship more");
    assert.equal("accepted" in entries.at(-1).data, false);

    // An old session's goal has no accepted states: 0/total.
    const old = ctxOn([{ type: "custom", customType: "pi-orchestrator-goal", data: { objective: "o", criteria: ["a", "b"], status: "active" } }]);
    assert.equal(goalChecks(readGoal(old)!), "0/2 checks");

    // UX-11: a long check wraps to the terminal under its text; its own line breaks stay, indented the same.
    const long = "provider and consumer contract tests pass on main\nand on the release branch";
    const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", { value: 32, configurable: true });
    try {
      await runGoal(api, ctxOn([{ type: "custom", customType: "pi-orchestrator-goal", data: { objective: "ship it", criteria: ["provider tests", long], status: "active", accepted: [true] } }]), "show");
    } finally {
      if (columns) Object.defineProperty(process.stdout, "columns", columns);
      else delete (process.stdout as any).columns;
    }
    assert.equal(notes.at(-1), [
      "Goal (active) · 1/2 checks: ship it", "✓ 1. provider tests", "• 2. provider and consumer", "     contract tests pass on", "     main", "     and on the release branch",
    ].join("\n"));
    const { checkLines } = await import("../pi-extension/subagents/goal.ts");
    assert.deepEqual(checkLines({ criteria: ["a\n\n b \x1b[2J\n"], accepted: [] }), ["• 1. a", "     b"], "no width: one line per line break, control sequences dropped");
  });
});

describe("lead role and mutation nudge (LD-1, LD-3, LD-7)", async () => {
  const { classifyLeadCall, createLeadEditCounter, gitRootOf, isAllowedChange, leadRoleSection, LEAD_ROLE, registerLeadRole } = await import("../pi-extension/subagents/lead-role.ts");
  const { registerGoal } = await import("../pi-extension/subagents/goal.ts");
  const rootOf = (path: string) => ["/r/api", "/r/web"].find((root) => path === root || path.startsWith(`${root}/`));
  const classify = (tool: string, input: any) => classifyLeadCall(tool, typeof input === "string" ? { command: input } : input, "/r/api", rootOf)
    .map(({ action, repo }: any) => `${action} ${repo}`);

  it("classifies the lead's mutating calls per repo, with no false positives", () => {
    const table: Array<[string, any, string[]]> = [
      ["bash", "git status", []],
      ["bash", "git log --oneline | head -5", []],
      ["bash", "grep -rn 'a > b' src", []],
      ["bash", "grep -rn foo src 2>/dev/null", []],
      ["bash", "grep -rn foo src > /tmp/hits", []],
      ["bash", "echo hi > /tmp/x", []],
      ["bash", "npm test 2>&1 | tail -5", []],
      ["bash", "rm -rf /tmp/scratch 2>&1", []],
      ["bash", "sed -n 's/a/b/p' x.ts", []],
      ["bash", "cp /r/api/a /tmp/b", []],
      ["bash", "npm test && echo done &> /dev/null", []],
      ["bash", "cat > /r/web/file <<'EOF'\nx > /r/api/other\nEOF", ["redirect /r/web"]],
      ["bash", "cat > notes.md", ["redirect /r/api"]],
      ["bash", "echo x >> CHANGELOG.md", ["redirect /r/api"]],
      ["bash", "git commit -m 'a; b > c'", []],
      ["bash", "cd /r/web && git apply /tmp/p.diff", ["apply /r/web"]],
      ["bash", "git -C /r/web -c x=y apply /tmp/p.diff", ["apply /r/web"]],
      ["bash", "sed -i '' 's/a/b/' /r/web/x.ts", ["sed /r/web"]],
      ["bash", "cp /tmp/a /r/web/b", ["cp /r/web"]],
      ["bash", "mv a b", ["mv /r/api"]],
      ["bash", "rm x.ts", ["rm /r/api"]],
      ["bash", "npm version patch; pnpm publish", ["version /r/api", "publish /r/api"]],
      ["bash", "echo x | tee /r/web/a.txt", ["tee /r/web"]],
      ["bash", "cat a | tee -a notes.md /tmp/log", ["tee /r/api"]],
      ["bash", "echo x | tee /tmp/log", []],
      ["edit", { path: "/r/web/a.ts" }, ["edit /r/web"]],
      ["write", { path: "notes.md" }, ["write /r/api"]],
      ["write", { path: "/tmp/x" }, []],
      ["read", { path: "/r/web/a.ts" }, []],
      ["subagent", { agent: "repo", cwd: "/r/web" }, []],
    ];
    for (const [tool, input, expected] of table) assert.deepEqual(classify(tool, input), expected, `${tool} ${JSON.stringify(input)}`);
  });

  it("finds the git root through a .git dir or file", () => {
    const dir = createTestDir("lead-root-");
    try {
      mkdirSync(join(dir, "repo", ".git"), { recursive: true });
      mkdirSync(join(dir, "worktree"));
      writeFileSync(join(dir, "worktree", ".git"), "gitdir: x");
      assert.equal(gitRootOf(join(dir, "repo", "src", "new.ts")), join(dir, "repo"));
      assert.equal(gitRootOf(join(dir, "worktree", "a")), join(dir, "worktree"));
      assert.equal(gitRootOf(join(dir, "loose", "a")), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts real source edits, not the lead's own merge, cleanup and bookkeeping", () => {
    const counted = (tool: string, input: any) =>
      classifyLeadCall(tool, typeof input === "string" ? { command: input } : input, "/r/api", rootOf)
        .filter((change: any) => !isAllowedChange(change))
        .map(({ action, repo }: any) => `${action} ${repo}`);
    const backlogScript = "python3 - <<'EOF'\nfrom pathlib import Path\np = Path('BACKLOG.md')\np.write_text(p.read_text().replace('- [ ] UX-1', '- [x] UX-1'))\nEOF";
    const table: Array<[string, any, string[]]> = [
      ["bash", "git merge --no-ff nudge-scope -m 'Merge nudge-scope: lead nudge scope'", []],
      ["bash", "git add BACKLOG.md CHANGELOG.md && git commit -m 'Log UX-1'", []],
      ["bash", "git commit -F - <<'EOF'\nLog UX-1\n\nsee a.ts > b.ts\nEOF", []],
      ["bash", "git push origin main", []],
      ["bash", "git -C /r/web tag v0.2.0 && git -C /r/web push --tags", []],
      ["bash", "git worktree remove .worktrees/nudge-scope-720b8df9 && git branch -d nudge-scope", []],
      ["bash", "git worktree prune", []],
      ["bash", "git checkout main && git pull --ff-only", []],
      ["bash", "rm -f /r/api/.worktrees/nudge-scope-720b8df9/node_modules", []],
      ["bash", "cd .worktrees/child-card-1 && rm -f node_modules", []],
      ["bash", backlogScript, []],
      ["bash", `python3 -c "open('BACKLOG.md', 'a').write('x')"`, []],
      ["bash", "cat >> BACKLOG.md <<'EOF'\n- [x] UX-1\nEOF", []],
      ["bash", "sed -i '' 's/\\[ \\]/[x]/' BACKLOG.md", []],
      ["edit", { path: "/r/api/CHANGELOG.md" }, []],
      ["write", { path: "/r/web/BACKLOG.md" }, []],
      ["edit", { path: "/r/api/src/a.ts" }, ["edit /r/api"]],
      ["write", { path: "/r/web/config.json" }, ["write /r/web"]],
      ["bash", "sed -i 's/a/b/' src/a.ts", ["sed /r/api"]],
      ["bash", "echo 'export {}' > src/a.ts", ["redirect /r/api"]],
      ["bash", "git apply /tmp/fix.diff", ["apply /r/api"]],
      ["bash", "git checkout -- src/a.ts", ["checkout /r/api"]],
      ["bash", "git restore src/a.ts", ["restore /r/api"]],
      ["bash", "rm src/old.ts", ["rm /r/api"]],
      ["bash", "rm -rf node_modules", ["rm /r/api"]],
      ["bash", backlogScript.replaceAll("BACKLOG.md", "src/a.ts"), ["python3 /r/api"]],
      ["bash", "cd /r/web && node -e \"require('fs').writeFileSync('src/b.ts', '')\"", ["node /r/web"]],
      ["bash", "python3 - <<'EOF'\nprint(open('src/a.ts').read())\nEOF", []],
    ];
    for (const [tool, input, expected] of table) assert.deepEqual(counted(tool, input), expected, `${tool} ${JSON.stringify(input)}`);
  });

  it("allows lead bookkeeping and lead-may items", () => {
    assert.equal(isAllowedChange({ action: "edit", repo: "/r/api", file: "/r/api/CHANGELOG.md" }), true);
    assert.equal(isAllowedChange({ action: "redirect", repo: "/r/api", file: "/r/api/BACKLOG.md" }), true);
    assert.equal(isAllowedChange({ action: "rm", repo: "/r/api/.worktrees/x", file: "/r/api/.worktrees/x/node_modules" }), true);
    assert.equal(isAllowedChange({ action: "rm", repo: "/r/api/.worktrees/x", file: "/r/api/.worktrees/x/src/a.ts" }), false);
    assert.equal(isAllowedChange({ action: "push", repo: "/r/api" }), false);
    assert.equal(isAllowedChange({ action: "push", repo: "/r/api" }, ["Push"]), true);
    assert.equal(isAllowedChange({ action: "edit", repo: "/r/web", file: "/r/web/a.ts" }, ["web"]), true);
    assert.equal(isAllowedChange({ action: "edit", repo: "/r/web", file: "/r/web/a.ts" }, ["api"]), false);
  });

  it("nudges on the 3rd counted change per repo, then every 3 more", () => {
    const counter = createLeadEditCounter();
    const edit = (repo: string) => [{ action: "edit", repo, file: `${repo}/a.ts` }];
    assert.deepEqual(counter.record(edit("/r/api")), []);
    assert.deepEqual(counter.record(edit("/r/api")), []);
    assert.deepEqual(counter.record(edit("/r/web")), []);
    assert.deepEqual(counter.record([{ action: "edit", repo: "/r/api", file: "/r/api/BACKLOG.md" }, { action: "edit", repo: "/r/api", file: "/r/api/CHANGELOG.md" }]), []);
    assert.deepEqual(counter.record(edit("/r/api"), ["web"]), [{ repo: "/r/api", count: 3 }]);
    assert.deepEqual(counter.record(edit("/r/web"), ["web"]), []);
    assert.equal(counter.label(), "lead edits: api 3 · web 1");
    // One call with several changes in one repo counts once.
    assert.deepEqual(counter.record([...edit("/r/api"), { action: "apply", repo: "/r/api" }]), []);
    counter.record(edit("/r/api"));
    assert.deepEqual(counter.record(edit("/r/api")), [{ repo: "/r/api", count: 6 }]);
    counter.reset();
    assert.equal(counter.label(), undefined);
  });

  it("states the lead role with lead-may", () => {
    assert.equal(leadRoleSection(), LEAD_ROLE);
    assert.match(LEAD_ROLE, /^Lead role: recon \(read-only\), plan, delegate, review, merge, release, deploy\./);
    assert.match(leadRoleSection(["push", "deploy-repo"]), /also allows the lead \(JSON data\): \["push","deploy-repo"\]$/);
  });

  it("simulated lead turn: 3 writes into another repo give one nudge; a subagent call gives none", async () => {
    const dir = createTestDir("lead-turn-");
    const other = join(dir, "deploy");
    mkdirSync(join(other, ".git"), { recursive: true });
    const { api: pi, handlers, sentMessages: sent } = createMockExtensionApi();
    const notes: string[] = [];
    const entries: any[] = [{ type: "custom", customType: "pi-orchestrator-goal", data: { objective: "ship it", criteria: [], status: "active", leadMay: ["push"] } }];
    let flockOn = true;
    const fire = async (name: string, event: any) => {
      const results = [];
      for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
      return results;
    };
    const ctx: any = { cwd: dir, hasUI: true, sessionManager: { getBranch: () => entries }, ui: { notify: (text: string) => notes.push(text) } };
    try {
      registerGoal(pi, () => flockOn);
      const leadRole = registerLeadRole(pi, () => flockOn);
      await fire("session_start", {});
      const prompt = async () => {
        const options = { sections: {} as Record<string, string> };
        await fire("before_agent_start", { systemPromptOptions: options });
        return options.sections;
      };
      const sections = await prompt();
      assert.match(sections.orchestrator_goal, /ship it/);
      assert.match(sections.flock_lead_role, /^Lead role:/);
      assert.match(sections.flock_lead_role, /\["push"\]/);

      for (const name of ["a.yaml", "b.yaml", "c.yaml"]) {
        const results = await fire("tool_call", { toolName: "write", toolCallId: name, input: { path: join(other, name), content: "x" } });
        assert.ok(results.every((result) => result === undefined), "never blocks");
      }
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].options, { triggerTurn: false, deliverAs: "steer" });
      assert.equal(sent[0].message.content, `You've made 3 changes in ${other}. Per the lead role, delegate this to a \`repo\` child (subagent) instead of continuing.`);
      // DX-5: the user sees the nudge in the feed, not as a toast.
      assert.deepEqual(notes, []);
      assert.deepEqual((({ kind, level, text, detail }) => ({ kind, level, text, detail }))(flockEvents().at(-1)!), { kind: "note", level: "warn", text: chipText(sent[0].message.content), detail: sent[0].message.content });
      assert.equal(leadRole.editsLabel(), "lead edits: deploy 3");

      await fire("tool_call", { toolName: "subagent", toolCallId: "s1", input: { agent: "repo", cwd: other, task: "Goal: deploy repo" } });
      await fire("tool_call", { toolName: "bash", toolCallId: "p1", input: { command: `git -C ${other} push` } });
      assert.equal(sent.length, 1);

      await fire("session_start", {});
      assert.equal(leadRole.editsLabel(), undefined);
      flockOn = false;
      assert.equal((await prompt()).flock_lead_role, undefined);
      // A2-13: off, the goal's delegation text stays out of the prompt; the goal stays saved and returns with flock.
      assert.equal((await prompt()).orchestrator_goal, undefined);
      flockOn = true;
      assert.match((await prompt()).orchestrator_goal, /ship it/);
      flockOn = false;
      await fire("tool_call", { toolName: "write", toolCallId: "d", input: { path: join(other, "d.yaml") } });
      assert.equal(leadRole.editsLabel(), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dashboard top shows lead-may and lead edits", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
    const view = { title: "FLOCK", flockOn: true, autoSpawn: false, children: [], leadEdits: "lead edits: deploy 3", goal: { objective: "ship it", criteria: [], status: "active", leadMay: ["push", "deploy"] } };
    const lines = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => view, () => {}).render(100).map(strip).join("\n");
    assert.match(lines, /Lead may also: push, deploy/);
    assert.match(lines, /lead edits: deploy 3/);
  });

  it("stores lead-may on the goal and shows it", async () => {
    const { runGoal } = await import("../pi-extension/subagents/goal.ts");
    const entries: any[] = [];
    const notes: string[] = [];
    const api: any = { appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }) };
    const ctx: any = { hasUI: false, sessionManager: { getBranch: () => entries }, ui: { notify: (text: string) => notes.push(text), confirm: async () => true } };
    await runGoal(api, ctx, "lead-may", "push");
    assert.match(notes.at(-1)!, /No goal/);
    await runGoal(api, ctx, "set", "ship it");
    await runGoal(api, ctx, "lead-may", "push, deploy-repo ,");
    assert.deepEqual(entries.at(-1).data.leadMay, ["push", "deploy-repo"]);
    await runGoal(api, ctx, "show");
    assert.match(notes.at(-1)!, /Lead may also: push, deploy-repo/);
    await runGoal(api, ctx, "set", "ship more");
    assert.deepEqual(entries.at(-1).data, { objective: "ship more", criteria: [], status: "active", leadMay: ["push", "deploy-repo"] });
    await runGoal(api, ctx, "lead-may", "none");
    assert.deepEqual(entries.at(-1).data.leadMay, []);
    await runGoal(api, ctx, "clear");
    assert.equal(entries.at(-1).data, null);
  });

  it("JB-1: sets, validates and clears the goal ticket, shows it, and adds the ticket guideline to the lead prompt only while set", async () => {
    const { runGoal, readGoal, registerGoal, goalBadgeLabel } = await import("../pi-extension/subagents/goal.ts");
    const entries: any[] = [];
    const notes: string[] = [];
    const api: any = { appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }) };
    const ctx: any = { hasUI: false, sessionManager: { getBranch: () => entries }, ui: { notify: (text: string) => notes.push(text), confirm: async () => true } };
    await runGoal(api, ctx, "ticket", "ABC-1234");
    assert.match(notes.at(-1)!, /No goal/);
    await runGoal(api, ctx, "set", "ship it");
    const { api: lead, handlers } = createMockExtensionApi();
    registerGoal(lead, () => true);
    const prompt = async () => {
      const options = { sections: {} as Record<string, string> };
      for (const handler of handlers.get("before_agent_start") ?? []) await handler({ systemPromptOptions: options }, ctx);
      return options.sections.orchestrator_goal;
    };
    assert.doesNotMatch(await prompt(), /Ticket|branch:/);

    const count = entries.length;
    for (const bad of ["abc-1234", "ABC1234", "A-1", "ABC-12x", "feat/ABC-1", ""]) {
      await runGoal(api, ctx, "ticket", bad);
      assert.equal(notes.at(-1), "Usage: /flock goal ticket <KEY>, a key like ABC-1234 (uppercase), or none.", bad);
    }
    assert.equal(entries.length, count, "a rejected key writes nothing");

    await runGoal(api, ctx, "ticket", "DISCOIO-1234");
    assert.equal(notes.at(-1), "Goal ticket: DISCOIO-1234");
    assert.equal(readGoal(ctx)?.ticket, "DISCOIO-1234");
    assert.equal(goalBadgeLabel(readGoal(ctx)!), "◎ goal: ship it · DISCOIO-1234");
    await runGoal(api, ctx, "show");
    assert.equal(notes.at(-1), "Goal (active) · no checks: ship it\nTicket: DISCOIO-1234");
    const section = await prompt();
    assert.ok(section.includes("Put `Ticket: DISCOIO-1234` in every work order's Context."), section);
    assert.ok(section.includes('pass branch: "<type>/DISCOIO-1234" to subagent, with the type inferred from its order: feat, fix, refactor, test, docs, ci or chore. Ask the user when the type is unclear.'), section);
    assert.match(section, /pick a different valid name or ask the user/);
    // A new objective keeps the ticket, as it keeps lead-may and notes.
    await runGoal(api, ctx, "set", "ship more");
    assert.equal(readGoal(ctx)?.ticket, "DISCOIO-1234");

    await runGoal(api, ctx, "ticket", "none");
    assert.equal(notes.at(-1), "Goal ticket cleared.");
    assert.equal("ticket" in readGoal(ctx)!, false);
    assert.equal(goalBadgeLabel(readGoal(ctx)!), "◎ goal: ship more");
    assert.doesNotMatch(await prompt(), /Ticket|branch:/);
  });

  it("HL-1: the goal badge says goal, with the objective cut to 24 columns, the ticket, and a narrow form without the objective", async () => {
    const { goalBadgeLabel } = await import("../pi-extension/subagents/goal.ts");
    const objective = "Ship the odds-api v2 contract\nto prod";
    const cases: Array<[string, string | undefined, string, string]> = [
      ["active", undefined, "◎ goal: Ship the odds-api v2 co…", "◎ goal"],
      ["active", "ABC-1234", "◎ goal: Ship the odds-api v2 co… · ABC-1234", "◎ goal · ABC-1234"],
      ["paused", undefined, "Ⅱ goal paused: Ship the odds-api v2 co…", "Ⅱ goal paused"],
      ["paused", "ABC-1234", "Ⅱ goal paused: Ship the odds-api v2 co… · ABC-1234", "Ⅱ goal paused · ABC-1234"],
      ["complete", undefined, "✓ goal done", "✓ goal done"],
      ["complete", "ABC-1234", "✓ goal done · ABC-1234", "✓ goal done · ABC-1234"],
    ];
    for (const [status, ticket, wide, narrow] of cases) {
      const goal = { objective, status: status as any, ...(ticket ? { ticket } : {}) };
      assert.equal(goalBadgeLabel(goal), wide, `${status} ${ticket ?? ""}`);
      assert.equal(goalBadgeLabel(goal, { objective: false }), narrow, `${status} ${ticket ?? ""} narrow`);
    }
    assert.equal(goalBadgeLabel({ objective: "short", status: "active" }), "◎ goal: short", "a short objective whole");
  });

  it("JB-1: the panel header, dashboard goal line and /flock completion show the goal ticket", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const { panelHeader } = await import("../pi-extension/subagents/panel.ts");
    const { flockCompletions } = await import("../pi-extension/subagents/flock-command.ts");
    const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
    const goal = { objective: "ship it", criteria: [], status: "active" as const, ticket: "ABC-1234" };
    const view = { title: "FLOCK", flockOn: true, autoSpawn: false, children: [], goal };
    const lines = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => view, () => {}).render(100).map(strip).join("\n");
    assert.match(lines, /◎ ship it · active · ABC-1234 · no checks/);
    const broken = new FlockDashboard({ requestRender() {}, terminal: { rows: 40 } }, () => ({ ...view, configError: "fix worktrees.branchPattern in config.json: bad" }), () => {}).render(100).map(strip).join("\n");
    assert.match(broken, /⚠ fix worktrees\.branchPattern in config\.json: bad/, "rv-16 P1-2: the dashboard top shows the config problem");
    assert.match(strip(panelHeader([], 120, 0, { goal, flockOn: true, autoSpawn: false })), /◎ goal: ship it · ABC-1234/);
    const state = { children: [], flockOn: true, autoSpawn: false, goal } as any;
    assert.deepEqual(flockCompletions("goal ti", state, () => [])?.map((item) => item.value), ["goal ticket"]);
    assert.deepEqual(flockCompletions("goal ticket ", state, () => []), [{ value: "goal ticket none", label: "none", description: "Clear ABC-1234" }]);
  });
});

describe("Pi extension loader", () => {
  const extensionDir = fileURLToPath(new URL("../pi-extension/subagents/", import.meta.url));

  it("no cross-module `export let` under pi-extension/subagents", () => {
    // Pi's loader (jiti interopDefault) memoizes imported bindings on first read, so `export let` writes never reach importers.
    const offenders = readdirSync(extensionDir, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .flatMap((file) => readFileSync(join(extensionDir, file), "utf8").split("\n")
        .map((line, i) => (/^\s*export\s+(let|var)\s/.test(line) ? `${file}:${i + 1}: ${line.trim()}` : null))
        .filter((hit): hit is string => hit !== null));
    assert.deepEqual(offenders, []);
  });

  // Pi's bundled install, if any: the loader under test lives there, not in node_modules.
  const piBundle = (() => {
    try {
      const install = join(homedir(), ".pi", "agent", "install");
      const version = readFileSync(join(install, "current-version"), "utf8").trim();
      const bundle = join(install, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "index.js");
      return existsSync(bundle) ? bundle : undefined;
    } catch {
      return undefined;
    }
  })();

  it("session_start sets the flock-panel widget when loaded through Pi's own loader", { skip: piBundle ? false : "no bundled Pi install under ~/.pi/agent/install" }, () => {
    // A subprocess, so the second module copy cannot take over this process's globals (poll abort, child count).
    const script = `
      const { discoverAndLoadExtensions } = await import(${JSON.stringify(piBundle)});
      const [extensionPath, cwd, agentDir] = process.argv.slice(1);
      const { extensions, errors, runtime } = await discoverAndLoadExtensions([extensionPath], cwd, agentDir);
      if (errors.length) throw new Error(JSON.stringify(errors));
      let active = ["read"];
      Object.assign(runtime, { getActiveTools: () => active, setActiveTools: (names) => { active = names; }, getAllTools: () => [], appendEntry() {}, sendMessage() {} });
      const widgets = [];
      const ctx = { hasUI: true, cwd, ui: { setStatus() {}, setWidget: (key, widget) => widget && widgets.push(key), notify() {} }, sessionManager: { getBranch: () => [] } };
      for (const handler of extensions[0].handlers.get("session_start")) await handler({ type: "session_start" }, ctx);
      console.log(JSON.stringify(widgets));
      process.exit(0);
    `;
    const cwd = createTestDir();
    try {
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, join(extensionDir, "index.ts"), cwd, join(cwd, "agent")], {
        cwd, encoding: "utf8", timeout: 60_000, env: { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "agent") },
      });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").at(-1)!), ["flock-panel"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
