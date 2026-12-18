// SC-1: a lead's session replaced (/new, /fork, /resume) or reloaded. Pi's flow: session_shutdown on the old extension
// instance, then Pi invalidates it (its ctx throws on every read), then a new instance of the same cached module gets
// session_start. The new session's goal refresh must never reach the old session's ctx through the module's `live`.
import { createMockExtensionApi, loadChildExtension } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PROGRESS_CHANGED } from "../pi-extension/subagents/progress.ts";
import { APPROVAL_DIALOG } from "../pi-extension/subagents/approval.ts";
import { live } from "../pi-extension/subagents/state.ts";

const STALE = "This extension ctx is stale after session replacement or reload.";

/** Pi's shared event bus (core/event-bus.js): `on` returns its unsubscribe; a throwing handler is reported, never thrown. */
function sharedBus() {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const errors: string[] = [];
  return {
    errors,
    count: (channel: string) => listeners.get(channel)?.size ?? 0,
    on(channel: string, handler: (data: unknown) => void) {
      const set = listeners.get(channel) ?? new Set();
      listeners.set(channel, set);
      const safe = (data: unknown) => {
        try {
          handler(data);
        } catch (error) {
          errors.push((error as Error).message);
        }
      };
      set.add(safe);
      return () => void set.delete(safe);
    },
    emit(channel: string, data: unknown) {
      for (const handler of [...(listeners.get(channel) ?? [])]) handler(data);
    },
  };
}

/** One extension instance on the shared bus; `invalidate()` is Pi's runner.invalidate(): stale from then on, its subscriptions gone. */
async function instance(bus: ReturnType<typeof sharedBus>) {
  const pi = createMockExtensionApi();
  let stale = false;
  let shutDown = false;
  let ranAfterShutdown = 0;
  const subscriptions = new Set<() => void>();
  const assertActive = () => {
    if (stale) throw new Error(STALE);
  };
  pi.api.events = {
    on(channel: string, handler: (data: unknown) => void) {
      assertActive();
      const off = bus.on(channel, (data) => {
        if (shutDown) ranAfterShutdown++;
        handler(data);
      });
      subscriptions.add(off);
      return () => {
        subscriptions.delete(off);
        off();
      };
    },
    emit(channel: string, data: unknown) {
      assertActive();
      bus.emit(channel, data);
    },
  };
  const widgets: unknown[] = [];
  const ctx: any = {
    ...pi.lead.ctx,
    get hasUI() {
      assertActive();
      return true;
    },
    ui: {
      ...pi.lead.ctx.ui,
      setWidget: (...args: unknown[]) => {
        assertActive();
        widgets.push(args);
      },
    },
  };
  const index = await import("../pi-extension/subagents/index.ts");
  index.default(pi.api);
  return {
    pi,
    ctx,
    widgets,
    ranAfterShutdown: () => ranAfterShutdown,
    start: (reason: string) => pi.fire("session_start", { type: "session_start", reason }, ctx),
    shutdown: async (reason: string) => {
      await Promise.all(pi.fire("session_shutdown", { type: "session_shutdown", reason }, ctx));
      shutDown = true;
    },
    invalidate() {
      stale = true;
      for (const off of subscriptions) off();
      subscriptions.clear();
    },
  };
}

describe("SC-1: a replaced or reloaded lead session never uses the old session's ctx", () => {
  for (const [shutdownReason, startReason] of [["new", "new"], ["fork", "fork"], ["resume", "resume"], ["reload", "reload"]] as const) {
    it(`${shutdownReason}: the new session's goal refresh draws the panel in the new ctx; the old instance's listener is gone`, async () => {
      const bus = sharedBus();
      const old = await instance(bus);
      old.start("startup");
      assert.equal(live.ctx, old.ctx);
      assert.ok(old.widgets.length > 0, "the first session's panel is drawn");
      assert.equal(bus.count(PROGRESS_CHANGED), 1, "the old instance's panel listener");

      await old.shutdown(shutdownReason);
      // Before Pi invalidates the old instance: its listener and its ctx are already let go.
      assert.equal(bus.count(PROGRESS_CHANGED), 0, "session_shutdown removes the panel listener");
      assert.equal(live.ctx, null, "session_shutdown clears live.ctx");
      assert.equal(live.pi, null, "session_shutdown clears live.pi");
      old.invalidate();

      const next = await instance(bus);
      assert.equal(live.pi, next.pi.api);
      next.start(startReason);
      assert.equal(live.ctx, next.ctx, "session_start holds the new ctx");
      bus.emit(PROGRESS_CHANGED, {});
      assert.deepEqual(bus.errors, [], "no handler read a stale ctx");
      assert.equal(old.ranAfterShutdown(), 0, "no handler of the old instance ran");
      assert.ok(next.widgets.length > 0, "the new session's panel is drawn");
      await next.shutdown("quit");
      next.invalidate();
    });
  }
});

describe("SC-1: a child's pi.events listeners go on session_shutdown, whatever the reason", () => {
  for (const reason of ["new", "fork", "resume", "reload", "quit"]) {
    it(reason, async () => {
      const bus = sharedBus();
      const child = await loadChildExtension((api) => { api.events = { on: bus.on, emit: bus.emit }; });
      child.closeAfterTest(() => {});
      assert.equal(bus.count(PROGRESS_CHANGED), 1, "the card's refresh");
      assert.equal(bus.count(APPROVAL_DIALOG), 1, "the approval pulse");
      child.fire("session_shutdown", { type: "session_shutdown", reason }, {});
      assert.equal(bus.count(PROGRESS_CHANGED), 0);
      assert.equal(bus.count(APPROVAL_DIALOG), 0);
    });
  }
});
