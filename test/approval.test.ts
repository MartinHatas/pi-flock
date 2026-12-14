// approval.ts and the lead attention mark (UX-1).
import { settle, createMockExtensionApi, tmuxIdle, fakeTmux } from "./helpers.ts";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { ExtensionEditorComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { approvePane, BATCH_WINDOW_MS } from "../pi-extension/subagents/approval.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import * as paletteModule from "../pi-extension/subagents/palette.ts";
import { setLeadAttention, TMUX_TIMEOUT } from "../pi-extension/subagents/tmux.ts";
import { updateWidget } from "../pi-extension/subagents/panel.ts";
import { live } from "../pi-extension/subagents/state.ts";

/** Past the batch window: the dialog for the approvals requested so far is open. */
const batchWindow = () => new Promise((resolve) => setTimeout(resolve, BATCH_WINDOW_MS + 20));
/** Every microtask queued so far has run (a settled dialog's `finally`): one turn of the event loop, no clock. */
const drained = () => new Promise<void>((resolve) => setImmediate(resolve));
/** The work order editor renders with Pi's theme. */
before(() => initTheme());
/** What the editor dialog shows, without colours. */
const editorText = (editor: ExtensionEditorComponent) => editor.render(80).join("\n").replace(/\x1b\[[0-9;]*m/g, "");

it("scrolls long launch previews and requires approval again after editing", async () => {
  const task = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join("\n");
  let previews = 0;
  const ctx = { hasUI: true, ui: {
    custom: (factory: Function) => new Promise((done) => {
      const component = factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, done);
      if (component instanceof ExtensionEditorComponent) {
        assert.match(editorText(component), /Edit work order[\s\S]*Line 60/);
        done("Edited work order");
        return component.dispose();
      }
      previews++;
      const first = component.render(64);
      // Same rounded frame as the flock panel, in amber because it waits for the user.
      const bare = first.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
      // Position and scroll keys only when the work order needs scrolling (first preview, not the edited one).
      assert.match(bare[0], previews === 1 ? /^╭ ◆ APPROVE · Launch child ─+ 1–\d+ of \d+ ╮$/ : /^╭ ◆ APPROVE · Launch child ─+╮$/);
      assert.match(bare.at(-1), /^╰ Enter approve · E edit · Esc cancel ─+╯$/);
      assert.equal(bare.at(-2).includes("↑↓ PgUp/Dn scroll"), previews === 1);
      assert.ok(bare.slice(1, -1).every((line: string) => line.startsWith("│") && line.endsWith("│")));
      assert.ok(first[0].includes(paletteModule.PALETTE.question.ansi));
      assert.ok(first.length <= 18);
      assert.ok(first.every((line: string) => visibleWidth(line) === 64));
      if (previews === 1) {
        assert.doesNotMatch(first.join("\n"), /Line 60/);
        component.handleInput("\x1b[6~");
        assert.doesNotMatch(component.render(64).join("\n"), /Line 1 /);
        component.handleInput("\x1b[F");
        assert.match(component.render(64).join("\n"), /Line 60/);
        component.handleInput("e");
      } else {
        assert.match(first.join("\n"), /Edited work order/);
        component.handleInput("\r");
      }
      component.dispose();
    }),
  } } as Parameters<typeof approvePane>[0];
  assert.equal(await approvePane(ctx, undefined, "Launch child", [], task), "Edited work order");
  assert.equal(previews, 2);
});

it("serializes pane approval and refuses cancelled or headless launches", async () => {
  let shown = 0;
  let cancel!: () => void;
  const ctx = { hasUI: true, ui: { custom(factory: Function) {
    shown++;
    return new Promise((done) => {
      const component = factory({}, {}, {}, done);
      cancel = () => { component.handleInput("\x1b"); component.dispose(); };
    });
  } } } as Parameters<typeof approvePane>[0];
  const controller = new AbortController();
  const first = approvePane(ctx, undefined, "first", [], "task");
  await batchWindow();
  // A later request waits for the open dialog instead of joining it.
  const second = approvePane(ctx, controller.signal, "second", [], "task");
  await batchWindow();
  assert.equal(shown, 1);
  controller.abort();
  cancel();
  assert.equal(await first, undefined);
  assert.equal(await second, undefined);
  assert.equal(await approvePane({ ...ctx, hasUI: false }, undefined, "headless", [], "task"), undefined);
  assert.equal(shown, 1);
});

// A1-12: `ctx.ui.editor` can't be aborted, so an aborted edit kept its launch and every later approval waiting.
it("closes the work order editor when its launch is aborted and opens the next approval", async () => {
  const shown: any[] = [];
  const ctx = { hasUI: true, ui: {
    custom: (factory: Function) => new Promise((done) => {
      const component = factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, (result: unknown) => {
        component.dispose();
        done(result);
      });
      shown.push(component);
      if (!(component instanceof ExtensionEditorComponent)) component.handleInput(shown.length === 1 ? "e" : "\r");
    }),
    // What main used: an editor that only the user can close.
    editor: () => new Promise(() => {}),
  } } as Parameters<typeof approvePane>[0];
  const controller = new AbortController();
  const edited = approvePane(ctx, controller.signal, "Launch api", [], "task");
  await batchWindow();
  const next = approvePane(ctx, undefined, "Launch web", [], "next task");
  await batchWindow();
  controller.abort();
  const timeout = new Promise((resolve) => setTimeout(resolve, 500, "still waiting"));
  assert.equal(await Promise.race([edited, timeout]), undefined);
  assert.equal(await Promise.race([next, timeout]), "next task");
  assert.equal(shown.length, 3);
  assert.ok(shown[1] instanceof ExtensionEditorComponent);
});

describe("batch approval (P1-8)", () => {
  /** A fake UI that records each dialog's frame and answers it with `keys`, one per dialog. */
  function fakeUi(keys: string[]) {
    const dialogs: string[][] = [];
    const ctx = { hasUI: true, ui: {
      custom: (factory: Function) => new Promise((done) => {
        const component = factory({ terminal: { rows: 60 }, requestRender() {} }, {}, {}, done);
        if (component instanceof ExtensionEditorComponent) {
          done(`${editorText(component).match(/Goal: task \d/)} (edited)`);
          return component.dispose();
        }
        dialogs.push(component.render(80).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")));
        component.handleInput(keys.shift() ?? "\x1b");
        component.dispose();
      }),
    } } as Parameters<typeof approvePane>[0];
    const launch = (n: number) => approvePane(ctx, undefined, `Launch c${n}`, [`Profile: scout`], `Goal: task ${n}`);
    return { ctx, dialogs, launch };
  }

  it("asks once for launches requested together; Enter approves all of them", async () => {
    const { dialogs, launch } = fakeUi(["\r"]);
    assert.deepEqual(await Promise.all([1, 2, 3].map(launch)), ["Goal: task 1", "Goal: task 2", "Goal: task 3"]);
    assert.equal(dialogs.length, 1);
    const [frame] = dialogs;
    assert.match(frame[0], /^╭ ◆ APPROVE · 3 launches ─+╮$/);
    assert.match(frame.at(-1)!, /^╰ Enter approve all · R one by one · Esc cancel all ─+╯$/);
    const body = frame.join("\n");
    for (const n of [1, 2, 3]) assert.match(body, new RegExp(`${n}\\. Launch c${n}[\\s\\S]*Profile: scout[\\s\\S]*Goal: task ${n}`));
  });

  // UX2-09: the one-line footer cut `Esc cancel all` at ordinary split widths.
  it("keeps all three decision keys in a narrow, scrollable batch and scrolls on a line of its own", async () => {
    const frames: string[][] = [];
    const ctx = { hasUI: true, ui: { custom: (factory: Function) => new Promise((done) => {
      const component = factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, done);
      for (const width of [50, 40]) frames.push(component.render(width).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")));
      component.handleInput("\x1b");
    }) } } as Parameters<typeof approvePane>[0];
    const long = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join("\n");
    await Promise.all([1, 2, 3].map((n) => approvePane(ctx, undefined, `Launch c${n}`, [], long)));
    const [at50, at40] = frames;
    assert.match(at50[0], /^╭ ◆ APPROVE · 3 launches ─* 1–\d+ of \d+ ╮$/);
    assert.match(at50.at(-1)!, /^╰ Enter approve all · R each · Esc cancel all ─*╯$/);
    assert.match(at50.at(-2)!, /^│ ↑↓ PgUp\/Dn scroll +│$/);
    assert.match(at40.at(-1)!, /^╰ Enter all · R each · Esc cancel all ─*╯$/);
    assert.ok(at50.every((line) => visibleWidth(line) === 50) && at40.every((line) => visibleWidth(line) === 40));
  });

  it("Esc cancels the whole batch", async () => {
    const { dialogs, launch } = fakeUi(["\x1b"]);
    assert.deepEqual(await Promise.all([1, 2, 3].map(launch)), [undefined, undefined, undefined]);
    assert.equal(dialogs.length, 1);
  });

  it("R reviews each launch in its own dialog, where it can be edited or skipped", async () => {
    // Batch: one by one; c1: edit, then approve; c2: skip; c3: approve.
    const { dialogs, launch } = fakeUi(["r", "e", "\r", "\x1b", "\r"]);
    assert.deepEqual(await Promise.all([1, 2, 3].map(launch)), ["Goal: task 1 (edited)", undefined, "Goal: task 3"]);
    assert.deepEqual(dialogs.map((frame) => frame[0].match(/APPROVE · (.+?) ─/)?.[1]), ["3 launches", "Launch c1", "Launch c1", "Launch c2", "Launch c3"]);
  });

  it("drops an aborted launch from the batch and closes the dialog when all are aborted", async () => {
    let opened = 0;
    const ctx = { hasUI: true, ui: { custom: (factory: Function) => new Promise((done) => {
      opened++;
      factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, done);
    }) } } as Parameters<typeof approvePane>[0];
    const controllers = [new AbortController(), new AbortController()];
    const launches = controllers.map((c, i) => approvePane(ctx, c.signal, `Launch c${i}`, [], "task"));
    await batchWindow();
    assert.equal(opened, 1);
    controllers[0].abort();
    await settle();
    controllers[1].abort();
    assert.deepEqual(await Promise.all(launches), [undefined, undefined]);
  });
});

describe("lead needs you (UX-1)", () => {
  /**
   * Fake tmux on PATH for lead pane %98; `attention()` and `messages()` read the logged calls once in-flight ones land.
   * `failUnsets`: the first n attention unsets exit 1 without logging.
   */
  function withFakeLeadTmux(run: (tmux: { attention: () => Promise<string[]>; messages: () => Promise<string[]>; calls: () => string[] }) => Promise<void>, failUnsets = 0) {
    return async () => {
      // A loaded machine starts the fake tmux's shell slowly: no call of these tests may be given up on, and nothing is
      // waited for by the clock (every wait below is for an event: a dialog opened or closed, the calls landed).
      const timeouts = { ...TMUX_TIMEOUT };
      Object.assign(TMUX_TIMEOUT, { callMs: 600_000, writeMs: 600_000 });
      const tmux = fakeTmux({ pane: "%98", tmux: "/tmp/fake,1,0", script: (LOG_ARGS) => [
        `case "$*" in *"-u -t %98 @pi-lead-attention") n=$(cat "$0.fails" 2>/dev/null || echo 0)`,
        `  if [ "$n" -lt ${failUnsets} ]; then echo $((n + 1)) > "$0.fails"; exit 1; fi;; esac`,
        LOG_ARGS,
      ].join("\n") });
      try {
        await run({
          calls: tmux.calls,
          // Attention writes are async (A2-19): what a settled dialog started (its `finally`, microtasks) first, then
          // every call in flight, and those their callbacks start, landed.
          attention: async () => { await drained(); await tmuxIdle(600_000); return tmux.calls().filter((line) => line.includes("@pi-lead-attention")); },
          // display-message runs async: wait for in-flight calls to land. `-p` focus queries are not messages.
          messages: async () => { await drained(); await tmuxIdle(600_000); return tmux.calls().filter((line) => line.startsWith("display-message -t")); },
        });
      } finally {
        Object.assign(TMUX_TIMEOUT, timeouts);
        tmux.restore();
      }
    };
  }
  const SET = "set-option -p -t %98 @pi-lead-attention 1";
  const UNSET = "set-option -p -u -t %98 @pi-lead-attention";

  it("marks the border while an approval waits, clears it on approve, cancel and abort, and rings once per prompt", withFakeLeadTmux(async ({ attention, messages }) => {
    const opened: any[] = [];
    // the dialogs opened so far, waited for as they open (the batch window is the product's timer, not a margin).
    const waiting: Array<{ n: number; resolve: () => void }> = [];
    const opens = (n: number) => new Promise<void>((resolve) => (opened.length >= n ? resolve() : waiting.push({ n, resolve })));
    const ctx = { hasUI: true, ui: { custom: (factory: Function) => new Promise((done) => {
      opened.push(factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, done));
      for (const wait of waiting.filter((item) => opened.length >= item.n)) wait.resolve();
    }) } } as Parameters<typeof approvePane>[0];

    const approved = approvePane(ctx, undefined, "Launch api", [], "task");
    await opens(1);
    assert.deepEqual(await attention(), [SET]);
    // Redraws and scrolling never ring again.
    for (let i = 0; i < 5; i++) opened[0].render(80);
    opened[0].handleInput("\x1b[B");
    opened[0].handleInput("\r");
    assert.equal(await approved, "task");
    assert.deepEqual(await attention(), [SET, UNSET]);
    assert.deepEqual(await messages(), ["display-message -t %98 🦆 lead needs you: Launch api"]);

    const cancelled = approvePane(ctx, undefined, "Reopen api", [], "task");
    await opens(2);
    assert.deepEqual(await attention(), [SET, UNSET, SET]);
    opened[1].handleInput("\x1b");
    assert.equal(await cancelled, undefined);
    assert.deepEqual(await attention(), [SET, UNSET, SET, UNSET]);

    const controller = new AbortController();
    const aborted = approvePane(ctx, controller.signal, "Launch web", [], "task");
    await opens(3);
    controller.abort();
    assert.equal(await aborted, undefined);
    assert.deepEqual(await attention(), [SET, UNSET, SET, UNSET, SET, UNSET]);
    assert.deepEqual((await messages()).map((line) => line.split(": ")[1]), ["Launch api", "Reopen api", "Launch web"]);

    // Autospawn and headless launches never wait on the user.
    assert.equal(await approvePane(ctx, undefined, "auto", [], "task", true), "task");
    assert.equal(await approvePane({ ...ctx, hasUI: false }, undefined, "headless", [], "task"), undefined);
    assert.equal((await attention()).length, 6);
  }));

  it("publishes /flock autospawn on the lead pane as @pi-lead-autospawn for nested launches; flock off and a new session clear it (P1-7)", withFakeLeadTmux(async ({ calls }) => {
    const tmux = () => calls().filter((line) => line.includes("@pi-lead-autospawn"));
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (tools: string[]) => { active = tools; };
    pi.api.appendEntry = () => {};
    (subagentsModule as any).default(pi.api);
    // rv-14: /flock off with autospawn on asks first, like o; yes here.
    const ctx = { hasUI: true, ui: { notify() {}, confirm: async () => true, setWidget() {}, setStatus() {} }, sessionManager: { getBranch: () => [] } };
    const flock = pi.registeredCommands.find((c) => c.name === "flock");
    await flock.handler("autospawn on", ctx);
    await flock.handler("autospawn off", ctx);
    await flock.handler("autospawn on", ctx);
    await flock.handler("off", ctx);
    pi.fire("session_start", {}, ctx);
    // The last line is session_start publishing the session's switch: off (FS-1); a saved on is published as on.
    assert.deepEqual(tmux(), [
      "set-option -p -t %98 @pi-lead-autospawn 1",
      "set-option -p -u -t %98 @pi-lead-autospawn",
      "set-option -p -t %98 @pi-lead-autospawn 1",
      "set-option -p -u -t %98 @pi-lead-autospawn",
      "set-option -p -u -t %98 @pi-lead-autospawn",
    ]);
    pi.fire("session_start", { reason: "reload" }, { ...ctx, sessionManager: { getBranch: () => [{ type: "custom", customType: "flock-settings", data: { v: 1, session: "s-1", delegate: true, autospawn: true } }], getSessionId: () => "s-1" } });
    assert.equal(tmux().at(-1), "set-option -p -t %98 @pi-lead-autospawn 1", "a reload restores autospawn on the pane too");
  }));

  it("marks the border while the lead's ask_user_question dialog is open", withFakeLeadTmux(async ({ attention, messages }) => {
    const pi = createMockExtensionApi();
    (subagentsModule as any).default(pi.api);
    const fire = (event: string, payload: object) => pi.fire(event, { type: event, ...payload });
    fire("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: {} });
    assert.deepEqual(await attention(), []);
    fire("tool_execution_start", { toolCallId: "t2", toolName: "ask_user_question", args: { question: "Ship v1 or v2?\nmore" } });
    assert.deepEqual(await attention(), [SET]);
    fire("tool_execution_end", { toolCallId: "t1", toolName: "bash", result: {}, isError: false });
    assert.deepEqual(await attention(), [SET]);
    fire("tool_execution_end", { toolCallId: "t2", toolName: "ask_user_question", result: {}, isError: true });
    assert.deepEqual(await attention(), [SET, UNSET]);
    assert.deepEqual(await messages(), ["display-message -t %98 🦆 lead needs you: Ship v1 or v2?"]);
  }));

  // A2-19: a failed or timed-out unset was swallowed and left the border on NEEDS YOU.
  it("clears the mark when the first unset fails: the retry lands", withFakeLeadTmux(async ({ attention }) => {
    setLeadAttention(true, "Launch api");
    setLeadAttention(false, "");
    assert.deepEqual(await attention(), [SET, UNSET]);
  }, 1));

  it("clears the mark on the next panel refresh when the unset and its retry both fail", withFakeLeadTmux(async ({ attention }) => {
    setLeadAttention(true, "Launch api");
    setLeadAttention(false, "");
    assert.deepEqual(await attention(), [SET]);
    const saved = live.ctx;
    live.ctx = { hasUI: true, ui: { setWidget() {} }, sessionManager: { getBranch: () => [] } } as any;
    try {
      updateWidget();
      assert.deepEqual(await attention(), [SET, UNSET]);
      updateWidget();
      assert.deepEqual(await attention(), [SET, UNSET], "a known state is not rewritten");
    } finally {
      live.ctx = saved;
    }
  }, 2));

  // A2-31: tmuxIdle returned once the set's process exited, before its callback (on stdio close) sent the queued unset.
  it("waits for the unset a landed set sends from its callback", async () => {
    const tmux = fakeTmux({ pane: "%98", tmux: "/tmp/fake,1,0", script: (LOG_ARGS) => `${LOG_ARGS}\nsleep 0.3 &` });
    try {
      setLeadAttention(true, "Launch api");
      setLeadAttention(false, "");
      await tmuxIdle();
      // Under heavy load the set can time out; its retry then writes the wanted state. Either way unset lands last.
      assert.equal(tmux.calls().filter((line) => line.includes("@pi-lead-attention")).at(-1), UNSET);
    } finally {
      tmux.restore();
    }
  });
});

it("auto-approves only when opted in and refuses aborted requests", async () => {
  let previews = 0;
  const ctx = { hasUI: true, ui: { custom: async () => { previews++; return "cancel"; } } } as Parameters<typeof approvePane>[0];
  assert.equal(await approvePane(ctx, undefined, "Launch", [], "work"), undefined);
  assert.equal(previews, 1);
  assert.equal(await approvePane(ctx, undefined, "Launch", [], "work", true), "work");
  assert.equal(await approvePane(ctx, AbortSignal.abort(), "Launch", [], "work", true), undefined);
  assert.equal(previews, 1);
});
