import { ArtifactStore } from "./artifacts.ts";
import { deviceStorageKV, memoryKV, SnapshotCache, storageKV } from "./cache.ts";
import { ChipStore } from "./chips.ts";
import { type DraftComment, DraftStore } from "./comments.ts";
import { LaunchTracks } from "./launch.ts";
import { actBlocked, type ConversationState, focusFrom, needsCards, type Outgoing, PruneTracks, type Remembered, type Route, startRoutes, takesActions } from "./model.ts";
import { type Loaded } from "./open-flow.ts";
import { nearBottom, NewMessages, type OpenAt, ScrollMemory } from "./scroll.ts";
import { supports, tg } from "./tg.ts";
import { type RelayStamp, type SessionSummary, type Snapshot } from "../shared/snapshot.ts";

// MA-R1: the app's shared state and singletons, one owner each; what other modules reassign goes through a setter
// (or the `health` holder). The shell registers its own functions here at boot (`registerShell`).
export const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16)));

// ── MA-R1: the shell (app.ts), registered at boot: what screens call without importing it ──
type ShellFns = { render(moved?: boolean): void; afterLoad(): void; landFocus(): void; go(route: Route): void; back(): void; replace(route: Route): void };
const shell = {} as ShellFns;
export function registerShell(fns: ShellFns): void {
  Object.assign(shell, fns);
}
export const render = (moved?: boolean) => shell.render(moved);
export const afterLoad = () => shell.afterLoad();
export const landFocus = () => shell.landFocus();
export const go = (route: Route) => shell.go(route);
export const back = () => shell.back();
export const replace = (route: Route) => shell.replace(route);

// ── State ──
export const deepLink = startRoutes(location.search, tg?.initDataUnsafe?.start_param);
/** MA-3: a Telegram message's `📲 Open in app` for a card: found (scrolled to, highlighted) once the data is in. */
export let cardFocus = (() => {
  const focus = focusFrom(location.search);
  return focus?.kind === "card" ? focus : undefined;
})();
export function setCardFocus(focus: typeof cardFocus): void {
  cardFocus = focus;
}
export const state = {
  // rv-47: a review's link waits on its session (settled since, its held report is gone) before it opens anything.
  stack: (cardFocus?.report ? [{ view: "tabs", tab: "sessions" }, { view: "session", id: cardFocus.sessionId, seg: "children", auto: true }] : deepLink) as Route[],
  /** The opening route was decided (deep link, or once data and prefs are in). */
  placed: deepLink.length > 1 || !!cardFocus,
  list: { loading: true } as Loaded<SessionSummary[]>,
  sessions: new Map<string, Loaded<Snapshot>>(),
  denied: !tg?.initData,
  network: true,
  refreshing: false,
  live: "connecting" as "connecting" | "live" | "polling" | "offline",
  seenNeeds: undefined as Set<string> | undefined,
  prefs: undefined as Remembered | undefined,
  prefsLoaded: false,
  /** MA-1: each session's conversation as fetched (pages) and grown from its snapshots' `lead.recent` (model.ts). */
  conversation: new Map<string, ConversationState>(),
  /** MA-1: the newest lead reply seen in the Lead segment (or there when first loaded). */
  leadSeen: new Map<string, number>(),
  /** rv-45 6: lead replies (by key) not seen in the Lead segment yet: its badge. */
  unseen: new Map<string, Set<string>>(),
  /** rv-45: my messages on their way from the app (grey bubbles until the stored one replaces them), by session. */
  outbox: new Map<string, Array<Outgoing & { key: string; at: number }>>(),
};
/** MA-1: scroll the Lead segment to its newest message after the next render (opened, or a reply came in). */
export let leadToBottom = false;
export function setLeadToBottom(on: boolean): void {
  leadToBottom = on;
}
// ── The session screen as an app shell (scroll.ts) ──
// One page scroll: the header and segments sticky at the top, the compose bar fixed at the bottom. Not an inner scroll
// container: in Telegram's iOS and Android WebViews a nested scroller fights the swipe-down-to-minimize gesture and the
// rubber band, loses momentum scrolling and needs its own keyboard handling; the page scroll gets all of that right.
export const scrollMemory = new ScrollMemory();
export const newMessages = new NewMessages();
export const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
export const pageHeight = () => document.documentElement.scrollHeight;
export const atBottom = () => nearBottom(window.scrollY, window.innerHeight, pageHeight());
/** The Lead segment scrolled more than a screen from its top: "⤒ Earlier" shows. */
export let farFromTop = false;
export function setFarFromTop(far: boolean): void {
  farFromTop = far;
}
/** Where the open session's segment was left (for this visit). */
export function saveSessionPlace(route: Route): void {
  if (route.view === "session" && !route.auto) scrollMemory.save(route.id, route.seg, { y: window.scrollY, atBottom: atBottom() });
}
/** Scrolls to where a segment opens (at once: never a frame at the wrong place). */
export function scrollToPlace(at: OpenAt): void {
  window.scrollTo(0, at === "bottom" ? pageHeight() : at === "top" ? 0 : at);
}
// ── MA-7: health, from what already flows (the relay's stamps and events, the stream, the actions) ──
/** When the relay last heard from each Pi, on this clock (its `ageMs` taken off now: no clock skew). */
export const heard = new Map<string, number>();
/** MA-R1: what Health says of the relay and the stream (one holder: the shell and the actions write it). */
export const health = {
  relayVersion: undefined as string | undefined,
  /** The live stream went down then (polling or offline since); undefined while it runs. */
  streamDownSince: undefined as number | undefined,
  reconnects: 0,
  lastRoundTrip: undefined as { ms: number; said: string } | undefined,
};
/** An action's first send, by id: its round-trip once done. */
export const sentAt = new Map<string, number>();
export function noteHeard(id: string, stamp: RelayStamp): void {
  if (typeof stamp.ageMs === "number") heard.set(id, Date.now() - stamp.ageMs);
  if (stamp.relay?.version) health.relayVersion = stamp.relay.version;
}
export const ageOf = (id: string) => (heard.has(id) ? Date.now() - heard.get(id)! : undefined);
export const top = () => state.stack.at(-1)!;
export const summaryOf = (id: string) => state.list.data?.find((row) => row.sessionId === id);
// ── MA-15: opens instantly (cache.ts): the last list and opened sessions' snapshots on this device, this user's ──
export const deviceCache = new SnapshotCache(
  deviceStorageKV(supports("9.0") ? tg?.DeviceStorage : undefined) ?? (() => {
    try {
      return storageKV(window.localStorage);
    } catch {
      return memoryKV();
    }
  })(),
  tg?.initDataUnsafe?.user?.id,
);
/** When the shown data of a session was cached (it, or the list it came with); undefined once live. */
export const cachedAt = (id?: string) => (id ? state.sessions.get(id)?.cachedAt : undefined) ?? state.list.cachedAt;
export const isCached = (id: string) => cachedAt(id) !== undefined;
/** The app's start, and what it took to show data (from the cache or live) and live data (Settings › Health). */
export const openedAt = Date.now();
export const openMetrics: { firstMs?: number; firstFrom?: "cache" | "live"; liveMs?: number } = {};
/** Sessions opened in this visit (their snapshots are what the cache keeps). */
export const openedSessions = new Set<string>();
export const cacheSoon = new Map<string, ReturnType<typeof setTimeout>>();
/** Kept on the device a moment after the last change (a busy session changes often). */
export function cacheLater(key: string, save: () => void): void {
  if (cacheSoon.has(key)) return;
  cacheSoon.set(key, setTimeout(() => {
    cacheSoon.delete(key);
    save();
  }, 2_000));
}
/** rv-61: detail GETs on their way (a cached entry has data, so the map alone can't say). */
export const loadingSessions = new Set<string>();
/** Why a session takes no action now (MA-15: cached data, no relay, Pi offline, rv-54: publishing off), or undefined. */
export const blockedFor = (id: string) => actBlocked(!!summaryOf(id)?.online, state.network, takesActions(state.sessions.get(id)?.data), isCached(id));
export const loadedSessions = () => (state.list.data ?? []).map((summary) => ({ summary, snapshot: state.sessions.get(summary.sessionId)?.data }));
export const cards = () => needsCards(loadedSessions(), Date.now(), state.network, isCached);
export let flashKey: string | undefined;
export function setFlashKey(key: string | undefined): void {
  flashKey = key;
}
/** rv-58: Telegram has the app active: its `deactivated`/`activated` events, and `isActive` where the client has it. */
let tgActive = true;
export function setTgActive(active: boolean): void {
  tgActive = active;
}
export const telegramActive = () => tgActive && tg?.isActive !== false;

// ── M3: artifacts, fetched on demand ──
export type Spec = { what: "diff" | "report" | "timeline" | "conversation" | "pane"; child: string; commit?: string; eventAt?: number };
export const specKey = (sessionId: string, spec: Spec) => `fetch:${sessionId}|${spec.what}|${spec.child}|${spec.commit ?? ""}|${spec.eventAt ?? ""}`;
/** Fetched artifacts (artifacts.ts): kept a while, pruned and capped; failed downloads are errors to retry. */
export const store = new ArtifactStore();

// ── MA-4: quick actions (chips.ts): plain text through the existing steer and order, nothing more ──
export let chipStore!: ChipStore;
/** rv-66: built where main built it (after the action poll, before its load), not at import: it reads Telegram and storage. */
export function initChips(): void {
  chipStore = new ChipStore({
    cloud: tg?.CloudStorage && supports("6.9") ? tg.CloudStorage : undefined,
    local: (() => {
      try {
        return window.localStorage;
      } catch {
        return undefined;
      }
    })(),
    now: Date.now,
    // Never inside a render (a load from one may answer at once): right after it.
    changed: () => queueMicrotask(() => render()),
  });
}
/** rv-53: completion recorded by the action handler (actions' onChange), not by a render. */
export const launchTracks = new LaunchTracks();
export const pruneTracks = new PruneTracks();
/** The diff viewer's wrap and size, the user's (the prefs keep them). */
export const diffPrefs = { wrap: false, size: 12 };

// ── MA-2: draft comments on a diff (comments.ts): kept per (session, child, commit) in CloudStorage for 24 h ──
/**
 * rv-46: the drafts (comments.ts DraftStore): in memory, on this device and in CloudStorage; a failed CloudStorage
 * write or clear is said; expired ones go before they are shown or sent.
 */
export let drafts!: DraftStore;
/** rv-66: built where main built it (after the sheet's listeners, before the delegated handler), not at import: it reads Telegram and storage. */
export function initDrafts(): void {
  drafts = new DraftStore({
    cloud: tg?.CloudStorage && supports("6.9") ? tg.CloudStorage : undefined,
    local: (() => {
      try {
        return window.localStorage;
      } catch {
        return undefined;
      }
    })(),
    now: Date.now,
    // Never inside a render (a load from one may answer at once): right after it.
    changed: () => queueMicrotask(() => render()),
  });
}
/** A send's action key → the drafts it carried, as they were, and its action id (rv-46: only those go when it is done). */
export const draftSends = new Map<string, { key: string; id: string; comments: DraftComment[] }>();
