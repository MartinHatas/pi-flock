// agents.ts discovery and the tools and commands index.ts registers.
import {
  withTempDir,
  restoreEnvVar,
  writeAgentFile,
  withIsolatedAgentEnv,
  createMockExtensionApi,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import subagentDoneExtension from "../pi-extension/subagents/subagent-done.ts";
import { loadAgentDefaults, resolveEffectiveInteractive, buildSubagentToolAllowlist, discoverAgentDefinitions, getToolExtensionPath } from "../pi-extension/subagents/agents.ts";
import { applySandboxToParts, buildPiPromptArgs, resolveResumeLaunchBehavior } from "../pi-extension/subagents/launch.ts";

describe("subagent discovery", () => {

  it("loads explicit interactive flag from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-true-test-agent",
        [
          "name: interactive-true-test-agent",
          "model: anthropic/test-interactive-true",
          "interactive: true",
        ].join("\n"),
      );
      writeAgentFile(
        projectAgentsDir,
        "interactive-false-test-agent",
        [
          "name: interactive-false-test-agent",
          "model: anthropic/test-interactive-false",
          "interactive: false",
        ].join("\n"),
      );

      const loadedTrue = loadAgentDefaults("interactive-true-test-agent");
      assert.equal(loadedTrue?.interactive, true);

      const loadedFalse = loadAgentDefaults("interactive-false-test-agent");
      assert.equal(loadedFalse?.interactive, false);
    });
  });

  it("leaves interactive undefined when not set in frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-unset-test-agent",
        [
          "name: interactive-unset-test-agent",
          "model: anthropic/test-interactive-unset",
        ].join("\n"),
      );

      const loaded = loadAgentDefaults("interactive-unset-test-agent");
      assert.equal(loaded?.interactive, undefined);
    });
  });

  it("resolveEffectiveInteractive defaults to the inverse of auto-exit", () => {
    // Autonomous agents (auto-exit: true) are NOT interactive — parent gets stall pings.
    assert.equal(
      resolveEffectiveInteractive({ autoExit: true }),
      false,
    );
    // Agents without auto-exit ARE interactive — parent does not receive status transition pings.
    assert.equal(
      resolveEffectiveInteractive({ autoExit: false }),
      true,
    );
    assert.equal(
      resolveEffectiveInteractive({}),
      true,
    );
    // Bare spawn with no agent defs is interactive by default.
    assert.equal(
      resolveEffectiveInteractive(null),
      true,
    );
  });

  it("resolveEffectiveInteractive honors explicit frontmatter over the auto-exit default", () => {
    // Autonomous agent that still wants to be treated as interactive.
    assert.equal(
      resolveEffectiveInteractive({ autoExit: true, interactive: true }),
      true,
    );
    // Non-auto-exit agent that opts back into stall pings.
    assert.equal(
      resolveEffectiveInteractive({ interactive: false }),
      false,
    );
  });

  it("bundled helper profiles all resolve as non-interactive (auto-exit)", () => {
    for (const name of ["evidence-auditor", "helper", "oracle", "researcher", "reviewer", "scout", "worker"]) {
      const defs = loadAgentDefaults(name);
      assert.ok(defs, `expected bundled agent ${name} to be discoverable`);
      assert.equal(
        resolveEffectiveInteractive(defs),
        false,
        `${name} should resolve as non-interactive (autonomous, auto-exit)`,
      );
    }
  });

  it("worker is granted the spawning toolset restricted to scout and researcher", () => {
    const worker = loadAgentDefaults("worker");
    assert.ok(worker, "expected bundled worker to be discoverable");
    assert.deepEqual(worker.subagentAgents, ["scout", "researcher"]);

    const allowlist = buildSubagentToolAllowlist(worker.tools, { grantSpawning: true });
    assert.ok(allowlist, "expected an allowlist");
    const tools = new Set(allowlist!.split(","));
    for (const t of ["subagent", "subagent_message", "subagents_list"]) {
      assert.ok(tools.has(t), `expected spawning tool ${t} in worker allowlist`);
    }
    assert.ok(tools.has("bash"), "expected worker to keep bash");
  });

  it("bundled profiles other than worker are not granted spawning tools", () => {
    for (const name of ["evidence-auditor", "helper", "ops", "oracle", "repo", "researcher", "reviewer", "scout"]) {
      const defs = loadAgentDefaults(name);
      assert.ok(defs, `expected bundled agent ${name} to be discoverable`);
      assert.equal(defs.subagentAgents, undefined, `${name} should not declare subagent_agents`);
    }
  });

  it("every bundled profile parses with a description, its model and only allowed tools", async () => {
    const allowedTools = new Set([
      "read", "write", "edit", "bash", "grep", "find", "ls", "safe_bash", "web_search", "web_fetch",
    ]);
    const expected: Record<string, { model?: string; thinking?: string; tools?: string; autoExit: boolean }> = {
      repo: { model: "github-copilot/claude-opus-5.5", thinking: "high", autoExit: false },
      ops: { model: "github-copilot/claude-opus-5.5", thinking: "high", autoExit: false },
      worker: { model: "openai-codex/gpt-6.2-sol", thinking: "high", tools: "read, grep, find, ls, bash, edit, write", autoExit: true },
      helper: { tools: "read, grep, find, ls, bash, edit, write", autoExit: true },
      scout: { model: "github-copilot/claude-haiku-4.5", thinking: "low", tools: "read, grep, find, ls, safe_bash", autoExit: true },
      researcher: { model: "github-copilot/claude-sonnet-5.5", thinking: "medium", tools: "read, web_search, web_fetch", autoExit: true },
      "evidence-auditor": { model: "openai-codex/gpt-6.2-sol", thinking: "high", tools: "read, web_search, web_fetch", autoExit: true },
      reviewer: { model: "openai-codex/gpt-6.2-sol", thinking: "high", tools: "read, grep, find, ls, safe_bash", autoExit: true },
      oracle: { model: "openai-codex/gpt-6.2-sol", thinking: "high", tools: "read, grep, find, ls, safe_bash", autoExit: true },
    };
    await withIsolatedAgentEnv(() => {
      const listed = discoverAgentDefinitions();
      assert.deepEqual(listed.map((a: any) => a.name).sort(), Object.keys(expected).sort());
      assert.equal(listed.length, 9);
      for (const agent of listed) {
        const want = expected[agent.name];
        assert.equal(agent.source, "package", `${agent.name} source`);
        assert.ok(agent.description?.trim(), `${agent.name} needs a description`);
        assert.equal(agent.model, want.model, `${agent.name} model`);
        assert.equal(agent.thinking, want.thinking, `${agent.name} thinking`);
        assert.equal(agent.tools, want.tools, `${agent.name} tools`);
        assert.equal(agent.autoExit, want.autoExit, `${agent.name} auto-exit`);
        assert.equal(agent.systemPromptMode, "append", `${agent.name} system-prompt`);
        assert.ok(agent.body?.trim(), `${agent.name} needs a body`);
        for (const tool of (agent.tools ?? "").split(",").map((t: string) => t.trim()).filter(Boolean)) {
          assert.ok(allowedTools.has(tool), `${agent.name} lists unknown tool ${tool}`);
        }
        if (agent.name === "ops") {
          for (const rule of [/Never print secret material/, /set -x/, /MFA\/SSO push/, /Draft MR\/PR/, /explicitly says so/, /dry-run, plan or diff/, /## Reporting/]) {
            assert.match(agent.body, rule, `ops rule ${rule}`);
          }
        } else if (agent.name !== "repo") {
          assert.match(agent.body, /pi-subagents.*MIT.*https:\/\/github\.com\/nicobailon\/pi-subagents/, `${agent.name} credit`);
          assert.doesNotMatch(agent.body, /contact_supervisor|intercom|watchdog_diff|progress\.md|context\.md|plan\.md|acceptanceRole|defaultContext/, `${agent.name} leftover pi-subagents mechanics`);
        }
      }
    });
  });

  it("getToolExtensionPath maps custom tools and skips built-ins", async () => {
    assert.equal(getToolExtensionPath("read"), undefined);
    assert.equal(getToolExtensionPath("bash"), undefined);
    await withIsolatedAgentEnv(({ globalDir }) => {
      assert.equal(getToolExtensionPath("web_search"), undefined);
      const webSearch = join(globalDir, "extensions", "web-search", "index.ts");
      mkdirSync(join(globalDir, "extensions", "web-search"), { recursive: true });
      writeFileSync(webSearch, "");
      assert.equal(getToolExtensionPath("web_search"), webSearch);
    });
    assert.ok(getToolExtensionPath("safe_bash")?.endsWith("tools/safe-bash.ts"));
    // Spawning tools are registered by this extension itself.
    assert.ok(getToolExtensionPath("subagent")?.endsWith("index.ts"));
  });

  it("ignores the removed session-mode field", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "invalid-mode-test-agent",
        [
          "name: invalid-mode-test-agent",
          "model: anthropic/test-invalid",
          "session-mode: fork",
        ].join("\n"),
      );

      const loaded = loadAgentDefaults("invalid-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, undefined);
    });
  });

  it("loads a profile that still sets the removed cli field, ignoring it", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(projectAgentsDir, "legacy-cli-agent", ["name: legacy-cli-agent", "cli: claude"].join("\n"));
      const loaded = loadAgentDefaults("legacy-cli-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.cli, undefined);
    });
  });

  it("buildSubagentToolAllowlist preserves requested tools and adds child control tools", () => {
    assert.equal(
      buildSubagentToolAllowlist("read,bash,web_search"),
      "read,bash,web_search,ask_question",
    );
  });

  it("buildSubagentToolAllowlist returns null without an explicit tool restriction", () => {
    assert.equal(buildSubagentToolAllowlist(undefined), null);
    assert.equal(buildSubagentToolAllowlist(""), null);
  });

  it("applySandboxToParts replays model, identity, and default-deny tool restriction", () => {
    withTempDir((d) => {
      const parts: string[] = [];
      applySandboxToParts(
        parts,
        {
          agent: "worker",
          toolAllowlist: "read,write,safe_bash",
          model: "openrouter/z-ai/glm-5.2",
          thinking: "medium",
          systemPromptMode: "append",
          identity: "You are a worker.",
          spawnable: ["scout"],
          autoExit: true,
          cwd: null,
          agentDir: null,
        },
        { artifactDir: d, name: "worker", id: "w1" },
      );
      const joined = parts.join(" ");
      // Model with thinking suffix.
      assert.ok(joined.includes("--model"), "expected --model");
      assert.ok(joined.includes("openrouter/z-ai/glm-5.2:medium"), "expected model:thinking");
      // Identity written to a file and appended.
      assert.ok(joined.includes("--append-system-prompt"), "expected --append-system-prompt");
      // Default-deny restriction.
      assert.ok(parts.includes("--no-extensions"), "expected --no-extensions");
      const toolsIdx = parts.indexOf("--tools");
      assert.ok(toolsIdx >= 0, "expected --tools");
      // The value is shell-escaped (single-quoted) before joining.
      assert.ok(
        parts[toolsIdx + 1].includes("read,write,safe_bash"),
        "expected the tool allowlist as the --tools value",
      );
    });
  });

  it("applySandboxToParts omits restriction flags when the loadout was unrestricted", () => {
    withTempDir((d) => {
      const parts: string[] = [];
      applySandboxToParts(
        parts,
        {
          agent: null,
          toolAllowlist: null,
          model: null,
          thinking: null,
          systemPromptMode: null,
          identity: null,
          spawnable: null,
          autoExit: false,
          cwd: null,
          agentDir: null,
        },
        { artifactDir: d, name: "bare", id: "b1" },
      );
      assert.deepEqual(parts, []);
    });
  });

  it("buildPiPromptArgs inserts separator before skills", () => {
    assert.deepEqual(
      buildPiPromptArgs({ effectiveSkills: "review,lint", taskArg: "@artifact.md" }),
      ["", "/skill:review", "/skill:lint", "@artifact.md"],
    );
  });

  it("buildPiPromptArgs omits separator without skills", () => {
    assert.deepEqual(
      buildPiPromptArgs({ effectiveSkills: undefined, taskArg: "@artifact.md" }),
      ["@artifact.md"],
    );
  });

  it("lists visible agents from discovery", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "visible-discovery-test-agent",
        [
          "name: visible-discovery-test-agent",
          "description: Visible test agent",
          "model: anthropic/test-visible",
        ].join("\n"),
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.ok(agents.some((agent: any) => agent.name === "visible-discovery-test-agent"));
      assert.match(result.content[0].text, /visible-discovery-test-agent/);
    });
  });

  it("hides disable-model-invocation agents from listings but keeps direct loading", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "hidden-discovery-test-agent",
        [
          "name: hidden-discovery-test-agent",
          "description: Hidden test agent",
          "model: anthropic/test-hidden",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "hidden-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /hidden-discovery-test-agent/);

      const loaded = loadAgentDefaults("hidden-discovery-test-agent");
      assert.ok(loaded, "expected hidden agent to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-hidden");
      assert.equal(loaded.body, "You are the hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });

  it("lets a hidden project agent shadow a visible global agent", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir, globalAgentsDir }) => {
      writeAgentFile(
        globalAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Global visible agent",
          "model: anthropic/test-global",
        ].join("\n"),
        "You are the global visible agent.",
      );
      writeAgentFile(
        projectAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Project hidden agent",
          "model: anthropic/test-project",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the project hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "shadowed-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /shadowed-discovery-test-agent/);

      const loaded = loadAgentDefaults("shadowed-discovery-test-agent");
      assert.ok(loaded, "expected project override to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-project");
      assert.equal(loaded.body, "You are the project hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });
});

describe("commands", () => {
  it("/flock spawn emits a spawn tool call for a known agent", async () => {
    const { api, registeredCommands, sentUserMessages } = createMockExtensionApi();

    api.getActiveTools = () => ["subagent"];
    (subagentsModule as any).default(api);

    const flock = registeredCommands.find((command) => command.name === "flock");
    assert.ok(flock, "expected /flock to be registered");

    await flock.handler("spawn scout map the auth code", {
      ui: { notify() {} },
      sessionManager: { getBranch: () => [] },
    });

    assert.equal(sentUserMessages.length, 1);
    assert.match(sentUserMessages[0], /agent: "scout"/);
    assert.match(sentUserMessages[0], /map the auth code/);
  });

  it("registers only /flock and its alias /fl: no /iterate, /plan, /orchestrate, /subagent, /goal or /progress", () => {
    const { api, registeredCommands, registeredShortcuts } = createMockExtensionApi();
    api.on = () => {};
    (subagentsModule as any).default(api);
    // FS-1: /fl is /flock.
    assert.deepEqual(registeredCommands.map((c) => c.name), ["flock", "fl"]);
    // The lead gets the dashboard key, the toggles and Alt+1…9 (item 15); children only their own two keys.
    assert.deepEqual([...registeredShortcuts.keys()], ["ctrl+alt+f", "ctrl+alt+d", "ctrl+alt+s", "ctrl+alt+c", "ctrl+alt+r", ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `alt+${n}`)]);
    const child = createMockExtensionApi();
    const saved = process.env.PI_SUBAGENT_SESSION;
    process.env.PI_SUBAGENT_SESSION = "/tmp/child.jsonl";
    try {
      (subagentsModule as any).default(child.api);
      assert.deepEqual(child.registeredCommands.map((c) => c.name), []);
      subagentDoneExtension({ ...child.api, events: { on() {}, emit() {} } } as any);
      assert.deepEqual(child.registeredCommands.map((c) => c.name), ["flock", "fl"]);
      assert.deepEqual([...child.registeredShortcuts.keys()].sort(), ["ctrl+alt+f", "ctrl+alt+o"]);
    } finally {
      restoreEnvVar("PI_SUBAGENT_SESSION", saved);
    }
  });
});

describe("tool registration", () => {
  it("always resumes subagents as autonomous (auto-exit, non-interactive tracking)", () => {

    assert.deepEqual(resolveResumeLaunchBehavior(), {
      autoExit: true,
      interactive: false,
    });
  });


  it("rejects a top-level spawn with no agent", async () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const result = await subagentTool.execute("call-1", { name: "x", task: "do it" });
    assert.equal(result.details?.error, "agent required");
    assert.match(result.content[0].text, /specify which agent/i);
  });

  it("rejects a top-level spawn naming an unknown agent", async () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const result = await subagentTool.execute("call-1", {
      name: "x",
      task: "do it",
      agent: "wizard",
    });
    assert.equal(result.details?.error, "unknown agent");
    assert.match(result.content[0].text, /not a known agent/i);
  });

  it("exposes a debloated schema: agent+task required, name/model/cwd/intent/worktree/branch/repo/context_files optional, no override knobs", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const props = subagentTool.parameters.properties;
    assert.deepEqual(
      Object.keys(props).sort(),
      ["agent", "branch", "context_files", "cwd", "intent", "model", "name", "repo", "task", "worktree"],
      "only agent/task/name/model/cwd/intent/worktree/branch/repo/context_files should remain",
    );
    assert.deepEqual(
      [...(subagentTool.parameters.required ?? [])].sort(),
      ["agent", "task"],
      "agent and task must be required",
    );
    // `name` is optional; it is the child's handle, not the profile.
    assert.match(props.name.description, /handle/i);
    // The removed override knobs must be gone.
    for (const gone of ["tools", "skills", "systemPrompt", "fork", "interactive", "resumeSessionId"]) {
      assert.equal(props[gone], undefined, `expected ${gone} param to be removed`);
    }
  });

  it("renders partial subagent tool-call args without throwing", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const theme = {
      fg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
    const rendered = subagentTool.renderCall({}, theme);
    const output = rendered.render(80).join("\n");

    assert.match(output, /\(unnamed\)/);
  });

  it("registers subagent_message with name + message both required (name-only addressing)", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const messageTool = registeredTools.find((tool) => tool.name === "subagent_message");
    assert.ok(messageTool, "expected subagent_message tool to be registered");

    const props = messageTool.parameters.properties;
    assert.deepEqual(
      Object.keys(props).sort(),
      ["kind", "message", "name", "re"],
      "name/message plus the v2 kind/re (sessionId dropped)",
    );
    assert.deepEqual(props.kind.anyOf.map((option: any) => option.const), ["order", "answer", "info", "cancel"]);
    assert.ok(messageTool.promptGuidelines.some((line: string) => /`info`.*no report/.test(line)));
    assert.equal(props.message.type, "string");
    assert.equal(props.name.type, "string");
    assert.deepEqual(
      messageTool.parameters.required?.slice().sort(),
      ["message", "name"],
      "name and message should both be required",
    );
    assert.equal(props.sessionId, undefined, "sessionId should be removed");
    assert.equal(props.autoExit, undefined, "autoExit knob should be removed");
  });

  it("no longer registers subagent_interrupt or subagent_resume", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const names = registeredTools.map((tool) => tool.name);
    assert.equal(names.includes("subagent_interrupt"), false);
    assert.equal(names.includes("subagent_resume"), false);
  });
});

describe("README quick start (UX2-10)", () => {
  it("asks for the first child on a model the user has, and names the bundled profile's own model beside it", () => {
    const root = new URL("..", import.meta.url);
    const readme = readFileSync(new URL("README.md", root), "utf8");
    const quickStart = readme.slice(readme.indexOf("## Quick start"), readme.indexOf("## Daily workflow"));
    const prompt = quickStart.split("\n").find((line) => line.startsWith("> Start a `repo` agent"));
    assert.match(prompt ?? "", /with model `<provider>\/<model>`/);
    const pinned = readFileSync(new URL("agents/repo.md", root), "utf8").match(/^model: (.+)$/m)?.[1];
    assert.ok(pinned && quickStart.includes(`the \`repo\` profile runs its own model, \`${pinned}\``), "the note matches agents/repo.md");
  });
});
