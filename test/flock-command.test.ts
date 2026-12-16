// flock-command.ts and flock-dashboard.ts.
import { createMockExtensionApi, dashboardUi } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import * as paletteModule from "../pi-extension/subagents/palette.ts";
import { legendLines } from "../pi-extension/subagents/panel.ts";
import { buildTimeline } from "../pi-extension/subagents/timeline.ts";

describe("/flock command (flock-command.ts)", async () => {
  const { childMenuItems, flockCompletions, runFlock } = await import("../pi-extension/subagents/flock-command.ts");
  const children = [
    { name: "api", label: "◆5 api · active · wo-7" },
    { name: "web", label: "◆6 web · waiting" },
  ];
  const profiles = [{ name: "repo", description: "Per-repo agent" }, { name: "scout", description: "Read-only recon" }];
  /** Dashboard data for the two children: api works on wo-7 (wo-8 queued), web asks q-2 for the user. */
  const dashboardData = (over: any = {}) => ({
    name: "🦆 ● flock", title: "1 active · 1 asking", flockOn: true, autoSpawn: false,
    children: [
      { name: "api", glyph: "⠋", identity: "◆5 api", status: "active · bash 12s", cwd: "/r/api", branch: "pi-intent/api-1", order: "wo-7", queued: ["wo-8"], snippet: "running npm test", questions: [], reminded: false },
      { name: "web", glyph: "?", identity: "◆6 web", status: "asking 2m · q-2 → YOU", cwd: "/r/web", queued: [], questions: [{ id: "q-2", re: "wo-3", audience: "user", question: "v1 or v2?" }], reminded: true, report: { re: "wo-2", chip: "◐ partial", text: "Status: partial\nChanges: x" } },
    ],
    ...over,
  });
  const ESC = "\x1b";
  const DOWN = "\x1b[B";

  /**
   * Fake host + ui: `answers` feeds select/input/editor/confirm in order; `keys` holds the keys typed
   * into each dashboard opening (Esc is pressed three times after them); every call is recorded. Nothing needs the
   * user in dashboardData, so `/flock` opens on Home (DX-8): a DOWN first selects api, unless `home` keeps it there.
   */
  function harness(state: any = {}, answers: unknown[] = [], keys: string[][] = [], data: any = dashboardData(), extra: any = {}, home = false) {
    if (!home && keys.length) keys[0] = [DOWN, ...keys[0]];
    const calls: string[] = [];
    /** Bodies of the confirm dialogs, in order. */
    const confirms: string[] = [];
    const s = { children: [], flockOn: true, autoSpawn: false, ...state };
    const next = (kind: string, title: string, options?: string[]) => {
      calls.push(`${kind}:${title}${options ? ` [${options.join(" | ")}]` : ""}`);
      return answers.shift();
    };
    const screens: string[][] = [];
    const ctx = { ui: {
      select: async (title: string, options: string[]) => next("select", title, options),
      input: async (title: string) => next("input", title),
      editor: async (title: string, initial: string) => next("editor", initial ? `${title} «${initial}»` : title),
      confirm: async (title: string, message: string) => { confirms.push(message); return next("confirm", title); },
      notify: (text: string) => { calls.push(`notify:${text}`); },
      custom: (factory: Function, options: any) => new Promise((done) => {
        calls.push(`dashboard${options?.overlay ? "" : " (not an overlay)"}`);
        // Closed (a pick), pi drops the overlay: no more keys reach it.
        let closed = false;
        const view = factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, (pick: unknown) => { closed = true; done(pick); });
        for (const key of keys.shift() ?? []) if (!closed) view.handleInput(key);
        screens.push(view.render(120));
        // Esc up to three times: out of another tab (DX-7), out of the details (DT-2), closed.
        for (let i = 0; i < 3 && !closed; i++) view.handleInput(ESC);
      }),
    } } as any;
    const host = {
      state: () => s,
      dashboard: () => data,
      profiles: () => profiles,
      progress: async () => { calls.push("progress"); },
      recap: async (_: any, args: string) => { calls.push(`recap${args ? ` ${args}` : ""}`); },
      focus: (_: any, name: string) => calls.push(`focus ${name}`),
      peek: async (_: any, name: string) => { calls.push(`peek ${name}`); },
      close: (_: any, name: string) => calls.push(`close ${name}`),
      goal: async (_: any, command: string, text = "") => { calls.push(`goal ${command}${text ? ` ${text}` : ""}`); },
      defaultName: (_: any, profile: string) => `${profile}-2`,
      nameTaken: (_: any, name: string) => (name.toLowerCase() === "api" ? `A closed child is already named "api".` : undefined),
      spawn: (_: any, profile: string, task: string, name?: string) => calls.push(`spawn ${profile}${name ? ` as ${name}` : ""}: ${task}`),
      setFlock: (_: any, on: boolean) => calls.push(`flock ${on}`),
      setAutoSpawn: (_: any, on: boolean) => calls.push(`autospawn ${on}`),
      setAutoClose: (_: any, on: boolean) => calls.push(`autoclose ${on}`),
      message: (_: any, name: string, kind: string, text: string, re?: string) => calls.push(`message ${kind} ${name}${re ? ` re ${re}` : ""}: ${text}`),
      reopen: async (_: any, name: string, order: string) => { calls.push(`reopen ${name}: ${order}`); },
      toggleTools: () => calls.push("tools"),
      backToLead: () => calls.push("lead"),
      leftBehind: () => [],
      worktrees: () => [],
      pruneWorktree: () => undefined,
      reviewDialogs: async () => { calls.push("dialogs"); },
      telegram: async (_: any, args: string) => { calls.push(`telegram ${args}`); },
      ...extra,
    };
    return { calls, confirms, screens, run: (args: string) => runFlock(args, ctx, host as any) };
  }

  it("offers only child items inside a child pane", () => {
    const labels = (inChild: any) => childMenuItems(inChild).map((item: any) => item.label);
    assert.deepEqual(labels({ persistent: true, toolsShown: true }), ["Back to lead", "Progress", "Tools list: shown → hide"]);
    assert.deepEqual(labels({ persistent: false, toolsShown: false }), ["Back to lead", "Tools list: hidden → show"]);
  });

  it("runs each direct action without a menu", async () => {
    const h = harness({ children });
    for (const args of ["recap", "recap delay 90", "focus api", "peek web", "goal set ship it", "goal check tests pass", "goal check 2", "goal uncheck 2", "goal ticket ABC-1", "goal pause", "goal resume", "goal complete", "goal clear", "spawn scout map auth", "on", "off", "autospawn on", "autospawn off", "autoclose on", "autoclose off"]) await h.run(args);
    assert.deepEqual(h.calls, ["recap", "recap delay 90", "focus api", "peek web", "goal set ship it", "goal check tests pass", "goal check 2", "goal uncheck 2", "goal ticket ABC-1", "goal pause", "goal resume", "goal complete", "goal clear", "spawn scout: map auth", "flock true", "confirm:Turn flock mode off?", "autospawn true", "autospawn false", "autoclose true", "autoclose false"]);
  });

  it("/fl telegram <sub> goes to the host's telegram module as is; a child pane gets its menu (TG-1)", async () => {
    const h = harness({ flockOn: false });
    for (const args of ["telegram status", "telegram pair", "telegram revoke", "telegram"]) await h.run(args);
    assert.deepEqual(h.calls, ["telegram status", "telegram pair", "telegram revoke", "telegram "]);
    const child = harness({ inChild: { persistent: true, toolsShown: false } }, [undefined]);
    await child.run("telegram status");
    assert.ok(!child.calls.some((call) => call.startsWith("telegram")));
  });

  it("flock off: /flock spawn starts no turn and opens no dialog (A2-13)", async () => {
    for (const args of ["spawn scout map auth", "spawn", "spawn repo"]) {
      const h = harness({ flockOn: false }, ["scout — Read-only recon", "map auth"]);
      await h.run(args);
      assert.deepEqual(h.calls, ["notify:Flock mode is off: /flock on to spawn children."]);
    }
  });

  it("o asks before flock off when children are open or autospawn is on, and says what keeps running (UX-11)", async () => {
    const run = async (state: any, answers: unknown[] = []) => {
      const h = harness(state, answers, [["o"], []]);
      await h.run("");
      return { calls: h.calls, confirms: h.confirms };
    };
    const keeps = "The lead loses its spawning and messaging tools until flock is back on (o or /flock on); the goal stays saved.";
    assert.deepEqual(await run({ children }, [false]), {
      calls: ["dashboard", "confirm:Turn flock mode off?", "dashboard"],
      confirms: [`2 children stay open in their panes, keep working and can still report.\n${keeps}`],
    });
    assert.deepEqual((await run({ children: children.slice(0, 1), autoSpawn: true }, [true])), {
      calls: ["dashboard", "confirm:Turn flock mode off?", "flock false", "dashboard"],
      confirms: [`1 child stays open in its pane, keeps working and can still report.\nAutospawn turns off.\n${keeps}`],
    });
    // Nothing running and manual approval: no question, so it flips in place (FS-1); turning flock on never asks.
    assert.deepEqual((await run({})).calls, ["dashboard", "flock false"]);
    assert.deepEqual((await run({ children, flockOn: false })).calls, ["dashboard", "flock true"]);
  });

  it("falls back to the matching menu step when an argument is missing or unknown", async () => {
    let h = harness({ children }, ["◆6 web · waiting"]);
    await h.run("focus");
    assert.deepEqual(h.calls, ["select:Focus child [◆5 api · active · wo-7 | ◆6 web · waiting]", "focus web"]);

    h = harness({ children }, ["◆5 api · active · wo-7"]);
    await h.run("peek nobody");
    assert.deepEqual(h.calls.at(-1), "peek api");

    // DX-7: no subcommand, show or an unknown one: the Goal tab; set, check and lead-may without text ask for it.
    for (const args of ["goal", "goal show", "goal bogus"]) {
      h = harness();
      await h.run(args);
      assert.deepEqual(h.calls, ["dashboard"], args);
    }

    h = harness({ goal: { status: "active", criteria: [] } }, ["a check"]);
    await h.run("goal check");
    assert.deepEqual(h.calls, ["input:Acceptance check (max 500 chars)", "goal check a check"]);

    h = harness({ goal: { status: "active", criteria: [], leadMay: ["push"] } }, ["push, tag"]);
    await h.run("goal lead-may");
    assert.deepEqual(h.calls, ["input:Lead may also (comma list, or none)", "goal lead-may push, tag"]);

    h = harness({}, ["scout — Read-only recon", "", ""]);
    await h.run("spawn nope");
    assert.deepEqual(h.calls, ["select:Spawn agent [repo — Per-repo agent | scout — Read-only recon]", "input:Name for the scout child (lowercase; empty: scout-2)", "editor:Task for scout (empty: wait for instructions)", "spawn scout as scout-2: "]);

    h = harness({}, ["", "do it"]);
    await h.run("spawn repo");
    assert.deepEqual(h.calls, ["input:Name for the repo child (lowercase; empty: repo-2)", "editor:Task for repo (empty: wait for instructions)", "spawn repo as repo-2: do it"]);

    // A name a live or closed child has (ignoring case) is refused and asked again (UX2-04).
    h = harness({}, ["API", "billing", "do it"]);
    await h.run("spawn repo");
    assert.deepEqual(h.calls, ["input:Name for the repo child (lowercase; empty: repo-2)", `notify:A closed child is already named "api".`, "input:Name for the repo child (lowercase; empty: repo-2)", "editor:Task for repo (empty: wait for instructions)", "spawn repo as billing: do it"]);

    h = harness({}, []);
    await h.run("focus");
    assert.deepEqual(h.calls, ["notify:No open children."]);

    // No select menu any more: no args and unknown args (including the old `auto on` and `autospawn maybe`) open the dashboard overlay.
    for (const args of ["", "bogus words", "orchestrate on", "auto on", "autospawn maybe"]) {
      h = harness();
      await h.run(args);
      assert.deepEqual(h.calls, ["dashboard"]);
    }
  });

  it("keeps the child menu inside child panes", async () => {
    let h = harness({ inChild: { persistent: true, toolsShown: false } }, ["Tools list: hidden → show"]);
    await h.run("");
    assert.deepEqual(h.calls, ["select:🦆 Flock [Back to lead | Progress | Tools list: hidden → show]", "tools"]);
    h = harness({ inChild: { persistent: true, toolsShown: false } });
    await h.run("progress");
    assert.deepEqual(h.calls, ["progress"]);
    h = harness({ inChild: { persistent: false, toolsShown: false } }, [undefined]);
    await h.run("progress");
    assert.deepEqual(h.calls, ["select:🦆 Flock [Back to lead | Tools list: hidden → show]"]);
    // Every child, persistent or not, has /flock recap.
    await h.run("recap");
    await h.run("recap off");
    assert.deepEqual(h.calls.slice(1), ["recap", "recap off"]);
    // Back to lead: from the menu (first item, so Enter takes it) or directly.
    h = harness({ inChild: { persistent: true, toolsShown: false } }, ["Back to lead"]);
    await h.run("");
    await h.run("lead");
    assert.deepEqual(h.calls, ["select:🦆 Flock [Back to lead | Progress | Tools list: hidden → show]", "lead", "lead"]);
  });

  it("returns to the dashboard after each sub-dialog; Esc closes it", async () => {
    // m → Esc → dashboard → s → profile → Esc in editor → profile list → Esc → dashboard → Esc.
    const h = harness({}, [undefined, "repo — Per-repo agent", "", undefined, undefined], [["m"], ["s"], []]);
    await h.run("");
    assert.deepEqual(h.calls.map((call) => call.replace(/ \[.*\]$/, "")), [
      "dashboard", "select:Message api", "dashboard", "select:Spawn agent", "input:Name for the repo child (lowercase; empty: repo-2)", "editor:Task for repo (empty: wait for instructions)", "select:Spawn agent", "dashboard",
    ]);
  });

  it("asks before closing a child and closes only on yes", async () => {
    let h = harness({ children }, [false]);
    await h.run("close api");
    assert.deepEqual(h.calls, ["confirm:Close api?"]);
    h = harness({ children }, [true]);
    await h.run("close api");
    assert.deepEqual(h.calls, ["confirm:Close api?", "close api"]);
    h = harness({ children }, [true], [[DOWN, "c"]]);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", "confirm:Close web?", "close web", "dashboard"]);
  });

  it("runs every dashboard key on the selected child and reopens on it", async () => {
    const run = async (keys: string[], answers: unknown[] = [], state: any = {}, data?: any) => {
      const h = harness(state, answers, [keys, []], data);
      await h.run("");
      return h.calls;
    };
    // f focuses the pane and leaves the dashboard closed, from the list or the details (DT-2); Enter only moves into the details.
    assert.deepEqual(await run(["f"]), ["dashboard", "focus api"]);
    assert.deepEqual(await run(["\r", "f"]), ["dashboard", "focus api"]);
    assert.deepEqual(await run(["\r"]), ["dashboard"]);
    assert.deepEqual(await run([DOWN, "p"]), ["dashboard", "peek web", "dashboard"]);
    assert.deepEqual(await run(["m"], ["New order — new work for api, one report", "  run the e2e suite\n"]), [
      "dashboard", "select:Message api [New order — new work for api, one report | Info — context only, no turn, no report]", "editor:Order for api", "message order api: run the e2e suite", "dashboard",
    ]);
    assert.deepEqual((await run(["m"], ["Info — context only, no turn, no report", "fyi"])).at(-2), "message info api: fyi");
    assert.deepEqual(await run(["m"], [undefined]), ["dashboard", "select:Message api [New order — new work for api, one report | Info — context only, no turn, no report]", "dashboard"], "Esc in the kind picker sends nothing");
    assert.deepEqual(await run(["m"], ["New order — new work for api, one report", "  "]), ["dashboard", "select:Message api [New order — new work for api, one report | Info — context only, no turn, no report]", "editor:Order for api", "dashboard"], "an empty editor sends nothing");
    // One open question: no picker, `re` is set.
    assert.deepEqual(await run([DOWN, "a"], ["v2"]), ["dashboard", 'editor:Answer question 2 from web: "v1 or v2?"', "message answer web re q-2: v2", "dashboard"]);
    // Several: pick the q-N; the oldest is first.
    const two = dashboardData();
    two.children[1].questions.push({ id: "q-3", audience: "orchestrator", question: "port?" });
    assert.deepEqual(await run([DOWN, "a"], ["question 3 · port?", "8080"], {}, two), [
      "dashboard", "select:Answer web [question 2 → YOU · v1 or v2? | question 3 · port?]", 'editor:Answer question 3 from web: "port?"', "message answer web re q-3: 8080", "dashboard",
    ]);
    // Two open orders: pick one, the running one first; the confirm shows its first line when stored.
    const picker = "select:Cancel which order of api? [7 · working · Run the e2e suite | 8 · queued]";
    const texts = dashboardData();
    texts.children[0].orderTexts = { "wo-7": "Run the e2e suite" };
    assert.deepEqual(await run(["x"], ["7 · working · Run the e2e suite", true], {}, texts), ["dashboard", picker, "confirm:Cancel order 7 for api? — Run the e2e suite", "message cancel api re wo-7: ", "dashboard"]);
    assert.deepEqual(await run(["x"], ["8 · queued", true], {}, texts), ["dashboard", picker, "confirm:Cancel order 8 for api?", "message cancel api re wo-8: ", "dashboard"], "an order without a stored first line");
    assert.deepEqual(await run(["x"], [undefined], {}, texts), ["dashboard", picker, "dashboard"], "Esc in the picker cancels nothing");
    // One open order: no picker.
    const one = dashboardData();
    one.children[0].queued = [];
    assert.deepEqual(await run(["x"], [true], {}, one), ["dashboard", "confirm:Cancel order 7 for api?", "message cancel api re wo-7: ", "dashboard"]);
    assert.deepEqual(await run(["x"], [false], {}, one), ["dashboard", "confirm:Cancel order 7 for api?", "dashboard"]);
    // DX-7: l, w, g and , switch tabs in place: nothing runs, nothing reopens.
    for (const key of ["l", "w", "g", ",", "e"]) assert.deepEqual(await run([key]), ["dashboard"], key);
    // FS-1: the switches flip in place: no second dashboard opening.
    assert.deepEqual(await run(["o"]), ["dashboard", "flock false"]);
    assert.deepEqual(await run(["u"]), ["dashboard", "autospawn true"]);
    assert.deepEqual(await run(["d"]), ["dashboard", "autoclose true"]);
    assert.deepEqual(await run(["s"], ["scout — Read-only recon", "", "map auth"]), ["dashboard", "select:Spawn agent [repo — Per-repo agent | scout — Read-only recon]", "input:Name for the scout child (lowercase; empty: scout-2)", "editor:Task for scout (empty: wait for instructions)", "spawn scout as scout-2: map auth", "dashboard"]);
  });

  it("lists closed children dimmed after the live ones; m reopens the selected one (U-3c)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const plainText = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
    const old = { name: "old", closed: true, glyph: "○", identity: "old", status: "closed", cwd: "/r/old", agent: "repo", intent: "fix-login", queued: [], questions: [], reminded: false, report: { re: "wo-4", chip: "✓ done · branch b@abc1234", text: "" } };
    const data = dashboardData();
    data.children.push(old);
    const view = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => data, () => {}, "old");
    const raw = view.render(110);
    const text = plainText(raw).join("\n");
    // Below the live children, in the dim grey.
    assert.match(text, /│ {3}\? ◆6 web +│[^]*│ › ○ old +│/);
    assert.ok(raw.some((line: string) => line.includes(`${paletteModule.PALETTE.ready.ansi}○ old`)), "dimmed");
    // The header: name, profile, closed and its last report's chip.
    assert.match(text, /○ old repo  closed  ✓ done · branch b@abc1234/);
    assert.match(text, /cwd +\/r\/old/);
    assert.match(text, /intent +fix-login/);
    assert.match(text, /m reopens it in a new pane: same session, name and cwd\./);
    const bar = plainText(raw).find((line: string) => line.includes("peek"))!;
    assert.match(bar, /m reopen /);

    // m → the order editor → host.reopen with its name; Esc or an empty editor reopens nothing.
    const run = async (keys: string[], answers: unknown[]) => {
      const h = harness({}, answers, [keys, []], data);
      await h.run("");
      return h.calls;
    };
    const down = [DOWN, DOWN];
    assert.deepEqual(await run([...down, "m"], ["  check the login flow\n"]), [
      "dashboard", "editor:Order for old (reopens its session in a new pane)", "reopen old: check the login flow", "dashboard",
    ]);
    assert.deepEqual(await run([...down, "m"], [undefined]), ["dashboard", "editor:Order for old (reopens its session in a new pane)", "dashboard"]);
    assert.deepEqual(await run([...down, "m"], ["  "]), ["dashboard", "editor:Order for old (reopens its session in a new pane)", "dashboard"]);
    // No pane: f, p, c, a and x do nothing on it.
    for (const key of ["f", "p", "c", "a", "x"]) assert.deepEqual(await run([...down, key], []), ["dashboard"], key);
    // Opens on a live child, not the closed one.
    const h = harness({}, [], [["p"]], data);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", "peek api", "dashboard"]);
  });

  it("m offers to relay another repo's contract changes as a pre-filled order (item 12)", async () => {
    const report = { re: "wo-2", chip: "✓ done · contract changes", text: "Status: done\nContract changes: GET /v2/odds returns price as a string\nVerification: ok" };
    // Candidates need an existing cwd.
    const root = mkdtempSync(join(tmpdir(), "flock-relay-"));
    const cwd = (path: string) => (mkdirSync(join(root, path), { recursive: true }), join(root, path));
    const data = dashboardData();
    data.children[0].cwd = cwd("api");
    data.children[1].cwd = cwd("web");
    data.children[1].report = report;
    data.children.push({ name: "web-docs", glyph: "✓", identity: "◆7 web-docs", status: "reported", cwd: cwd("web/.worktrees/docs"), queued: [], questions: [], reminded: false });
    data.children.push({ name: "old", closed: true, glyph: "○", identity: "old", status: "closed", cwd: cwd("old"), queued: [], questions: [], reminded: false });
    const prefill = "Goal: adopt the contract change reported by web.\n\nContract (verbatim from web's report on order 2):\nGET /v2/odds returns price as a string\n";
    const relay = "Relay contract from web (order 2) — new order with its contract changes verbatim";
    const run = async (keys: string[], answers: unknown[]) => {
      const h = harness({}, answers, [keys, []], data);
      await h.run("");
      return h.calls;
    };
    // api: web's change is offered.
    assert.deepEqual(await run(["m"], [relay, "edited order"]), [
      "dashboard", `select:Message api [New order — new work for api, one report | ${relay} | Info — context only, no turn, no report]`,
      `editor:Order for api «${prefill}»`, "message order api: edited order", "dashboard",
    ]);
    assert.deepEqual((await run(["m"], ["Info — context only, no turn, no report", "fyi"])).slice(-2), ["message info api: fyi", "dashboard"]);
    // web-docs is in web's own repo: nothing to relay, the usual two kinds.
    assert.match((await run([DOWN, DOWN, "m"], [undefined]))[1], /^select:Message web-docs \[New order — new work for web-docs, one report \| Info/);
    // A closed consumer: pick the relay, then the reopen goes through host.reopen.
    assert.deepEqual(await run([DOWN, DOWN, DOWN, "m"], [relay, "adopt it"]), [
      "dashboard", `select:Message old [New order — reopens old in a new pane | ${relay}]`,
      `editor:Order for old (reopens its session in a new pane) «${prefill}»`, "reopen old: adopt it", "dashboard",
    ]);
  });

  it("RL-1: m offers no relay for a contract change that stays internal (internal:, legacy prefixes); a cross-repo one still relays", async () => {
    const { contractRelays } = await import("../pi-extension/subagents/flock-command.ts");
    const root = mkdtempSync(join(tmpdir(), "flock-relay-internal-"));
    const cwd = (path: string) => (mkdirSync(join(root, path), { recursive: true }), join(root, path));
    const target = { name: "api", cwd: cwd("api") };
    const web = (contract: string) => ({ name: "web", cwd: cwd("web"), report: { re: "wo-2", chip: "done", text: `Status: done\nContract changes: ${contract}\nVerification: ok` } });
    for (const contract of ["internal: renamed a private type", "none outside this repo", "No change crosses the repo boundary"]) {
      assert.deepEqual(contractRelays([web(contract)] as any, target), [], contract);
    }
    for (const contract of ["GET /v2/odds returns price as a string", "InternalOddsV2 event drops the price field; app repo must remove its parser dependency."]) {
      assert.deepEqual(contractRelays([web(contract)] as any, target), [{ from: "web", re: "wo-2", text: contract }], contract);
    }
  });

  it("ignores keys that don't apply to the selection, and unknown keys", async () => {
    const ignored = async (keys: string[], data = dashboardData()) => {
      const h = harness({}, [], [keys], data);
      await h.run("");
      assert.deepEqual(h.calls, ["dashboard"], keys.join(" "));
    };
    await ignored(["a"]); // api has no question
    await ignored([DOWN, "x"]); // web has no open order
    await ignored(["z", "1", " ", "\t"]);
    await ignored(["s", "u"], dashboardData({ flockOn: false })); // spawn and autospawn need flock mode
    await ignored(["f", "p", "m", "a", "x", "c"], dashboardData({ children: [] })); // child keys need a child
    await ignored([DOWN, DOWN, DOWN, "?", "?"]); // moving past the end and toggling help run nothing
  });

  it("renders the goal, the list, the selected child's details and a key bar lit for the selection", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const plainText = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
    let data: any = dashboardData({ goal: { objective: "Ship odds-api v2", criteria: ["tests pass", "docs"], status: "active", accepted: [true] }, recap: "2m ago · merged api" });
    data.timeline = (name: string) => buildTimeline({ name, entries: [], lastReport: data.children.find((child: any) => child.name === name)?.report && { re: "wo-2", status: "partial", chip: "partial", text: data.children[1].report.text } });
    let renders = 0;
    const picks: any[] = [];
    const view = new FlockDashboard({ terminal: { rows: 40 }, requestRender: () => { renders++; } }, () => data, (pick: any) => picks.push(pick), "web");
    const raw = view.render(110);
    const lines = plainText(raw);
    assert.equal(lines.length, 32, "80% of 40 rows");
    assert.ok(raw.every((line: string) => visibleWidth(line) === 110), "every line spans the overlay");
    const text = lines.join("\n");
    // DX-7: the tabs after the name; too narrow for all of them beside the switches, only the current one.
    assert.match(lines[0], /^╭ 🦆 ● flock · \[Children\] · 1 active · 1 asking ─+ ○ autospawn \| ○ autoclose \| review off · , settings ╮$/);
    assert.match(plainText(view.render(200))[0], /^╭ 🦆 ● flock · \[Children\] Feed Worktrees Goal Settings Legend · 1 active · 1 asking ─+ ○ autospawn/);
    assert.match(text, /◎ Ship odds-api v2 · active · 1\/2 checks/);
    assert.match(text, /✓ 1\. tests pass/);
    assert.match(text, /• 2\. docs/);
    assert.match(text, /↳ 2m ago · merged api/);
    assert.match(text, /│ {3}⠋ ◆5 api +│/);
    assert.match(text, /│ › \? ◆6 web +│/);
    assert.match(text, /│ \? ◆6 web  asking 2m · q-2 → YOU  ⏰ reminder sent +│/);
    assert.match(text, /cwd +\/r\/web/);
    // The open question leads the details in an amber box that says which key answers it.
    const amber = paletteModule.PALETTE.question.ansi;
    const banner = lines.findIndex((line) => line.includes("QUESTION 2 FOR YOU"));
    assert.match(lines[banner], /│ ╭─ QUESTION 2 FOR YOU ─+╮ │$/);
    assert.match(lines[banner + 1], /│ │ v1 or v2\? +│ │$/);
    assert.match(lines[banner + 2], /│ │ Press a to answer +│ │$/);
    assert.match(lines[banner + 3], /│ ╰─+╯ │$/);
    assert.ok(raw[banner].includes(`${amber}╭─`), "amber box");
    // DT-1: the report is in the timeline, in full.
    assert.match(text, /Timeline · oldest first[^]*━━ order 2[^]*◐ report partial\s*│\n│[^│]*│ +Status: partial +│\n│[^│]*│ +Changes: x/);
    data.children[1].report.text = "Status: done\n\x1b[2Jcleared\x07";
    data.stamp = "after";
    assert.ok(!view.render(110).join("").includes("\x1b[2J"), "control sequences in child text never reach the overlay");
    // web asks but has no order: `a` is the next step (inverse amber), `x` dim, the rest lit.
    const bar = raw.find((line: string) => line.includes("peek"))!;
    assert.ok(bar.includes(`${amber}\x1b[1;7m a answer \x1b[0m`), "a is highlighted");
    assert.match(bar, /\x1b\[1mp\x1b\[0m peek/);
    assert.ok(bar.includes(`${paletteModule.PALETTE.ready.ansi}x cancel`), "x is unlit");

    // ↑ selects api: its order, queue, branch and snippet; then `?` shows key help without picking.
    view.handleInput("\x1b[A");
    const api = plainText(view.render(110)).join("\n");
    assert.match(api, /orders +7 · working\b/);
    assert.match(api, /│ +8 · queued +│/);
    assert.match(api, /branch +pi-intent\/api-1/);
    assert.match(api, /latest +↳ running npm test/);
    view.handleInput("?");
    assert.match(plainText(view.render(110)).join("\n"), /Keys · unlit keys don't apply/);
    assert.equal(renders, 2, "selection and help re-render; nothing else");
    assert.deepEqual(picks, []);
    view.handleInput("p");
    assert.deepEqual(picks, [{ action: "peek", name: "api" }]);

    // No children: the right side shows the goal and the spawn hint; narrow widths stay in bounds.
    view.handleInput("?");
    data = dashboardData({ children: [], goal: { objective: "Ship it", criteria: [], status: "active" } });
    const empty = plainText(view.render(80)).join("\n");
    assert.match(empty, /no children/);
    assert.match(empty, /◎ Ship it/);
    assert.match(empty, /Spawn agent \(s\)/);
    assert.ok(view.render(30).every((line: string) => visibleWidth(line) === 30));
  });

  it("wraps a long goal check under its text, keeps its line breaks and caps it at 3 rows (UX-11)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const plainText = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
    const criteria = ["provider and consumer contract tests pass on main", "docs\nchangelog", "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen"];
    const data = dashboardData({ children: [], goal: { objective: "Ship it", criteria, status: "active", accepted: [true] } });
    const lines = plainText(new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => data, () => {}).render(32));
    const start = lines.findIndex((line) => line.includes("✓ 1."));
    assert.deepEqual(lines.slice(start, start + 8).map((line) => line.slice(1, -1).trimEnd()), [
      "   ✓ 1. provider and consumer",
      "        contract tests pass on",
      "        main",
      "   • 2. docs",
      "        changelog",
      "   • 3. one two three four",
      "        five six seven eight",
      "        nine ten eleven twelv…",
    ]);
    assert.match(lines[start + 8], /↳ No recap yet/);
  });

  it("renders at every narrow width without throwing, each line exactly as wide (S2-02)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    for (const data of [dashboardData(), dashboardData({ children: [] })]) {
      for (let width = 4; width <= 40; width++) {
        const lines = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => data, () => {}).render(width);
        assert.ok(lines.every((line: string) => visibleWidth(line) === width), `width ${width}`);
      }
    }
  });

  it("opens on the child that most needs the user and highlights its next-step key (U-4)", async () => {
    const { FlockDashboard, urgency } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const { PALETTE } = paletteModule;
    const kid = (name: string, attention?: string, questions: any[] = []) => ({ name, glyph: "·", identity: name, status: "", queued: [], questions, reminded: false, ...(attention ? { attention } : {}) });
    const userQ = kid("smoke", "question", [{ id: "q-1", audience: "user", question: "dev or nonprod?" }]);
    const leadQ = kid("lead-q", "question", [{ id: "q-5", audience: "orchestrator", question: "Which port?" }]);
    const review = kid("web", "reported");
    const done = kid("docs", "done");
    const failed = kid("ci", "failed");
    assert.deepEqual([userQ, review, failed, done, leadQ, kid("api")].map(urgency), [7, 3, 2, 1, 0, 0]);
    const open = (children: any[], selected?: string) => {
      const view = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => dashboardData({ children }), () => {}, selected);
      const raw = view.render(120);
      const selectedRow = raw.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).find((line: string) => line.includes("›"))!;
      return { raw, selected: selectedRow.match(/› (?:· (\S+)|⌂ Home)/)![1] ?? "Home", bar: raw.find((line: string) => line.includes("peek"))! };
    };
    assert.equal(open([kid("api"), done, leadQ, review, userQ]).selected, "smoke");
    assert.equal(open([kid("api"), done, leadQ, review]).selected, "web");
    assert.equal(open([kid("api"), done, failed, review]).selected, "web");
    assert.equal(open([kid("api"), leadQ, done, failed]).selected, "ci", "UX-3: a failure before a close");
    // DX-8: ready to close and a question only for the lead need nothing of you: Home.
    assert.equal(open([kid("api"), leadQ, done]).selected, "Home");
    assert.equal(open([kid("api"), leadQ]).selected, "Home", "nothing urgent: Home");
    assert.equal(open([kid("api"), userQ], "api").selected, "api", "reopening keeps the chosen child");

    // The recommended key is inverse in its state colour; other keys stay plainly lit.
    const inverse = (phase: keyof typeof PALETTE, label: string) => `${PALETTE[phase].ansi}\x1b[1;7m ${label} \x1b[0m`;
    assert.ok(open([userQ]).bar.includes(inverse("question", "a answer")));
    assert.ok(open([leadQ], "lead-q").bar.includes(inverse("question", "a answer")));
    assert.ok(open([review]).bar.includes(inverse("reported", "f focus")));
    assert.ok(open([done], "docs").bar.includes(inverse("done", "c close")));
    assert.ok(open([failed]).bar.includes(inverse("failed", "p peek")), "UX-3: peek at what broke");
    assert.ok(!open([kid("api")], "api").bar.includes("\x1b[1;7m"), "no next step, no highlight");
    assert.ok(!open([kid("api")]).bar.includes("\x1b[1;7m"), "Home: no next step");

    // A lead question gets the same banner, addressed to the lead.
    const lead = open([leadQ], "lead-q").raw.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    assert.match(lead, /╭─ QUESTION 5 FOR THE LEAD ─+╮/);
    assert.match(lead, /│ Which port\? +│/);
    // Several questions: the user's leads the banner, all are listed.
    const both = open([kid("x", "question", [leadQ.questions[0], userQ.questions[0]])]).raw.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    assert.match(both, /QUESTION 1 FOR YOU/);
    assert.match(both, /Questions[\s\S]*question 5[\s\S]*question 1 → YOU/);

    // Item 16: the details list each open question (id, first line) and each open order (id, state, first line).
    const busy = { ...kid("x", "question", [{ id: "q-7", re: "wo-3", question: "Which port?\nWe use 8080 today." }, { id: "q-8", question: "Rename it?" }]), order: "wo-3", queued: ["wo-4"], orderTexts: { "wo-3": "Add the port flag", "wo-4": "Update the docs" } };
    const status = open([busy], "x").raw.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    assert.match(status, /orders +3 · working · Add the port flag/);
    assert.match(status, /│ +4 · queued · Update the docs/);
    assert.match(status, /question 7 on order 3  Which port\? +│/);
    assert.match(status, /question 8  Rename it\?/);
    assert.doesNotMatch(status.split("Questions")[1], /8080/, "only the first line of a listed question");
  });

  it("a question in the child's pane highlights f; a stays for questions to the lead (U-8)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const { PALETTE } = paletteModule;
    const kid = (questions: any[]) => ({ name: "web", glyph: "?", identity: "web", status: "", queued: [], questions, reminded: false, attention: "question" });
    const inPane = { id: "q-1", audience: "user", question: "Ship?", inPane: true };
    const toLead = { id: "q-2", audience: "orchestrator", question: "Port?" };
    const render = (questions: any[]) => new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => dashboardData({ children: [kid(questions)] }), () => {}, "web").render(120);
    const bar = (questions: any[]) => render(questions).find((line: string) => line.includes("peek"))!;
    const inverse = (label: string) => `${PALETTE.question.ansi}\x1b[1;7m ${label} \x1b[0m`;
    assert.ok(bar([inPane]).includes(inverse("f focus")), "f is the next step");
    assert.ok(bar([inPane]).includes(`${PALETTE.ready.ansi}a answer`), "a is unlit");
    assert.match(render([inPane]).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n"), /QUESTION 1 FOR YOU[\s\S]*Press f to answer in its pane/);
    assert.ok(bar([inPane, toLead]).includes(inverse("f focus")), "the user's question leads");
    assert.ok(bar([toLead]).includes(inverse("a answer")));
    // `a` and `m` only offer the lead's question; with only a pane question, `a` does nothing.
    const data = dashboardData({ children: [{ ...dashboardData().children[1], questions: [inPane, toLead] }] });
    let h = harness({}, ["Port 80"], [["a"], []], data);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", 'editor:Answer question 2 from web: "Port?"', "message answer web re q-2: Port 80", "dashboard"]);
    h = harness({}, [undefined], [["m"], []], data);
    await h.run("");
    assert.doesNotMatch(h.calls[1], /question 1/);
    h = harness({}, [], [["a"]], dashboardData({ children: [{ ...dashboardData().children[1], questions: [inPane] }] }));
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard"]);
  });

  it("m offers to answer an open question first and runs the answer flow; the editor names the question (U-4)", async () => {
    const answerLabel = 'Answer question 2: "v1 or v2?" — reply to its question; it continues the current order';
    const menu = `select:Message web [${answerLabel} | New order — new work for web, one report | Info — context only, no turn, no report]`;
    let h = harness({}, [answerLabel, "v2"], [[DOWN, "m"], []]);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", menu, 'editor:Answer question 2 from web: "v1 or v2?"', "message answer web re q-2: v2", "dashboard"]);
    // Still possible to send a new order on purpose.
    h = harness({}, ["New order — new work for web, one report", "next task"], [[DOWN, "m"], []]);
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard", menu, "editor:Order for web", "message order web: next task", "dashboard"]);
    // A long question is shortened in the menu and the editor title.
    const data = dashboardData();
    data.children[1].questions[0].question = "word ".repeat(60);
    h = harness({}, [], [[DOWN, "m"], []], data);
    await h.run("");
    assert.match(h.calls[1], /Answer question 2: "(word ){11}word…" — /);
    h = harness({}, ["x"], [[DOWN, "a"], []], data);
    await h.run("");
    assert.match(h.calls[1], /^editor:Answer question 2 from web: "(word ){23}word…"$/);
  });

  it("? explains what to do in each state, not just the keys (U-4)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const view = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => dashboardData(), () => {});
    view.handleInput("?");
    const text = view.render(120).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    assert.match(text, /What to do when a child…/);
    assert.match(text, /\? asking you +f → answer the dialog in its pane/);
    assert.match(text, /\? asking the lead +nothing: the lead answers; a answers it yourself/);
    assert.match(text, /● waiting for next step the lead didn't reply: m sends an order, c closes it/);
    assert.match(text, /◇ lead reading +nothing: the lead's run has its report/);
    assert.match(text, /◈ next order queued nothing: the lead's next message is on its way/);
    assert.match(text, /✓ ready to close +c → close it/);
    assert.match(text, /Keys · unlit keys/);
    // The toggles' lead shortcuts sit next to o/u/d; a taller terminal shows the whole help.
    const tall = new FlockDashboard({ terminal: { rows: 80 }, requestRender() {} }, () => dashboardData(), () => {});
    tall.handleInput("?");
    const help = tall.render(120).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join(" ").replace(/[│\s]+/g, " ");
    assert.match(help, /o delegate on\/off[^·]*· Ctrl\+Alt\+D/);
    assert.match(help, /u autospawn on\/off[^·]*· Ctrl\+Alt\+S/);
    assert.match(help, /d autoclose on\/off[^·]*· Ctrl\+Alt\+C/);
  });

  it("Alt+N inside the dashboard focuses the row numbered N, from the list, the details and the narrow layout; past the count nothing (15, rv-17)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const data = dashboardData();
    // Panel order numbers web 1 and api 2, unlike the list position; a closed child has no number.
    data.children = [{ ...data.children[1], key: 1 }, { ...data.children[0], key: 2 }, { name: "old", closed: true, glyph: "○", identity: "old", status: "closed", queued: [], questions: [], reminded: false }];
    const ALT = (n: number) => `\x1b${n}`;
    for (const width of [120, 60]) {
      const picks: unknown[] = [];
      const view = new FlockDashboard({ terminal: { rows: 40 }, requestRender() {} }, () => data, (pick: any) => picks.push(pick), "old");
      view.render(width);
      view.handleInput(ALT(1));
      view.handleInput("\r");
      view.render(width);
      view.handleInput(ALT(2));
      view.handleInput(ALT(3));
      view.handleInput(ALT(9));
      assert.deepEqual(picks, [{ action: "focus", name: "web" }, { action: "focus", name: "api" }], `width ${width}: list, then details; 3 and 9 do nothing`);
    }
  });

  it("scrolls the details and ? help with PgUp/PgDn, apart from the child selection (UX2-08)", async () => {
    const { FlockDashboard } = await import("../pi-extension/subagents/flock-dashboard.ts");
    const data = dashboardData();
    data.children[1].report.text = Array.from({ length: 30 }, (_, i) => `report line ${i + 1}`).join("\n");
    (data as any).timeline = (name: string) => buildTimeline({ name, entries: [], lastReport: name === "web" ? { re: "wo-2", status: "partial", chip: "partial", text: data.children[1].report.text } : undefined });
    const picks: unknown[] = [];
    const view = new FlockDashboard({ terminal: { rows: 20 }, requestRender() {} }, () => data, (pick: any) => picks.push(pick), "web");
    const text = () => view.render(120).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
    const PGUP = "\x1b[5~";
    const PGDN = "\x1b[6~";
    // The ? help is taller than a 20-row terminal's dashboard: its last line shows only after PgDn.
    view.handleInput("?");
    let lines = text();
    assert.equal(lines.length, 16);
    assert.doesNotMatch(lines.join("\n"), /Esc +close the dashboard/);
    assert.match(lines.at(-1)!, /^╰ ↑↓ select · Enter details · f focus pane · PgUp\/Dn ⇧↑↓ Home\/End scroll 1–\d+ of \d+ · Tab tabs · Esc close ─+╯$/);
    let seen = lines.join("\n");
    for (let i = 0; i < 12; i++) {
      view.handleInput(PGDN);
      seen += text().join("\n");
    }
    lines = text();
    assert.equal(lines.length, 16);
    assert.match(lines.join("\n"), /Esc +close the dashboard/);
    assert.match(seen, /PgUp\/Dn +scroll the details or this help/);
    assert.match(lines.at(-1)!, /Home\/End scroll \d+–(\d+) of \1 · Tab tabs · Esc close/, "scrolled to the end");
    // The details scroll too; the selection stays on web and the list still shows both children.
    view.handleInput("?");
    assert.match(text().join("\n"), /QUESTION 2 FOR YOU/);
    assert.doesNotMatch(text().join("\n"), /report line 30/);
    for (let i = 0; i < 9; i++) view.handleInput(PGDN);
    lines = text();
    assert.match(lines.join("\n"), /report line 30/, "the full report, not cut");
    assert.match(lines.join("\n"), /› \? ◆6 web/);
    assert.match(lines.join("\n"), /  ⠋ ◆5 api/);
    view.handleInput(PGUP);
    view.handleInput("f");
    assert.deepEqual(picks, [{ action: "focus", name: "web" }]);
    const at = text().at(-1)!.match(/scroll (\d+)–/)![1];
    assert.notEqual(at, "1");
    // Another child starts at the top of its details; back on web, its position is kept (DT-2).
    view.handleInput("\x1b[A");
    assert.match(text().at(-1)!, /^╰ ↑↓ select · Enter details · f focus pane · (PgUp\/Dn ⇧↑↓ Home\/End scroll 1–\d+ of \d+ · )?Tab tabs · Esc close ─+╯$/);
    view.handleInput("\x1b[B");
    assert.equal(text().at(-1)!.match(/scroll (\d+)–/)![1], at);
  });

  it("opens the Legend tab from the dashboard and directly; it lists every palette state, the badge and ⏰", async () => {
    // DX-7: l switches to the Legend tab in place, /flock legend opens on it; no separate overlay.
    let h = harness({}, [], [["l"]], dashboardData({ legend: legendLines }));
    await h.run("");
    assert.deepEqual(h.calls, ["dashboard"]);
    const tab = h.screens[0].map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    assert.match(tab, /├─ Legend · what the colours mean ─+┤/);
    assert.match(tab, /\[Legend\]/);
    h = harness({}, [], [[]], dashboardData({ legend: legendLines }), {}, true);
    await h.run("legend");
    assert.match(h.screens[0].join("\n"), /Legend · what the colours mean/);

    const { PALETTE } = paletteModule;
    const lines: string[] = legendLines();
    for (const [phase, swatch] of Object.entries(PALETTE)) {
      assert.ok(lines.some((line) => line.startsWith(swatch.ansi) && line.includes(swatch.word) && line.includes(swatch.meaning)), phase);
    }
    const plain = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
    assert.ok(plain.some((line) => /◆1 .*identity/.test(line)));
    assert.ok(plain.some((line) => line.startsWith("⏰")));

    // The lead's /flock legend and /flock progress open the dashboard: the Legend tab, and Home with the goal's n/total.
    const { api, registeredCommands } = createMockExtensionApi();
    api.getActiveTools = () => [];
    (subagentsModule as any).default(api);
    const screens: string[][] = [];
    const goal = { objective: "ship it", criteria: ["tests pass", "docs"], status: "active", accepted: [false, true] };
    const ctx = { hasUI: true, sessionManager: { getBranch: () => [{ type: "custom", customType: "pi-orchestrator-goal", data: goal }] }, ui: { custom: dashboardUi([[], []], screens), notify() {}, setWidget() {}, setStatus() {} } };
    const flock = registeredCommands.find((c: any) => c.name === "flock");
    await flock.handler("legend", ctx);
    assert.match(screens[0].join("\n"), /├─ Legend · what the colours mean[^]*waiting for next step/);
    await flock.handler("progress", ctx);
    assert.match(screens[1].join("\n"), /⌂ Home[^]*Nothing needs you/);

    // `/flock recap` reaches the lead's recap; there is no top-level /recap.
    assert.ok(!registeredCommands.some((c: any) => c.name === "recap"));
    const notices: string[] = [];
    await registeredCommands.find((c: any) => c.name === "flock").handler("recap status", { ...ctx, mode: "tui", ui: { notify: (text: string) => notices.push(text) } });
    assert.deepEqual(notices, ["Automatic recaps on; idle delay 60s; model session model."]);
  });

  it("completes actions, then child names, goal subcommands, profiles and on/off", () => {
    const state = { children, flockOn: true, autoSpawn: false };
    const complete = (prefix: string, s: any = state) => flockCompletions(prefix, s, () => profiles)?.map((item: any) => `${item.value}|${item.description}`) ?? null;
    assert.deepEqual(complete("")!.map((item) => item.split("|")[0]), ["progress", "recap ", "legend", "feed", "focus ", "peek ", "close ", "worktrees", "goal ", "spawn ", "on", "off", "autospawn ", "autoclose ", "review ", "transcript ", "emoji ", "telegram ", "settings", "as", "ac", "rv ", "rr "]);
    assert.deepEqual(complete("p"), ["progress|Dashboard Home: goal, what needs you, counts and the latest events", "peek |Show a child pane without moving"]);
    assert.deepEqual(complete("focus "), ["focus api|◆5 api · active · wo-7", "focus web|◆6 web · waiting"]);
    assert.deepEqual(complete("close w"), ["close web|◆6 web · waiting"]);
    assert.deepEqual(complete("peek a"), ["peek api|◆5 api · active · wo-7"]);
    assert.deepEqual(complete("goal ")!.map((item) => item.split("|")[0]), ["goal set", "goal check", "goal uncheck", "goal lead-may", "goal notes", "goal ticket", "goal show", "goal pause", "goal resume", "goal complete", "goal clear"]);
    assert.deepEqual(complete("goal c"), ["goal check|Add an acceptance check, or accept check <n>", "goal complete|Mark done (asks first)", "goal clear|Remove the goal (asks first)"]);
    assert.deepEqual(complete("spawn s"), ["spawn scout|Read-only recon"]);
    assert.deepEqual(complete("autospawn "), ["autospawn on|Launch without asking", "autospawn off|Ask before each launch"]);
    assert.deepEqual(complete("autoclose o")!.map((item) => item.split("|")[0]), ["autoclose on", "autoclose off"]);
    assert.deepEqual(complete("emoji ")!.map((item) => item.split("|")[0]), ["emoji on", "emoji off"], "QO-1");
    assert.deepEqual(complete("telegram ")!.map((item) => item.split("|")[0]), ["telegram status", "telegram pair", "telegram revoke", "telegram on", "telegram off", "telegram setup", "telegram notify", "telegram relay-secret"], "TG-1, TG-3, TG-7, MA-12, MA-18");
    assert.deepEqual(complete("telegram p")!.map((item) => item.split("|")[0]), ["telegram pair"]);
    assert.equal(complete("goal set ship"), null);
    assert.equal(complete("zzz"), null);
    assert.equal(complete("on "), null);
    assert.deepEqual(complete("recap ")!.map((item) => item.split("|")[0]), ["recap on", "recap off", "recap status", "recap delay"]);
    assert.deepEqual(complete("recap s"), ["recap status|Automatic recaps, idle delay and model"]);
    assert.equal(complete("recap delay 9"), null);
    const inChild = (persistent: boolean) => ({ ...state, inChild: { persistent, toolsShown: false } });
    assert.deepEqual(complete("", inChild(true))!.map((item) => item.split("|")[0]), ["lead", "recap ", "progress"]);
    assert.deepEqual(complete("", inChild(false))!.map((item) => item.split("|")[0]), ["lead", "recap "]);
    assert.deepEqual(complete("recap o", inChild(false))!.map((item) => item.split("|")[0]), ["recap on", "recap off"]);
    assert.equal(complete("progress ", inChild(true)), null);
  });
});
