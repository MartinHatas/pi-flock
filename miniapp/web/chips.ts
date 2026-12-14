import type { CloudLike, LocalLike } from "./comments.ts";

/**
 * MA-4: quick actions, without a DOM (test/miniapp-chips.test.ts): chips above the compose box that send plain text
 * through the existing actions (a steer to the lead, an order to a child): no new powers, every policy decision stays
 * the lead's. Placeholders are filled at send time; the editor's limits; storage like the drafts' (comments.ts): the
 * device and CloudStorage, versioned, a failure said.
 */

/** `lead`: a steer to the lead (on the session); `child-order`: an order to the child; `lead-about-child`: a steer to the lead (on a child). */
export type ChipTarget = "lead" | "child-order" | "lead-about-child";
export type Chip = { id: string; label: string; text: string; target: ChipTarget };
/** `sendNow`: a tap sends (after a confirm) instead of filling the compose box. */
export type ChipSet = { v: 1; savedAt: number; sendNow: boolean; chips: Chip[] };
export const CHIPS_MAX = 12;
export const CHIP_LABEL_MAX = 24;
export const CHIP_TEXT_MAX = 1000;
export const CHIP_TARGETS: readonly ChipTarget[] = ["lead", "child-order", "lead-about-child"];
export const TARGET_LABEL: Record<ChipTarget, string> = { lead: "The lead", "child-order": "Order the child", "lead-about-child": "The lead, about the child" };
const PLACEHOLDERS = ["child", "session", "commit"] as const;
type Context = { session: string; child?: string; commit?: string };

export const DEFAULT_CHIPS: readonly Chip[] = [
  { id: "merge-green", label: "Merge on green", text: "Merge the finished children whose tests are green.", target: "lead" },
  { id: "push-release", label: "Push + release", text: "Push and cut a release, if it is time for one.", target: "lead" },
  { id: "pause", label: "Pause after this order", text: "Pause the children after their current orders.", target: "lead" },
  { id: "status", label: "Status summary", text: "Give me a short status summary.", target: "lead" },
  { id: "merge-child", label: "Merge {child} on green", text: "Merge {child} if its tests are green.", target: "lead-about-child" },
  { id: "findings-child", label: "Send findings to {child}", text: "Send the latest review findings to {child} as a fix order.", target: "lead-about-child" },
];
export const defaultChips = (now: number): ChipSet => ({ v: 1, savedAt: now, sendNow: false, chips: DEFAULT_CHIPS.map((chip) => ({ ...chip })) });

/** `text` with its placeholders filled; an unknown one, or one this place has no value for, is refused. */
export function fillChip(text: string, ctx: Context): { text: string } | { error: string } {
  for (const [, name] of text.matchAll(/\{(\w*)\}/g)) {
    if (!(PLACEHOLDERS as readonly string[]).includes(name)) return { error: `unknown placeholder {${name}}: use {child}, {session} or {commit}` };
    if (!valueOf(name as (typeof PLACEHOLDERS)[number], ctx)) return { error: `{${name}} isn't known here` };
  }
  return { text: text.replace(/\{(child|session|commit)\}/g, (_match, name: (typeof PLACEHOLDERS)[number]) => valueOf(name, ctx)!) };
}
const valueOf = (name: (typeof PLACEHOLDERS)[number], ctx: Context) => (name === "commit" ? ctx.commit?.slice(0, 7) : ctx[name]);

/** A chip's label as shown (its placeholders filled where they can be). */
export const chipLabel = (chip: Chip, ctx: Context) => {
  const filled = fillChip(chip.label, ctx);
  return "text" in filled ? filled.text : chip.label;
};

/** What a chip sends, as an action body (the app's existing `steer` / `order`), or why it can't here. */
export function chipAction(chip: Chip, ctx: Context): { body: { kind: "steer"; text: string } | { kind: "order"; child: string; text: string }; said: string } | { error: string } {
  if (chip.target !== "lead" && !ctx.child) return { error: "this chip is for a child: open one" };
  const filled = fillChip(chip.text, ctx);
  if ("error" in filled) return filled;
  const said = chipLabel(chip, ctx);
  return chip.target === "child-order" ? { body: { kind: "order", child: ctx.child!, text: filled.text }, said: `${said} → ${ctx.child}` } : { body: { kind: "steer", text: filled.text }, said };
}

/** The chips of a place: the session's (to the lead) or a child's. */
export const chipsFor = (set: ChipSet, scope: "session" | "child") => set.chips.filter((chip) => (scope === "session" ? chip.target === "lead" : chip.target !== "lead"));

/** A tap fills the compose box (editable); a long press, or any tap with `sendNow`, sends after a confirm. */
export const chipGesture = (gesture: "tap" | "press", sendNow: boolean): "fill" | "confirm-send" => (gesture === "press" || sendNow ? "confirm-send" : "fill");

/** Why the editor can't save it, if it can't. */
export function validateChip(chip: Chip): string | undefined {
  if (!chip.label.trim()) return "label is required";
  if ([...chip.label].length > CHIP_LABEL_MAX) return `label: at most ${CHIP_LABEL_MAX} characters`;
  if (!chip.text.trim()) return "text is required";
  if ([...chip.text].length > CHIP_TEXT_MAX) return `text: at most ${CHIP_TEXT_MAX} characters`;
  if (!CHIP_TARGETS.includes(chip.target)) return "target must be the lead, the child, or the lead about the child";
  for (const [, name] of `${chip.label} ${chip.text}`.matchAll(/\{(\w*)\}/g)) {
    if (!(PLACEHOLDERS as readonly string[]).includes(name)) return `unknown placeholder {${name}}: use {child}, {session} or {commit}`;
    if (name === "child" && chip.target === "lead") return "{child} only works on a child chip";
  }
  return undefined;
}

export function addChip(set: ChipSet, chip: Chip, now: number): ChipSet | { error: string } {
  if (set.chips.length >= CHIPS_MAX) return { error: `at most ${CHIPS_MAX} chips: delete one first` };
  const problem = validateChip(chip);
  return problem ? { error: problem } : { ...set, savedAt: now, chips: [...set.chips, chip] };
}
export function updateChip(set: ChipSet, chip: Chip, now: number): ChipSet | { error: string } {
  const problem = validateChip(chip);
  return problem ? { error: problem } : { ...set, savedAt: now, chips: set.chips.map((item) => (item.id === chip.id ? chip : item)) };
}
export const removeChip = (set: ChipSet, id: string, now: number): ChipSet => ({ ...set, savedAt: now, chips: set.chips.filter((chip) => chip.id !== id) });
export function moveChip(set: ChipSet, id: string, by: -1 | 1, now: number): ChipSet {
  const from = set.chips.findIndex((chip) => chip.id === id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= set.chips.length) return set;
  const chips = [...set.chips];
  [chips[from], chips[to]] = [chips[to], chips[from]];
  return { ...set, savedAt: now, chips };
}
export const resetChips = (set: ChipSet, now: number): ChipSet => ({ ...defaultChips(now), sendNow: set.sendNow });

export const encodeChips = (set: ChipSet) => JSON.stringify(set);
/** A saved set (`v: 1`), its invalid chips dropped; anything else is none. */
export function decodeChips(raw: string | null | undefined): ChipSet | undefined {
  try {
    const value = JSON.parse(raw ?? "") as Partial<ChipSet>;
    if (value.v !== 1 || typeof value.savedAt !== "number" || !Array.isArray(value.chips)) return undefined;
    const chips = value.chips.filter((chip): chip is Chip => typeof chip?.id === "string" && typeof chip.label === "string" && typeof chip.text === "string" && !validateChip(chip)).slice(0, CHIPS_MAX);
    return { v: 1, savedAt: value.savedAt, sendNow: value.sendNow === true, chips };
  } catch {
    return undefined;
  }
}

/** CloudStorage holds at most this many characters per value. */
const CLOUD_VALUE_MAX = 4096;
export const CHIPS_KEY = "flock_chips";

/**
 * The chips, in memory, on this device and in CloudStorage (as the drafts, comments.ts DraftStore): every change goes
 * to both; a CloudStorage failure (or a set too long for it) is said in `note` and the device copy stays; on load the
 * newer copy wins.
 */
export class ChipStore {
  private set_: ChipSet;
  private asked = false;
  private note_?: string;
  private readonly o: { cloud?: CloudLike; local?: LocalLike; now: () => number; changed: () => void };
  constructor(o: { cloud?: CloudLike; local?: LocalLike; now: () => number; changed: () => void }) {
    this.o = o;
    this.set_ = defaultChips(0);
  }

  get(): ChipSet {
    return this.set_;
  }

  note(): string | undefined {
    return this.note_;
  }

  load(): void {
    if (this.asked) return;
    this.asked = true;
    const take = (raw: string | null | undefined) => {
      const found = decodeChips(raw);
      if (found && found.savedAt > this.set_.savedAt) {
        this.set_ = found;
        this.o.changed();
      }
    };
    try {
      take(this.o.local?.getItem(CHIPS_KEY));
    } catch {} // No device storage: CloudStorage's alone.
    this.o.cloud?.getItem(CHIPS_KEY, (error, value) => (error ? undefined : take(value)));
  }

  set(next: ChipSet): void {
    this.set_ = next;
    this.note_ = undefined;
    const text = encodeChips(next);
    try {
      this.o.local?.setItem(CHIPS_KEY, text);
    } catch {
      this.note_ = "Couldn't save on this device: kept until the app closes.";
    }
    if (text.length > CLOUD_VALUE_MAX) this.note_ = "Too long to keep on Telegram: kept on this device only.";
    else this.o.cloud?.setItem(CHIPS_KEY, text, (error) => {
      if (!error) return;
      this.note_ = `Couldn't save to Telegram (${String(error)}): kept on this device only.`;
      this.o.changed();
    });
    this.o.changed();
  }
}
