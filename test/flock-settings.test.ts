// FS-1: argument-free toggles, short aliases, `/fl`, the settings panel, and the lead's settings across /reload.
import { createMockExtensionApi, loadChildExtension } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { flockCompletions, runFlock } from "../pi-extension/subagents/flock-command.ts";
import { FlockSettings, stepReviewMode, stepRounds } from "../pi-extension/subagents/flock-settings.ts";
import { reviewGate } from "../pi-extension/subagents/review.ts";
import { statusConfig } from "../pi-extension/subagents/state.ts";
import { setTranscriptMode, transcriptMode } from "../pi-extension/subagents/transcript.ts";
import { emojiOn, setEmoji } from "../pi-extension/subagents/flair.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
/** DX-7: the Settings tab's seven rows in a dashboard screen, the frame and padding cut: `› delegate     ● on`. */
const settingRows = (screen: string[]) => {
  const start = screen.findIndex((line) => /^├─ (⚙|🔧) Settings/.test(line));
  return screen.slice(start + 1, start + 9).map((line) => line.slice(2).replace(/\s+│$/, ""));
};
const [ESC, UP, DOWN, RIGHT, LEFT] = ["\x1b", "\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D"];

/**
 * A fake lead host whose setters change its state and record each call (one call = one notice). `keys`: the keys typed
 * into each overlay opening (Esc follows, up to three times, until it closes); `answers` feeds confirm. `screens` holds
 * each opening's last render.
 */
function lead(state: any = {}, keys: string[][] = [], answers: unknown[] = []) {
  const calls: string[] = [];
  const screens: string[][] = [];
  const s = { children: [], flockOn: true, autoSpawn: false, autoClose: false, reviewMode: "ask", reviewRounds: 1, recap: { on: true, delaySeconds: 120 }, ...state };
  const ctx: any = { ui: {
    notify: (text: string) => calls.push(`notify:${text}`),
    confirm: async (title: string) => { calls.push(`confirm:${title}`); return answers.shift(); },
    custom: (factory: Function, options: any) => new Promise((done) => {
      calls.push(options?.overlay ? "overlay" : "overlay (not an overlay)");
      let closed = false;
      const view = factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, (pick: unknown) => { closed = true; done(pick); });
      for (const key of keys.shift() ?? []) if (!closed) view.handleInput(key);
      screens.push(view.render(140).map(strip));
      for (let i = 0; i < 3 && !closed; i++) view.handleInput(ESC);
    }),
  } };
  const host: any = {
    state: () => s,
    reviewDialogs: async () => {},
    dashboard: () => ({ name: "🦆 ● flock", title: "no children", flockOn: s.flockOn, autoSpawn: s.autoSpawn, autoClose: s.autoClose, reviewMode: s.reviewMode, reviewRounds: s.reviewRounds, children: [] }),
    setFlock: (_: any, on: boolean) => { s.flockOn = on; if (!on) s.autoSpawn = false; calls.push(`delegate ${on}`); },
    setAutoSpawn: (_: any, on: boolean) => { s.autoSpawn = on; calls.push(`autospawn ${on}`); },
    setAutoClose: (_: any, on: boolean) => { s.autoClose = on; calls.push(`autoclose ${on}`); },
    setReview: (_: any, mode: string) => { s.reviewMode = mode; calls.push(`review ${mode}`); },
    setReviewRounds: (_: any, rounds: number) => { s.reviewRounds = rounds; calls.push(`rounds ${rounds}`); },
    reviewChild: async (_: any, name: string) => { calls.push(`review now ${name}`); },
    recap: async (_: any, args: string) => { s.recap.on = args === "on"; calls.push(`recap ${args}`); },
    setTranscript: (_: any, mode: string) => { s.transcript = mode; calls.push(`transcript ${mode}`); },
  };
  return { calls, screens, s, run: (args: string) => runFlock(args, ctx, host) };
}

describe("commands: argument-free toggles and aliases", () => {
  it("/flock autospawn, autoclose and review with no argument toggle or cycle; on/off and modes still set", async () => {
    const h = lead();
    for (const args of ["autospawn", "autospawn", "autoclose", "autospawn on", "autoclose off", "review", "review", "review", "review", "review always", "review rounds 2", "review api"]) await h.run(args);
    assert.deepEqual(h.calls, ["autospawn true", "autospawn false", "autoclose true", "autospawn true", "autoclose false", "review auto", "review always", "review off", "review ask", "review always", "rounds 2", "review now api"]);
  });

  it("rv-14 P1: /flock off and /fl off ask first like o (autospawn on or children open); off when already off does nothing", async () => {
    for (const state of [{ autoSpawn: true }, { children: [{ name: "api", label: "api" }] }]) {
      const cancel = lead(state, [], [false]);
      await cancel.run("off");
      assert.deepEqual(cancel.calls, ["confirm:Turn flock mode off?"], "cancel keeps delegate on");
      assert.equal(cancel.s.flockOn, true);
      const yes = lead(state, [], [true]);
      await yes.run("off");
      assert.deepEqual(yes.calls, ["confirm:Turn flock mode off?", "delegate false"]);
    }
    const quiet = lead();
    await quiet.run("off");
    assert.deepEqual(quiet.calls, ["delegate false"], "nothing to keep running: no question");
    const already = lead({ flockOn: false });
    await already.run("off");
    assert.deepEqual(already.calls, ["notify:Flock mode is already off."], "no prompt, no change");
  });

  it("as, ac, rv [mode] and rr <n|unlimited> are the same actions", async () => {
    const h = lead();
    for (const args of ["as", "as off", "ac", "ac on", "rv", "rv off", "rr 3", "rr unlimited", "rv api"]) await h.run(args);
    assert.deepEqual(h.calls, ["autospawn true", "autospawn false", "autoclose true", "autoclose true", "review auto", "review off", "rounds 3", "rounds Infinity", "review now api"]);
    await h.run("rr");
    assert.match(h.calls.at(-1)!, /^notify:Review rounds: unlimited\. \/flock review rounds <n\|unlimited>/);
  });

  it("Tab lists the settings and their aliases with the current value and the Ctrl+Alt shortcut", () => {
    const state: any = { children: [{ name: "api", label: "◆5 api" }], flockOn: true, autoSpawn: false, autoClose: true, reviewMode: "ask", reviewRounds: 2 };
    const complete = (prefix: string) => flockCompletions(prefix, state, () => [])?.map((item) => `${item.value}|${item.description}`) ?? null;
    const top = Object.fromEntries(flockCompletions("", state, () => [])!.map((item) => [item.value, item.description]));
    assert.match(top["autospawn "], /^currently ○ off · .*Ctrl\+Alt\+S$/);
    assert.match(top["autoclose "], /^currently ● on · .*Ctrl\+Alt\+C$/);
    assert.match(top["review "], /^currently ask · cycle off → ask → auto → always.*Ctrl\+Alt\+R$/);
    assert.match(top.on, /currently ● on · Ctrl\+Alt\+D toggles/);
    assert.match(top.settings, /^Dashboard Settings tab: .*Ctrl\+Alt\+D\/S\/C\/R/);
    assert.deepEqual(complete("a")!.map((item) => item.split("|")[0]), ["autospawn ", "autoclose ", "as", "ac"]);
    assert.deepEqual(complete("as"), ["as|autospawn — currently ○ off · Ctrl+Alt+S"]);
    assert.deepEqual(complete("ac"), ["ac|autoclose — currently ● on · Ctrl+Alt+C"]);
    assert.match(complete("rv")![0], /^rv \|review — currently ask · cycle, or off\|ask\|auto\|always · Ctrl\+Alt\+R$/);
    assert.match(complete("rr")![0], /^rr \|rounds — currently 2 · <n\|unlimited>/);
    assert.deepEqual(complete("as ")!.map((item) => item.split("|")[0]), ["as on", "as off"]);
    assert.deepEqual(complete("rv a")!.map((item) => item.split("|")[0]), ["rv ask", "rv auto", "rv always", "rv api"]);
    assert.deepEqual(complete("rr ")!.map((item) => item.split("|")[0]), ["rr 1", "rr 2", "rr 3", "rr unlimited"]);
    assert.deepEqual(complete("rr u")!.map((item) => item.split("|")[0]), ["rr unlimited"]);
    assert.deepEqual(complete("rv rounds u")!.map((item) => item.split("|")[0]), ["rv rounds unlimited"]);
    // Child panes have no settings and no aliases.
    assert.equal(flockCompletions("as", { ...state, inChild: { persistent: true, toolsShown: false } }, () => []), null);
  });
});

describe("DX-4: /fl transcript [compact|full]", () => {
  it("toggles without an argument, sets compact or full, and Tab offers both with the current one marked", async () => {
    const h = lead();
    for (const args of ["transcript", "transcript", "transcript full", "transcript compact"]) await h.run(args);
    assert.deepEqual(h.calls, ["transcript full", "transcript compact", "transcript full", "transcript compact"]);
    const state: any = { children: [], flockOn: true, autoSpawn: false, transcript: "full" };
    const top = Object.fromEntries(flockCompletions("", state, () => [])!.map((item) => [item.value, item.description]));
    assert.match(top["transcript "], /^currently full · toggle, or compact\|full/);
    assert.match(top.settings, /recap, transcript/);
    const sub = flockCompletions("transcript ", state, () => [])!;
    assert.deepEqual(sub.map((item) => item.value), ["transcript compact", "transcript full"]);
    assert.match(sub[1].description!, / · current$/);
    assert.doesNotMatch(sub[0].description!, /current/);
    assert.deepEqual(flockCompletions("transcript c", { ...state, transcript: "compact" }, () => [])!.map((item) => item.description!.endsWith(" · current")), [true]);
  });

  it("the settings panel's transcript row flips it with Space and ←→", async () => {
    const h = lead({}, [[UP, ...Array(6).fill(DOWN), " ", RIGHT, LEFT]]);
    await h.run("settings");
    assert.deepEqual(h.calls, ["overlay", "transcript full", "transcript compact", "transcript full"]);
    assert.equal(settingRows(h.screens[0])[6], " › transcript   compact  [full]", h.screens[0].join("\n"));
  });
});

describe("/fl", () => {
  it("is /flock in the lead: same handler path and completions", async () => {
    const { api, registeredCommands, fire } = createMockExtensionApi();
    let active = ["read"];
    const notes: string[] = [];
    api.getActiveTools = () => active;
    api.setActiveTools = (names: string[]) => { active = names; };
    (subagentsModule as any).default(api);
    const flock = registeredCommands.find((c) => c.name === "flock");
    const fl = registeredCommands.find((c) => c.name === "fl");
    assert.ok(fl, "/fl registered");
    const answers: boolean[] = [];
    const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text), confirm: async (title: string) => { notes.push(`confirm:${title}`); return answers.shift(); }, setWidget() {}, setStatus() {} }, sessionManager: { getBranch: () => [], getEntries: () => [] } };
    await fl.handler("on", ctx);
    assert.ok(active.includes("subagent"));
    await fl.handler("off", ctx);
    assert.equal(active.includes("subagent"), false);
    assert.deepEqual(notes.splice(0), ["Flock mode on", "Flock mode off"]);
    // rv-14 P1: with autospawn on, /fl off and /flock off ask first; cancel keeps delegate on.
    await fl.handler("on", ctx);
    await fl.handler("as", ctx);
    answers.push(false);
    await fl.handler("off", ctx);
    assert.ok(active.includes("subagent"), "cancelled: delegate stays on");
    answers.push(true);
    await flock.handler("off", ctx);
    assert.equal(active.includes("subagent"), false);
    await flock.handler("off", ctx);
    assert.deepEqual(notes.filter((note) => /confirm|Flock mode/.test(note)), ["Flock mode on", "confirm:Turn flock mode off?", "confirm:Turn flock mode off?", "Flock mode off", "Flock mode is already off."]);
    fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    for (const prefix of ["", "as", "rr ", "review "]) assert.deepEqual(fl.getArgumentCompletions(prefix), flock.getArgumentCompletions(prefix), prefix);
    assert.match(fl.getArgumentCompletions("as")[0].description, /^autospawn — currently ○ off/);
  });

  it("is /flock in a child pane: the child menu and its actions", async () => {
    const { commands } = await loadChildExtension();
    const flock = commands.get("flock");
    const fl = commands.get("fl");
    assert.ok(fl, "/fl registered in the child");
    const picks: string[] = [];
    const ctx: any = { ui: { select: async (title: string, options: string[]) => { picks.push(`${title} [${options.join(" | ")}]`); return undefined; }, notify() {} } };
    await flock.handler("", ctx);
    await fl.handler("", ctx);
    await fl.handler("as", ctx);
    assert.equal(picks.length, 3);
    assert.equal(picks[1], picks[0], "/fl opens the same child menu");
    assert.equal(picks[2], picks[0], "aliases are lead-only: the child menu opens");
    assert.deepEqual(fl.getArgumentCompletions(""), flock.getArgumentCompletions(""));
    assert.deepEqual(fl.getArgumentCompletions("re"), flock.getArgumentCompletions("re"));
  });
});

describe("the Settings tab (FS-1 panel, DX-7)", () => {
  it("renders every setting under the tab bar, with the keys and the Ctrl+Alt shortcuts on its bottom edge", async () => {
    const h = lead({ autoClose: true }, [[]]);
    await h.run("settings");
    assert.deepEqual(h.calls, ["overlay"]);
    const screen = h.screens[0];
    assert.match(screen[0], /^╭ 🦆 ● flock · Children Feed Worktrees Goal \[Settings\] Legend · no children ─+ ○ autospawn \| ● autoclose \| review ask ×1 · , settings ╮$/);
    assert.deepEqual(settingRows(screen), [
      " › delegate     ● on",
      "   autospawn    ○ off",
      "   autoclose    ● on",
      "   review       off  [ask]  auto  always",
      "   rounds       ‹ 1 ›",
      "   recap        ● on · 120 s",
      "   transcript   [compact]  full",
      "   emoji        ● on",
    ]);
    assert.match(screen.at(-1)!, /^╰ ↑↓ choose · Space\/←→ change · Esc back ─+ Ctrl\+Alt\+D\/S\/C\/R ╯$/);
  });

  it("↑↓ choose, Space and ←→ change in place (review both ways, rounds through unlimited), Esc goes back to Children", async () => {
    const keys = [DOWN, " ", DOWN, " ", DOWN, RIGHT, RIGHT, LEFT, LEFT, LEFT, DOWN, ...Array(9).fill(RIGHT), RIGHT, LEFT, DOWN, " ", UP, UP, UP, UP, UP, UP, UP];
    const h = lead({}, [keys]);
    await h.run("settings");
    assert.deepEqual(h.calls, [
      "overlay", "autospawn true", "autoclose true", "review auto", "review always", "review auto", "review ask", "review off",
      "rounds 2", "rounds 3", "rounds 4", "rounds 5", "rounds 6", "rounds 7", "rounds 8", "rounds 9", "rounds Infinity", "rounds 1", "rounds Infinity",
      "recap off",
    ], "one overlay: every change applied in place, one call (and notice) each");
    const rows = settingRows(h.screens[0]);
    assert.match(rows[0], /^ › delegate/, "↑ stops at the first row");
    assert.match(rows[3], /review {7}\[off\] {2}ask {2}auto {2}always/);
    assert.match(rows[4], /rounds {7}‹ unlimited ›/);
    assert.match(rows[5], /recap {8}○ off · 120 s/);
  });

  it("delegate off still asks first: the dashboard closes for the dialog and reopens on the Settings tab, same row (DX-9)", async () => {
    const h = lead({ children: [{ name: "api", label: "api" }] }, [[DOWN, DOWN, UP, UP, " "], [], [" "]], [false, true]);
    await h.run("settings");
    assert.deepEqual(h.calls, ["overlay", "confirm:Turn flock mode off?", "overlay"]);
    await h.run("settings");
    assert.deepEqual(h.calls.slice(3), ["overlay", "confirm:Turn flock mode off?", "delegate false", "overlay"]);
    assert.equal(settingRows(h.screens.at(-1)!)[0], " › delegate     ○ off");
    // On again, and off with nothing to keep running: no question.
    const quiet = lead({ flockOn: false }, [[" ", " "]]);
    await quiet.run("settings");
    assert.deepEqual(quiet.calls, ["overlay", "delegate true", "delegate false"]);
  });

  it("opens from the dashboard with , in place, and Esc goes back to Children", async () => {
    const h = lead({}, [[",", " ", ESC]]);
    await h.run("");
    assert.deepEqual(h.calls, ["overlay", "delegate false"], "one overlay: the tab switch and the change in place");
    assert.match(h.screens[0][0], /\[Children\][^]*review ask ×1 · , settings ╮$/, "back on Children; the switches line hints , settings");
  });

  it("dashboard u, d, v and o flip in place without closing the dashboard", async () => {
    const h = lead({}, [["u", "d", "v", "v", "o"], []], [true]);
    await h.run("");
    // Delegate off with autospawn on asks first: only then the dashboard closes for the dialog, and reopens after it.
    assert.deepEqual(h.calls, ["overlay", "autospawn true", "autoclose true", "review auto", "review always", "confirm:Turn flock mode off?", "delegate false", "overlay"]);
    assert.match(h.screens[0][0], /● autospawn \| ● autoclose \| review always ×1/, "redrawn in place with the new values");
  });

  it("steps rounds 1…9 → unlimited → 1 and the review mode either way", () => {
    assert.deepEqual([stepRounds(1, -1), stepRounds(9, 1), stepRounds(Infinity, 1), stepRounds(12, 1), stepRounds(12, -1)], [Infinity, Infinity, 1, Infinity, 9]);
    assert.deepEqual([stepReviewMode("off", -1), stepReviewMode("always", 1), stepReviewMode("ask", -1)], ["always", "off", "off"]);
    assert.equal(typeof FlockSettings, "function");
  });
});

describe("persistence across /reload", () => {
  /**
   * The lead extension started on `branch` of session `s-1` (or on a real Pi session manager, whose entries it writes);
   * `panel()` renders /flock settings.
   */
  function boot(branch: any[] | SessionManager, reason = "reload") {
    const pi = createMockExtensionApi();
    let active: string[] = [];
    const entries: any[] = [];
    const manager = Array.isArray(branch) ? undefined : branch;
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (names: string[]) => { active = names; };
    pi.api.appendEntry = (customType: string, data: any) => {
      entries.push({ type: "custom", customType, data });
      manager?.appendCustomEntry(customType, data);
    };
    (subagentsModule as any).default(pi.api);
    const screens: string[][] = [];
    const ctx: any = { hasUI: true, ui: {
      notify() {}, setWidget() {}, setStatus() {},
      custom: (factory: Function) => new Promise((done) => {
        const view = factory({ requestRender() {}, terminal: { rows: 40 } }, {}, {}, done);
        screens.push(view.render(140).map(strip));
        for (let i = 0; i < 3; i++) view.handleInput(ESC);
      }),
    }, sessionManager: manager ?? { getBranch: () => branch, getEntries: () => branch, getSessionId: () => "s-1" } };
    pi.fire("session_start", { type: "session_start", reason }, ctx);
    const flock = (args: string) => pi.registeredCommands.find((c) => c.name === "flock").handler(args, ctx);
    const panel = async () => {
      await flock("settings");
      return settingRows(screens.at(-1)!).map((line) => line.replace(/^ [› ] /, "").replace(/\s+/g, " "));
    };
    return { entries, flock, panel, active: () => active };
  }

  it("saves all eight settings in one versioned entry and restores them on /reload", async () => {
    const first = boot([], "startup");
    await first.flock("as");
    await first.flock("ac");
    await first.flock("rv always");
    await first.flock("rr unlimited");
    await first.flock("transcript full");
    await first.flock("emoji");
    try {
      assert.deepEqual(first.entries.at(-1), { type: "custom", customType: "flock-settings", data: { v: 1, session: "s-1", delegate: true, autospawn: true, autoclose: true, review: "always", rounds: "unlimited", recap: true, transcript: "full", emoji: "on" } });
      assert.equal(first.entries.length, 6, "one entry per change");
      setTranscriptMode("compact");
      setEmoji(false);
      const reloaded = boot(first.entries);
      assert.equal(transcriptMode(), "full", "restored on /reload");
      assert.equal(emojiOn(), true, "QO-1: emoji restored on /reload");
      // QO-3: with emoji on the switches' dots are still ●/○.
      assert.deepEqual(await reloaded.panel(), ["delegate ● on", "autospawn ● on", "autoclose ● on", "review off ask auto [always]", "rounds ‹ unlimited ›", "recap ● on · 60 s", "transcript compact [full]", "emoji ● on 🦆 quack ops"]);
      assert.deepEqual([reviewGate.mode, reviewGate.maxRounds], ["always", Infinity]);
      // An entry written before DX-4 (or QO-1) has no transcript (or emoji): the older entry's value stays.
      const off = boot([...first.entries, { type: "custom", customType: "flock-settings", data: { v: 1, delegate: false, autospawn: false, autoclose: false, review: "auto", rounds: 2, recap: false } }], "resume");
      assert.deepEqual(await off.panel(), ["delegate ○ off", "autospawn ○ off", "autoclose ○ off", "review [off] ask auto always", "rounds ‹ 2 ›", "recap ○ off · 60 s", "transcript compact [full]", "emoji ● on 🦆 quack ops"]);
      assert.equal(off.active().includes("subagent"), false);
      assert.equal(reviewGate.mode, "off", "the gate is off while delegate is off");
      await off.flock("emoji off");
      assert.equal(off.entries.at(-1).data.emoji, "off");
      assert.equal(emojiOn(), false);
    } finally {
      setEmoji(false);
    }
  });

  it("a new session starts from config.json flock.defaults; autospawn stays off unless its default is on", async () => {
    const saved = { ...statusConfig.flockDefaults };
    const rounds = statusConfig.reviewMaxRounds;
    try {
      assert.deepEqual(await boot([], "new").panel(), ["delegate ● on", "autospawn ○ off", "autoclose ○ off", "review off [ask] auto always", "rounds ‹ 1 ›", "recap ● on · 60 s", "transcript [compact] full", "emoji ○ off"]);
      Object.assign(statusConfig.flockDefaults, { autoclose: true, review: "auto", transcript: "full" });
      statusConfig.reviewMaxRounds = 3;
      assert.deepEqual(await boot([], "new").panel(), ["delegate ● on", "autospawn ○ off", "autoclose ● on", "review off ask [auto] always", "rounds ‹ 3 ›", "recap ● on · 60 s", "transcript compact [full]", "emoji ○ off"]);
      statusConfig.flockDefaults.autospawn = true;
      assert.match((await boot([], "new").panel())[1], /autospawn ● on/, "flock.defaults.autospawn: true");
      statusConfig.flockDefaults.delegate = false;
      assert.match((await boot([], "new").panel())[1], /autospawn ○ off/, "no autospawn without delegate");
      // A fork copies the branch (another session's entry), not autospawn; a resume of the same session keeps it.
      statusConfig.flockDefaults.autospawn = false;
      statusConfig.flockDefaults.delegate = true;
      const on = [{ type: "custom", customType: "flock-settings", data: { v: 1, session: "s-1", delegate: true, autospawn: true, autoclose: true, review: "ask", rounds: 1, recap: true } }];
      assert.match((await boot([{ ...on[0], data: { ...on[0].data, session: "parent" } }], "fork").panel())[1], /autospawn ○ off/);
      assert.match((await boot(on, "resume").panel())[1], /autospawn ● on/);
    } finally {
      Object.assign(statusConfig.flockDefaults, saved);
      statusConfig.reviewMaxRounds = rounds;
    }
  });

  it("rv-14 P1: autospawn comes back only in the session that saved it, never in a fork, even after the fork's /reload", async () => {
    const manager = SessionManager.inMemory(mkdtempSync(join(tmpdir(), "fs1-fork-")));
    const lead = boot(manager, "startup");
    await lead.flock("as");
    assert.equal(manager.getBranch().filter((entry: any) => entry.customType === "flock-settings").at(-1)?.data.autospawn, true);
    assert.match((await boot(manager, "reload").panel())[1], /autospawn ● on/, "same session /reload keeps it on");
    // /fork: Pi copies the branch into a new session (new id).
    const parent = manager.getSessionId();
    manager.createBranchedSession(manager.getLeafId()!);
    assert.notEqual(manager.getSessionId(), parent);
    assert.match((await boot(manager, "fork").panel())[1], /autospawn ○ off/, "the fork starts with it off");
    assert.match((await boot(manager, "reload").panel())[1], /autospawn ○ off/, "and a /reload of the fork keeps it off");
    // CLI --fork: the copied entry, reason startup.
    const copied = [{ type: "custom", customType: "flock-settings", data: { v: 1, session: "parent-id", delegate: true, autospawn: true, autoclose: true, review: "ask", rounds: 1, recap: true } }];
    const cliFork = await boot(copied, "startup").panel();
    assert.match(cliFork[1], /autospawn ○ off/);
    assert.match(cliFork[2], /autoclose ● on/, "the other settings still carry over");
    assert.match((await boot([{ ...copied[0], data: { ...copied[0].data, session: undefined } }], "reload").panel())[1], /autospawn ○ off/, "an entry without its session never restores autospawn");
  });

  it("loads the entries written before FS-1; a newer flock-settings entry wins", async () => {
    const old = [
      { type: "custom", customType: "subagents-orchestrate", data: { on: true } },
      { type: "custom", customType: "flock-review", data: { mode: "auto", v: 2, rounds: 2 } },
    ];
    assert.deepEqual(await boot(old).panel(), ["delegate ● on", "autospawn ○ off", "autoclose ○ off", "review off ask [auto] always", "rounds ‹ 2 ›", "recap ● on · 60 s", "transcript [compact] full", "emoji ○ off"]);
    assert.equal(boot([{ type: "custom", customType: "subagents-orchestrate", data: { on: false } }]).active().includes("subagent"), false);
    const { savedSettings } = subagentsModule as any;
    assert.equal(savedSettings([{ type: "custom", customType: "flock-review", data: { mode: "auto" } }], "s-1").review, "always", "RG-1's auto is always");
    const settings = { type: "custom", customType: "flock-settings", data: { v: 1, session: "s-1", delegate: false, autospawn: true, autoclose: true, review: "off", rounds: "unlimited", recap: false } };
    assert.deepEqual(savedSettings([...old, settings], "s-1"), { delegate: false, autospawn: true, autoclose: true, review: "off", rounds: Infinity, recap: false, transcript: undefined, emoji: undefined });
    assert.equal(savedSettings([{ ...settings, data: { ...settings.data, emoji: "loud" } }], "s-1").emoji, undefined, "an unknown emoji mode is ignored");
    assert.equal(savedSettings([{ ...settings, data: { ...settings.data, transcript: "wide" } }], "s-1").transcript, undefined, "an unknown transcript mode is ignored");
    assert.equal(savedSettings([...old, settings], "s-2").autospawn, undefined, "another session's autospawn is not restored");
    assert.deepEqual(savedSettings([{ type: "custom", customType: "flock-settings", data: { v: 9, delegate: false } }], "s-1"), {}, "an unknown version is ignored");
  });
});
