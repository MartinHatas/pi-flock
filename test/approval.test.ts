// approval.ts and the lead attention mark (UX-1).
import { settle, createMockExtensionApi, tmuxIdle, fakeTmux } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@mariozechner/pi-tui";
import { approvePane } from "../pi-extension/subagents/approval.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import * as paletteModule from "../pi-extension/subagents/palette.ts";

it("scrolls long launch previews and requires approval again after editing", async () => {
  const task = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join("\n");
  let previews = 0;
  const ctx = { hasUI: true, ui: {
    custom: (factory: Function) => new Promise((done) => {
      const component = factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, done);
      previews++;
      const first = component.render(64);
      // Same rounded frame as the flock panel, in amber because it waits for the user.
      const bare = first.map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
      // Position and scroll keys only when the work order needs scrolling (first preview, not the edited one).
      assert.match(bare[0], previews === 1 ? /^╭ ◆ APPROVE · Launch child ─+ 1–\d+ of \d+ ╮$/ : /^╭ ◆ APPROVE · Launch child ─+╮$/);
      assert.match(bare.at(-1), previews === 1 ? /^╰ Enter approve · E edit · ↑↓ PgUp\/Dn · Esc cancel ─+╯$/ : /^╰ Enter approve · E edit · Esc cancel ─+╯$/);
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
    editor: async (_title: string, initial: string) => {
      assert.equal(initial, task);
      return "Edited work order";
    },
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
  const second = approvePane(ctx, controller.signal, "second", [], "task");
  await Promise.resolve();
  assert.equal(shown, 1);
  controller.abort();
  cancel();
  assert.equal(await first, undefined);
  assert.equal(await second, undefined);
  assert.equal(await approvePane({ ...ctx, hasUI: false }, undefined, "headless", [], "task"), undefined);
  assert.equal(shown, 1);
});

describe("lead needs you (UX-1)", () => {
  /** Fake tmux on PATH for lead pane %98; `attention()` and `messages()` read the logged calls. */
  function withFakeLeadTmux(run: (tmux: { attention: () => string[]; messages: () => Promise<string[]> }) => Promise<void>) {
    return async () => {
      const tmux = fakeTmux({ pane: "%98", tmux: "/tmp/fake,1,0" });
      try {
        await run({
          attention: () => tmux.calls().filter((line) => line.includes("@pi-lead-attention")),
          // display-message runs async: wait for in-flight calls to land. `-p` focus queries are not messages.
          messages: async () => { await tmuxIdle(); return tmux.calls().filter((line) => line.startsWith("display-message -t")); },
        });
      } finally {
        tmux.restore();
      }
    };
  }
  const SET = "set-option -p -t %98 @pi-lead-attention 1";
  const UNSET = "set-option -p -u -t %98 @pi-lead-attention";

  it("marks the border while an approval waits, clears it on approve, cancel and abort, and rings once per prompt", withFakeLeadTmux(async ({ attention, messages }) => {
    const opened: any[] = [];
    const ctx = { hasUI: true, ui: { custom: (factory: Function) => new Promise((done) => {
      opened.push(factory({ terminal: { rows: 24 }, requestRender() {} }, {}, {}, done));
    }) } } as Parameters<typeof approvePane>[0];

    const approved = approvePane(ctx, undefined, "Launch api", [], "task");
    await settle();
    assert.deepEqual(attention(), [SET]);
    // Redraws and scrolling never ring again.
    for (let i = 0; i < 5; i++) opened[0].render(80);
    opened[0].handleInput("\x1b[B");
    opened[0].handleInput("\r");
    assert.equal(await approved, "task");
    assert.deepEqual(attention(), [SET, UNSET]);
    assert.deepEqual(await messages(), ["display-message -t %98 🦆 lead needs you: Launch api"]);

    const cancelled = approvePane(ctx, undefined, "Reopen api", [], "task");
    await settle();
    assert.deepEqual(attention(), [SET, UNSET, SET]);
    opened[1].handleInput("\x1b");
    assert.equal(await cancelled, undefined);
    assert.deepEqual(attention(), [SET, UNSET, SET, UNSET]);

    const controller = new AbortController();
    const aborted = approvePane(ctx, controller.signal, "Launch web", [], "task");
    await settle();
    controller.abort();
    assert.equal(await aborted, undefined);
    assert.deepEqual(attention(), [SET, UNSET, SET, UNSET, SET, UNSET]);
    assert.deepEqual((await messages()).map((line) => line.split(": ")[1]), ["Launch api", "Reopen api", "Launch web"]);

    // Auto-approval and headless launches never wait on the user.
    assert.equal(await approvePane(ctx, undefined, "auto", [], "task", true), "task");
    assert.equal(await approvePane({ ...ctx, hasUI: false }, undefined, "headless", [], "task"), undefined);
    assert.equal(attention().length, 6);
  }));

  it("marks the border while the lead's ask_user_question dialog is open", withFakeLeadTmux(async ({ attention, messages }) => {
    const pi = createMockExtensionApi();
    (subagentsModule as any).default(pi.api);
    const fire = (event: string, payload: object) => pi.fire(event, { type: event, ...payload });
    fire("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: {} });
    assert.deepEqual(attention(), []);
    fire("tool_execution_start", { toolCallId: "t2", toolName: "ask_user_question", args: { question: "Ship v1 or v2?\nmore" } });
    assert.deepEqual(attention(), [SET]);
    fire("tool_execution_end", { toolCallId: "t1", toolName: "bash", result: {}, isError: false });
    assert.deepEqual(attention(), [SET]);
    fire("tool_execution_end", { toolCallId: "t2", toolName: "ask_user_question", result: {}, isError: true });
    assert.deepEqual(attention(), [SET, UNSET]);
    assert.deepEqual(await messages(), ["display-message -t %98 🦆 lead needs you: Ship v1 or v2?"]);
  }));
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
