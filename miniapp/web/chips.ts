import { SyncedStore, type CloudLike, type LocalLike, type SyncedCodec } from "./synced.ts";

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
/** `bioApprovals` (MA-6): "Require biometrics for approvals" (guard.ts); off when absent. */
export type ChipSet = { v: 1; savedAt: number; sendNow: boolean; chips: Chip[]; bioApprovals?: boolean };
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
export const resetChips = (set: ChipSet, now: number): ChipSet => ({ ...defaultChips(now), sendNow: set.sendNow, ...(set.bioApprovals ? { bioApprovals: true } : {}) });

export const encodeChips = (set: ChipSet) => JSON.stringify(set);
/** A saved set (`v: 1`), its invalid chips dropped; anything else is none. */
export function decodeChips(raw: string | null | undefined): ChipSet | undefined {
  try {
    const value = JSON.parse(raw ?? "") as Partial<ChipSet>;
    if (value.v !== 1 || typeof value.savedAt !== "number" || !Array.isArray(value.chips)) return undefined;
    const chips = value.chips.filter((chip): chip is Chip => typeof chip?.id === "string" && typeof chip.label === "string" && typeof chip.text === "string" && !validateChip(chip)).slice(0, CHIPS_MAX);
    return { v: 1, savedAt: value.savedAt, sendNow: value.sendNow === true, chips, ...(value.bioApprovals === true ? { bioApprovals: true } : {}) };
  } catch {
    return undefined;
  }
}

export const CHIPS_KEY = "flock_chips";
const chipCodec: SyncedCodec<ChipSet> = {
  encode: (entry) => encodeChips({ ...(entry.value ?? defaultChips(0)), savedAt: entry.savedAt }),
  decode: (raw) => {
    const set = decodeChips(raw);
    return set ? { savedAt: set.savedAt, value: set } : undefined;
  },
};

/**
 * The chips, in memory, on this device and in CloudStorage (rv-48, synced.ts: no cloud write before a cloud read, the
 * newer copy wins and Telegram's is kept on the device too; failures said). Nothing saved yet: the defaults.
 */
export class ChipStore {
  private readonly store: SyncedStore<ChipSet>;
  constructor(o: { cloud?: CloudLike; local?: LocalLike; now: () => number; changed: () => void; readTimeoutMs?: number }) {
    this.store = new SyncedStore({ ...o, codec: chipCodec });
  }

  get(): ChipSet {
    return this.store.get(CHIPS_KEY) ?? defaultChips(0);
  }

  note(): string | undefined {
    return this.store.note(CHIPS_KEY);
  }

  load(): void {
    this.store.load(CHIPS_KEY);
  }

  /** Refused (false) on a fresh device until Telegram's storage has answered (wo-18). */
  set(next: ChipSet): boolean {
    return this.store.set(CHIPS_KEY, next);
  }

  /** May the chips be edited now (wo-18; synced.ts ready). */
  ready(): boolean {
    return this.store.ready(CHIPS_KEY);
  }

  /** rv-49: Telegram's read failed or timed out: "this device only" is offered. */
  stuck(): boolean {
    return this.store.stuck(CHIPS_KEY);
  }
  useDeviceOnly(): void {
    this.store.useDeviceOnly(CHIPS_KEY);
  }
  retry(): void {
    this.store.retry(CHIPS_KEY);
  }
}

/**
 * rv-48: where a send is tracked: the bar it was made from shows it (sending, done, an error with Retry). A steer made
 * on a child screen (a chip about the child) has a key of its own there.
 */
export const chipSendKey = (sessionId: string, body: { kind: "steer"; text: string } | { kind: "order"; child: string; text: string }, child?: string) =>
  body.kind === "order" ? `${sessionId}:order:${body.child}` : child ? `${sessionId}:steer:${child}` : `${sessionId}:steer`;
/** The sends a compose bar shows the outcome of, newest first: its own, a chip's about the child, the lead's stop. */
export const barKeys = (sessionId: string, target: { kind: "steer" } | { kind: "order"; child: string }) =>
  target.kind === "order" ? [`${sessionId}:order:${target.child}`, `${sessionId}:steer:${target.child}`, `${sessionId}:close:${target.child}`, `${sessionId}:stop`] : [`${sessionId}:steer`, `${sessionId}:stop`];

/** rv-48: the send confirm, within Telegram's 256 characters: the chip and its recipient first (both cut if they must be), then as much of the text as fits. */
export function chipConfirmText(said: string, to: string, text: string): string {
  const cutTo = (value: string, max: number) => ([...value].length <= max ? value : `${[...value].slice(0, max - 1).join("")}…`);
  const head = `Send “${cutTo(said, 60)}” to ${cutTo(to, 60)}?`;
  const room = 256 - head.length - 2;
  const body = cutTo(text.replace(/\s+/g, " ").trim(), Math.max(0, room));
  return body ? `${head}\n\n${body}` : head;
}
