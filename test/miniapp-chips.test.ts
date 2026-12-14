// MA-4: quick actions (miniapp/web/chips.ts): placeholders filled at send time or refused, routing by target (a steer to
// the lead, an order to the child, a steer about the child), the editor's limits, reorder and reset, storage in
// CloudStorage with the device copy and its error notes, and what a tap or a long press does.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addChip, chipAction, chipGesture, chipLabel, chipsFor, ChipStore, CHIPS_MAX, DEFAULT_CHIPS, decodeChips, defaultChips, encodeChips, fillChip, moveChip, removeChip, resetChips, updateChip, validateChip, type Chip } from "../miniapp/web/chips.ts";

const T = Date.UTC(2026, 11, 15, 9, 0);
const ctx = { session: "TG-7 · pi-flock", child: "api", commit: "4f2a9c1e88d0b1a2" };
const chip = (over: Partial<Chip> = {}): Chip => ({ id: "c1", label: "Ping", text: "ping {child}", target: "lead-about-child", ...over });

describe("MA-4 quick actions", () => {
  it("placeholders: {child}, {session}, {commit} filled at send time; an unknown one, or one this place doesn't have, is refused", () => {
    assert.deepEqual(fillChip("Merge {child} @{commit} in {session}", ctx), { text: "Merge api @4f2a9c1 in TG-7 · pi-flock" });
    assert.deepEqual(fillChip("Hi {branch}", ctx), { error: "unknown placeholder {branch}: use {child}, {session} or {commit}" });
    assert.deepEqual(fillChip("Merge {child}", { session: "s" }), { error: "{child} isn't known here" });
    assert.deepEqual(fillChip("At {commit}", { session: "s", child: "api" }), { error: "{commit} isn't known here" });
    assert.equal(chipLabel(DEFAULT_CHIPS.find((item) => item.target !== "lead")!, ctx), "Merge api on green");
  });

  it("routing: a lead chip steers the lead; a child-order chip orders the child; a lead-about-child chip steers the lead about it", () => {
    assert.deepEqual(chipAction(chip({ target: "lead", text: "Status, please" }), { session: "s" }), { body: { kind: "steer", text: "Status, please" }, said: "Ping" });
    assert.deepEqual(chipAction(chip({ target: "child-order", text: "Run the tests again" }), ctx), { body: { kind: "order", child: "api", text: "Run the tests again" }, said: "Ping → api" });
    assert.deepEqual(chipAction(chip(), ctx), { body: { kind: "steer", text: "ping api" }, said: "Ping" });
    assert.deepEqual(chipAction(chip({ target: "child-order" }), { session: "s" }), { error: "this chip is for a child: open one" });
    assert.deepEqual(chipAction(chip({ text: "x {nope}" }), ctx), { error: "unknown placeholder {nope}: use {child}, {session} or {commit}" });
    assert.deepEqual(chipsFor(defaultChips(T), "session").map((item) => item.label), ["Merge on green", "Push + release", "Pause after this order", "Status summary"]);
    assert.deepEqual(chipsFor(defaultChips(T), "child").map((item) => item.target), ["lead-about-child", "lead-about-child"]);
  });

  it("the editor's limits: 12 chips, a 24-character label, a 1000-character text, a known target and placeholders; {child} only on child chips", () => {
    assert.equal(validateChip(chip()), undefined);
    assert.match(validateChip(chip({ label: "x".repeat(25) }))!, /label: at most 24/);
    assert.match(validateChip(chip({ label: " " }))!, /label is required/);
    assert.match(validateChip(chip({ text: "x".repeat(1001) }))!, /text: at most 1000/);
    assert.match(validateChip(chip({ text: "" }))!, /text is required/);
    assert.match(validateChip(chip({ target: "boss" as any }))!, /target/);
    assert.match(validateChip(chip({ text: "go {where}" }))!, /unknown placeholder \{where\}/);
    assert.match(validateChip(chip({ target: "lead", text: "merge {child}" }))!, /\{child\} only works on a child chip/);
    for (const item of DEFAULT_CHIPS) assert.equal(validateChip(item), undefined, item.label);
    let set = defaultChips(T);
    while (set.chips.length < CHIPS_MAX) set = addChip(set, chip({ id: `x${set.chips.length}` }), T) as typeof set;
    assert.deepEqual(addChip(set, chip({ id: "one-more" }), T), { error: "at most 12 chips: delete one first" });
  });

  it("edit, reorder, delete, reset to defaults (the send preference kept)", () => {
    let set = { ...defaultChips(T), sendNow: true };
    const [first, second] = set.chips;
    set = updateChip(set, { ...first, label: "Ship it" }, T + 1) as typeof set;
    assert.equal(set.chips[0].label, "Ship it");
    set = moveChip(set, second.id, -1, T + 2);
    assert.deepEqual(set.chips.slice(0, 2).map((item) => item.id), [second.id, first.id]);
    assert.equal(moveChip(set, second.id, -1, T + 3).chips[0].id, second.id, "the first can't go higher");
    set = removeChip(set, first.id, T + 4);
    assert.ok(!set.chips.some((item) => item.id === first.id));
    const reset = resetChips(set, T + 5);
    assert.deepEqual(reset.chips, DEFAULT_CHIPS);
    assert.equal(reset.sendNow, true);
  });

  it("a tap fills the compose box; a long press sends after a confirm; with `chips send immediately` a tap does too", () => {
    assert.equal(chipGesture("tap", false), "fill");
    assert.equal(chipGesture("press", false), "confirm-send");
    assert.equal(chipGesture("tap", true), "confirm-send");
  });

  /** CloudStorage as Telegram has it (callbacks), failing on demand; localStorage as a Map. */
  function storages(fail = false) {
    const cloud = new Map<string, string>();
    const local = new Map<string, string>();
    return {
      cloud, local,
      cloudApi: {
        getItem: (key: string, cb: (error: unknown, value?: string) => void) => cb(null, cloud.get(key) ?? ""),
        setItem: (key: string, value: string, cb?: (error: unknown) => void) => (fail ? cb?.("STORAGE_QUOTA_EXCEEDED") : (cloud.set(key, value), cb?.(null))),
      },
      localApi: { getItem: (key: string) => local.get(key) ?? null, setItem: (key: string, value: string) => void local.set(key, value), removeItem: (key: string) => void local.delete(key) },
    };
  }

  it("storage: versioned, round-trips; a CloudStorage failure keeps the device copy and says so; the newer copy wins; garbage gives the defaults", () => {
    const io = storages(true);
    const store = new ChipStore({ cloud: io.cloudApi, local: io.localApi, now: () => T, changed: () => {} });
    assert.deepEqual(store.get().chips, DEFAULT_CHIPS, "nothing saved: the defaults");
    const edited = updateChip(store.get(), { ...DEFAULT_CHIPS[0], label: "Merge now" }, T + 1) as ReturnType<typeof store.get>;
    store.set(edited);
    assert.match(store.note() ?? "", /Couldn't save to Telegram \(STORAGE_QUOTA_EXCEEDED\): kept on this device only/);
    assert.equal(JSON.parse(io.local.get("flock_chips")!).v, 1);
    const reopened = new ChipStore({ cloud: io.cloudApi, local: io.localApi, now: () => T, changed: () => {} });
    reopened.load();
    assert.equal(reopened.get().chips[0].label, "Merge now");
    // The newer copy wins.
    const both = storages();
    both.cloud.set("flock_chips", encodeChips({ ...defaultChips(T), savedAt: T + 9, sendNow: true }));
    both.local.set("flock_chips", encodeChips({ ...defaultChips(T), savedAt: T + 1 }));
    const fresh = new ChipStore({ cloud: both.cloudApi, local: both.localApi, now: () => T, changed: () => {} });
    fresh.load();
    assert.equal(fresh.get().sendNow, true);
    assert.equal(decodeChips("{\"v\":2}"), undefined);
    assert.equal(decodeChips("nope"), undefined);
    assert.deepEqual(decodeChips(JSON.stringify({ v: 1, savedAt: T, sendNow: false, chips: [chip(), { id: "bad", label: "", text: "x", target: "lead" }] }))!.chips, [chip()], "invalid chips dropped");
    assert.ok(encodeChips(defaultChips(T)).length <= 4096, "fits one CloudStorage value");
  });
});

describe("rv-48: no cloud write before a cloud read, the chip's own status, the confirm's size, an inert background", () => {
  const T = Date.UTC(2026, 11, 15, 9, 0);
  /** CloudStorage that can fail its reads (and counts its writes); localStorage as a Map. */
  function flaky() {
    const cloud = new Map<string, string>();
    const local = new Map<string, string>();
    const io = { readFails: false, writes: 0 };
    return {
      io, cloud, local,
      cloudApi: {
        getItem: (key: string, cb: (error: unknown, value?: string) => void) => (io.readFails ? cb("NETWORK_ERROR") : cb(null, cloud.get(key) ?? "")),
        setItem: (key: string, value: string, cb?: (error: unknown) => void) => (io.writes++, cloud.set(key, value), cb?.(null)),
        removeItem: (key: string, cb?: (error: unknown) => void) => (io.writes++, cloud.delete(key), cb?.(null)),
      },
      localApi: { getItem: (key: string) => local.get(key) ?? null, setItem: (key: string, value: string) => void local.set(key, value), removeItem: (key: string) => void local.delete(key) },
    };
  }

  it("1: chips: the cloud's copy is kept on the device; a failed read then a toggle writes nothing to the cloud; the custom chips survive the next good read", () => {
    const s = flaky();
    const custom = { ...defaultChips(T), savedAt: T + 5, chips: [{ id: "mine", label: "Deploy staging", text: "Deploy staging now.", target: "lead" as const }] };
    s.cloud.set("flock_chips", encodeChips(custom));
    const first = new ChipStore({ cloud: s.cloudApi, local: s.localApi, now: () => T + 6, changed: () => {} });
    first.load();
    assert.equal(first.get().chips[0].id, "mine");
    assert.equal(decodeChips(s.local.get("flock_chips"))?.chips[0].id, "mine", "cached on the device");
    // Reopened, Telegram doesn't answer: a toggle stays on the device.
    s.io.readFails = true;
    s.io.writes = 0;
    const second = new ChipStore({ cloud: s.cloudApi, local: s.localApi, now: () => T + 7, changed: () => {} });
    second.load();
    assert.match(second.note() ?? "", /Couldn't read from Telegram/);
    second.set({ ...second.get(), sendNow: true, savedAt: T + 7 });
    assert.equal(s.io.writes, 0, "no cloud write before a cloud read");
    assert.equal(decodeChips(s.cloud.get("flock_chips"))?.chips[0].id, "mine");
    // Telegram answers again: the next change reads first, then the newer copy (the device's) goes up, custom chips and all.
    s.io.readFails = false;
    second.set({ ...second.get(), sendNow: false, savedAt: T + 8 });
    const cloud = decodeChips(s.cloud.get("flock_chips"))!;
    assert.deepEqual([cloud.chips[0].id, cloud.sendNow], ["mine", false]);
  });

  it("1: drafts the same: a failed read then a comment writes nothing to the cloud; the earlier comments survive", async () => {
    const { DraftStore, draftsKey, encodeDrafts, decodeDrafts, upsertDraft } = await import("../miniapp/web/comments.ts");
    const s = flaky();
    const key = draftsKey("lead-1", "api", "4f2a9c1e88d0b1a2");
    const note = (n: string, anchor: string) => ({ file: "a.ts", line: 1, t: "+" as const, quote: "x", note: n, anchor });
    s.cloud.set(key, encodeDrafts(upsertDraft(undefined, note("first", "n1"), T))!);
    const first = new DraftStore({ cloud: s.cloudApi, local: s.localApi, now: () => T + 1, changed: () => {} });
    first.load(key);
    assert.equal(decodeDrafts(s.local.get(key), T + 1)?.comments.length, 1, "cached on the device");
    s.io.readFails = true;
    s.io.writes = 0;
    const second = new DraftStore({ cloud: s.cloudApi, local: s.localApi, now: () => T + 2, changed: () => {} });
    second.load(key);
    second.set(key, upsertDraft(second.get(key), note("second", "n2"), T + 2));
    assert.equal(s.io.writes, 0, "no cloud write before a cloud read");
    s.io.readFails = false;
    second.set(key, upsertDraft(second.get(key), note("third", "n3"), T + 3));
    assert.deepEqual(decodeDrafts(s.cloud.get(key), T + 3)?.comments.map((item) => item.note), ["first", "second", "third"]);
  });

  it("2: a chip used on a child screen is tracked where the bar shows it: its steer to the lead too (sending → done / error with Retry)", async () => {
    const { chipSendKey, barKeys } = await import("../miniapp/web/chips.ts");
    assert.equal(chipSendKey("s1", { kind: "steer", text: "x" }), "s1:steer");
    assert.equal(chipSendKey("s1", { kind: "steer", text: "x" }, "api"), "s1:steer:api");
    assert.equal(chipSendKey("s1", { kind: "order", child: "api", text: "x" }, "api"), "s1:order:api");
    assert.deepEqual(barKeys("s1", { kind: "order", child: "api" }), ["s1:order:api", "s1:steer:api", "s1:close:api", "s1:stop"]);
    assert.deepEqual(barKeys("s1", { kind: "steer" }), ["s1:steer", "s1:stop"]);
    const { pendingView } = await import("../miniapp/web/model.ts");
    assert.equal(pendingView({ id: "a", key: "s1:steer:api", said: "x", status: "failed", at: 0 }).retry, true);
  });

  it("3: the send confirm stays within Telegram's 256 characters, its recipient always shown", async () => {
    const { chipConfirmText } = await import("../miniapp/web/chips.ts");
    const child = `api-${"x".repeat(76)}`;
    const text = chipConfirmText(`Merge ${child} on green`, child, "y".repeat(900));
    assert.ok(text.length <= 256, String(text.length));
    assert.ok(text.includes(child.slice(0, 40)), "the recipient");
    assert.match(text, /^Send “/);
    assert.equal(chipConfirmText("Status", "the lead", "Give me a status."), "Send “Status” to the lead?\n\nGive me a status.");
  });

  it("4: every sheet (compose, comment, editor) makes the page behind it inert, and gives it back when it closes", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../miniapp/web/app.ts", import.meta.url), "utf8");
    const open = source.slice(source.indexOf("function openSheet("), source.indexOf("function closeSheet("));
    const close = source.slice(source.indexOf("function closeSheet("), source.indexOf("function buildSheet("));
    assert.match(open, /root\.inert = true/);
    assert.match(close, /root\.inert = false/);
  });
});

describe("wo-18: a fresh device (no copy of its own) edits nothing until Telegram's storage has answered", () => {
  const T = Date.UTC(2026, 11, 16, 9, 0);
  function flaky() {
    const cloud = new Map<string, string>();
    const local = new Map<string, string>();
    const io = { readFails: true, writes: 0 };
    return {
      io, cloud, local,
      cloudApi: {
        getItem: (key: string, cb: (error: unknown, value?: string) => void) => (io.readFails ? cb("NETWORK_ERROR") : cb(null, cloud.get(key) ?? "")),
        setItem: (key: string, value: string, cb?: (error: unknown) => void) => (io.writes++, cloud.set(key, value), cb?.(null)),
        removeItem: (key: string, cb?: (error: unknown) => void) => (io.writes++, cloud.delete(key), cb?.(null)),
      },
      localApi: { getItem: (key: string) => local.get(key) ?? null, setItem: (key: string, value: string) => void local.set(key, value), removeItem: (key: string) => void local.delete(key) },
    };
  }

  it("chips: a failed first read refuses the edit (read-only, waiting, Retry); after a good read the edit goes; Telegram's set untouched until then", () => {
    const s = flaky();
    const custom = { ...defaultChips(T), savedAt: T, chips: [{ id: "mine", label: "Deploy staging", text: "Deploy staging now.", target: "lead" as const }] };
    s.cloud.set("flock_chips", encodeChips(custom));
    const store = new ChipStore({ cloud: s.cloudApi, local: s.localApi, now: () => T + 1, changed: () => {} });
    store.load();
    assert.equal(store.ready(), false);
    assert.equal(store.set({ ...store.get(), sendNow: true, savedAt: T + 1 }), false, "refused");
    assert.match(store.note() ?? "", /Waiting for Telegram storage/);
    assert.equal(store.get().sendNow, false);
    assert.deepEqual([s.io.writes, s.local.has("flock_chips")], [0, false], "nothing written anywhere");
    assert.equal(decodeChips(s.cloud.get("flock_chips"))?.chips[0].id, "mine");
    s.io.readFails = false;
    store.retry();
    assert.equal(store.ready(), true);
    assert.equal(store.get().chips[0].id, "mine", "Telegram's set, now on this device");
    assert.equal(store.set({ ...store.get(), sendNow: true, savedAt: T + 2 }), true);
    assert.deepEqual([decodeChips(s.cloud.get("flock_chips"))?.chips[0].id, decodeChips(s.cloud.get("flock_chips"))?.sendNow], ["mine", true]);
  });

  it("drafts the same; a device that has its own copy keeps editing while Telegram is away", async () => {
    const { DraftStore, draftsKey, upsertDraft, decodeDrafts, encodeDrafts } = await import("../miniapp/web/comments.ts");
    const s = flaky();
    const key = draftsKey("lead-1", "api", "4f2a9c1e88d0b1a2");
    const note = (n: string, anchor: string) => ({ file: "a.ts", line: 1, t: "+" as const, quote: "x", note: n, anchor });
    s.cloud.set(key, encodeDrafts(upsertDraft(undefined, note("theirs", "n1"), T))!);
    const fresh = new DraftStore({ cloud: s.cloudApi, local: s.localApi, now: () => T + 1, changed: () => {} });
    fresh.load(key);
    assert.equal(fresh.ready(key), false);
    assert.equal(fresh.set(key, upsertDraft(undefined, note("mine", "n2"), T + 1)), false);
    assert.equal(s.io.writes, 0);
    s.io.readFails = false;
    fresh.retry(key);
    assert.equal(fresh.set(key, upsertDraft(fresh.get(key), note("mine", "n2"), T + 1)), true);
    assert.deepEqual(decodeDrafts(s.cloud.get(key), T + 1)?.comments.map((item) => item.note), ["theirs", "mine"]);
    // Its own copy: edits go on while Telegram is away (rv-48's rule).
    s.io.readFails = true;
    const known = new DraftStore({ cloud: s.cloudApi, local: s.localApi, now: () => T + 2, changed: () => {} });
    known.load(key);
    assert.equal(known.ready(key), true);
    assert.equal(known.set(key, upsertDraft(known.get(key), note("more", "n3"), T + 2)), true);
  });

  it("rv-49 5: a read that hangs times out; 'this device only' edits on the device, never uploads until a good read, then the newer copy wins", async () => {
    const { DraftStore, draftsKey, upsertDraft, decodeDrafts, encodeDrafts } = await import("../miniapp/web/comments.ts");
    const cloud = new Map<string, string>();
    const local = new Map<string, string>();
    let hang = true;
    let writes = 0;
    const cloudApi = {
      getItem: (key: string, cb: (error: unknown, value?: string) => void) => void (hang ? undefined : cb(null, cloud.get(key) ?? "")),
      setItem: (key: string, value: string, cb?: (error: unknown) => void) => (writes++, cloud.set(key, value), cb?.(null)),
      removeItem: (key: string, cb?: (error: unknown) => void) => (writes++, cloud.delete(key), cb?.(null)),
    };
    const localApi = { getItem: (key: string) => local.get(key) ?? null, setItem: (key: string, value: string) => void local.set(key, value), removeItem: (key: string) => void local.delete(key) };
    const key = draftsKey("lead-1", "api", "4f2a9c1e88d0b1a2");
    const note = (n: string, anchor: string) => ({ file: "a.ts", line: 1, t: "+" as const, quote: "x", note: n, anchor });
    cloud.set(key, encodeDrafts(upsertDraft(undefined, note("theirs", "n1"), T))!);
    let now = T + 1;
    const store = new DraftStore({ cloud: cloudApi, local: localApi, now: () => now, changed: () => {}, readTimeoutMs: 20 });
    store.load(key);
    assert.deepEqual([store.ready(key), store.stuck(key)], [false, false], "asking");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual([store.ready(key), store.stuck(key)], [false, true], "timed out: stuck, with a way out");
    assert.match(store.note(key) ?? "", /Waiting for Telegram storage… \(no answer\)/);
    store.useDeviceOnly(key);
    assert.equal(store.ready(key), true);
    assert.equal(store.set(key, upsertDraft(store.get(key), note("mine", "n2"), now)), true);
    assert.match(store.note(key) ?? "", /this device only/);
    assert.equal(writes, 0, "Telegram's copy untouched");
    assert.equal(decodeDrafts(cloud.get(key), now)?.comments[0].note, "theirs");
    // Telegram answers at last: the newer copy (this device's) wins, and goes up.
    hang = false;
    now = T + 2;
    store.retry(key);
    assert.deepEqual(decodeDrafts(cloud.get(key), now)?.comments.map((item) => item.note), ["mine"]);
    assert.equal(store.stuck(key), false);
    assert.equal(store.note(key), undefined);
  });

  it("rv-49 5: a failed read offers the same way out; a newer Telegram copy wins over this device's at the good read", () => {
    const s = flaky();
    const store = new ChipStore({ cloud: s.cloudApi, local: s.localApi, now: () => T + 1, changed: () => {} });
    store.load();
    assert.equal(store.stuck(), true);
    store.useDeviceOnly();
    assert.equal(store.set({ ...store.get(), sendNow: true, savedAt: T + 1 }), true);
    assert.equal(s.io.writes, 0);
    const newer = { ...defaultChips(T), savedAt: T + 5, chips: [{ id: "phone", label: "From phone", text: "x", target: "lead" as const }] };
    s.cloud.set("flock_chips", encodeChips(newer));
    s.io.readFails = false;
    store.retry();
    assert.equal(store.get().chips[0].id, "phone", "Telegram's newer set");
    assert.equal(s.io.writes, 0, "never overwritten");
  });

  it("rv-49 5: the comment and chip editors stay open, text kept, until the save is taken", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../miniapp/web/app.ts", import.meta.url), "utf8");
    const send = source.slice(source.indexOf("function sendSheet("), source.indexOf("const short ="));
    // Saved first; the sheet closes only once it is.
    assert.ok(send.indexOf("drafts.set(") < send.indexOf("closeSheet()"), send);
    assert.ok(send.indexOf("saveChip(") < send.indexOf("closeSheet()"), send);
    assert.match(send, /if \(!saved\)[^\n]*return/);
  });
});
