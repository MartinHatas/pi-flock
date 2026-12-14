/**
 * rv-48: a value kept in memory, on this device (localStorage) and in Telegram's CloudStorage, by key: the drafts
 * (comments.ts) and the quick actions (chips.ts). The rule: **no cloud write before a successful cloud read** in this
 * session. Until Telegram has answered, changes go to the device and wait (pending); once it answers, the newer copy
 * wins (`savedAt`): Telegram's is kept on the device too, or the device's goes up. A failed read is said, and tried again
 * at the next change. A failed write or clear is said; the device copy stays. A cleared value leaves a marker on the
 * device (when), so an older copy from anywhere never comes back.
 *
 * rv-49: a read that doesn't answer in READ_TIMEOUT_MS counts as failed. After a failed read a fresh device can choose
 * "this device only" for a key: its changes stay on the device, never uploaded until a good read, then merged as above.
 */

/** Telegram's CloudStorage (Bot API 6.9+): callbacks with an error first. */
export type CloudLike = {
  getItem(key: string, cb: (error: unknown, value?: string) => void): void;
  setItem(key: string, value: string, cb?: (error: unknown, ok?: boolean) => void): void;
  removeItem?(key: string, cb?: (error: unknown, ok?: boolean) => void): void;
};
export type LocalLike = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

/** A stored value and when it was saved; none: cleared then. */
export type Entry<T> = { savedAt: number; value?: T };
export type SyncedCodec<T> = {
  /** The stored text of an entry (a cleared one: its marker). */
  encode(entry: Entry<T>): string;
  /** A stored text read back; none: garbage, or expired. */
  decode(raw: string, now: number): Entry<T> | undefined;
  /** Gone by now (it is removed wherever it is read). */
  expired?(entry: Entry<T>, now: number): boolean;
  /** What each failure says. */
  notes?: { tooLong?: string };
};
/** CloudStorage holds at most this many characters per value. */
export const CLOUD_VALUE_MAX = 4096;
/** rv-49: how long Telegram's storage gets to answer a read. */
export const READ_TIMEOUT_MS = 5_000;
export type SyncedOptions<T> = { cloud?: CloudLike; local?: LocalLike; now: () => number; changed: () => void; codec: SyncedCodec<T>; readTimeoutMs?: number };
const DEVICE_ONLY = "On this device only until Telegram's storage answers.";

export class SyncedStore<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly cloudRead = new Map<string, "reading" | "ok" | "failed">();
  private readonly notes = new Map<string, string>();
  private readonly asked = new Set<string>();
  /** wo-18: keys this device had a copy of (a value, or a cleared marker) when it loaded them. */
  private readonly hadLocal = new Set<string>();
  /** rv-49: keys the user chose to keep on this device after a failed read. */
  private readonly deviceOnly = new Set<string>();
  private readonly o: SyncedOptions<T>;
  constructor(o: SyncedOptions<T>) {
    this.o = o;
  }

  /** The value, unless cleared or expired (an expired one goes everywhere). */
  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (entry && this.o.codec.expired?.(entry, this.o.now())) {
      this.entries.delete(key);
      this.removeLocal(key);
      // Telegram's goes too once it has been read (ours is then the newest): never a newer copy unread.
      if (this.cloudRead.get(key) === "ok") this.removeCloud(key);
      return undefined;
    }
    return entry?.value;
  }

  note(key: string): string | undefined {
    return this.notes.get(key);
  }

  /** Read once: the device copy at once, then Telegram's (merged when it answers). */
  load(key: string): void {
    if (this.asked.has(key)) return;
    this.asked.add(key);
    const raw = this.readLocal(key);
    if (raw) {
      const entry = this.o.codec.decode(raw, this.o.now());
      if (entry) {
        this.entries.set(key, entry);
        this.hadLocal.add(key);
      } else this.removeLocal(key);
    }
    this.readCloud(key);
  }

  /**
   * wo-18: may it be changed now: Telegram's storage has answered this session, or this device has a copy of its own
   * (rv-48: its changes wait there), or there is no Telegram storage. A fresh device waits: an edit on top of nothing
   * would replace what Telegram has.
   */
  ready(key: string): boolean {
    this.load(key);
    return !this.o.cloud || this.cloudRead.get(key) === "ok" || this.hadLocal.has(key) || this.deviceOnly.has(key);
  }

  /** rv-49: can't be changed, and Telegram's read failed or timed out: "this device only" is the way out. */
  stuck(key: string): boolean {
    return !this.ready(key) && this.cloudRead.get(key) === "failed";
  }

  /** rv-49: changes stay on this device until Telegram's storage answers (asked again at each change and Retry). */
  useDeviceOnly(key: string): void {
    if (!this.stuck(key)) return;
    this.deviceOnly.add(key);
    this.notes.set(key, DEVICE_ONLY);
    this.o.changed();
  }

  /** Ask Telegram again (a failed read; rv-49: or one still out, it may never answer). */
  retry(key: string): void {
    const asked = this.asked.has(key);
    this.load(key);
    if (asked && this.cloudRead.get(key) !== "ok") this.readCloud(key);
  }

  /**
   * A change (none: cleared): on the device now; to Telegram once it has been read this session. Refused (false) on a
   * fresh device until Telegram has answered (wo-18).
   */
  set(key: string, value: T | undefined): boolean {
    if (!this.ready(key)) {
      this.notes.set(key, "Waiting for Telegram storage…");
      // Asked again now (its failure says so).
      if (this.cloudRead.get(key) !== "reading") this.readCloud(key);
      this.o.changed();
      return false;
    }
    const entry: Entry<T> = { savedAt: this.o.now(), ...(value !== undefined ? { value } : {}) };
    this.entries.set(key, entry);
    if (this.notes.get(key) !== DEVICE_ONLY) this.notes.delete(key);
    this.writeLocal(key, entry);
    if (this.cloudRead.get(key) === "ok") this.upload(key, entry);
    // Not read yet (or it failed): it waits; a failed read is tried again now.
    else if (this.cloudRead.get(key) !== "reading") this.readCloud(key);
    this.o.changed();
    return true;
  }

  private readCloud(key: string): void {
    const cloud = this.o.cloud;
    if (!cloud) return void this.cloudRead.set(key, "ok");
    this.cloudRead.set(key, "reading");
    const failed = (why: string) => {
      // A good answer (this read's or a later one's) stands.
      if (this.cloudRead.get(key) === "ok") return;
      this.cloudRead.set(key, "failed");
      // wo-18: a fresh device can't change anything yet; one with its own copy (or "this device only") keeps its changes there.
      if (this.deviceOnly.has(key)) this.notes.set(key, DEVICE_ONLY);
      else this.notes.set(key, this.hadLocal.has(key) ? `Couldn't read from Telegram (${why}): changes stay on this device until it answers.` : `Waiting for Telegram storage… (${why}): nothing can change until it answers.`);
      this.o.changed();
    };
    // rv-49: a callback that never comes counts as a failure (a late good answer is still taken).
    const timer = setTimeout(() => failed("no answer"), this.o.readTimeoutMs ?? READ_TIMEOUT_MS);
    cloud.getItem(key, (error, raw) => {
      clearTimeout(timer);
      if (error) return failed(String(error));
      this.cloudRead.set(key, "ok");
      this.deviceOnly.delete(key);
      const said = this.notes.get(key);
      if (said?.startsWith("Couldn't read") || said?.startsWith("Waiting") || said === DEVICE_ONLY) this.notes.delete(key);
      const theirs = raw ? this.o.codec.decode(raw, this.o.now()) : undefined;
      // Garbage or expired there: it goes.
      if (raw && !theirs) this.removeCloud(key);
      const mine = this.entries.get(key);
      if (theirs && (!mine || theirs.savedAt > mine.savedAt)) {
        // Telegram's is newer: it is the value, and kept on the device too.
        if (theirs.value === undefined) this.entries.delete(key);
        else this.entries.set(key, theirs);
        this.writeLocal(key, theirs);
      } else if (mine && (!theirs || mine.savedAt > theirs.savedAt)) this.upload(key, mine);
      this.o.changed();
    });
  }

  private upload(key: string, entry: Entry<T>): void {
    const failed = (said: string) => (error: unknown) => {
      if (!error) return;
      this.notes.set(key, said.replace("%s", String(error)));
      this.o.changed();
    };
    if (entry.value === undefined) return this.removeCloud(key, failed("Couldn't clear on Telegram (%s): cleared on this device."));
    const text = this.o.codec.encode(entry);
    if (text.length > CLOUD_VALUE_MAX) return void this.notes.set(key, this.o.codec.notes?.tooLong ?? "Too long to keep on Telegram: kept on this device only.");
    this.o.cloud?.setItem(key, text, failed("Couldn't save to Telegram (%s): kept on this device only."));
  }

  private readLocal(key: string): string | null | undefined {
    try {
      return this.o.local?.getItem(key);
    } catch {
      return undefined; // No device storage: Telegram's alone.
    }
  }
  private writeLocal(key: string, entry: Entry<T>): void {
    try {
      this.o.local?.setItem(key, this.o.codec.encode(entry));
    } catch {
      this.notes.set(key, "Couldn't save on this device: kept until the app closes.");
    }
  }
  private removeLocal(key: string): void {
    try {
      this.o.local?.removeItem(key);
    } catch {}
  }
  private removeCloud(key: string, done?: (error: unknown) => void): void {
    if (this.o.cloud?.removeItem) this.o.cloud.removeItem(key, done);
    else this.o.cloud?.setItem(key, "", done);
  }
}
