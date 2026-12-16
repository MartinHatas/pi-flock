// MA-6, the app: the Remote actions (24 h) view-model, the second confirmation (biometrics, confirm, hold), the
// approvals setting, and toasts above an open sheet.
import "./helpers.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { RemoteEntry, SessionSummary, Snapshot } from "../miniapp/shared/snapshot.ts";
import { guardKind, secondFactor, type BiometricLike, type GuardDeps } from "../miniapp/web/guard.ts";
import { remoteGroups, remoteOpen, remoteTitle, REMOTE_WINDOW_MS } from "../miniapp/web/model.ts";
import { ChipStore, decodeChips, defaultChips, encodeChips, resetChips } from "../miniapp/web/chips.ts";
import { webModule, webSource } from "./miniapp-web-source.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0);
const entry = (over: Partial<RemoteEntry>): RemoteEntry => ({ at: NOW - 60_000, surface: "miniapp", action: "steer", userId: 42, result: "done", ...over });
const summary = (sessionId: string, title: string): SessionSummary => ({ sessionId, title, online: true, updatedAt: NOW, unread: 0, needsYou: 0 } as SessionSummary);
const snapshot = (sessionId: string, remote: RemoteEntry[], over: Partial<Snapshot> = {}): Snapshot => ({ v: 1, sessionId, title: sessionId, cwd: "r", updatedAt: NOW, switches: {} as any, children: [], feed: [], unread: 0, needsYou: [], remote, ...over });

describe("MA-6: Remote actions (24 h)", () => {
  const sessions = [
    { summary: summary("s1", "TG-7 · pi-flock"), snapshot: snapshot("s1", [
      entry({ at: NOW - REMOTE_WINDOW_MS - 1, action: "stop" }),
      entry({ at: NOW - 3_000, action: "close", target: "db", result: "rejected", message: "busy" }),
      entry({ at: NOW - 1_000, surface: "telegram", action: "answer", ref: "api/q-2", target: "api", result: "already" }),
    ]) },
    { summary: summary("s2", "DOCS-12 · handbook"), snapshot: snapshot("s2", [entry({ at: NOW - 2_000, action: "approve", ref: "launch-1" })]) },
    { summary: summary("s3", "empty"), snapshot: snapshot("s3", []) },
    { summary: summary("s4", "not loaded") },
  ];

  it("groups the last 24 h by session, newest first, and filters by surface and result", () => {
    const all = remoteGroups(sessions, { surface: "all", result: "all" }, NOW);
    assert.deepEqual(all.map((group) => [group.title, group.entries.map((row) => row.action)]), [["TG-7 · pi-flock", ["answer", "close"]], ["DOCS-12 · handbook", ["approve"]]]);
    assert.deepEqual(remoteGroups(sessions, { surface: "telegram", result: "all" }, NOW).map((group) => group.entries.map((row) => row.action)), [["answer"]]);
    assert.deepEqual(remoteGroups(sessions, { surface: "miniapp", result: "rejected" }, NOW).map((group) => [group.sessionId, group.entries.map((row) => row.action)]), [["s1", ["close"]]]);
    assert.deepEqual(remoteGroups(sessions, { surface: "all", result: "error" }, NOW), []);
    assert.equal(new Set(all.flatMap((group) => group.entries.map((row) => row.key))).size, 3, "unique keys");
    assert.equal(remoteTitle(entry({ action: "answer", ref: "api/q-2" })), "answer api/q-2");
    assert.equal(remoteTitle(entry({ action: "close", target: "db" })), "close db");
    assert.equal(remoteTitle(entry({ action: "steer" })), "steer the lead");
  });

  it("a tap opens what it was about while it is still there: its card, else its child, else the session; gone: says so", () => {
    const snap = snapshot("s1", [], { children: [{ name: "api" } as any], needsYou: [{ kind: "question", child: "api", text: "?", action: { ref: "api/q-3", kind: "answer", allowText: true } }] });
    const cards = [{ key: "s1:api/q-3", sessionId: "s1", action: { ref: "api/q-3" } } as any];
    assert.deepEqual(remoteOpen(entry({ action: "answer", ref: "api/q-3", target: "api" }), "s1", snap, cards), { card: "s1:api/q-3" });
    assert.deepEqual(remoteOpen(entry({ action: "answer", ref: "api/q-2", target: "api" }), "s1", snap, cards), { child: "api" });
    assert.deepEqual(remoteOpen(entry({ action: "close", target: "db" }), "s1", snap, cards), { toast: "db is no longer there" });
    assert.deepEqual(remoteOpen(entry({ action: "steer" }), "s1", snap, cards), { session: "s1" });
    assert.deepEqual(remoteOpen(entry({ action: "approve", ref: "launch-1" }), "s1", snap, cards), { toast: "launch-1 is no longer waiting" });
    assert.deepEqual(remoteOpen(entry({ action: "steer" }), "s9", undefined, cards), { toast: "that session is gone" });
  });
});

describe("MA-6: the second confirmation", () => {
  function bio(over: Partial<BiometricLike> & { ok?: boolean; grant?: boolean } = {}) {
    const calls: string[] = [];
    const manager: BiometricLike = {
      isInited: false, isBiometricAvailable: true, isAccessRequested: false, isAccessGranted: false, ...over,
      init(cb) { calls.push("init"); this.isInited = true; cb?.(); },
      requestAccess(params, cb) { calls.push(`request ${params.reason}`); this.isAccessRequested = true; this.isAccessGranted = over.grant ?? true; cb?.(this.isAccessGranted!); },
      authenticate(params, cb) { calls.push(`auth ${params.reason}`); cb?.(over.ok ?? true); },
    };
    return { manager, calls };
  }
  function deps(manager: BiometricLike | undefined, over: Partial<GuardDeps> = {}) {
    const asked: string[] = [];
    const d: GuardDeps = { bio: manager, bioApprovals: false, confirm: async (text) => (asked.push(`confirm ${text}`), true), hold: async (text) => (asked.push(`hold ${text}`), true), ...over };
    return { d, asked };
  }
  const texts = { confirm: "Close db? Its pane and session close; the worktree stays.", reason: "Close db" };

  it("available and granted: the confirm, then biometrics with a short reason, then it goes; a cancel sends nothing", async () => {
    const { manager, calls } = bio({ isAccessGranted: true, isAccessRequested: true });
    const { d, asked } = deps(manager);
    assert.equal(await secondFactor("close", texts, d), "biometric");
    assert.deepEqual([asked, calls], [[`confirm ${texts.confirm}`], ["init", "auth Close db"]]);
    const cancel = bio({ isAccessGranted: true, isAccessRequested: true, ok: false });
    assert.equal(await secondFactor("close", texts, deps(cancel.manager).d), false);
    // The confirm declined: no biometrics at all.
    const no = bio({ isAccessGranted: true, isAccessRequested: true });
    assert.equal(await secondFactor("close", texts, deps(no.manager, { confirm: async () => false }).d), false);
    assert.deepEqual(no.calls, []);
  });

  it("never asked: access is asked for once; denied, or none on this device: the confirm and a 1.5 s hold for close and stop", async () => {
    const first = bio();
    assert.equal(await secondFactor("stop", { confirm: "Stop the lead's current turn?", reason: "Stop the lead" }, deps(first.manager).d), "biometric");
    assert.deepEqual(first.calls, ["init", "request Stop the lead", "auth Stop the lead"]);
    const denied = bio({ isInited: true, isAccessRequested: true, isAccessGranted: false });
    const { d, asked } = deps(denied.manager);
    assert.equal(await secondFactor("close", texts, d), "hold");
    assert.deepEqual(asked, [`confirm ${texts.confirm}`, "hold Close db"]);
    const none = deps(undefined, { hold: async () => false });
    assert.equal(await secondFactor("close", texts, none.d), false, "let go early: nothing sent");
    const unavailable = bio({ isBiometricAvailable: false });
    const decline = deps(unavailable.manager);
    assert.equal(await secondFactor(guardKind({ kind: "approve", yes: false }), { confirm: "Decline this launch?", reason: "Decline the launch" }, decline.d), "confirm");
    assert.deepEqual(decline.asked, ["confirm Decline this launch?"], "decline: no hold");
  });

  it("approvals and answers: nothing extra by default; with the setting on, biometrics (else a confirm)", async () => {
    const { manager, calls } = bio({ isAccessGranted: true, isAccessRequested: true });
    const off = deps(manager);
    assert.equal(await secondFactor("approve", { confirm: "Approve?", reason: "Approve the launch" }, off.d), "none");
    assert.equal(await secondFactor("answer", { confirm: "Answer?", reason: "Answer api" }, off.d), "none");
    assert.equal(await secondFactor("steer", { confirm: "", reason: "" }, deps(manager, { bioApprovals: true }).d), "none");
    assert.deepEqual([off.asked, calls], [[], []]);
    const on = deps(manager, { bioApprovals: true });
    assert.equal(await secondFactor("approve", { confirm: "Approve?", reason: "Approve the launch" }, on.d), "biometric");
    assert.deepEqual(on.asked, [], "no confirm before the biometrics");
    const fallback = deps(undefined, { bioApprovals: true });
    assert.equal(await secondFactor("answer", { confirm: "Send this answer to api?", reason: "Answer api" }, fallback.d), "confirm");
    // A risky action marked so by its caller (MA-8's launch, later kinds).
    const marked = deps(undefined);
    assert.equal(await secondFactor("order", { confirm: "Order?", reason: "Order api" }, { ...marked.d, risky: true }), "confirm");
  });

  it("the setting is kept with the quick actions (synced), off by default, and survives a reset", () => {
    assert.equal(defaultChips(1).bioApprovals, undefined);
    const on = { ...defaultChips(1), bioApprovals: true };
    assert.equal(decodeChips(encodeChips(on))!.bioApprovals, true);
    assert.equal(resetChips(on, 2).bioApprovals, true);
    const store = new ChipStore({ now: () => 3, changed: () => {} });
    store.load();
    assert.equal(store.set({ ...store.get(), bioApprovals: true, savedAt: 3 }), true);
    assert.equal(store.get().bioApprovals, true);
  });
});

describe("MA-6 leftover: a toast shows above an open sheet", () => {
  const source = webSource();
  const css = readFileSync(new URL("../miniapp/web/app.css", import.meta.url), "utf8");
  const html = readFileSync(new URL("../miniapp/web/index.html", import.meta.url), "utf8");

  it("its own live region after the sheet, outside the inert page, drawn at once, stacked over the sheet", () => {
    assert.ok(html.indexOf('id="toast"') > html.indexOf('id="sheet"'), "after the sheet (and outside #app, which goes inert)");
    assert.ok(!/state\.toast \? h\("p", \{ class: "toast"/.test(source), "not part of the page's render");
    const show = source.slice(source.indexOf("function showToast("), source.indexOf("function showToast(") + 600);
    assert.match(show, /toastEl\.textContent = text/);
    assert.match(show, /toastEl\.hidden = false/);
    const zIndex = (selector: string) => Number(new RegExp(`${selector.replace(/[.#]/g, "\\$&")} \\{[^}]*z-index: (\\d+)`).exec(css)?.[1]);
    assert.ok(zIndex("#toast") > zIndex(".sheet-backdrop"), `${zIndex("#toast")} > ${zIndex(".sheet-backdrop")}`);
  });
});

describe("rv-50: the safety setting can't be bypassed, biometrics can't hang, a hold can't fire late", () => {
  it("1: an unread setting is protected: a fresh device waiting on Telegram's storage asks for approvals; read and off: not", async () => {
    const { approvalsProtected } = await import("../miniapp/web/guard.ts");
    const hang = { getItem: () => {}, setItem: () => {} };
    const fresh = new ChipStore({ cloud: hang, now: () => 1, changed: () => {}, readTimeoutMs: 20 });
    fresh.load();
    assert.equal(approvalsProtected(fresh), true, "not read yet: protected");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(approvalsProtected(fresh), true, "a read that timed out: still protected");
    const read = new ChipStore({ now: () => 1, changed: () => {} });
    read.load();
    assert.equal(approvalsProtected(read), false);
    read.set({ ...read.get(), bioApprovals: true, savedAt: 2 });
    assert.equal(approvalsProtected(read), true);
    // An approval on the fresh device: it asks (no biometrics here: a confirm).
    const asked: string[] = [];
    assert.equal(await secondFactor("approve", { confirm: "Approve?", reason: "Approve" }, { bioApprovals: approvalsProtected(fresh), confirm: async (text) => (asked.push(text), true), hold: async () => true }), "confirm");
    assert.deepEqual(asked, ["Approve?"]);
  });

  it("1: a retry checks the policy as it is now, and goes with the same id", async () => {
    const { ActionClient } = await import("../miniapp/web/actions.ts");
    const { retryTexts } = await import("../miniapp/web/guard.ts");
    const posts: string[] = [];
    let down = true;
    const fetch = (async (_url: string, init?: RequestInit) => {
      if (down) throw new Error("offline");
      posts.push(String(init?.body));
      return new Response(JSON.stringify({ status: "queued" }), { status: 202 });
    }) as unknown as typeof globalThis.fetch;
    const client = new ActionClient({ fetch, headers: () => ({}), uuid: () => "id-1", onChange: () => {} });
    await client.send("k", "s1", { kind: "approve", ref: "launch-1", yes: true }, "approve");
    assert.equal(client.tracked.get("k")!.status, "failed");
    down = false;
    let bioApprovals = false;
    const asked: string[] = [];
    const check = (body: { kind: string; yes?: boolean }) => secondFactor(guardKind(body), retryTexts(body, "approve"), { bioApprovals, confirm: async (text) => (asked.push(text), false), hold: async () => true }).then((passed) => passed !== false);
    // The setting went on since: the retry asks, and a no sends nothing.
    bioApprovals = true;
    await client.retry("k", check);
    assert.deepEqual([posts.length, asked.length], [0, 1]);
    assert.equal(client.tracked.get("k")!.status, "failed");
    bioApprovals = false;
    await client.retry("k", check);
    assert.equal(posts.length, 1);
    assert.equal(JSON.parse(posts[0]).id, "id-1", "the same id: never twice on the relay");
  });

  it("2: an init that throws or never answers falls back in time (confirm, hold); a failed authentication sends nothing", async () => {
    const { initBiometrics } = await import("../miniapp/web/guard.ts");
    const throwing: BiometricLike = { isInited: false, init: () => { throw new Error("not supported"); }, requestAccess: () => {}, authenticate: () => {} };
    assert.equal(await initBiometrics(throwing, 50), false);
    const silent: BiometricLike = { isInited: false, init: () => {}, requestAccess: () => {}, authenticate: () => {} };
    const started = Date.now();
    const asked: string[] = [];
    const deps = (bio: BiometricLike) => ({ bio, bioApprovals: false, confirm: async (text: string) => (asked.push(`confirm ${text}`), true), hold: async (text: string) => (asked.push(`hold ${text}`), true), initMs: 50 });
    assert.equal(await secondFactor("close", { confirm: "Close db?", reason: "Close db" }, deps(silent)), "hold");
    assert.ok(Date.now() - started < 1_000, "bounded");
    assert.deepEqual(asked, ["confirm Close db?", "hold Close db"]);
    assert.equal(await secondFactor("stop", { confirm: "Stop?", reason: "Stop the lead" }, deps(throwing)), "hold");
    // Authentication that throws, or says no: nothing goes.
    const failing: BiometricLike = { isInited: true, isBiometricAvailable: true, isAccessRequested: true, isAccessGranted: true, init: () => {}, requestAccess: () => {}, authenticate: () => { throw new Error("locked out"); } };
    assert.equal(await secondFactor("close", { confirm: "Close db?", reason: "Close db" }, deps(failing)), false);
    const silentAuth: BiometricLike = { ...failing, authenticate: () => {} };
    assert.equal(await secondFactor("close", { confirm: "Close db?", reason: "Close db" }, { ...deps(silentAuth), authMs: 50 }), false);
  });

  it("3: a hold fires only while held: let go, focus lost or Escape before 1.5 s: nothing", async () => {
    const { Hold } = await import("../miniapp/web/guard.ts");
    const fired: string[] = [];
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const hold = new Hold(60, () => fired.push("done"));
    hold.press();
    await wait(20);
    hold.release(); // keyup, pointerup, blur (focus left before the key came up)
    await wait(80);
    assert.deepEqual(fired, []);
    hold.press();
    hold.press(); // a key's auto-repeat: one timer
    await wait(90);
    assert.deepEqual(fired, ["done"]);
    const source = webSource();
    // The hold is the sheets' (ui/sheets.ts): holdAsk up to the biometrics' init after it.
    const sheets = webModule("ui/sheets.ts");
    const ask = sheets.slice(sheets.indexOf("function holdAsk("), sheets.indexOf("// What the device offers is known"));
    assert.ok(sheets.indexOf("function holdAsk(") < sheets.indexOf("// What the device offers is known"), "holdAsk, then the init");
    assert.match(ask, /"blur"/, "focus loss lets go");
    assert.match(source, /if \(event\.key === "Escape"\) return holdCancel \? holdCancel\(\) : closeSheet\(\);/);
  });
});
