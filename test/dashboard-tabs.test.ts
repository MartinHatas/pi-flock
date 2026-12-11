// DX-7 dashboard tabs, DX-8 Home and DX-9 return-to-place: flock-dashboard.ts and the flock-command.ts loop.
import "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { dashboardPlace, FlockDashboard, GLOBAL_KEYS, TAB_JUMPS, TAB_KEYS, TABS, type DashboardPlace } from "../pi-extension/subagents/flock-dashboard.ts";
import { runFlock } from "../pi-extension/subagents/flock-command.ts";
import { buildTimeline } from "../pi-extension/subagents/timeline.ts";
import type { FlockEvent } from "../pi-extension/subagents/events.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const [ESC, UP, DOWN, RIGHT, LEFT, TAB, SHIFT_TAB, PGDN] = ["\x1b", "\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\t", "\x1b[Z", "\x1b[6~"];
/** What a pi-tui key id types, for the table tests. */
const TYPED: Record<string, string> = {
  up: UP, down: DOWN, left: LEFT, right: RIGHT, enter: "\r", pageUp: "\x1b[5~", pageDown: PGDN, home: "\x1b[H", end: "\x1b[F",
  "shift+up": "\x1b[1;2A", "shift+down": "\x1b[1;2B", space: " ", tab: TAB, "shift+tab": SHIFT_TAB, escape: ESC,
};
const typed = (key: string) => TYPED[key] ?? key;

const kid = (name: string, extra: any = {}) => ({ name, glyph: "●", identity: name, status: "working", cwd: `/r/${name}`, queued: [], questions: [], reminded: false, ...extra });
const event = (n: number, rest: Partial<FlockEvent> = {}): FlockEvent => ({ v: 1, ts: Date.parse("2026-12-10T07:00:00Z") + n * 60_000, kind: "info", level: "info", text: `event ${n}`, ...rest });
const goal = { objective: "Ship odds v2", criteria: ["tests pass", "docs"], status: "active", accepted: [true], ticket: "ABC-12", leadMay: ["push"] };
/** A long report, so web's details scroll. */
const longReport = Array.from({ length: 40 }, (_, i) => `report line ${i + 1}`).join("\n");
const worktree = (branch: string, extra: any = {}) => ({ path: `/r/api/.worktrees/${branch.replace(/\W/g, "-")}`, branch, root: "/r/api", target: "main", merged: true, dirty: undefined, live: false, ...extra });

/** Dashboard data: api works, web reported on wo-2 (long), db idle; nothing needs the user unless `over` says so. */
const data = (over: any = {}) => {
  // One log for the view's life, as events.ts keeps it: the Feed finds its selected event by identity.
  const events = Array.from({ length: 7 }, (_, i) => event(i + 1, i === 6 ? { kind: "report", child: "web", re: "wo-2", text: "web ◐ reported partial on order 2" } : {}));
  return {
  name: "🦆 ● flock", title: "3 working", counts: "2 working · 1 idle", flockOn: true, autoSpawn: false, autoClose: true, reviewMode: "ask", reviewRounds: 1,
  goal,
  children: [
    kid("api", { order: "wo-7", accepted: ["wo-7"], askLead: true }),
    kid("web", { order: "wo-3", accepted: ["wo-3"], askLead: true, questions: [{ id: "q-2", audience: "orchestrator", question: "v1 or v2?" }], report: { re: "wo-2", chip: "◐ partial", text: longReport } }),
    kid("db", { status: "idle" }),
  ],
  timeline: (name: string) => buildTimeline({ name, entries: [], lastReport: name === "web" ? { re: "wo-2", status: "partial", chip: "partial", text: longReport } : undefined }),
  events: () => events,
  // The events' day: their times read `HH:MM` whatever today is.
  now: () => Date.parse("2026-12-10T07:30:00Z"),
  legend: () => Array.from({ length: 60 }, (_, i) => `legend line ${i + 1}`),
  ...over,
  };
};

/** A dashboard on its own: `place` is kept so a test can read it. */
function open(view: any = data(), place: DashboardPlace = dashboardPlace(), deps: any = {}, rows = 40) {
  const picks: any[] = [];
  const dash = new FlockDashboard({ terminal: { rows }, requestRender() {} }, () => view, (pick) => picks.push(pick), place, deps);
  // Pi renders between keys: page sizes and scroll keys come from the last render.
  const keys = (...typed: string[]) => typed.forEach((key) => { dash.handleInput(key); dash.render(160); });
  return { dash, place, picks, screen: (width = 160) => dash.render(width).map(strip), keys };
}

/**
 * runFlock with a fake host and ui: `keys[i]` goes into the i-th dashboard opening (then Esc until it closes), `answers`
 * feed the dialogs in order; `calls` records every host call and dialog, `screens` each opening's last render.
 */
function harness(keys: string[][], answers: unknown[] = [], view: any = data(), host: any = {}) {
  const calls: string[] = [];
  const screens: string[][] = [];
  /** The confirm dialogs' messages, in order. */
  const confirms: string[] = [];
  const next = (kind: string, title: string) => { calls.push(`${kind}:${title}`); return answers.shift(); };
  const ctx = { ui: {
    select: async (title: string) => next("select", title),
    input: async (title: string) => next("input", title),
    editor: async (title: string) => next("editor", title),
    confirm: async (title: string, message: string) => { confirms.push(message); return next("confirm", title); },
    notify: (text: string) => { calls.push(`notify:${text}`); },
    custom: (factory: Function) => new Promise((resolve) => {
      calls.push("dashboard");
      let closed = false;
      const dash = factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, (pick: unknown) => { closed = true; resolve(pick); });
      for (const key of keys.shift() ?? []) if (!closed) { dash.handleInput(key); dash.render(160); }
      screens.push(dash.render(160).map(strip));
      for (let i = 0; i < 3 && !closed; i++) dash.handleInput(ESC);
    }),
  } } as any;
  const fake = {
    state: () => ({ children: view.children.map((child: any) => ({ name: child.name, label: child.name })), goal: view.goal, flockOn: true, autoSpawn: false, autoClose: true, reviewMode: "ask", reviewRounds: 1, recap: { on: true, delaySeconds: 60 } }),
    dashboard: () => view,
    profiles: () => [{ name: "repo" }],
    focus: (_: any, name: string) => calls.push(`focus ${name}`),
    peek: async (_: any, name: string) => { calls.push(`peek ${name}`); },
    close: (_: any, name: string) => { calls.push(`close ${name}`); view.children = view.children.filter((child: any) => child.name !== name); },
    askLead: (_: any, name: string) => calls.push(`askLead ${name}`),
    reviewChild: async (_: any, name: string) => { calls.push(`review ${name}`); },
    message: (_: any, name: string, kind: string, text: string, re?: string) => calls.push(`message ${kind} ${name}${re ? ` re ${re}` : ""}: ${text}`),
    goal: async (_: any, command: string, text = "") => { calls.push(`goal ${command}${text ? ` ${text}` : ""}`); },
    defaultName: () => "repo-2",
    nameTaken: () => undefined,
    spawn: (_: any, profile: string, task: string) => calls.push(`spawn ${profile}: ${task}`),
    setFlock: (_: any, on: boolean) => calls.push(`flock ${on}`),
    setAutoSpawn: (_: any, on: boolean) => calls.push(`autospawn ${on}`),
    setAutoClose: (_: any, on: boolean) => calls.push(`autoclose ${on}`),
    setReview: (_: any, mode: string) => calls.push(`review ${mode}`),
    setReviewRounds: (_: any, rounds: number) => calls.push(`rounds ${rounds}`),
    setTranscript: (_: any, mode: string) => calls.push(`transcript ${mode}`),
    recap: async (_: any, args: string) => { calls.push(`recap ${args}`); },
    leftBehind: () => [],
    worktrees: () => [],
    pruneWorktree: (_: any, wt: any) => { calls.push(`prune ${wt.branch}`); },
    reviewDialogs: async () => { calls.push("dialogs"); },
    ...host,
  };
  return { calls, screens, confirms, run: (args = "") => runFlock(args, ctx, fake as any) };
}

/** The selected list row's name (`Home` for ⌂ Home), from a screen. */
const selectedRow = (screen: string[]) => {
  const row = screen.find((line) => /^│ › /.test(line))!;
  return row.match(/^│ › (?:● (\S+)|⌂ Home)/)![1] ?? "Home";
};
const focus = (screen: string[]) => (/^╰ ↑↓ select/.test(screen.at(-1)!) ? "list" : "detail");
const position = (screen: string[]) => screen.at(-1)!.match(/(\d+)–\d+ of \d+/)?.[1];
const tabOf = (screen: string[]) => screen[0].match(/\[(\w+)\]/)![1];

describe("DX-7: tabs", () => {
  it("Tab and Shift+Tab cycle Children · Feed · Worktrees · Goal · Settings · Legend; the title marks the current one", () => {
    const t = open();
    assert.match(t.screen()[0], /^╭ 🦆 ● flock · \[Children\] Feed Worktrees Goal Settings Legend · 3 working ─+ ○ autospawn \| ● autoclose \| review ask ×1 · , settings ╮$/);
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      t.keys(TAB);
      seen.push(tabOf(t.screen()));
    }
    assert.deepEqual(seen, ["Feed", "Worktrees", "Goal", "Settings", "Legend", "Children"]);
    t.keys(SHIFT_TAB);
    assert.equal(t.place.tab, "legend");
    t.keys(SHIFT_TAB, SHIFT_TAB);
    assert.equal(t.place.tab, "goal");
    assert.deepEqual(t.picks, []);
  });

  it("e w g , l jump to Feed, Worktrees, Goal, Settings, Legend from every tab; on their own tab back to Children; Esc from any tab back to Children, then closes", () => {
    for (const from of TABS) {
      for (const [key, tab] of Object.entries(TAB_JUMPS)) {
        const t = open(data(), dashboardPlace({ tab: from }));
        t.keys(key);
        assert.equal(t.place.tab, tab === from ? "children" : tab, `${key} from ${from}`);
      }
      const t = open(data(), dashboardPlace({ tab: from }));
      t.keys(ESC);
      assert.equal(t.place.tab, "children", `Esc from ${from}`);
      assert.deepEqual(t.picks, from === "children" ? [undefined] : [], `Esc from ${from}`);
    }
    // DT-2: Esc in Children's details goes back to the list first.
    const t = open(data(), dashboardPlace({ selected: "web", focus: "detail" }));
    t.keys(ESC);
    assert.deepEqual(t.picks, []);
    t.keys(ESC);
    assert.deepEqual(t.picks, [undefined]);
  });

  it("the title shortens to the current tab at narrow widths; every line stays exactly as wide", () => {
    for (const tab of TABS) {
      const t = open(data(), dashboardPlace({ tab }));
      for (const width of [4, 20, 40, 69, 70, 100, 160]) {
        assert.ok(t.dash.render(width).every((line) => visibleWidth(line) === width), `${tab} at ${width}`);
      }
      const name = tab[0].toUpperCase() + tab.slice(1);
      assert.match(t.screen(100)[0], new RegExp(`^╭ 🦆 ● flock · \\[${name}\\] · 3 working.* ○ autospawn`), tab);
      // Narrower still: the tab stays, the switches give way.
      const narrow = t.screen(44)[0];
      assert.ok(narrow.startsWith(`╭ 🦆 ● flock · [${name}] ·`) && !narrow.includes("autospawn"), narrow);
    }
  });

  it("no key collisions: no key twice in a tab, no tab key is global, and no tab key switches tabs", () => {
    const globals = GLOBAL_KEYS.map(({ key }) => key);
    assert.deepEqual(Object.keys(TAB_JUMPS).filter((key) => !globals.includes(key)), [], "the jumps are global keys");
    for (const tab of TABS) {
      const keys = TAB_KEYS[tab].map(({ key }) => key);
      assert.deepEqual(keys.filter((key, i) => keys.indexOf(key) !== i), [], `${tab}: a key twice`);
      assert.deepEqual(keys.filter((key) => globals.includes(key)), [], `${tab}: a tab key is global`);
      for (const key of keys) {
        // An event without a timeline entry: the Feed's Enter opens its text, not Children.
        const t = open(data({ events: () => [event(1, { detail: "more" })] }), dashboardPlace({ tab, selected: "api" }), { worktrees: () => [worktree("a")], copy: () => "copied" });
        t.keys(typed(key));
        assert.equal(t.place.tab, tab, `${key} in ${tab}`);
      }
    }
  });

  it("? shows the current tab's keys, then the global ones", () => {
    const t = open(data(), dashboardPlace({ tab: "goal" }), {}, 50);
    t.keys("?");
    const help = t.screen(160).join("\n");
    assert.match(help, /├─ Goal · keys/);
    assert.match(help, /Goal keys[^]*a +add an acceptance check[^]*Space +accept the selected check[^]*C +complete the goal \(asks first\)[^]*X +clear the goal/);
    assert.match(help, /Every tab[^]*Tab +next tab[^]*⇧Tab +previous tab[^]*e +Feed[^]*w +Worktrees[^]*Alt\+1…9 +focus the pane[^]*Esc +close the dashboard/);
    assert.match(help, /Every tab[^]*M +mark all seen/, "HL-1: M in the help");
    t.keys("a");
    assert.deepEqual(t.picks, [], "the help is up: tab keys wait");
    t.keys("?");
    t.keys("a");
    assert.deepEqual(t.picks, [{ action: "goalCheck" }]);
    // Children's help keeps what to do in each state, and lists the tab jumps.
    const c = open();
    c.keys("?");
    assert.match(c.screen(160).join("\n"), /What to do when a child…/);
  });

  it("every /fl subcommand opens its tab in the one dashboard overlay; the separate overlays are gone", async () => {
    const cases: Array<[string, string, string]> = [["progress", "Children", "Home"], ["feed", "Feed", ""], ["worktrees", "Worktrees", ""], ["goal", "Goal", ""], ["goal show", "Goal", ""], ["settings", "Settings", ""], ["legend", "Legend", ""], ["", "Children", "Home"]];
    for (const [args, tab, row] of cases) {
      const h = harness([[]]);
      await h.run(args);
      assert.deepEqual(h.calls, ["dashboard"], args);
      assert.equal(tabOf(h.screens[0]), tab, args);
      if (row) assert.equal(selectedRow(h.screens[0]), row, args);
    }
    // progress opens on Home even when a child needs the user; plain /fl opens on that child.
    const asking = data();
    asking.children[2] = kid("db", { attention: "failed" });
    for (const [args, row] of [["progress", "Home"], ["", "db"]]) {
      const h = harness([[]], [], asking);
      await h.run(args);
      assert.equal(selectedRow(h.screens[0]), row, args);
    }
    // goal <subcommand args> still runs directly; the lead's host has no progress or legend overlay any more.
    const h = harness([]);
    await h.run("goal ticket ABC-9");
    assert.deepEqual(h.calls, ["goal ticket ABC-9"]);
    const index = await import("node:fs").then((fs) => fs.readFileSync(new URL("../pi-extension/subagents/index.ts", import.meta.url), "utf8"));
    assert.doesNotMatch(index, /showScrollView|showProgress|legend: \(ctx\)/);
  });
});

describe("DX-7: Worktrees tab", () => {
  const list = [
    worktree("pi-intent/done-1"),
    worktree("pi-intent/dirty-1", { dirty: "uncommitted changes" }),
    worktree("pi-intent/busy-1", { live: true }),
    worktree("feat/MINE-1", { changed: true }),
    worktree("pi-intent/open-1", { merged: false }),
  ];

  it("lists path, branch, state and merged/unmerged; Enter prunes a prunable one after the confirm, else says why it stays; not flock's never prunes", async () => {
    const t = open(data(), dashboardPlace({ tab: "worktrees" }), { worktrees: () => list });
    const screen = t.screen(200).join("\n");
    assert.match(screen, /├─ Worktrees · 5 · 1 to prune/);
    assert.match(screen, /› ✓ prune  \/r\/api\/\.worktrees\/pi-intent-done-1 · pi-intent\/done-1 · merged into main · clean · no child running/);
    assert.match(screen, /• keep {3}\S+ · feat\/MINE-1 · not flock's \(branch changed\) · no child running/);
    assert.match(screen, /• keep {3}\S+ · pi-intent\/open-1 · not merged into main · clean/);
    const why = (row: number) => {
      const w = open(data(), dashboardPlace({ tab: "worktrees" }), { worktrees: () => list });
      w.keys(...Array(row).fill(DOWN), "\r");
      return { picks: w.picks, note: w.screen(200).join("\n").match(/(\S+ stays: .*?) +│/)?.[1] };
    };
    assert.deepEqual(why(0), { picks: [{ action: "prune", path: list[0].path }], note: undefined });
    assert.deepEqual(why(1), { picks: [], note: "pi-intent/dirty-1 stays: not clean: uncommitted changes" });
    assert.deepEqual(why(2), { picks: [], note: "pi-intent/busy-1 stays: a child is running in it" });
    assert.deepEqual(why(3), { picks: [], note: "feat/MINE-1 stays: not flock's (branch changed)" });
    assert.deepEqual(why(4), { picks: [], note: "pi-intent/open-1 stays: not merged into main" });

    // Through the loop: Enter on done-1 → the existing confirm → prune → back on Worktrees, on the same row.
    const h = harness([["\r"], []], [true], data(), { worktrees: () => list });
    await h.run("worktrees");
    assert.deepEqual(h.calls, ["dashboard", "confirm:Prune 1 merged, clean worktree?", "prune pi-intent/done-1", "notify:Pruned 1 worktree and its branch.", "dashboard"]);
    assert.equal(tabOf(h.screens[1]), "Worktrees");
    // A confirm said no: nothing pruned.
    const no = harness([["\r"], []], [false], data(), { worktrees: () => list });
    await no.run("worktrees");
    assert.deepEqual(no.calls, ["dashboard", "confirm:Prune 1 merged, clean worktree?", "dashboard"]);
  });

  it("p prunes every merged, clean, idle, flock-owned one after one confirm; nothing to prune says so in the tab", async () => {
    const h = harness([["p"], []], [true], data(), { worktrees: () => [...list, worktree("pi-intent/done-2")] });
    await h.run("worktrees");
    assert.deepEqual(h.calls, ["dashboard", "confirm:Prune 2 merged, clean worktrees?", "prune pi-intent/done-1", "prune pi-intent/done-2", "notify:Pruned 2 worktrees and their branches.", "dashboard"]);
    const none = harness([["p"]], [], data(), { worktrees: () => list.slice(1) });
    await none.run("worktrees");
    assert.deepEqual(none.calls, ["dashboard"]);
    assert.match(none.screens[0].join("\n"), /Nothing to prune: every worktree is unmerged, dirty, running or not flock's\./);
    const empty = harness([["p", "\r"]]);
    await empty.run("worktrees");
    assert.match(empty.screens[0].join("\n"), /No flock worktrees in the repos this session's children used\.[^]*No flock worktrees to prune\./);
  });
});

describe("DX-7: Goal tab", () => {
  it("shows objective, status, ticket, lead-may and the checks with their accepted marks", () => {
    const screen = open(data(), dashboardPlace({ tab: "goal" })).screen().join("\n");
    assert.match(screen, /├─ Goal · 1\/2 checks/);
    assert.match(screen, /◎ Ship odds v2/);
    assert.match(screen, /status +active/);
    assert.match(screen, /ticket +ABC-12/);
    assert.match(screen, /lead may +push/);
    assert.match(screen, /› ✓ 1\. tests pass/);
    assert.match(screen, / {3}• 2\. docs/);
    assert.match(open(data({ goal: undefined }), dashboardPlace({ tab: "goal" })).screen().join("\n"), /No goal yet · s to set one/);
  });

  it("a add check, Space toggle, s set, t ticket, p pause/resume, C complete, X clear: each through goal.ts, back on the tab and check", async () => {
    const run = async (keys: string[], answers: unknown[] = [], over: any = {}) => {
      const h = harness([keys, []], answers, data(over));
      await h.run("goal");
      return { calls: h.calls, confirms: h.confirms, back: h.screens[1] && tabOf(h.screens[1]), row: h.screens[1]?.find((line) => /│ +› /.test(line)) };
    };
    assert.deepEqual((await run(["a"], ["e2e green"])).calls, ["dashboard", "input:Acceptance check (max 500 chars)", "goal check e2e green", "dashboard"]);
    const toggled = await run([DOWN, " "]);
    assert.deepEqual(toggled.calls, ["dashboard", "goal check 2", "dashboard"], "Space accepts check 2");
    assert.match(toggled.row!, /› • 2\. docs/, "DX-9: still on check 2");
    assert.deepEqual((await run([" "])).calls, ["dashboard", "goal uncheck 1", "dashboard"], "Space unchecks an accepted one");
    // s on a goal with checks asks first, since they start over; no, and nothing changes; without checks, no question.
    assert.deepEqual((await run(["s"], [true, "New aim"])).calls, ["dashboard", "confirm:Replace the objective?", "editor:Goal objective (max 2000 chars)", "goal set New aim", "dashboard"]);
    const refused = await run(["s"], [false]);
    assert.deepEqual(refused.calls, ["dashboard", "confirm:Replace the objective?", "dashboard"]);
    assert.deepEqual(refused.confirms, ["Its 2 checks start over."]);
    assert.deepEqual((await run(["s"], [false], { goal: { ...goal, criteria: ["one"], accepted: [] } })).confirms, ["Its 1 check starts over."]);
    assert.deepEqual((await run(["s"], ["New aim"], { goal: { ...goal, criteria: [], accepted: [] } })).calls, ["dashboard", "editor:Goal objective (max 2000 chars)", "goal set New aim", "dashboard"]);
    assert.deepEqual((await run(["s"], ["First aim"], { goal: undefined })).calls, ["dashboard", "editor:Goal objective (max 2000 chars)", "goal set First aim", "dashboard"]);
    assert.deepEqual((await run(["t"], ["ABC-13"])).calls, ["dashboard", "input:Ticket key, or none (now ABC-12)", "goal ticket ABC-13", "dashboard"]);
    assert.deepEqual((await run(["t"], [undefined])).calls, ["dashboard", "input:Ticket key, or none (now ABC-12)", "dashboard"]);
    assert.deepEqual((await run(["p"])).calls, ["dashboard", "goal pause", "dashboard"]);
    assert.deepEqual((await run(["p"], [], { goal: { ...goal, status: "paused" } })).calls, ["dashboard", "goal resume", "dashboard"]);
    assert.deepEqual((await run(["C"])).calls, ["dashboard", "goal complete", "dashboard"], "goal.ts asks before completing");
    assert.deepEqual((await run(["X"])).calls, ["dashboard", "goal clear", "dashboard"], "goal.ts asks before clearing");
    assert.equal((await run(["X"])).back, "Goal");
    // Keys that don't apply do nothing: without a goal only s; paused: no a, Space or C.
    for (const key of ["a", " ", "t", "p", "C", "X"]) assert.deepEqual((await run([key], [], { goal: undefined })).calls, ["dashboard"], key);
    for (const key of ["a", " ", "C"]) assert.deepEqual((await run([key], [], { goal: { ...goal, status: "paused" } })).calls, ["dashboard"], key);
  });
});

describe("DX-8: Home", () => {
  it("with nothing that needs the user, /fl opens on ⌂ Home: goal and checks, ticket, Nothing needs you, counts, the last 5 events, the switches", () => {
    const t = open();
    const screen = t.screen();
    assert.equal(selectedRow(screen), "Home");
    assert.match(screen.find((line) => line.startsWith("├─ Children"))!, /Children/);
    assert.match(screen.find((line) => line.startsWith("├─ Children"))!, /┬─ Details/);
    assert.match(screen[screen.findIndex((line) => line.startsWith("├─ Children")) + 1], /^│ › ⌂ Home +│ ⌂ Home/, "the top row of the list");
    const home = screen.join("\n");
    assert.match(home, /goal +◎ Ship odds v2 · active · 1\/2 checks/);
    assert.match(home, /ticket +ABC-12/);
    assert.match(home, /Needs you\s+│\n│[^│]*│ +Nothing needs you/);
    assert.match(home, /children +2 working · 1 idle/);
    assert.doesNotMatch(home, /event 2\b/);
    assert.match(home, /Latest events · e opens the Feed[^]*event 3[^]*event 4[^]*event 5[^]*event 6[^]*web ◐ reported partial on order 2/);
    assert.match(home, /switches +○ autospawn \| ● autoclose \| review ask ×1 · , settings/);
  });

  it("with an attention item it opens on the most urgent child; Home stays one ↑ away and lists what needs you", () => {
    const view = data();
    view.children[1] = { ...view.children[1], questions: [], attention: "decision", reviewChip: "◆ review?" };
    view.children[2] = kid("db", { attention: "failed", status: "failed" });
    const t = open(view);
    assert.equal(selectedRow(t.screen()), "web");
    t.keys(UP, UP);
    const home = t.screen();
    assert.equal(selectedRow(home), "Home");
    assert.match(home.join("\n"), /Needs you[^]*web +working +→ f decide[^]*db +failed +→ p peek/);
    // ↓ from Home walks the children; ↑ on Home stays.
    t.keys(UP);
    assert.equal(selectedRow(t.screen()), "Home");
    t.keys(DOWN);
    assert.equal(selectedRow(t.screen()), "api");
    // Ready to close or a question only for the lead is not an attention item.
    for (const over of [{ attention: "done" }, { attention: "question", questions: [{ id: "q-9", audience: "orchestrator" }] }]) {
      const quiet = data();
      quiet.children[0] = { ...quiet.children[0], ...over };
      assert.equal(selectedRow(open(quiet).screen()), "Home", JSON.stringify(over));
    }
  });

  it("Enter on one of the latest events does what the Feed's Enter does", () => {
    // Into Home's details: ↑↓ pick an event, the newest first; Enter on a child's event opens its timeline entry.
    const t = open();
    t.keys("\r");
    assert.match(t.screen().join("\n"), /› \S+ web ◐ reported partial on order 2/);
    t.keys("\r");
    assert.equal(t.place.selected, "web");
    assert.equal(t.place.focus, "detail");
    assert.match(t.screen().join("\n"), /│ +◐ report partial +│\n│[^│]*│ +report line 1/, "scrolled to the report");
    // An event without a child: the Feed tab, that event selected, its text open.
    const log = [event(1, { detail: "full text of one" }), event(2, { kind: "report", child: "web", re: "wo-2" })];
    const view = data({ events: () => log });
    const f = open(view);
    f.keys("\r", UP, "\r");
    assert.equal(f.place.tab, "feed");
    assert.match(f.screen().join("\n"), /› \S+ event 1[^]*full text of one/);
  });
});

describe("DX-9: the dashboard comes back where it was", () => {
  /** Opened on web's details, scrolled down a page: the place each action must come back to. */
  const at = () => [DOWN, DOWN, "\r", PGDN];
  const where = (screen: string[]) => ({ tab: tabOf(screen), row: selectedRow(screen), focus: focus(screen), position: position(screen) });

  it("after m, a, x, c (kept), r, n, s, p and a decision: same tab, child, focus and scroll", async () => {
    const cases: Array<[string, unknown[], string]> = [
      ["m", ["Info — context only, no turn, no report", "fyi"], "message info web: fyi"],
      ["a", ["v2"], "message answer web re q-2: v2"],
      ["x", [true], "message cancel web re wo-3: "],
      ["c", [false], "confirm:Close web?"],
      ["r", [], "review web"],
      ["n", [], "askLead web"],
      ["s", ["repo", "", "task"], "spawn repo: task"],
      ["p", [], "peek web"],
    ];
    for (const [key, answers, call] of cases) {
      // The first screen is the dashboard as it was when the key closed it; the second, the reopening.
      const h = harness([[...at(), key], []], [...answers]);
      await h.run();
      assert.ok(h.calls.includes(call), `${key}: ${h.calls.join(", ")}`);
      assert.deepEqual(h.calls.filter((item) => item === "dashboard").length, 2, key);
      const before = where(h.screens[0]);
      assert.deepEqual(before, { tab: "Children", row: "web", focus: "detail", position: before.position }, key);
      assert.notEqual(before.position, "1", "scrolled");
      assert.deepEqual(where(h.screens[1]), before, key);
    }
    // A held review decision: f closes for its dialog; the dashboard comes back once the dialog is done.
    const decision = data();
    decision.children[1] = { ...decision.children[1], questions: [], attention: "decision" };
    const h = harness([["\r", PGDN, "f"], []], [], decision);
    await h.run();
    assert.deepEqual(h.calls, ["dashboard", "dialogs", "dashboard"]);
    assert.equal(where(h.screens[0]).row, "web");
    assert.deepEqual(where(h.screens[1]), where(h.screens[0]));
  });

  it("each tab keeps its place: the Feed's selection, the Goal tab's check, the Settings row and the Legend's scroll", () => {
    const place = dashboardPlace();
    const deps = { settings: { view: () => ({ flockOn: true, autoSpawn: false }), change: () => true } };
    const view = data();
    const first = open(view, place, deps);
    const legendTop = (screen: string[]) => screen.find((line) => /legend line \d+/.test(line))!.match(/legend line (\d+)/)![1];
    first.keys("e", UP, UP);
    first.screen();
    first.keys(",", DOWN, DOWN);
    first.screen();
    first.keys("l");
    first.screen();
    first.keys(PGDN);
    const scrolled = legendTop(first.screen());
    assert.notEqual(scrolled, "1");
    first.keys("g", DOWN, "a");
    assert.deepEqual(first.picks, [{ action: "goalCheck" }]);
    // The reopening: a new dashboard on the same place.
    const again = open(view, place, deps);
    assert.match(again.screen().join("\n"), /\[Goal\][^]*› • 2\. docs/);
    again.keys("e");
    assert.match(again.screen().join("\n"), /› \S+ event 5/);
    again.keys(",");
    assert.match(again.screen().join("\n"), /› autoclose/);
    again.keys("l");
    assert.equal(legendTop(again.screen()), scrolled);
  });

  it("the selected child gone (closed): same tab, the nearest row", async () => {
    const h = harness([[DOWN, DOWN, "c"], []], [true]);
    await h.run();
    assert.ok(h.calls.includes("close web"));
    assert.equal(selectedRow(h.screens[1]), "db", "web's row now holds db");
    const last = harness([[DOWN, DOWN, DOWN, "c"], []], [true]);
    await last.run();
    assert.equal(selectedRow(last.screens[1]), "web", "the last row closed: the one above");
  });

  it("Esc forgets the place: the next /fl opens fresh", async () => {
    const h = harness([["g", DOWN]]);
    await h.run();
    assert.equal(tabOf(h.screens[0]), "Goal");
    const again = harness([[]]);
    await again.run();
    assert.equal(tabOf(again.screens[0]), "Children");
    assert.equal(selectedRow(again.screens[0]), "Home");
  });
});

describe("rv-20 fixes", () => {
  it("#2: at a small pane the Settings selection stays in view, and the Goal body scrolls apart from the check selection", () => {
    const settings = { settings: { view: () => ({ flockOn: true, autoSpawn: false, recap: { on: true, delaySeconds: 60 } }), change: () => true } };
    const t = open(data(), dashboardPlace({ tab: "settings" }), settings, 14);
    for (let i = 0; i < 6; i++) {
      t.keys(DOWN);
      const row = ["autospawn", "autoclose", "review", "rounds", "recap", "transcript"][i];
      assert.match(t.screen().join("\n"), new RegExp(`› ${row}`), `${row} is in view`);
    }
    const long = { ...goal, objective: Array.from({ length: 90 }, (_, i) => `word${i}`).join(" "), criteria: ["one", "two", "three", "four", "five"], accepted: [] };
    const g = open(data({ goal: long }), dashboardPlace({ tab: "goal" }), {}, 14);
    assert.match(g.screen().join("\n"), /◎ word0 /, "opens on the objective");
    g.keys(DOWN, DOWN, DOWN, DOWN);
    assert.match(g.screen().join("\n"), /› • 5\. five/, "the selected check in view");
    assert.doesNotMatch(g.screen().join("\n"), /◎ word0 /);
    g.keys("\x1b[H");
    assert.match(g.screen().join("\n"), /◎ word0 /, "Home: back to the start of the objective");
    g.keys("\x1b[F", "\x1b[5~");
    assert.match(g.screen().join("\n"), /◎ word0 |status/, "PgUp scrolls up");
    g.keys(UP);
    assert.match(g.screen().join("\n"), /› • 4\. four/, "moving the selection brings it back in view");
  });

  it("#4: a child action never lands on the row that took a vanished child's place; it says the child is gone", () => {
    const view = data();
    const t = open(view, dashboardPlace({ selected: "web" }));
    t.screen();
    view.children = view.children.filter((child: any) => child.name !== "web");
    for (const key of ["r", "m", "a", "x", "c", "n", "f", "p"]) t.dash.handleInput(key);
    assert.deepEqual(t.picks, [], "nothing acts on db");
    assert.match(t.screen().join("\n"), /web is gone/);
    assert.equal(selectedRow(t.screen()), "db", "the neighbour is selected, visibly");
    t.keys("r");
    assert.deepEqual(t.picks, [{ action: "reviewNow", name: "db" }], "once shown, it is the selection");
    // Alt+N: the number as it was drawn. api (1) closes and the rest renumber before the next frame.
    const alt = (key: string) => {
      const keyed = data();
      keyed.children = keyed.children.map((child: any, i: number) => ({ ...child, key: i + 1 }));
      const k = open(keyed, dashboardPlace({ selected: "db" }));
      k.screen();
      keyed.children = keyed.children.slice(1).map((child: any, i: number) => ({ ...child, key: i + 1 }));
      k.dash.handleInput(key);
      return { picks: k.picks, screen: k.screen().join("\n") };
    };
    const gone = alt("\x1b1");
    assert.deepEqual(gone.picks, [], "Alt+1 drew api, which is gone: not web, which holds 1 now");
    assert.match(gone.screen, /api is gone/);
    assert.deepEqual(alt("\x1b2").picks, [{ action: "focus", name: "web" }], "Alt+2 drew web, now numbered 1");
  });

  it("#5: the reason a worktree stays is in view when the list fills the tab", () => {
    const many = Array.from({ length: 40 }, (_, i) => worktree(`pi-intent/w-${i}`, { merged: false }));
    const t = open(data(), dashboardPlace({ tab: "worktrees" }), { worktrees: () => many });
    t.keys(DOWN, DOWN, "\r");
    assert.match(t.screen(200).join("\n"), /pi-intent\/w-2 stays: not merged into main/);
    t.keys(...Array(30).fill(DOWN), "\r");
    const screen = t.screen(200).join("\n");
    assert.match(screen, /pi-intent\/w-32 stays: not merged into main/);
    assert.match(screen, /› • keep +\S+ · pi-intent\/w-32 /, "the selection too");
  });
});
