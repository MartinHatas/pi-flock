// status.ts (status states and config) and activity.ts (activity snapshots).
import { createTestDir, withTempDir } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { writeFileSync, mkdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatTransitionLine,
  observeStatus,
  FLOCK_DEFAULTS,
  loadStatusConfig,
  parseStatusConfig,
  STATUS_CONFIG_PATH,
} from "../pi-extension/subagents/status.ts";
import {
  assistantSnippet,
  createSubagentActivityRecorder,
  getSubagentActivityFile,
  readSubagentActivityFile,
} from "../pi-extension/subagents/activity.ts";

describe("status.ts", () => {
  it("parses strict config objects", () => {
    const disabled = parseStatusConfig({ status: { enabled: false } });

    assert.deepEqual(disabled, {
      enabled: false,
      lineLimit: 4,
      reviewMaxRounds: 1,
      telegramBaseUrl: "https://api.telegram.org",
      telegramMiniAppPeek: true,
      telegramMiniAppBudget: {},
      flockDefaults: FLOCK_DEFAULTS,
      childBashTimeoutSec: 7200,
      childCompactAtTokens: 250000,
      worktreesAutoPrune: false,
    });
  });

  it("reads review.maxRounds: an integer >= 1 or unlimited, default 1 (RB-1)", () => {
    assert.equal(parseStatusConfig({ status: { enabled: true }, review: { maxRounds: 3 } }).reviewMaxRounds, 3);
    assert.equal(parseStatusConfig({ status: { enabled: true }, review: { maxRounds: "unlimited" } }).reviewMaxRounds, Infinity);
    assert.equal(parseStatusConfig({ status: { enabled: true }, review: {} }).reviewMaxRounds, 1);
    for (const maxRounds of [0, 1.5, "2", null]) {
      assert.throws(() => parseStatusConfig({ status: { enabled: true }, review: { maxRounds } }), /review\.maxRounds must be an integer >= 1 or "unlimited"/, String(maxRounds));
    }
    assert.throws(() => parseStatusConfig({ status: { enabled: true }, review: { rounds: 2 } }), /review has unsupported key\(s\): rounds/);
  });

  it("reads flock.defaults: the lead's settings in a new session; built-in defaults otherwise (FS-1)", () => {
    const parse = (defaults: unknown, extra: object = {}) => parseStatusConfig({ status: { enabled: true }, flock: { defaults }, ...extra });
    assert.deepEqual(FLOCK_DEFAULTS, { delegate: true, autospawn: false, autoclose: false, review: "ask", transcript: "compact", emoji: "on" });
    assert.deepEqual(parse({}).flockDefaults, FLOCK_DEFAULTS);
    const set = parse({ delegate: false, autospawn: true, autoclose: true, review: "always", rounds: "unlimited", transcript: "full", emoji: "off" });
    assert.deepEqual(set.flockDefaults, { delegate: false, autospawn: true, autoclose: true, review: "always", transcript: "full", emoji: "off" });
    assert.equal(set.reviewMaxRounds, Infinity);
    assert.equal(parse({ rounds: 3 }, { review: { maxRounds: 2 } }).reviewMaxRounds, 3, "flock.defaults.rounds wins over review.maxRounds");
    assert.equal(parse({}, { review: { maxRounds: 2 } }).reviewMaxRounds, 2, "review.maxRounds still loads");
    assert.throws(() => parse({ autospawn: "yes" }), /flock\.defaults\.autospawn must be a boolean/);
    assert.throws(() => parse({ review: "sometimes" }), /flock\.defaults\.review must be one of off, ask, auto, always/);
    assert.throws(() => parse({ transcript: "short" }), /flock\.defaults\.transcript must be one of compact, full/);
    assert.throws(() => parse({ emoji: true }), /flock\.defaults\.emoji must be one of on, off/, "QO-1");
    assert.throws(() => parse({ rounds: 0 }), /flock\.defaults\.rounds must be an integer >= 1 or "unlimited"/);
    assert.throws(() => parse({ recap: true }), /flock\.defaults has unsupported key\(s\): recap/);
  });

  it("reads flock.telegram.baseUrl: http(s), trailing slash stripped, api.telegram.org by default (TG-1)", () => {
    const parse = (telegram: unknown) => parseStatusConfig({ status: { enabled: true }, flock: { telegram } });
    assert.equal(parseStatusConfig({ status: { enabled: true } }).telegramBaseUrl, "https://api.telegram.org");
    assert.equal(parse({}).telegramBaseUrl, "https://api.telegram.org");
    assert.equal(parse({ baseUrl: "https://tg.hat.monster/" }).telegramBaseUrl, "https://tg.hat.monster");
    assert.equal(parse({ baseUrl: "http://127.0.0.1:8080/tg//" }).telegramBaseUrl, "http://127.0.0.1:8080/tg");
    assert.equal(parse({ baseUrl: "http://localhost:8080" }).telegramBaseUrl, "http://localhost:8080");
    assert.equal(parse({ baseUrl: "http://[::1]:8080" }).telegramBaseUrl, "http://[::1]:8080");
    // rv-25 P0: the token is in the path, so a remote proxy must be https.
    for (const bad of ["", "tg.hat.monster", "ftp://tg.hat.monster", "http://tg.hat.monster", "http://10.0.0.1:80", 3]) assert.throws(() => parse({ baseUrl: bad }), /flock\.telegram\.baseUrl must be an https URL \(http only for localhost\)/, String(bad));
    assert.throws(() => parse({ token: "x" }), /flock\.telegram has unsupported key\(s\): token/, "never a token in config");
  });

  it("reads flock.telegram.miniApp.url: https (http only for localhost), trailing slash stripped; unset by default; no secret in config (TG-7)", () => {
    const parse = (miniApp: unknown) => parseStatusConfig({ status: { enabled: true }, flock: { telegram: { miniApp } } });
    assert.equal(parseStatusConfig({ status: { enabled: true } }).telegramMiniAppUrl, undefined);
    assert.equal(parse({}).telegramMiniAppUrl, undefined);
    assert.equal(parse({ url: "https://flock.hat.monster/" }).telegramMiniAppUrl, "https://flock.hat.monster");
    assert.equal(parse({ url: "http://127.0.0.1:8080" }).telegramMiniAppUrl, "http://127.0.0.1:8080");
    for (const bad of ["", "flock.hat.monster", "http://flock.hat.monster", 3]) assert.throws(() => parse({ url: bad }), /flock\.telegram\.miniApp\.url must be an https URL \(http only for localhost\): the relay secret goes with every push/, String(bad));
    assert.throws(() => parse({ url: "https://x", secret: "s" }), /flock\.telegram\.miniApp has unsupported key\(s\): secret/, "never a secret in config");
    assert.throws(() => parse("https://x"), /flock\.telegram\.miniApp must be an object/);
  });

  it("reads flock.telegram.miniApp.launchProfiles: the profiles the app may ask the lead to launch (MA-8)", () => {
    const parse = (miniApp: unknown) => parseStatusConfig({ status: { enabled: true }, flock: { telegram: { miniApp } } });
    assert.equal(parse({}).telegramMiniAppLaunchProfiles, undefined);
    assert.deepEqual(parse({ launchProfiles: [" repo", "worker"] }).telegramMiniAppLaunchProfiles, ["repo", "worker"]);
    for (const bad of ["repo", [""], [3]]) assert.throws(() => parse({ launchProfiles: bad }), /flock\.telegram\.miniApp\.launchProfiles must be a list of profile names/, JSON.stringify(bad));
  });

  it("reads worktrees.branchPattern: a regex a named worktree branch must match; none by default (JB-1)", () => {
    const parse = (worktrees: unknown) => parseStatusConfig({ status: { enabled: true }, worktrees });
    assert.equal(parseStatusConfig({ status: { enabled: true } }).branchPattern, undefined);
    assert.equal(parse({}).branchPattern, undefined);
    const pattern = parse({ branchPattern: "^(feat|fix|refactor|test|docs|ci|chore)/[A-Z][A-Z0-9]+-[0-9]+$" }).branchPattern!;
    assert.ok(pattern.test("feat/ABC-1234"));
    assert.ok(!pattern.test("feat/abc-1234") && !pattern.test("feat/ABC-1234-summary"));
    // rv-16 P1-2: a bad pattern never stops flock from loading; named-branch launches are refused instead.
    const broken = parse({ branchPattern: "(" });
    assert.equal(broken.branchPattern, undefined);
    assert.match(broken.branchPatternError!, /^Invalid regular expression: .*/);
    for (const bad of ["", 3]) assert.equal(parse({ branchPattern: bad }).branchPatternError, "worktrees.branchPattern must be a non-empty regex string", String(bad));
    withTempDir((dir) => {
      writeFileSync(join(dir, "config.json"), JSON.stringify({ status: { enabled: true }, worktrees: { branchPattern: "(" } }));
      assert.match(loadStatusConfig(join(dir, "config.json"), join(dir, "missing")).branchPatternError!, /Invalid regular expression/);
    });
    assert.throws(() => parse({ pattern: "x" }), /worktrees has unsupported key\(s\): pattern/);
    // The example's commented pattern is valid.
    const example = JSON.parse(readFileSync(fileURLToPath(new URL("../config.json.example", import.meta.url)), "utf8"))["//"];
    assert.ok(parse(JSON.parse(`{${example.slice(example.indexOf('"worktrees"'))}}`).worktrees).branchPattern!.test("fix/DISCOIO-1"));
  });

  it("loads a valid config file", () => {
    const examplePath = fileURLToPath(new URL("../config.json.example", import.meta.url));
    const config = loadStatusConfig(examplePath);

    assert.deepEqual(config, {
      enabled: true,
      lineLimit: 4,
      reviewMaxRounds: 1,
      telegramBaseUrl: "https://api.telegram.org",
      telegramMiniAppPeek: true,
      telegramMiniAppBudget: {},
      flockDefaults: FLOCK_DEFAULTS,
      childBashTimeoutSec: 7200,
      childCompactAtTokens: 250000,
      worktreesAutoPrune: false,
    });
  });

  it("a test run never reads the package root's config.json; PI_FLOCK_CONFIG moves it, a missing one reads like none", () => {
    const examplePath = fileURLToPath(new URL("../config.json.example", import.meta.url));
    const rootConfig = fileURLToPath(new URL("../config.json", import.meta.url));
    // hermetic-env points it at a missing file, whether or not the developer has a config.json.
    assert.notEqual(STATUS_CONFIG_PATH, rootConfig);
    assert.ok(!existsSync(STATUS_CONFIG_PATH));
    // A fresh process, as Pi starts: the override is read, a missing override falls back to the example.
    const review = (env: NodeJS.ProcessEnv) => execFileSync(process.execPath, [...process.execArgv, "--input-type=module", "-e",
      `const s = await import(${JSON.stringify(new URL("../pi-extension/subagents/status.ts", import.meta.url).href)}); console.log(s.STATUS_CONFIG_PATH === process.env.PI_FLOCK_CONFIG, s.loadStatusConfig().flockDefaults.review)`,
    ], { env: { ...process.env, ...env }, encoding: "utf8" }).trim();
    withTempDir((dir) => {
      assert.deepEqual(loadStatusConfig(), loadStatusConfig(join(dir, "config.json"), examplePath));
      writeFileSync(join(dir, "config.json"), JSON.stringify({ status: { enabled: true }, flock: { defaults: { review: "always" } } }));
      assert.equal(review({ PI_FLOCK_CONFIG: join(dir, "config.json") }), "true always");
      assert.equal(review({ PI_FLOCK_CONFIG: join(dir, "missing.json") }), "true ask");
    });
  });

  it("loads the shared example when local config is absent", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      const config = loadStatusConfig(join(dir, "config.json"), examplePath);

      assert.deepEqual(config, {
        enabled: true,
        lineLimit: 4,
        reviewMaxRounds: 1,
        telegramBaseUrl: "https://api.telegram.org",
      telegramMiniAppPeek: true,
      telegramMiniAppBudget: {},
      telegramBaseUrl: "https://api.telegram.org",
      telegramMiniAppPeek: true,
      telegramMiniAppBudget: {},
        flockDefaults: FLOCK_DEFAULTS,
        childBashTimeoutSec: 7200,
        childCompactAtTokens: 250000,
        worktreesAutoPrune: false,
      });
    });
  });

  it("fails fast for invalid config shapes", () => {
    assert.throws(
      () => parseStatusConfig({ status: { enabled: "false" } }),
      /status\.enabled must be a boolean/,
    );
    assert.throws(
      () => parseStatusConfig({ status: { enabled: true, defaultCadenceSeconds: 60 } }),
      /status has unsupported key\(s\): defaultCadenceSeconds/,
    );
  });

  it("reports when neither local nor shared config exists", () => {
    withTempDir((dir) => {
      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), join(dir, "config.json.example")),
        /Missing subagent status config\. Expected .*config\.json.*or.*config\.json\.example/,
      );
    });
  });

  it("reports invalid JSON from the shared example path", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(examplePath, "{\n");

      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), examplePath),
        /Invalid JSON in subagent config .*config\.json\.example/,
      );
    });
  });

  it("fails on invalid local config instead of falling back to the shared example", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const examplePath = join(dir, "config.json.example");
      writeFileSync(configPath, "{\n");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      assert.throws(
        () => loadStatusConfig(configPath, examplePath),
        /Invalid JSON in subagent config .*config\.json/,
      );
    });
  });

  it("keeps a missing snapshot as starting until the fixed watchdog threshold", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    assert.equal(classifyStatus(state, 60_999).kind, "starting");
    const stalled = classifyStatus(state, 61_000);
    assert.equal(stalled.kind, "stalled");
    assert.equal(stalled.statusLabel, null);
  });

  it("classifies active snapshots without aging into stalled", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
      latestEvent: "tool_execution_start",
    }, 5_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.activityLabel, "bash");
    assert.equal(snapshot.activeDurationText, "3m");
  });

  it("classifies waiting snapshots as healthy idle without becoming stalled", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.waitingDurationText, "3m");
  });

  it("detects stalled transitions and recovery", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    let advanced = advanceStatusState(state, 95_000);
    assert.equal(advanced.transition, "stalled");
    assert.equal(advanced.snapshot.kind, "stalled");

    state = observeStatus(advanced.nextState, {
      snapshot: "present",
      updatedAt: 96_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 96_000,
      latestEvent: "agent_end",
    }, 96_000);
    advanced = advanceStatusState(state, 97_000);
    assert.equal(advanced.transition, "recovered");
    assert.equal(advanced.snapshot.kind, "waiting");
  });

  it("keeps the last healthy kind during transient snapshot loss", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 5_000,
    }, 5_000);
    state = advanceStatusState(state, 6_000).nextState;
    state = observeStatus(state, { snapshot: "missing" }, 10_000);

    const snapshot = classifyStatus(state, 20_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("forces an active state to waiting after interrupt", () => {
    const now = 20_000;
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);

    assert.equal(classifyStatus(state, now).kind, "active");

    const forced = forceStatusAfterInterrupt(state, now);
    const snapshot = classifyStatus(forced, now);

    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");
    assert.equal(snapshot.waitingDurationText, "0s");
    assert.equal(forced.activeNow, false);
  });

  it("orders same-millisecond snapshots by sequence", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 10_000,
      activityLabel: "bash",
    }, 10_000);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 3,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_001);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.latestEvent, "agent_end");
  });

  it("recovers from a transient snapshot read failure with the same valid snapshot", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = observeStatus(state, { snapshot: "missing" }, 10_000);
    assert.equal(classifyStatus(state, 10_000).statusLabel, null);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 11_000);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("ignores stale and exact old snapshots after interrupt and accepts newer snapshots", () => {
    let state = createStatusState({ startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = forceStatusAfterInterrupt(state, 20_000);

    const stale = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 21_000);
    let snapshot = classifyStatus(stale, 21_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const sameTimestamp = observeStatus(stale, {
      snapshot: "present",
      updatedAt: 20_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 20_000,
      activityLabel: "bash",
    }, 22_000);
    snapshot = classifyStatus(sameTimestamp, 22_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const resumed = observeStatus(sameTimestamp, {
      snapshot: "present",
      sequence: 2,
      updatedAt: 25_000,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 25_000,
      activityLabel: "streaming",
    }, 25_000);
    snapshot = classifyStatus(resumed, 25_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(resumed.activeScope, "streaming");
  });

  it("normalizes and truncates long newline-heavy names", () => {
    const longName = `Worker\n\n${"very-long-name-".repeat(12)}`;
    const stalledState = observeStatus(
      createStatusState({ startTimeMs: 0 }),
      { snapshot: "missing" },
      1_000,
    );
    const activeState = observeStatus(
      createStatusState({ startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 299_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 299_000,
        activityLabel: "write",
      },
      299_000,
    );
    const line = formatTransitionLine(longName, classifyStatus(stalledState, 240_000), "stalled");
    const recovered = formatTransitionLine(longName, classifyStatus(activeState, 300_000), "recovered");

    assert.doesNotMatch(line, /\n/);
    assert.doesNotMatch(recovered, /\n/);
    assert.ok(line.length <= 120, `expected bounded line length, got ${line.length}`);
    assert.ok(recovered.length <= 120, `expected bounded line length, got ${recovered.length}`);
  });

  it("caps visible status lines and reports overflow consistently", () => {
    const activeState = observeStatus(
      createStatusState({ startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 419_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 419_000,
        activityLabel: "bash",
      },
      419_000,
    );
    const stalledLine = "Worker running 5m, stalled.";
    const recoveredLine = formatTransitionLine("Worker", classifyStatus(activeState, 420_000), "recovered");
    const lines = [stalledLine, recoveredLine, "Scout running 2m.", "Reviewer running 4m.", "Planner running 6m."];
    const capped = capStatusLines(lines, 3);
    const aggregate = formatStatusAggregate(lines, 3);

    assert.equal(recoveredLine, "Worker running 7m, recovered; active (bash 1s).");
    assert.deepEqual(capped.visibleLines, [stalledLine, recoveredLine, "Scout running 2m."]);
    assert.equal(capped.overflow, 2);
    assert.match(aggregate, /^Subagent status:/);
    assert.match(aggregate, /\+2 more running\./);
    assert.doesNotMatch(aggregate, /\/tmp|\.jsonl/);
  });
});

describe("subagent activity snapshots", () => {
  function validActivity(overrides: Record<string, unknown> = {}) {
    return {
      version: 1,
      runningChildId: "child-1",
      updatedAt: 1_000,
      sequence: 1,
      latestEvent: "session_start",
      phase: "starting",
      agentActive: false,
      turnActive: false,
      providerActive: false,
      toolActive: false,
      ...overrides,
    };
  }

  it("keeps a throttled, one-line snippet of the latest assistant text", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-t");
      let currentNow = 1_000;
      const recorder = createSubagentActivityRecorder({ runningChildId: "child-t", activityFile, now: () => currentNow });
      const msg = (text: string) => ({ role: "assistant", content: [{ type: "text", text: "old block" }, { type: "toolCall" }, { type: "text", text }] });
      const read = () => { const r = readSubagentActivityFile(activityFile, "child-t"); assert.ok(r.ok); return r.activity; };
      recorder.sessionStart();
      recorder.messageUpdate(msg("Looking at\nthe \x1b[31mwidget\x1b[0m code"));
      recorder.agentEndWaiting(); // flush
      assert.equal(read().lastText, "the widget code");
      currentNow = 1_500;
      recorder.messageUpdate(msg("too soon"));
      recorder.turnStart(); // immediate flush, snippet throttled
      assert.equal(read().lastText, "the widget code");
      currentNow = 1_600;
      recorder.agentEndWaiting(); // turn end always captures the final text
      assert.equal(read().lastText, "too soon");
    });
  });

  it("tail-truncates assistant snippets to 120 chars and ignores non-text messages", () => {
    const long = assistantSnippet({ content: [{ type: "text", text: "x".repeat(300) + "END" }] });
    assert.equal(long?.length, 120);
    assert.ok(long?.startsWith("…") && long.endsWith("END"));
    assert.equal(assistantSnippet({ content: [{ type: "thinking", thinking: "hmm" }] }), undefined);
    assert.equal(assistantSnippet(undefined), undefined);
  });

  it("writes and validates activity files by running child id", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-1");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.toolExecutionStart("bash");

      const read = readSubagentActivityFile(activityFile, "child-1");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "active");
      assert.equal(read.activity.activeScope, "tool");
      assert.equal(read.activity.toolName, "bash");

      assert.deepEqual(readSubagentActivityFile(activityFile, "other-child"), {
        ok: false,
        reason: "wrong-id",
      });
    });
  });

  it("records waiting and final done states", () => {
    withTempDir((dir) => {
      let currentNow = 2_000;
      const activityFile = getSubagentActivityFile(dir, "child-2");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-2",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      currentNow = 3_000;
      recorder.agentEndWaiting();
      let read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "waiting");
      assert.equal(read.activity.waitingSince, 3_000);

      currentNow = 4_000;
      recorder.agentEndDone();
      read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "done");
      assert.equal(read.activity.agentActive, false);
    });
  });

  it("still reads snapshots from older children that carry fields no one reads", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "subagent-activity"), { recursive: true });
      const activityFile = getSubagentActivityFile(dir, "child-1");
      writeFileSync(activityFile, JSON.stringify(validActivity({ createdAt: 1_000, turnIndex: 2, messageEventType: "text_delta", toolCallId: "t1", toolEndedAt: 1_000 })));
      assert.equal(readSubagentActivityFile(activityFile, "child-1").ok, true);
    });
  });

  it("rejects malformed activity fields used by classification and rendering", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "subagent-activity"), { recursive: true });
      const cases = [
        { activeSince: "bad" },
        { waitingSince: "bad" },
        { activeScope: "database" },
        { latestEvent: "unknown" },
        { runningChildId: 42 },
        { toolActive: "yes" },
        { toolName: "bad\nname" },
      ];

      for (const [index, overrides] of cases.entries()) {
        const activityFile = getSubagentActivityFile(dir, `child-${index}`);
        const activity = validActivity({ runningChildId: `child-${index}`, ...overrides });
        writeFileSync(activityFile, `${JSON.stringify(activity)}\n`);

        const read = readSubagentActivityFile(activityFile, `child-${index}`);
        assert.equal(read.ok, false);
        assert.equal((read as { ok: false; reason: string }).reason, "invalid");
      }
    });
  });

  it("does not let tool_result resurrect finished tool activity", () => {
    withTempDir((dir) => {
      let currentNow = 1_000;
      const activityFile = getSubagentActivityFile(dir, "child-3");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-3",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      recorder.agentStart();
      recorder.turnStart();
      currentNow = 2_000;
      recorder.toolExecutionStart("bash");
      currentNow = 3_000;
      recorder.toolExecutionEnd("bash");
      currentNow = 4_000;
      recorder.toolResult("bash");

      const read = readSubagentActivityFile(activityFile, "child-3");
      assert.ok(read.ok);
      assert.equal(read.activity.toolActive, false);
      assert.equal(read.activity.activeScope, "turn");
    });
  });

  it("does not mark reload shutdown as the final done snapshot", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-4");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-4",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.sessionShutdown("reload");

      const read = readSubagentActivityFile(activityFile, "child-4");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "starting");
      assert.equal(read.activity.latestEvent, "session_start");
    });
  });

  it("cancels pending throttled writes on reload shutdown", async () => {
    const dir = createTestDir();
    try {
      await new Promise<void>((resolve) => {
        let currentNow = 1_000;
        const activityFile = getSubagentActivityFile(dir, "child-5");
        const recorder = createSubagentActivityRecorder({
          runningChildId: "child-5",
          activityFile,
          now: () => currentNow,
        });

        recorder.sessionStart();
        currentNow = 1_100;
        recorder.messageUpdate();
        recorder.sessionShutdown("reload");

        setTimeout(() => {
          const read = readSubagentActivityFile(activityFile, "child-5");
          assert.ok(read.ok);
          assert.equal(read.activity.phase, "starting");
          assert.equal(read.activity.latestEvent, "session_start");
          resolve();
        }, 650);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
