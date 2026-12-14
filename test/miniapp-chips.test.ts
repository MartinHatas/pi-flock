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
