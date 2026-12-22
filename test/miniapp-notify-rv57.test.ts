// rv-57 (MA-12 review): malformed stored quiet hours are none and nothing in the send path throws; the settings are the
// session's own (its whole history, not the branch shown; a fork's copies don't count); Cancel puts the shown quiet-hours
// fields back to the saved ones.
import { createMockExtensionApi } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_NOTIFY, effectiveMode, inQuiet, notifyChangeProblem, parseNotify, type NotifyKind } from "../miniapp/shared/notify.ts";
import { Publisher } from "../pi-extension/telegram/publisher.ts";
import { syncQuietInputs } from "../miniapp/web/model.ts";

const PRAGUE = { start: "22:00", end: "07:30", tz: "Europe/Prague" };

describe("rv-57 1: malformed stored quiet hours are none; nothing throws", () => {
  const bad: unknown[] = [
    { start: "22:00", end: "07:30" },
    { ...PRAGUE, tz: null },
    { ...PRAGUE, tz: 3600 },
    { ...PRAGUE, tz: "" },
    { ...PRAGUE, start: 2200 },
    { ...PRAGUE, start: "25:00" },
    { ...PRAGUE, end: null },
    { ...PRAGUE, end: "7:30" },
    "22:00-07:30",
    [],
  ];
  for (const quiet of bad) {
    it(`stored ${JSON.stringify(quiet)}`, () => {
      assert.equal(parseNotify({ v: 2, kinds: {}, quiet })!.quiet, null);
      assert.doesNotThrow(() => notifyChangeProblem({ quiet: quiet as never }));
      assert.ok(notifyChangeProblem({ quiet: quiet as never }), "refused as a change too");
      assert.equal(inQuiet(quiet as never, Date.now()), false, "never quiet (a missing tz is not the host's)");
      assert.equal(effectiveMode({ kinds: { ...DEFAULT_NOTIFY.kinds }, quiet: quiet as never }, "approval", Date.now()), "ring");
    });
  }

  it("bad kinds and modes in a change are refused, never thrown on", () => {
    assert.doesNotThrow(() => notifyChangeProblem({ type: 3 as never, mode: {} as never }));
    assert.match(notifyChangeProblem({ type: 3 as never, mode: "ring" })!, /unknown kind/);
  });

  it("the publisher: a mode lookup that throws means the defaults, a decision silent at least", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flock-rv57-"));
    const calls: any[] = [];
    let id = 1;
    const errors: string[] = [];
    try {
      const pub = new Publisher({
        client: { call: async (method: string, params: any) => (calls.push({ method, params }), { message_id: ++id }) } as any,
        dir, chatId: 42, thread: () => 7, sessionId: "lead-1", gapMs: 0, onError: (what) => void errors.push(what), onOk: () => {},
        mode: (kind: NotifyKind) => { throw new TypeError(`broken settings for ${kind}`); },
      });
      pub.ask("approval", "launch-1", "Launch db?");
      pub.ask("gate", "review-1", "Review api?");
      pub.reply("done");
      pub.event("🦆 line");
      pub.questions([{ ref: "api/q-1", child: "api", question: "Which?", options: [], freeText: true }], () => "✓");
      await pub.flush(2_000);
      const sends = calls.filter((call) => call.method === "sendMessage").map((call) => [call.params.text.slice(0, 7), call.params.disable_notification]);
      // TG-10: the defaults: an unasked reply and an event line don't go.
      assert.deepEqual(sends, [["Launch ", false], ["Review ", false], ["❓ api: ", false]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rv-57 2: the session's own settings, from its whole history", () => {
  async function lead(sessionId: string) {
    const pi = createMockExtensionApi();
    let active = ["subagent"];
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (tools: string[]) => { active = tools; };
    const entries: any[] = [];
    let branch: () => any[] = () => entries;
    pi.api.appendEntry = (customType: string, data: any) => void entries.push({ type: "custom", customType, data });
    const index = await import("../pi-extension/subagents/index.ts");
    index.default(pi.api);
    let id = sessionId;
    const sessionManager = { ...pi.lead.ctx.sessionManager, getSessionId: () => id, getEntries: () => [...entries], getBranch: () => [...branch()] };
    const ctx: any = { ...pi.lead.ctx, sessionManager, hasUI: true, ui: { ...pi.lead.ctx.ui, notify() {}, confirm: async () => true, setWidget() {}, setStatus() {} } };
    const start = () => pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    start();
    const remote = index.__test__.telegramRemote()!(ctx);
    const notify = () => index.__test__.miniAppSnapshot()!(ctx).notify;
    return {
      pi, index, remote, notify, entries, ctx, start,
      showBranch: (pick: () => any[]) => { branch = pick; pi.fire("session_tree", {}, ctx); },
      becomes: (next: string) => { id = next; },
    };
  }

  it("saved with its session; an older branch keeps them, a reload too; a fork's copies don't count", async () => {
    const s = await lead("s-1");
    assert.equal(s.remote.notify!({ type: "events", mode: "silent" }).status, "done");
    assert.equal(s.entries.at(-1).data.session, "s-1", "the owner is saved with it");
    // An older branch (before the change): the setting stays, now and after a reload.
    s.showBranch(() => []);
    assert.equal(s.notify()!.kinds.events, "silent");
    s.start();
    assert.equal(s.notify()!.kinds.events, "silent", "reload: read from the session's history, not the branch shown");
    // A fork: the same entries copied, a new session id: its own defaults.
    s.becomes("s-2");
    s.start();
    assert.equal(s.notify()!.kinds.events, "off", "a fork: the defaults");
    assert.deepEqual(s.index.savedNotify(s.entries, "s-2"), DEFAULT_NOTIFY);
    assert.equal(s.index.savedNotify(s.entries, "s-1").kinds.events, "silent");
    assert.deepEqual(s.index.savedNotify(s.entries, undefined), DEFAULT_NOTIFY, "no session id: nothing is its own");
    s.pi.fire("session_shutdown", { reason: "reload" });
  });

  it("flock-settings likewise: a reload on an older branch restores the latest, not the branch's", async () => {
    const s = await lead("s-3");
    const flock = s.pi.registeredCommands.find((command: any) => command.name === "flock");
    await flock.handler("review always", s.ctx);
    const settings = () => s.index.__test__.miniAppSnapshot()!(s.ctx).switches.review;
    assert.equal(settings(), "always");
    s.showBranch(() => []);
    s.start();
    assert.equal(settings(), "always");
    s.pi.fire("session_shutdown", { reason: "reload" });
  });
});

describe("rv-57 3: Cancel puts the shown quiet-hours fields back", () => {
  const field = (quiet: string, id: string, value: string) => ({ dataset: { quiet, id }, value });

  it("fields kept with an edited value go back to the saved hours; a focused one is left alone", () => {
    const start = field("start", "s1", "20:00");
    const end = field("end", "s1", "07:30");
    const tz = field("tz", "s1", "UTC");
    const other = field("start", "s2", "21:00");
    const changed = syncQuietInputs([start, end, tz, other], (id) => (id === "s1" ? PRAGUE : null), undefined);
    assert.deepEqual([start.value, end.value, tz.value, other.value], ["22:00", "07:30", "Europe/Prague", "21:00"]);
    assert.deepEqual(changed, [start, tz]);
    const typing = field("start", "s1", "19:00");
    syncQuietInputs([typing], () => PRAGUE, typing);
    assert.equal(typing.value, "19:00", "never under the user's fingers");
  });
});
