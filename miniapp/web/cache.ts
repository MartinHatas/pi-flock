/**
 * MA-15: opens instantly (docs/miniapp.md#opens-instantly-ma-15). The last session list and the last snapshots of the
 * sessions opened recently (at most CACHE_SESSIONS_MAX) on this device: Telegram's DeviceStorage (Bot API 9.0), else
 * localStorage. One versioned entry per key (`{ v: 1, user, at, data }`) and an index; at most CACHE_MAX_BYTES in all,
 * the oldest out first. Scoped to the Telegram user (initDataUnsafe.user.id): another account's entries are cleared,
 * never shown. Only what the relay returned (redacted at Pi's door), field by field: never artifacts, drafts, or the
 * conversation (a snapshot's recent turns are dropped). DOM-free (test/miniapp-cache.test.ts).
 */
import type { SessionSummary, Snapshot } from "../shared/snapshot.ts";

export const CACHE_VERSION = 1;
export const CACHE_MAX_BYTES = 256 * 1024;
export const CACHE_SESSIONS_MAX = 5;
const INDEX_KEY = "flock-cache-index";

/** A key-value store, async (DeviceStorage answers by callback). */
export type KV = { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void>; remove(key: string): Promise<void> };

type DeviceStorage = {
  getItem(key: string, cb: (error: unknown, value?: string | null) => void): unknown;
  setItem(key: string, value: string, cb: (error: unknown, ok?: boolean) => void): unknown;
  removeItem(key: string, cb: (error: unknown, ok?: boolean) => void): unknown;
};
/** Telegram's DeviceStorage as a KV (undefined without it). */
export function deviceStorageKV(storage: DeviceStorage | undefined): KV | undefined {
  if (!storage) return undefined;
  const call = <T>(run: (cb: (error: unknown, value?: T) => void) => unknown) => new Promise<T | undefined>((resolve, reject) => {
    try {
      run((error, value) => (error ? reject(error instanceof Error ? error : new Error(String(error))) : resolve(value)));
    } catch (error) {
      reject(error);
    }
  });
  return {
    get: async (key) => (await call<string | null>((cb) => storage.getItem(key, cb))) ?? null,
    set: async (key, value) => void (await call<boolean>((cb) => storage.setItem(key, value, cb))),
    remove: async (key) => void (await call<boolean>((cb) => storage.removeItem(key, cb))),
  };
}
/** localStorage (or any Storage) as a KV. */
export function storageKV(storage: Pick<Storage, "getItem" | "setItem" | "removeItem">): KV {
  return {
    get: async (key) => storage.getItem(key),
    set: async (key, value) => storage.setItem(key, value),
    remove: async (key) => storage.removeItem(key),
  };
}
/** In memory (tests; and a device with neither). */
export function memoryKV(): KV & { dump(): Map<string, string> } {
  const items = new Map<string, string>();
  return { get: async (key) => items.get(key) ?? null, set: async (key, value) => void items.set(key, value), remove: async (key) => void items.delete(key), dump: () => items };
}

/** The snapshot fields kept: its own, as the relay returned them; never the conversation's turns. */
const SNAPSHOT_FIELDS = ["v", "sessionId", "title", "cwd", "updatedAt", "switches", "goal", "children", "feed", "unread", "needsYou", "lead", "settled", "remote", "pi", "launch", "accepting", "notify", "cost", "peek", "receivedAt", "ageMs", "relay"] as const;
const SUMMARY_FIELDS = ["sessionId", "title", "updatedAt", "online", "needsYou", "counts", "unread", "cost", "receivedAt", "ageMs", "relay"] as const;
const pick = <T extends object>(value: T, fields: readonly string[]) => Object.fromEntries(fields.filter((field) => (value as Record<string, unknown>)[field] !== undefined).map((field) => [field, (value as Record<string, unknown>)[field]]));
/** What of a snapshot may be kept on the device. */
export function cacheableSnapshot(snapshot: Snapshot): Snapshot {
  const kept = pick(snapshot, SNAPSHOT_FIELDS) as Snapshot;
  if (kept.lead) kept.lead = { busy: !!kept.lead.busy };
  return kept;
}
export const cacheableList = (list: readonly SessionSummary[]): SessionSummary[] => list.map((row) => pick(row, SUMMARY_FIELDS) as SessionSummary);

type Slot = { key: string; at: number; bytes: number };
type Index = { v: 1; user: number; list?: Slot; sessions: Array<Slot & { id: string }> };
export type Cached<T> = { data: T; at: number };
const bytes = (text: string) => new TextEncoder().encode(text).length;

export class SnapshotCache {
  private readonly kv: KV;
  private readonly user: number | undefined;
  private readonly now: () => number;
  /** Writes one after another (each reads and writes the index). */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(kv: KV, user: number | undefined, now: () => number = Date.now) {
    this.kv = kv;
    this.user = typeof user === "number" && Number.isSafeInteger(user) ? user : undefined;
    this.now = now;
  }

  private key(what: string): string {
    return `flock-cache:${this.user}:${what}`;
  }

  /** The index, this user's; another user's (a mismatch) is cleared with all its entries. */
  private async index(): Promise<Index | undefined> {
    if (this.user === undefined) return undefined;
    let index: Index | undefined;
    try {
      const raw = JSON.parse((await this.kv.get(INDEX_KEY)) ?? "null");
      if (raw?.v === CACHE_VERSION && typeof raw.user === "number" && Array.isArray(raw.sessions)) index = raw as Index;
    } catch {}
    // rv-61: another user's entries go first, all of them (with retries); until then nothing is read or written.
    if (index && index.user !== this.user) {
      if (!(await this.wipeAll(index))) return undefined;
      index = undefined;
    }
    return index ?? { v: 1, user: this.user, sessions: [] };
  }

  /**
   * rv-61: every entry of the index removed, then the index. A removal that fails stays indexed (the index rewritten
   * with only those) for the next try; true only when all is gone.
   */
  private async wipe(index: Index | undefined): Promise<boolean> {
    if (!index) {
      try {
        await this.kv.remove(INDEX_KEY);
        return true;
      } catch {
        return false;
      }
    }
    let list: Slot | undefined;
    const sessions: Index["sessions"] = [];
    if (index.list) await this.kv.remove(index.list.key).catch(() => (list = index.list));
    for (const slot of index.sessions ?? []) await this.kv.remove(slot.key).catch(() => sessions.push(slot));
    try {
      if (list || sessions.length) {
        await this.kv.set(INDEX_KEY, JSON.stringify({ ...index, sessions, ...(list ? { list } : { list: undefined }) }));
        return false;
      }
      await this.kv.remove(INDEX_KEY);
      return true;
    } catch {
      return false;
    }
  }

  /** A wipe with a few retries (a transient failure of the device's storage). */
  private async wipeAll(index: Index | undefined, tries = 3): Promise<boolean> {
    let left = index;
    for (let i = 0; i < tries; i++) {
      if (await this.wipe(left)) return true;
      left = await this.rawIndex();
    }
    return false;
  }

  /** The index as stored, whoever's (for a wipe). */
  private async rawIndex(): Promise<Index | undefined> {
    try {
      const raw = JSON.parse((await this.kv.get(INDEX_KEY)) ?? "null");
      return raw && Array.isArray(raw.sessions) ? (raw as Index) : undefined;
    } catch {
      return undefined;
    }
  }

  private async read<T>(slot: Slot | undefined): Promise<Cached<T> | undefined> {
    if (!slot) return undefined;
    try {
      const raw = JSON.parse((await this.kv.get(slot.key)) ?? "null");
      if (raw?.v !== CACHE_VERSION || raw.user !== this.user || typeof raw.at !== "number" || raw.data === undefined) return undefined;
      return { data: raw.data as T, at: raw.at };
    } catch {
      return undefined;
    }
  }

  /** What is cached for this user (nothing for another, or without a user). */
  async load(): Promise<{ list?: Cached<SessionSummary[]>; sessions: Map<string, Cached<Snapshot>> }> {
    const sessions = new Map<string, Cached<Snapshot>>();
    try {
      const index = await this.serial(() => this.index());
      if (!index) return { sessions };
      const list = await this.read<SessionSummary[]>(index.list);
      for (const slot of index.sessions) {
        const found = await this.read<Snapshot>(slot);
        if (found) sessions.set(slot.id, found);
      }
      return { ...(list && Array.isArray(list.data) ? { list } : {}), sessions };
    } catch {
      return { sessions };
    }
  }

  saveList(list: readonly SessionSummary[]): Promise<void> {
    return this.serial(async () => {
      const index = await this.index();
      if (!index) return;
      const key = this.key("list");
      const value = JSON.stringify({ v: CACHE_VERSION, user: this.user, at: this.now(), data: cacheableList(list) });
      await this.put(index, { key, at: this.now(), bytes: bytes(value) }, value, (slot) => (index.list = slot));
    }).catch(() => {});
  }

  saveSession(id: string, snapshot: Snapshot): Promise<void> {
    return this.serial(async () => {
      const index = await this.index();
      if (!index) return;
      const key = this.key(`s:${encodeURIComponent(id)}`);
      const value = JSON.stringify({ v: CACHE_VERSION, user: this.user, at: this.now(), data: cacheableSnapshot(snapshot) });
      await this.put(index, { key, at: this.now(), bytes: bytes(value) }, value, (slot) => {
        index.sessions = [...index.sessions.filter((item) => item.id !== id), { ...slot, id }];
      });
    }).catch(() => {});
  }

  /** Settings › Clear cache: every entry and the index; true only once all is gone (a failed one stays indexed for the next Clear). */
  clear(): Promise<boolean> {
    return this.serial(async () => this.wipeAll(await this.rawIndex())).catch(() => false);
  }

  /** MA-19: these sessions off this device: their snapshots and their rows in the cached list; false when storage failed. */
  forget(ids: readonly string[]): Promise<boolean> {
    return this.serial(async () => {
      const index = await this.index();
      if (!index) return true;
      const gone = new Set(ids);
      for (const slot of index.sessions.filter((item) => gone.has(item.id))) await this.kv.remove(slot.key);
      index.sessions = index.sessions.filter((item) => !gone.has(item.id));
      const list = await this.read<SessionSummary[]>(index.list);
      if (index.list && list && Array.isArray(list.data) && list.data.some((row) => gone.has(row.sessionId))) {
        // Its time stays: the rows left are as old as they were.
        const value = JSON.stringify({ v: CACHE_VERSION, user: this.user, at: list.at, data: list.data.filter((row) => !gone.has(row.sessionId)) });
        await this.kv.set(index.list.key, value);
        index.list = { ...index.list, bytes: bytes(value) };
      }
      await this.kv.set(INDEX_KEY, JSON.stringify(index));
      return true;
    }).catch(() => false);
  }

  /** Writes one entry, then evicts the oldest sessions (count, then bytes); one bigger than the cap alone isn't kept. */
  private async put(index: Index, slot: Slot, value: string, place: (slot: Slot) => void): Promise<void> {
    const indexBytes = 512;
    if (slot.bytes + indexBytes > CACHE_MAX_BYTES) return;
    place(slot);
    const total = () => (index.list?.bytes ?? 0) + index.sessions.reduce((sum, item) => sum + item.bytes, 0) + bytes(JSON.stringify(index));
    const evicted: string[] = [];
    index.sessions.sort((a, b) => a.at - b.at);
    while (index.sessions.length > CACHE_SESSIONS_MAX || (total() > CACHE_MAX_BYTES && index.sessions.length && index.sessions[0].key !== slot.key)) {
      evicted.push(index.sessions.shift()!.key);
    }
    if (total() > CACHE_MAX_BYTES) return;
    for (const key of evicted) await this.kv.remove(key).catch(() => {});
    await this.kv.set(slot.key, value);
    await this.kv.set(INDEX_KEY, JSON.stringify(index));
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }
}
