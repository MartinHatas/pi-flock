// MA-15: opens instantly. The last session list and the last snapshots of recently opened sessions (≤ 5) on the device
// (Telegram DeviceStorage, else localStorage): one versioned entry per key, ≤ 256 KB, the oldest out first, scoped to
// the Telegram user (another account never sees it; a mismatch clears it); never artifacts, drafts or the conversation.
// The app renders from it at once with actions off and a "cached" chip, then the live load replaces it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CACHE_MAX_BYTES, CACHE_SESSIONS_MAX, memoryKV, SnapshotCache, storageKV, deviceStorageKV, type KV } from "../miniapp/web/cache.ts";
import { actBlocked, cachedChip, healthView, needsCards, openedHint, CACHED_BLOCK } from "../miniapp/web/model.ts";
import { snapshot as fixtureSnapshot, T0 } from "./miniapp-fixtures.ts";

const summary = (id: string, over: Record<string, unknown> = {}) => ({ sessionId: id, title: `T ${id}`, updatedAt: T0, online: true, needsYou: 1, counts: { children: 1, working: 0, asking: 1, reported: 0, done: 0, failed: 0 }, ...over }) as any;

describe("MA-15: the cache", () => {
  it("writes and reads back the list and opened sessions' snapshots, versioned, with when they were cached", async () => {
    const kv = memoryKV();
    let now = T0;
    const cache = new SnapshotCache(kv, 42, () => now);
    await cache.saveList([summary("s1")]);
    now += 1_000;
    await cache.saveSession("s1", fixtureSnapshot("s1"));
    const again = new SnapshotCache(kv, 42, () => now);
    const loaded = await again.load();
    assert.deepEqual(loaded.list?.data.map((row) => row.sessionId), ["s1"]);
    assert.equal(loaded.list?.at, T0);
    assert.equal(loaded.sessions.get("s1")?.data.title, "ABC-1 · api");
    assert.equal(loaded.sessions.get("s1")?.at, T0 + 1_000);
    for (const value of kv.dump().values()) assert.equal(JSON.parse(value).v, 1, "one versioned entry per key");
  });

  it("never the conversation, artifacts or drafts: only the snapshot's own fields, its recent turns dropped", async () => {
    const kv = memoryKV();
    const cache = new SnapshotCache(kv, 42, () => T0);
    const snap = { ...fixtureSnapshot("s1"), lead: { busy: false, recent: [{ role: "lead", at: T0, text: "a reply" }] }, artifact: { kind: "diff" }, drafts: ["secret"] } as any;
    await cache.saveSession("s1", snap);
    const stored = [...kv.dump().values()].join("\n");
    assert.ok(!stored.includes("a reply"), "no conversation");
    assert.ok(!stored.includes('"artifact"') && !stored.includes('"drafts"') && !stored.includes("secret"), "no artifacts or drafts");
    const loaded = (await new SnapshotCache(kv, 42, () => T0).load()).sessions.get("s1")!.data;
    assert.deepEqual(loaded.lead, { busy: false });
    assert.equal(loaded.title, "ABC-1 · api");
    assert.ok([...kv.dump().keys()].every((key) => key.startsWith("flock-cache")), "its own keys only");
  });

  it("at most 5 sessions and 256 KB in all: the oldest out first; one too big for the cap isn't kept", async () => {
    assert.equal(CACHE_SESSIONS_MAX, 5);
    assert.equal(CACHE_MAX_BYTES, 256 * 1024);
    const kv = memoryKV();
    let now = T0;
    const cache = new SnapshotCache(kv, 42, () => now);
    for (let i = 1; i <= 7; i++) {
      now += 1_000;
      await cache.saveSession(`s${i}`, fixtureSnapshot(`s${i}`));
    }
    assert.deepEqual([...(await new SnapshotCache(kv, 42, () => now).load()).sessions.keys()].sort(), ["s3", "s4", "s5", "s6", "s7"]);
    assert.equal([...kv.dump().keys()].filter((key) => key.includes(":s:")).length, 5, "evicted entries are removed");
    // Big ones: 100 KB each; the cap keeps two of them besides the rest.
    const big = (id: string) => fixtureSnapshot(id, { title: "x".repeat(100 * 1024) });
    now += 1_000;
    await cache.saveSession("b1", big("b1"));
    now += 1_000;
    await cache.saveSession("b2", big("b2"));
    now += 1_000;
    await cache.saveSession("b3", big("b3"));
    const total = [...kv.dump().values()].reduce((sum, value) => sum + new TextEncoder().encode(value).length, 0);
    assert.ok(total <= CACHE_MAX_BYTES, `${total} bytes`);
    const kept = [...(await new SnapshotCache(kv, 42, () => now).load()).sessions.keys()];
    assert.ok(kept.includes("b3") && kept.includes("b2") && !kept.includes("b1"), kept.join());
    await cache.saveSession("huge", fixtureSnapshot("huge", { title: "y".repeat(300 * 1024) }));
    assert.ok(!(await new SnapshotCache(kv, 42, () => now).load()).sessions.has("huge"));
  });

  it("scoped to the Telegram user: another account sees nothing, and the mismatch clears it; no user, no cache", async () => {
    const kv = memoryKV();
    const mine = new SnapshotCache(kv, 42, () => T0);
    await mine.saveList([summary("s1")]);
    await mine.saveSession("s1", fixtureSnapshot("s1"));
    const theirs = await new SnapshotCache(kv, 7, () => T0).load();
    assert.equal(theirs.list, undefined);
    assert.equal(theirs.sessions.size, 0);
    assert.equal(kv.dump().size, 0, "cleared on the mismatch");
    const none = new SnapshotCache(kv, undefined, () => T0);
    await none.saveList([summary("s1")]);
    assert.equal(kv.dump().size, 0);
    assert.equal((await none.load()).list, undefined);
  });

  it("Clear cache: every entry gone", async () => {
    const kv = memoryKV();
    const cache = new SnapshotCache(kv, 42, () => T0);
    await cache.saveList([summary("s1")]);
    await cache.saveSession("s1", fixtureSnapshot("s1"));
    assert.ok(kv.dump().size >= 3);
    await cache.clear();
    assert.equal(kv.dump().size, 0);
    assert.equal((await cache.load()).sessions.size, 0);
  });

  it("a broken or foreign entry is ignored, never thrown on", async () => {
    const kv = memoryKV();
    const cache = new SnapshotCache(kv, 42, () => T0);
    await cache.saveSession("s1", fixtureSnapshot("s1"));
    for (const key of kv.dump().keys()) if (key.includes(":s:")) await kv.set(key, "{not json");
    assert.equal((await cache.load()).sessions.size, 0);
    await kv.set("flock-cache-index", JSON.stringify({ v: 9 }));
    assert.equal((await cache.load()).sessions.size, 0);
  });

  it("DeviceStorage (Bot API 9.0) when there, else localStorage", async () => {
    const items = new Map<string, string>();
    const device = { getItem: (key: string, cb: (error: unknown, value?: string | null) => void) => cb(null, items.get(key) ?? null), setItem: (key: string, value: string, cb: (error: unknown, ok?: boolean) => void) => (items.set(key, value), cb(null, true)), removeItem: (key: string, cb: (error: unknown, ok?: boolean) => void) => (items.delete(key), cb(null, true)) };
    const kv = deviceStorageKV(device)!;
    await kv.set("a", "1");
    assert.equal(await kv.get("a"), "1");
    await kv.remove("a");
    assert.equal(await kv.get("a"), null);
    const local = new Map<string, string>();
    const fallback: KV = storageKV({ getItem: (key) => local.get(key) ?? null, setItem: (key, value) => void local.set(key, value), removeItem: (key) => void local.delete(key) });
    await fallback.set("b", "2");
    assert.equal(await fallback.get("b"), "2");
    assert.equal(deviceStorageKV(undefined), undefined);
  });
});

describe("MA-15: the open flow's view", () => {
  it("cached data takes no actions (refreshing), before any other reason; needs cards too", () => {
    assert.equal(actBlocked(true, true, true, true), CACHED_BLOCK);
    assert.match(CACHED_BLOCK, /refreshing/);
    assert.equal(actBlocked(true, false, true, true), CACHED_BLOCK, "the live load failed: still cached (the banner says why)");
    assert.equal(actBlocked(true, true, true, false), undefined);
    const snapshot = fixtureSnapshot("s1", { needsYou: [{ kind: "question", child: "web", text: "?", action: { ref: "web/q-1", kind: "answer", allowText: true } }] } as any);
    const cards = needsCards([{ summary: summary("s1"), snapshot }], T0, true, () => true);
    assert.equal(cards[0].disabled, CACHED_BLOCK);
    assert.equal(needsCards([{ summary: summary("s1"), snapshot }], T0, true, () => false)[0].disabled, undefined);
  });

  it("the cached chip and the opened hint", () => {
    assert.deepEqual(cachedChip(T0 - 180_000, T0), { text: "cached · 3 min ago", tone: "cached" });
    assert.equal(openedHint(T0, T0 + 3_000), "opened 3 s ago");
    assert.equal(openedHint(T0, T0 + 11_000), undefined, "only for the first seconds");
  });

  it("Health shows time to first render (and from where) and to live", () => {
    const rows = healthView({ appBuild: "b", live: "live", reconnects: 0, sessions: [], open: { firstMs: 84, firstFrom: "cache", liveMs: 912 } });
    assert.deepEqual(rows.find((row) => row.label === "Opened")?.value, "first render 84 ms (cache) · live 912 ms");
    const slow = healthView({ appBuild: "b", live: "live", reconnects: 0, sessions: [], open: { firstMs: 420, firstFrom: "cache" } });
    assert.match(slow.find((row) => row.label === "Opened")!.value, /first render 420 ms \(cache\) · live …/);
    assert.equal(slow.find((row) => row.label === "Opened")!.tone, "warn", "over 300 ms from the cache");
  });
});
