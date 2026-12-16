import { ACTION_TEXT_MAX, BUILD_ID, type PaneArtifact, type GoalOp, type SettingName, type RelayStamp, type ActionEvent, type Artifact, type ConversationArtifact, type ConversationItem, type DiffArtifact, type ReportArtifact, type SessionEvent, type SessionSummary, type Snapshot, type TimelineArtifact } from "../shared/snapshot.ts";
import { DIFF_ORDER_TOO_LONG, diffOrderBody, leadFallback } from "../shared/diff-order.ts";
import { diffConfirmText, DraftStore, draftsAfterSend, draftsKey, numberLines, olderCommit, quoteContext, removeDraft, upsertDraft, type DraftComment, type DraftSet, type NumberedLine } from "./comments.ts";
import { ActionClient, oneAtATime, RelayReader, type ActionBody } from "./actions.ts";
import { ArtifactStore } from "./artifacts.ts";
import { SeenDwell, seenTarget } from "./seen.ts";
import { highlight, SearchIndex } from "./search.ts";
import { activeCount, CHILD_GROUPS, closedChildren, FEED_KINDS, FILTER_NAME_MAX, FILTERS_MAX, filterChildren, filterFeed, FilterStore, TIME_WINDOWS, type ChildFilter, type ChildGroup, type FeedFilter, type FeedKind, type TimeWindow } from "./filters.ts";
import { deviceStorageKV, memoryKV, SnapshotCache, storageKV } from "./cache.ts";
import { anchorShift, NewMessages, nearBottom, ScrollMemory, type OpenAt } from "./scroll.ts";
import { applyTemplate, canWorktree, launchBody, launchConfirmText, launchFormView, LaunchTracks, newDraft, setProfile, type LaunchDraft } from "./launch.ts";
import { LAUNCH_SECTIONS, type LaunchOptions, type LaunchSection } from "../shared/launch.ts";
import type { NotifyChange, NotifyKind, NotifyMode, QuietHours } from "../shared/notify.ts";
import { approvalsProtected, guardKind, Hold, HOLD_MS, initBiometrics, retryCheck, secondFactor, type BiometricLike, type GuardTexts } from "./guard.ts";
import { addChip, barKeys, chipConfirmText, chipSendKey, chipAction, chipGesture, chipLabel, chipsFor, ChipStore, CHIPS_MAX, CHIP_LABEL_MAX, CHIP_TARGETS, CHIP_TEXT_MAX, moveChip, removeChip, resetChips, TARGET_LABEL, updateChip, validateChip, type Chip } from "./chips.ts";
import {
  actBlocked, ago, bottomButtons, childView, closeConfirmText, closeProblem, diffView, fetchProgress, gateForView, reportView, timelineView, DIFF_BUDGET, composeView, feedChildren, feedRows, formatElapsed, hapticFor, mergedFeed, needsBadge, needsCards, needsGrew, openingRoutes,
  pendingView, sessionCards, sessionsToLoad, sessionView, startRoutes, TABS, focusFrom, focusOutcome, remoteGroups, remoteOpen, remoteTitle, activityLine, peekView, shortSpan, flockSettingsView, settingConfirmText, cachedChip, openedHint, CACHED_BLOCK, notifyView, notifyConfirmText, fixFor, type FixId, worktreesView, pruneConfirmText, PruneTracks, quietDraft, notifySaid, usageView, budgetBanner, budgetView, syncQuietInputs, takesActions, goalBody, goalConfirmText, goalControls, type RemoteFilter, type RemoteRow, freshness, healthBanner, healthView, keepaliveOnly, conversationNext, conversationPage, conversationRecent, conversationView, fullReplyView, mergeConversation, openingSegment, outboxView, sessionSegments, unseenReplies,
  type ConversationState, type Outgoing,
  type Block, type BottomButtons, type ChildRow, type ChildSegment, type ComposeTarget, type Inline, type FeedRow, type NeedsCard, type Remembered, type ReviewChip, type Route, type Segment, type Tab,
} from "./model.ts";

/**
 * TG-7: the Mini App. M1 read-only dashboard; M2 acts: answers, approvals, review decisions, messages to the lead and
 * orders to children, through the relay (docs/miniapp.md). Tabs Needs you · Sessions · Feed; a session's segments
 * Children · Goal · Feed; a child's screen (Overview · Timeline). M3: a report's diff and the report itself, fetched
 * from Pi on demand as artifacts; Telegram's BottomButton and SecondaryButton carry each view's context action. Data from the relay with the Telegram initData as auth; live over SSE read
 * with fetch, else polling. Rendering builds the view as DOM and morphs it into the page (no innerHTML, no framework),
 * with every control's behaviour in one delegated `data-act` handler.
 */

// ── Telegram ──
type BottomButton = {
  setParams(params: Record<string, unknown>): void; show(): void; hide(): void; onClick(fn: () => void): void; offClick(fn: () => void): void;
  showProgress?(leaveActive?: boolean): void; hideProgress?(): void;
};
type WebApp = {
  initData: string; initDataUnsafe?: { start_param?: string; user?: { id?: number } }; platform: string;
  /** Bot API 8.0: the Mini App is active (not behind another Mini App tab or the chat); older clients: undefined. */
  isActive?: boolean; colorScheme?: string; themeParams?: Record<string, string>;
  safeAreaInset?: Record<string, number>; contentSafeAreaInset?: Record<string, number>;
  ready(): void; expand(): void; isVersionAtLeast?(version: string): boolean; requestFullscreen?(): void;
  setHeaderColor?(color: string): void; setBackgroundColor?(color: string): void; setBottomBarColor?(color: string): void;
  onEvent?(event: string, handler: () => void): void;
  showConfirm?(message: string, callback: (ok: boolean) => void): void;
  openLink?(url: string, options?: { try_instant_view?: boolean }): void;
  BackButton?: { show(): void; hide(): void; onClick(fn: () => void): void };
  MainButton?: BottomButton; SecondaryButton?: BottomButton;
  HapticFeedback?: { notificationOccurred(type: string): void; selectionChanged(): void; impactOccurred(style: string): void };
  /** MA-6 (Bot API 7.2): the second confirmation's biometrics (guard.ts). */
  BiometricManager?: BiometricLike;
  /** MA-15 (Bot API 9.0): the opening cache's storage on this device. */
  DeviceStorage?: Parameters<typeof deviceStorageKV>[0];
  CloudStorage?: { getItem(key: string, cb: (error: unknown, value?: string) => void): void; setItem(key: string, value: string, cb?: (error: unknown) => void): void; removeItem?(key: string, cb?: (error: unknown) => void): void };
};
const tg: WebApp | undefined = (window as unknown as { Telegram?: { WebApp?: WebApp } }).Telegram?.WebApp;
const supports = (version: string) => !!tg?.isVersionAtLeast?.(version);
const POLL_MS = 3_000;
const PENDING_POLL_MS = 2_000;
const SSE_RETRY_MS = 15_000;
/** A settled action's card stays this long with its outcome, then makes room. */
const SETTLED_SHOW_MS = 6_000;
const PREFS_KEY = "flock_ui";

const haptic = (kind: "success" | "error" | "warning" | "selection" | "light" | "soft") => {
  try {
    if (kind === "selection") tg?.HapticFeedback?.selectionChanged();
    else if (kind === "light" || kind === "soft") tg?.HapticFeedback?.impactOccurred(kind);
    else tg?.HapticFeedback?.notificationOccurred(kind);
  } catch {}
};
const confirmAsk = (message: string) => new Promise<boolean>((resolve) => {
  if (tg?.showConfirm && supports("6.2")) tg.showConfirm(message, (ok) => resolve(!!ok));
  else resolve(window.confirm(message));
});
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16)));

// ── State ──
import { afterFailure, focusReady, hydrate, needsLive, unreachable, type Loaded } from "./open-flow.ts";
const deepLink = startRoutes(location.search, tg?.initDataUnsafe?.start_param);
/** MA-3: a Telegram message's `📲 Open in app` for a card: found (scrolled to, highlighted) once the data is in. */
let cardFocus = (() => {
  const focus = focusFrom(location.search);
  return focus?.kind === "card" ? focus : undefined;
})();
const state = {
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
let leadToBottom = false;
// ── The session screen as an app shell (scroll.ts) ──
// One page scroll: the header and segments sticky at the top, the compose bar fixed at the bottom. Not an inner scroll
// container: in Telegram's iOS and Android WebViews a nested scroller fights the swipe-down-to-minimize gesture and the
// rubber band, loses momentum scrolling and needs its own keyboard handling; the page scroll gets all of that right.
const scrollMemory = new ScrollMemory();
const newMessages = new NewMessages();
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const pageHeight = () => document.documentElement.scrollHeight;
const atBottom = () => nearBottom(window.scrollY, window.innerHeight, pageHeight());
/** The Lead segment scrolled more than a screen from its top: "⤒ Earlier" shows. */
let farFromTop = false;
/** Where the open session's segment was left (for this visit). */
function saveSessionPlace(route: Route): void {
  if (route.view === "session" && !route.auto) scrollMemory.save(route.id, route.seg, { y: window.scrollY, atBottom: atBottom() });
}
/** Scrolls to where a segment opens (at once: never a frame at the wrong place). */
function scrollToPlace(at: OpenAt): void {
  window.scrollTo(0, at === "bottom" ? pageHeight() : at === "top" ? 0 : at);
}
// ── MA-7: health, from what already flows (the relay's stamps and events, the stream, the actions) ──
/** When the relay last heard from each Pi, on this clock (its `ageMs` taken off now: no clock skew). */
const heard = new Map<string, number>();
let relayVersion: string | undefined;
/** The live stream went down then (polling or offline since); undefined while it runs. */
let streamDownSince: number | undefined;
let reconnects = 0;
let everStreamed = false;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let lastRoundTrip: { ms: number; said: string } | undefined;
/** An action's first send, by id: its round-trip once done. */
const sentAt = new Map<string, number>();
function noteHeard(id: string, stamp: RelayStamp): void {
  if (typeof stamp.ageMs === "number") heard.set(id, Date.now() - stamp.ageMs);
  if (stamp.relay?.version) relayVersion = stamp.relay.version;
}
const ageOf = (id: string) => (heard.has(id) ? Date.now() - heard.get(id)! : undefined);
const top = () => state.stack.at(-1)!;
const summaryOf = (id: string) => state.list.data?.find((row) => row.sessionId === id);
// ── MA-15: opens instantly (cache.ts): the last list and opened sessions' snapshots on this device, this user's ──
const deviceCache = new SnapshotCache(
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
const cachedAt = (id?: string) => (id ? state.sessions.get(id)?.cachedAt : undefined) ?? state.list.cachedAt;
const isCached = (id: string) => cachedAt(id) !== undefined;
/** The app's start, and what it took to show data (from the cache or live) and live data (Settings › Health). */
const openedAt = Date.now();
const openMetrics: { firstMs?: number; firstFrom?: "cache" | "live"; liveMs?: number } = {};
/** Sessions opened in this visit (their snapshots are what the cache keeps). */
const openedSessions = new Set<string>();
const cacheSoon = new Map<string, ReturnType<typeof setTimeout>>();
/** Kept on the device a moment after the last change (a busy session changes often). */
function cacheLater(key: string, save: () => void): void {
  if (cacheSoon.has(key)) return;
  cacheSoon.set(key, setTimeout(() => {
    cacheSoon.delete(key);
    save();
  }, 2_000));
}
/** At the start: the cache, where nothing live is in yet; never over live data. */
async function loadCache(): Promise<void> {
  if (state.denied) return;
  const filled = hydrate(state, await deviceCache.load());
  if (!filled.list && !filled.sessions.length) return;
  render();
  // rv-61: a cache read later than the live list: its sessions are loaded live now (none stays read-only).
  if (state.list.data && state.list.cachedAt === undefined) {
    const live = filled.sessions.filter((id) => state.list.data!.some((row) => row.sessionId === id) && needsLive(state.sessions.get(id), loadingSessions.has(id), false));
    if (live.length) void Promise.all(live.map(loadSession)).then(afterLoad);
  }
}
/** rv-61: detail GETs on their way (a cached entry has data, so the map alone can't say). */
const loadingSessions = new Set<string>();
/** Why a session takes no action now (MA-15: cached data, no relay, Pi offline, rv-54: publishing off), or undefined. */
const blockedFor = (id: string) => actBlocked(!!summaryOf(id)?.online, state.network, takesActions(state.sessions.get(id)?.data), isCached(id));
const loadedSessions = () => (state.list.data ?? []).map((summary) => ({ summary, snapshot: state.sessions.get(summary.sessionId)?.data }));
const cards = () => needsCards(loadedSessions(), Date.now(), state.network, isCached);

// ── DOM: build, then morph into the page ──
type Child = Node | string | number | false | undefined | null | Child[];
function h(tag: string, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false || value === null) continue;
    if (key === "class") el.className = String(value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  append(el, children);
  return el;
}
function append(el: Element, children: Child[]) {
  for (const child of children) {
    if (Array.isArray(child)) append(el, child);
    else if (child instanceof Node) el.append(child);
    else if (child !== undefined && child !== null && child !== false) el.append(String(child));
  }
}
const SVG = "http://www.w3.org/2000/svg";
/** A 24×24 line icon from path data. */
function icon(d: string, label?: string): Element {
  const svg = document.createElementNS(SVG, "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", width: "24", height: "24", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", class: "icon", ...(label ? { role: "img", "aria-label": label } : { "aria-hidden": "true" }) })) svg.setAttribute(key, value);
  for (const part of d.split("|")) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", part);
    svg.append(path);
  }
  return svg;
}
const ICONS = {
  needs: "M12 3a6 6 0 0 0-6 6v3.5L4.5 16h15L18 12.5V9a6 6 0 0 0-6-6z|M10 19a2 2 0 0 0 4 0",
  sessions: "M4 6h16|M4 12h16|M4 18h10",
  plus: "M12 5v14|M5 12h14",
  feed: "M5 4h14v16H5z|M8 8h8|M8 12h8|M8 16h5",
  refresh: "M20 11a8 8 0 1 0-2.3 5.6|M20 5v6h-6",
  send: "M4 12l16-8-6 16-2.5-6.5z",
  stop: "M7 7h10v10H7z",
  chevron: "M9 6l6 6-6 6",
  shield: "M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6z|M9 12l2 2 4-4",
  settings: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z|M12 2v3|M12 19v3|M2 12h3|M19 12h3|M4.9 4.9l2.1 2.1|M17 17l2.1 2.1|M4.9 19.1L7 17|M17 7l2.1-2.1",
};

const keyOf = (node: Node) => (node instanceof Element ? node.getAttribute("data-key") : null);
/** Makes `from` look like `to`, keeping the nodes that match (focus, scroll, transitions survive a refresh). */
function morph(from: Node, to: Node): Node {
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName || keyOf(from) !== keyOf(to)) {
    from.parentNode!.replaceChild(to, from);
    return to;
  }
  if (from.nodeType === Node.TEXT_NODE) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return from;
  }
  const a = from as Element;
  const b = to as Element;
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
  for (const { name, value } of [...b.attributes]) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  if (a instanceof HTMLButtonElement && a.disabled !== (b as HTMLButtonElement).disabled) a.disabled = (b as HTMLButtonElement).disabled;
  morphChildren(a, b);
  return a;
}
function morphChildren(from: Element, to: Element) {
  const next = [...to.childNodes];
  const old = [...from.childNodes];
  const byKey = new Map(old.filter((node) => keyOf(node)).map((node) => [keyOf(node)!, node]));
  let cursor = 0;
  next.forEach((target, index) => {
    const key = keyOf(target);
    // Keyed nodes match by key; the others in order, among the old unkeyed ones.
    while (!key && old[cursor] && keyOf(old[cursor])) cursor++;
    const match: Node | undefined = key ? byKey.get(key) : old[cursor++];
    if (key) byKey.delete(key);
    const at = from.childNodes[index] ?? null;
    if (match) {
      if (match !== at) from.insertBefore(match, at);
      morph(match, target);
    } else from.insertBefore(target, at);
  });
  while (from.childNodes.length > next.length) from.lastChild!.remove();
}

const root = document.getElementById("app")!;
const sheetRoot = document.getElementById("sheet")!;
const status = document.getElementById("status")!;

// ── Data ──
const headers = () => ({ "x-telegram-init-data": tg?.initData ?? "" });
/** wo-4: reads kind to the relay's limit: deduped, 3 session details at a time, a 429 asked again for up to 10 s. */
const reader = new RelayReader({ headers });
async function api<T>(path: string): Promise<T | "gone"> {
  // rv-51: no answer, a 5xx or no JSON: the relay is unreachable (the banner says so, not "Pi offline").
  const read = await reader.read<T>(path);
  state.network = read.kind !== "unreachable";
  if (read.kind === "ok") return read.data;
  if (read.kind === "gone") return "gone";
  if (read.kind === "denied") {
    state.denied = true;
    throw new Error("denied");
  }
  throw new Error(read.kind === "error" ? `HTTP ${read.status}` : "unreachable");
}

async function loadList(): Promise<void> {
  try {
    const data = await api<SessionSummary[]>("sessions");
    state.list = { data: data === "gone" ? [] : data };
    if (data !== "gone") for (const row of data) noteHeard(row.sessionId, row);
    if (data !== "gone") cacheLater("list", () => void deviceCache.saveList(state.list.data ?? []));
  } catch {
    state.list = { ...state.list, loading: false, error: "network" };
  }
}

async function loadSession(id: string): Promise<void> {
  if (!state.sessions.get(id)) state.sessions.set(id, { loading: true });
  loadingSessions.add(id);
  try {
    const data = await api<Snapshot>(`sessions/${encodeURIComponent(id)}`);
    state.sessions.set(id, data === "gone" ? { error: "gone" } : { data });
    if (data !== "gone") noteHeard(id, data);
    if (data !== "gone" && openedSessions.has(id)) cacheLater(`s:${id}`, () => {
      const latest = state.sessions.get(id)?.data;
      if (latest && !state.sessions.get(id)?.cachedAt) void deviceCache.saveSession(id, latest);
    });
  } catch {
    // rv-61: what shows now stays (a snapshot the cache brought meanwhile too), marked: its own banner says why.
    state.sessions.set(id, afterFailure(state.sessions.get(id)));
  } finally {
    loadingSessions.delete(id);
  }
}

/** The list, then the sessions on screen (wo-4: the rest load when shown, loadShown). */
async function refresh(): Promise<void> {
  state.refreshing = true;
  render();
  await loadList();
  // MA-15: the sessions on screen, and every one shown from the cache (it takes no action until it is live).
  const cachedIds = [...state.sessions].filter(([id, loaded]) => loaded.cachedAt !== undefined && state.list.data?.some((row) => row.sessionId === id)).map(([id]) => id);
  await Promise.all([...new Set([...sessionsToLoad(top(), state.list.data ?? [], cardFocus?.sessionId), ...cachedIds])].map(loadSession));
  state.refreshing = false;
  afterLoad();
}

/** wo-4: the sessions now on screen never loaded yet (a tab, a route, a list that grew): fetched as they are shown. */
function loadShown(): void {
  // rv-61: and the cached ones among them (a late cache read), each once live or failed.
  const fresh = sessionsToLoad(top(), state.list.data ?? [], cardFocus?.sessionId).filter((id) => needsLive(state.sessions.get(id), loadingSessions.has(id), false));
  if (fresh.length) void Promise.all(fresh.map(loadSession)).then(afterLoad);
}

/** After data came in: the opening route once, haptics for new needs-you items, and a render. */
function afterLoad(): void {
  const all = cards();
  if (!state.placed && state.prefsLoaded && state.list.data) {
    state.placed = true;
    // From the list's counts: the sessions' snapshots may not be in yet (a race with the prefs).
    const waiting = state.list.data.filter((row) => row.online).reduce((sum, row) => sum + row.needsYou, 0);
    state.stack = openingRoutes(deepLink, waiting, state.prefs, state.list.data.map((row) => row.sessionId));
    const route = top();
    if (route.view === "session" && needsLive(state.sessions.get(route.id), loadingSessions.has(route.id), true)) void loadSession(route.id).then(() => render());
  }
  const { grew, keys } = needsGrew(state.seenNeeds, all);
  if (grew) haptic("warning");
  state.seenNeeds = keys;
  for (const [id, loaded] of state.sessions) leadNews(id, loaded.data?.lead?.recent);
  render();
  landFocus();
  loadShown();
}

/**
 * MA-3: the focused card, once its session's data is in: scrolled into view and highlighted a moment (reduced motion:
 * no smooth scroll, a steady outline); settled already, a toast says how and its session opens.
 */
function landFocus(): void {
  if (!cardFocus) return;
  // rv-61: on live data only: a cached snapshot could call a newly notified item "no longer waiting".
  if (!focusReady(state.list, state.sessions.get(cardFocus.sessionId))) return;
  const outcome = focusOutcome(cardFocus, cards(), state.sessions.get(cardFocus.sessionId)?.data);
  if (!outcome) return;
  const session = cardFocus.sessionId;
  cardFocus = undefined;
  if ("report" in outcome) {
    if (outcome.toast) showToast(outcome.toast);
    state.stack = [{ view: "tabs", tab: "sessions" }, { view: "session", id: session, seg: "children", auto: true }, { view: "report", id: session, child: outcome.report.child, at: outcome.report.at }];
    return render(true);
  }
  if ("toast" in outcome) {
    showToast(outcome.toast);
    state.stack = [{ view: "tabs", tab: "sessions" }, { view: "session", id: outcome.session, seg: "children", auto: true }];
    return render(true);
  }
  const el = root.querySelector<HTMLElement>(`[data-key="${CSS.escape(outcome.card)}"]`);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  // In the state, not on the element: a render (live data) would take a class it didn't set.
  flashKey = outcome.card;
  render();
  setTimeout(() => {
    flashKey = undefined;
    render();
  }, 2_400);
  haptic("selection");
}
let flashKey: string | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
/** MA-6: its own live region after the sheet (outside the page, which goes inert under a sheet), drawn at once, over it. */
const toastEl = document.getElementById("toast") as HTMLElement;
function showToast(text: string): void {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastEl.textContent = "";
  }, 4_000);
}

// ── MA-1: the lead conversation ──
const conversationKey = (sessionId: string, before?: number) => specKey(sessionId, { what: "conversation", child: "", ...(before ? { eventAt: before } : {}) });
/** Asks Pi for the conversation: the latest page, or the one before `before` (Load earlier, a gap, a whole reply). */
function fetchConversation(sessionId: string, before?: number): void {
  const key = conversationKey(sessionId, before);
  if (actions.tracked.has(key)) return;
  store.retry(key);
  void actions.send(key, sessionId, fetchBody({ what: "conversation", child: "", ...(before ? { eventAt: before } : {}) }), "conversation");
}
/** rv-52: a tap asks for a fetch again (actions.ts askAgain); true: nothing holds its key, send a new one. */
async function askAgain(key: string): Promise<boolean> {
  const plan = await actions.askAgain(key);
  if (plan !== "busy") store.retry(key);
  render();
  return plan === "free";
}
/** rv-45 4: what the conversation still needs: its first page, else the next page of a gap (from its cursor). */
function syncConversation(sessionId: string): void {
  const known = state.conversation.get(sessionId);
  if (!known) return fetchConversation(sessionId);
  const next = conversationNext(known);
  if (next) fetchConversation(sessionId, next.before);
}
/** A fetched page (asked `before`) joins what we have; a gap pages on back until it meets what we had. */
function addConversation(sessionId: string, page: ConversationArtifact, before: number | undefined): void {
  const first = !state.conversation.has(sessionId);
  const next = conversationPage(state.conversation.get(sessionId), page, before);
  state.conversation.set(sessionId, next);
  // The first page, in the open segment: the newest messages in view.
  if (first && leadOpen(sessionId)) leadToBottom = true;
  if (conversationNext(next)) setTimeout(() => syncConversation(sessionId), 0);
}
const newestLead = (items: readonly ConversationItem[] | undefined) => (items ?? []).reduce((max, item) => (item.role === "lead" ? Math.max(max, item.at) : max), 0);
const leadOpen = (sessionId: string) => {
  const route = top();
  return route.view === "session" && route.id === sessionId && route.seg === "lead";
};
/** Seen in the open Lead segment: no badge, and new replies count from the newest. */
function leadSeenNow(sessionId: string, recent: readonly ConversationItem[] | undefined): void {
  state.leadSeen.set(sessionId, Math.max(state.leadSeen.get(sessionId) ?? 0, newestLead(recent)));
  state.unseen.delete(sessionId);
}
/**
 * A snapshot came in: its recent turns join the conversation (a gap pages back for what was missed); a new reply in
 * the open Lead segment is appended with a soft haptic, else it is counted, by key, on the segment's badge.
 */
function leadNews(sessionId: string, recent: readonly ConversationItem[] | undefined): void {
  if (!recent?.length) return;
  const known = state.conversation.get(sessionId);
  const merged = conversationRecent(known, recent);
  if (merged.state) {
    // Anything new (mine too) in the open segment: followed into view at the bottom; scrolled up, it stays put.
    if (merged.state.items.length > known!.items.length && leadOpen(sessionId) && atBottom()) leadToBottom = true;
    state.conversation.set(sessionId, merged.state);
    if (conversationNext(merged.state)) syncConversation(sessionId);
  }
  const seen = state.leadSeen.get(sessionId);
  if (seen === undefined) return void state.leadSeen.set(sessionId, newestLead(recent));
  if (leadOpen(sessionId)) {
    if (newestLead(recent) > seen) {
      haptic("soft");
      // Followed at the bottom; scrolled up: "↓ New messages" instead of a jump.
      const fresh = recent.filter((item) => item.role === "lead" && item.at > seen).length;
      if (newMessages.arrived(sessionId, fresh, atBottom()) === "follow") leadToBottom = true;
    }
    return leadSeenNow(sessionId, recent);
  }
  state.unseen.set(sessionId, unseenReplies(state.unseen.get(sessionId) ?? new Set(), recent, seen));
}

const debounced = new Map<string, ReturnType<typeof setTimeout>>();
const soon = (key: string, run: () => void, ms = 250) => {
  clearTimeout(debounced.get(key));
  debounced.set(key, setTimeout(run, ms));
};

function onSessionEvent(event: SessionEvent): void {
  // MA-7: the relay just heard from that Pi; a keepalive is only that (the same body: nothing to fetch).
  if (event.receivedAt !== undefined) heard.set(event.sessionId, Date.now());
  // rv-51: a keepalive for one the list has offline (or not at all) is Pi back: fetch it like a change.
  if (keepaliveOnly(event, summaryOf(event.sessionId))) return tickHealth();
  if (event.removed) state.sessions.delete(event.sessionId);
  else soon(`s:${event.sessionId}`, () => void loadSession(event.sessionId).then(afterLoad));
  soon("list", () => void loadList().then(afterLoad), 400);
}

/**
 * The app's actions (actions.ts): kept by the card or bar they belong to, with their id and body. A change: haptics, a
 * render, and once settled, the session fetched and the card let go a little later (an unknown outcome stays).
 */
const actions = new ActionClient({
  headers,
  uuid,
  // rv-61: one choke point: nothing is sent for a session shown from the cache (actions, fetches, Retry).
  blocked: (sessionId) => (isCached(sessionId) ? CACHED_BLOCK : undefined),
  onBlocked: (_key, why) => showToast(why),
  onNetwork: (ok) => void (state.network = ok),
  onChange: (key, before, now) => {
    // rv-53: a launch request's completion is kept here, whatever screen is up (the action goes 6 s after it settles).
    launchTracks.result(key, now.status);
    // MA-16: a prune's action id (its receipt names it).
    pruneTracks.result(key, now.id);
    // MA-7: the last action's round-trip, from its first send to done (Pi ran it and said so).
    if (now.status === "sending" && !sentAt.has(now.id)) sentAt.set(now.id, Date.now());
    if (now.status === "done" && before !== "done" && sentAt.has(now.id)) {
      lastRoundTrip = { ms: Date.now() - sentAt.get(now.id)!, said: now.said };
      sentAt.delete(now.id);
    }
    // MA-2: a diff-comments send: its drafts go only once it is done (else they stay, with its reason).
    // rv-46: only the comments that order carried, as they were; edits and new ones made meanwhile stay.
    const sent = draftSends.get(key);
    if (sent && now.id === sent.id && now.status !== before && now.status === "done") {
      draftSends.delete(key);
      const current = drafts.get(sent.key);
      const left = draftsAfterSend(current, sent.comments, now.status);
      if (left !== current) drafts.set(sent.key, left);
    }
    // M3: a fetch's progress belongs to its view; once done, its artifact is fetched from the relay.
    if (key.startsWith("fetch:")) {
      if (now.status === "done" && before !== "done") void loadArtifact(key, now.id, now.sessionId, now.message ?? "", (now.body as { what: Spec["what"] }).what, (now.body as { eventAt?: number }).eventAt);
      else if (now.status === "rejected" || now.status === "error") haptic("error");
      return render();
    }
    const feel = before === undefined ? undefined : hapticFor(before, now.status);
    if (feel) haptic(feel);
    const view = pendingView(now);
    if (view.settled && now.status !== "failed") {
      soon(`s:${now.sessionId}`, () => void loadSession(now.sessionId).then(afterLoad), 150);
      if (!view.retry && now.status !== "unknown") {
        setTimeout(() => {
          const still = actions.tracked.get(key);
          if (still?.id === now.id && pendingView(still).settled && !pendingView(still).retry) {
            actions.drop(key);
            render();
          }
        }, SETTLED_SHOW_MS);
      }
    }
    render();
  },
});
/** `texts` (MA-7): what its guard asked, kept with it so Retry asks the same. */
const act = (key: string, sessionId: string, body: ActionBody, said: string, card?: NeedsCard, texts?: GuardTexts) => actions.send(key, sessionId, body, said, card, texts);
/** MA-13: a child shown for 1.5 s is marked seen (seen.ts), as the TUI's dashboard does. */
/** rv-58: Telegram has the app active: its `deactivated`/`activated` events, and `isActive` where the client has it. */
let tgActive = true;
const telegramActive = () => tgActive && tg?.isActive !== false;
const seenDwell = new SeenDwell({
  send: (sessionId, child) => void act(`${sessionId}:seen:${child}`, sessionId, { kind: "seen", child }, `seen ${child}`),
  // rv-58: checked right before the POST: still active in Telegram, visible, and the session able to act.
  may: (sessionId) => telegramActive() && document.visibilityState === "visible" && !blockedFor(sessionId),
});

// ── M3: artifacts, fetched on demand ──
type Spec = { what: "diff" | "report" | "timeline" | "conversation" | "pane"; child: string; commit?: string; eventAt?: number };
const specKey = (sessionId: string, spec: Spec) => `fetch:${sessionId}|${spec.what}|${spec.child}|${spec.commit ?? ""}|${spec.eventAt ?? ""}`;
/** Fetched artifacts (artifacts.ts): kept a while, pruned and capped; failed downloads are errors to retry. */
const store = new ArtifactStore();

/** A fetch's body: MA-1's conversation has no child (`eventAt`: the items before it). */
const fetchBody = (spec: Spec): ActionBody => (spec.what === "conversation" ? { kind: "fetch", what: "conversation", ...(spec.eventAt ? { eventAt: spec.eventAt } : {}) }
  : spec.what === "pane" ? { kind: "fetch", what: "pane", child: spec.child } : { kind: "fetch", ...spec, what: spec.what });

/** The fetch is done: its artifact from the relay; a failed download is an error (Try again), a 404 asks Pi again once. */
async function loadArtifact(key: string, actionId: string, sessionId: string, artifactId: string, what: Spec["what"], before?: number): Promise<void> {
  await store.download(key, what, () => api<Artifact>(`sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`));
  const page = what === "conversation" ? store.get(key, "conversation") as ConversationArtifact | undefined : undefined;
  if (page) addConversation(sessionId, page, before);
  // Settled either way: a new fetch (refetch, Try again) starts from a fresh action. rv-52: only this fetch's own entry.
  actions.release(key, actionId);
  render();
}

/** The artifact if fetched (and still fresh); else a fetch starts (once), and its progress shows. */
function artifactFor<T extends Artifact>(sessionId: string, spec: Spec): { artifact?: T; key: string } {
  const key = specKey(sessionId, spec);
  const artifact = store.get(key, spec.what) as T | undefined;
  if (artifact) return { artifact, key };
  // rv-56: a pane only when a tap asked for it (store.take), never because the view redrew.
  // rv-61: never from cached data (the client refuses anyway; a pane's tap isn't used up meanwhile).
  if (!actions.tracked.has(key) && !store.error(key) && !isCached(sessionId) && summaryOf(sessionId)?.online && state.network && store.take(key, spec.what)) {
    // Not from inside a render: right after it.
    setTimeout(() => {
      if (!actions.tracked.has(key) && !store.error(key)) void actions.send(key, sessionId, fetchBody(spec), spec.what);
    }, 0);
  }
  return { key };
}

/**
 * rv-43: without the stream, outstanding actions are asked after every 2 s; with it, those older than 10 s (an event
 * lost in a quiet drop). A reconnect asks about all of them at once (connect()).
 */
setInterval(() => void actions.reconcile(state.live === "live" ? 10_000 : 0), PENDING_POLL_MS);

let pollTimer: ReturnType<typeof setInterval> | undefined;
const setLive = (live: typeof state.live) => {
  if (state.live === live) return;
  state.live = live;
  if (live === "live") streamDownSince = undefined;
  else streamDownSince ??= Date.now();
  renderStatus();
};
function poll(on: boolean): void {
  clearInterval(pollTimer);
  pollTimer = on ? setInterval(() => void refresh().then(() => setLive(state.network ? "polling" : "offline")), POLL_MS) : undefined;
}

/** SSE over fetch (EventSource can't send the header); on any failure, polling until the stream is back. */
/** rv-51: every (re)connect goes through here: one attempt (or stream) at a time; a Retry tap while one runs joins it. */
const connectOnce = oneAtATime(() => connect());
function reconnect(): Promise<void> {
  clearTimeout(reconnectTimer);
  return connectOnce();
}
async function connect(): Promise<void> {
  if (state.denied) return;
  let streamed = false;
  try {
    const response = await fetch("/api/v1/app/events", { headers: { ...headers(), accept: "text/event-stream" }, cache: "no-store" });
    if (response.status === 401) {
      state.denied = true;
      return render();
    }
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    setLive("live");
    streamed = true;
    if (everStreamed) reconnects++;
    everStreamed = true;
    state.network = true;
    poll(false);
    // wo-4: intentional even right after the boot refresh (a second list GET): it catches changes made before the stream opened.
    void refresh();
    // rv-43: a result that came while the stream was down has no event to replay: ask about every outstanding action.
    void actions.reconcile();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const lines = block.split("\n");
        const name = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() ?? "message";
        const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
        if (!data) continue;
        try {
          if (name === "action") actions.apply(JSON.parse(data) as ActionEvent);
          else onSessionEvent(JSON.parse(data) as SessionEvent);
        } catch {}
      }
    }
  } catch {}
  setLive(state.network ? "polling" : "offline");
  poll(true);
  // A stream that ran (the relay ends them every 30 min) comes back at once; a failing one is tried again later.
  reconnectTimer = setTimeout(() => void reconnect(), streamed ? 1_000 : SSE_RETRY_MS);
}

// ── Preferences (CloudStorage, else localStorage) ──
function loadPrefs(): Promise<Remembered | undefined> {
  const parse = (raw?: string | null) => {
    try {
      return raw ? (JSON.parse(raw) as Remembered) : undefined;
    } catch {
      return undefined;
    }
  };
  return new Promise((resolve) => {
    if (tg?.CloudStorage && supports("6.9")) {
      const timer = setTimeout(() => resolve(undefined), 1_500);
      tg.CloudStorage.getItem(PREFS_KEY, (error, value) => {
        clearTimeout(timer);
        resolve(error ? undefined : parse(value));
      });
    } else resolve(parse(localStorage.getItem(PREFS_KEY)));
  });
}
function savePrefs(): void {
  const tab = state.stack.find((route): route is Extract<Route, { view: "tabs" }> => route.view === "tabs")?.tab;
  const session = state.stack.find((route): route is Extract<Route, { view: "session" }> => route.view === "session")?.id;
  const value = JSON.stringify({ ...(tab ? { tab } : {}), ...(session ? { session } : {}), diffWrap: diffPrefs.wrap, diffSize: diffPrefs.size });
  try {
    if (tg?.CloudStorage && supports("6.9")) tg.CloudStorage.setItem(PREFS_KEY, value);
    else localStorage.setItem(PREFS_KEY, value);
  } catch {}
}

// ── Navigation ──
const scrolls = new Map<string, number>();
const routeKey = (route: Route) => JSON.stringify(route);
/** Screens of no one session: the tabs, Settings, Remote actions (MA-6). */
const noSession = (route: Route): route is Extract<Route, { view: "tabs" | "settings" | "remote" }> => route.view === "tabs" || route.view === "settings" || route.view === "remote";
function go(route: Route): void {
  scrolls.set(routeKey(top()), window.scrollY);
  saveSessionPlace(top());
  state.stack.push(route);
  state.placed = true;
  haptic("selection");
  if (route.view === "remote") void refresh();
  // rv-61: opened: loaded live unless it is (cached data too, whenever the cache read came).
  else if (!noSession(route) && needsLive(state.sessions.get(route.id), loadingSessions.has(route.id), true)) void loadSession(route.id).then(afterLoad);
  loadShown();
  savePrefs();
  render(true);
  window.scrollTo(0, 0);
}
function back(): void {
  if (!fixRoot.hidden) return closeFix();
  if (search) return closeSearch();
  if (holdCancel) return holdCancel();
  if (sheet) return closeSheet();
  if (state.stack.length < 2) return;
  saveSessionPlace(top());
  state.stack.pop();
  loadShown();
  savePrefs();
  render(true);
  window.scrollTo(0, scrolls.get(routeKey(top())) ?? 0);
}
/** A tab, segment or filter: the same screen, no history step. */
function replace(route: Route): void {
  state.stack[state.stack.length - 1] = route;
  state.placed = true;
  haptic("selection");
  loadShown();
  savePrefs();
  render();
  if (route.view === "tabs" || route.view === "session") window.scrollTo(0, 0);
}

// ── Compose sheet ──
/** MA-2 `quote`: a comment's line with ±2 around it; `draft`: where it is kept. */
type Sheet = { target: ComposeTarget; sessionId: string; key: string; text: string; opener?: HTMLElement; card?: NeedsCard; context?: string; quote?: NumberedLine[]; draft?: { key: string; child: string; t: NumberedLine["t"]; s: string };
  /** MA-4: the quick-action editor (Settings): the chip as edited. */
  chip?: { chip: Chip; isNew: boolean } };
let sheet: Sheet | undefined;
const sessionBusy = (id: string) => !!state.sessions.get(id)?.data?.lead?.busy;
const sheetView = (open: Sheet) => {
  if (open.chip) {
    // MA-4: the editor: saved here, no connection needed.
    const problem = validateChip({ ...open.chip.chip, text: open.text });
    return { title: open.chip.isNew ? "New quick action" : "Edit quick action", label: "Save", placeholder: "What it says (it can use {child}, {session}, {commit})", canSend: !problem, ...(problem && open.text ? { reason: problem } : {}), count: `${[...open.text].length}/${CHIP_TEXT_MAX}`, over: [...open.text].length > CHIP_TEXT_MAX };
  }
  return composeView(open.target, open.text, { busy: sessionBusy(open.sessionId), online: !!summaryOf(open.sessionId)?.online, network: state.network, accepting: takesActions(state.sessions.get(open.sessionId)?.data) });
};
const useBottomButtons = () => !!tg?.MainButton && supports("6.1");

function openSheet(open: Sheet): void {
  sheet = open;
  sheetRoot.replaceChildren(buildSheet(open));
  sheetRoot.hidden = false;
  document.body.classList.add("sheet-open");
  // rv-48: modal: the page behind it is out of reach (Tab, screen readers) until it closes.
  root.inert = true;
  const area = sheetRoot.querySelector("textarea")!;
  area.value = open.text;
  if (open.chip) {
    sheetRoot.querySelector<HTMLInputElement>("#chip-label")!.value = open.chip.chip.label;
    sheetRoot.querySelector<HTMLSelectElement>("#chip-target")!.value = open.chip.chip.target;
  }
  (open.chip ? sheetRoot.querySelector<HTMLInputElement>("#chip-label")! : area).focus();
  syncSheet();
  tg?.BackButton?.show();
}
function closeSheet(): void {
  if (!sheet) return;
  const opener = sheet.opener;
  sheet = undefined;
  sheetRoot.hidden = true;
  sheetRoot.replaceChildren();
  document.body.classList.remove("sheet-open");
  root.inert = false;
  tg?.MainButton?.hide();
  tg?.SecondaryButton?.hide();
  render();
  opener?.focus({ preventScroll: true });
}
function buildSheet(open: Sheet): HTMLElement {
  const view = sheetView(open);
  return h("div", { class: "sheet-backdrop", "data-act": "sheet-close" },
    h("section", { class: "sheet", role: "dialog", "aria-modal": "true", "aria-labelledby": "sheet-title" },
      h("div", { class: "sheet-grip", "aria-hidden": "true" }),
      h("h2", { id: "sheet-title", class: "sheet-title" }, view.title),
      open.context && h("p", { class: "sheet-context" }, open.context),
      open.quote && open.target.kind === "comment" && h("div", { class: "sheet-quote dhunks", "aria-label": "The line and its context" }, open.quote.map((line) =>
        h("div", { class: `dl ${line.t === "+" ? "add" : line.t === "-" ? "del" : "ctx"}${line.anchor === (open.target as { anchor: string }).anchor ? " target" : ""}` },
          h("span", { class: "dnum-static" }, String(line.line)), h("span", { class: "dsign", "aria-hidden": "true" }, line.t), h("span", { class: "dtext" }, line.s)))),
      open.chip && h("div", { class: "chip-form" },
        h("label", { class: "field-label", for: "chip-label" }, `Label (at most ${CHIP_LABEL_MAX})`),
        h("input", { id: "chip-label", class: "field", "data-field": "label", maxlength: String(CHIP_LABEL_MAX), autocomplete: "off" }),
        h("label", { class: "field-label", for: "chip-target" }, "Sends to"),
        h("select", { id: "chip-target", class: "field", "data-field": "target" }, CHIP_TARGETS.map((target) => h("option", { value: target }, TARGET_LABEL[target])))),
      h("label", { class: open.chip ? "field-label" : "sr", for: "compose" }, open.chip ? "Text" : view.title),
      h("textarea", { id: "compose", rows: "4", maxlength: open.chip ? String(CHIP_TEXT_MAX + 50) : "4200", placeholder: view.placeholder, "aria-describedby": "compose-help" }),
      h("p", { id: "compose-help", class: "sheet-help" }, h("span", { class: "sheet-reason" }), h("span", { class: "sheet-count" })),
      // rv-49: Telegram's storage failed or didn't answer: the way out, here (the page behind is out of reach).
      (open.chip || open.draft) && h("p", { class: "sheet-storage", role: "status" }, h("span", {}, "Telegram storage didn't answer: this can't be saved yet. "),
        h("button", { class: "link", "data-act": open.chip ? "chips-device-only" : "drafts-device-only", ...(open.draft ? { "data-key-ref": open.draft.key } : {}) }, "Use on this device only")),
      useBottomButtons() ? null : h("div", { class: "sheet-actions" },
        h("button", { class: "btn btn-quiet", "data-act": "sheet-cancel" }, "Cancel"),
        h("button", { class: "btn btn-primary", "data-act": "sheet-send" }, view.label)),
      open.target.kind === "comment" && open.target.editing && h("button", { class: "link sheet-delete", "data-act": "comment-delete", "data-file": open.target.file, "data-anchor": open.target.anchor }, "Delete comment"),
      open.chip && !open.chip.isNew && h("button", { class: "link sheet-delete", "data-act": "chip-delete", "data-chip": open.chip.chip.id }, "Delete quick action")));
}
/** The sheet's count, reason and send button (Telegram's MainButton when it has one). */
function syncSheet(): void {
  if (!sheet) return;
  const view = sheetView(sheet);
  sheetRoot.querySelector(".sheet-count")!.textContent = view.count;
  sheetRoot.querySelector(".sheet-count")!.classList.toggle("over", view.over);
  sheetRoot.querySelector(".sheet-reason")!.textContent = view.reason ?? "";
  const send = sheetRoot.querySelector<HTMLButtonElement>("[data-act=sheet-send]");
  if (send) send.disabled = !view.canSend;
  const storage = sheetRoot.querySelector<HTMLElement>(".sheet-storage");
  if (storage) storage.hidden = !(sheet.chip ? chipStore.stuck() : sheet.draft && drafts.stuck(sheet.draft.key));
  if (useBottomButtons()) {
    tg!.MainButton!.setParams({ text: view.label, is_active: view.canSend, is_visible: true });
    if (tg!.SecondaryButton && supports("7.10")) tg!.SecondaryButton.setParams({ text: "Cancel", is_visible: true, position: "left" });
  }
}
function sendSheet(): void {
  if (!sheet || !sheetView(sheet).canSend) return;
  const { target, sessionId, key, card, draft, chip } = sheet;
  const text = sheet.text.trim();
  // rv-49: a comment or a quick action is saved first; refused (wo-18: Telegram's storage not read yet), the editor
  // stays open with its text.
  if (chip || target.kind === "comment") {
    const refused = chip ? saveChip({ ...chip.chip, text }, chip.isNew)
      : draft && target.kind === "comment" && !drafts.set(draft.key, upsertDraft(drafts.get(draft.key), { file: target.file, anchor: target.anchor, line: target.line, t: draft.t, quote: draft.s, note: text }, Date.now())) ? "Waiting for Telegram storage: the comment wasn't saved." : undefined;
    const saved = !refused;
    if (!saved) return void (haptic("error"), showToast(refused));
    haptic("success");
    return closeSheet();
  }
  // MA-6: with "Require biometrics for approvals" on, an answer passes it first (the sheet stays open until it does).
  if (target.kind === "answer") {
    const texts = { confirm: `Send this answer?\n\n${short(text)}`, reason: `Answer ${card?.child ?? "the lead"}` };
    void guard("answer", texts.confirm, texts.reason).then((ok) => {
      if (!ok || sheet?.key !== key) return;
      closeSheet();
      void act(key, sessionId, { kind: "answer", ref: target.ref, text }, `“${short(text)}”`, card, texts);
    });
    return;
  }
  closeSheet();
  if (target.kind === "steer") sendSteer(sessionId, key, text, `“${short(text)}”`);
  else if (target.kind === "order") void act(key, sessionId, { kind: "order", child: target.child, text }, `order to ${target.child}`);
}
const short = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
/** A steer or new turn from the app (the compose sheet, a quick action). */
function sendSteer(sessionId: string, key: string, text: string, said: string): void {
  void act(key, sessionId, { kind: "steer", text }, said);
  // rv-45: at once as a grey bubble, tied to its action; the stored message replaces it.
  const id = actions.tracked.get(key)?.id;
  if (id) state.outbox.set(sessionId, [...(state.outbox.get(sessionId) ?? []).filter((sent) => outgoing(sent).status !== "failed" && outgoing(sent).status !== "rejected"), { id, key, text, status: "sending", at: Date.now() }]);
  leadToBottom = true;
}

// ── MA-4: quick actions (chips.ts): plain text through the existing steer and order, nothing more ──
const chipStore = new ChipStore({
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
chipStore.load();
/** What a chip's placeholders become here: the session's title, the child, its latest commit. */
function chipContext(sessionId: string, child?: string) {
  const snapshot = state.sessions.get(sessionId)?.data;
  const commit = child ? snapshot?.children.find((row) => row.name === child)?.commit : undefined;
  return { session: snapshot?.title ?? summaryOf(sessionId)?.title ?? "this session", ...(child ? { child } : {}), ...(commit ? { commit } : {}) };
}
/** A chip tapped (fills the compose box) or pressed (sends after a confirm; a tap too with `chips send immediately`). */
async function useChip(el: HTMLElement, gesture: "tap" | "press"): Promise<void> {
  const chip = chipStore.get().chips.find((item) => item.id === el.dataset.chip);
  const sessionId = el.dataset.id!;
  if (!chip) return;
  const child = el.dataset.child || undefined;
  const built = chipAction(chip, chipContext(sessionId, child));
  if ("error" in built) {
    haptic("error");
    return showToast(built.error);
  }
  const { body, said } = built;
  // rv-48: tracked where it was used (a chip about the child, on its screen), so its outcome and Retry show there.
  const key = chipSendKey(sessionId, body, chip.target === "lead-about-child" ? child : undefined);
  if (chipGesture(gesture, chipStore.get().sendNow) === "fill") {
    haptic("selection");
    return openSheet({ target: body.kind === "order" ? { kind: "order", child: body.child } : { kind: "steer" }, sessionId, key, text: body.text, opener: el });
  }
  const to = body.kind === "order" ? body.child : "the lead";
  if (!(await confirmAsk(chipConfirmText(said, to, body.text)))) return;
  // No success haptic here: the action's own (done, or an error) says how it went.
  if (body.kind === "order") void act(key, sessionId, body, `order to ${body.child}`);
  else sendSteer(sessionId, key, body.text, `“${said}”`);
}
/** The editor's Save: a new chip or the edited one; why not, when refused (the editor then stays open). */
function saveChip(chip: Chip, isNew: boolean): string | undefined {
  const next = isNew ? addChip(chipStore.get(), chip, Date.now()) : updateChip(chipStore.get(), chip, Date.now());
  if ("error" in next) return next.error;
  return chipStore.set(next) ? undefined : "Waiting for Telegram storage: nothing saved yet.";
}
function openChipEditor(chip: Chip | undefined, opener: HTMLElement): void {
  const edit = chip ?? { id: `c${Date.now().toString(36)}`, label: "", text: "", target: "lead" as const };
  openSheet({ target: { kind: "steer" }, sessionId: "", key: "chip-edit", text: edit.text, opener, chip: { chip: { ...edit }, isNew: !chip } });
}

// ── MA-6: the second confirmation (guard.ts) and the audit trail ──
const biometric = (): BiometricLike | undefined => (supports("7.2") ? tg?.BiometricManager : undefined);
/** Telegram's confirm holds 256 characters. */
const confirmText = (text: string) => (text.length > 256 ? `${text.slice(0, 255)}…` : text);
/** May it go: the confirm, biometrics or a hold as `kind` needs (a client-side check only: Pi's gate is initData + pairing). */
async function guard(kind: string, confirm: string, reason: string): Promise<boolean> {
  // rv-50: the setting not read yet (a fresh device) counts as on.
  const passed = await secondFactor(kind, { confirm: confirmText(confirm), reason }, { bio: biometric(), bioApprovals: approvalsProtected(chipStore), confirm: confirmAsk, hold: holdAsk });
  if (passed === false && kind !== "none") haptic("warning");
  return passed !== false;
}
/** What the device offers, for Settings. */
function biometricNote(): string {
  const bio = biometric();
  if (!bio) return "This Telegram has no biometrics: approvals and answers then ask for a confirm. Close and stop always need a confirm and a 1.5 s hold.";
  if (!bio.isInited || !bio.isBiometricAvailable) return "No biometrics on this device: approvals and answers then ask for a confirm. Close and stop always need a confirm and a 1.5 s hold.";
  if (bio.isAccessRequested && !bio.isAccessGranted) return "Biometrics are turned off for Flock in Telegram's settings: a confirm (and a hold for close and stop) instead.";
  return "Decline, stop and close always ask for your fingerprint or face (a confirm and a 1.5 s hold without them). On: approvals and answers too. A check on this phone only: Pi trusts Telegram's signed sign-in and the pairing.";
}
/** Hold the button 1.5 s (let go early: nothing); Cancel, the backdrop or Back: nothing. Never over a sheet. */
let holdCancel: (() => void) | undefined;
function holdAsk(reason: string): Promise<boolean> {
  // One at a time: an earlier one still open goes as cancelled.
  holdCancel?.();
  return new Promise((resolve) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    // rv-50: fires only while held (Hold); let go, key up or focus lost first: nothing.
    const hold = new Hold(HOLD_MS, () => (haptic("success"), done(true)));
    const done = (ok: boolean) => {
      hold.release();
      holdCancel = undefined;
      sheetRoot.hidden = true;
      sheetRoot.replaceChildren();
      document.body.classList.remove("sheet-open");
      root.inert = false;
      render();
      opener?.focus({ preventScroll: true });
      resolve(ok);
    };
    const button = h("button", { class: "hold-btn", "aria-describedby": "hold-help" }, h("span", { class: "hold-fill", "aria-hidden": "true" }), h("span", { class: "hold-label" }, `Hold to ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`));
    const start = () => {
      if (hold.holding) return;
      button.classList.add("holding");
      haptic("light");
      hold.press();
    };
    const let_go = () => {
      button.classList.remove("holding");
      hold.release();
    };
    button.addEventListener("pointerdown", (event) => (event.preventDefault(), start()));
    for (const type of ["pointerup", "pointerleave", "pointercancel", "blur"]) button.addEventListener(type, let_go);
    button.addEventListener("contextmenu", (event) => event.preventDefault());
    button.addEventListener("keydown", (event) => {
      if ((event.key === " " || event.key === "Enter") && !event.repeat) (event.preventDefault(), start());
    });
    button.addEventListener("keyup", (event) => (event.key === " " || event.key === "Enter") && let_go());
    const cancel = h("button", { class: "btn btn-quiet hold-cancel" }, "Cancel");
    cancel.addEventListener("click", () => done(false));
    const panel = h("section", { class: "sheet hold-sheet", role: "dialog", "aria-modal": "true", "aria-labelledby": "hold-title" },
      h("div", { class: "sheet-grip", "aria-hidden": "true" }),
      h("h2", { id: "hold-title", class: "sheet-title" }, reason),
      h("p", { id: "hold-help", class: "hint" }, "Press and hold for 1.5 seconds. Let go to stop."),
      button, cancel);
    const backdrop = h("div", { class: "sheet-backdrop" }, panel);
    backdrop.addEventListener("click", (event) => event.target === backdrop && done(false));
    holdCancel = () => done(false);
    sheetRoot.replaceChildren(backdrop);
    sheetRoot.hidden = false;
    document.body.classList.add("sheet-open");
    root.inert = true;
    tg?.BackButton?.show();
    button.focus();
  });
}

// What the device offers is known once Telegram has answered init (Settings says it); drawn after the module has run.
// rv-50: one bounded, exception-safe init, shared with the guard (a throw or no answer: no biometrics, the fallback).
void (() => {
  const bio = biometric();
  if (bio) void initBiometrics(bio).then(() => render());
})();

let remoteFilter: RemoteFilter = { surface: "all", result: "all" };
const SURFACES: Array<[RemoteFilter["surface"], string]> = [["all", "All"], ["telegram", "💬 Telegram"], ["miniapp", "📲 Mini App"]];
const RESULTS: Array<[RemoteFilter["result"], string]> = [["all", "Any result"], ["done", "Done"], ["already", "Already"], ["rejected", "Refused"], ["error", "Error"], ["expired", "Expired"]];
const RESULT_TONE: Record<string, string> = { done: "ok", already: "dim", rejected: "warn", expired: "warn", error: "bad" };
// ── MA-18: "Fix this": what to do about a failing Health check (instructions only: nothing is set up remotely) ──
const fixRoot = document.getElementById("fix")!;
let fixOpener: HTMLElement | undefined;
function openFix(id: FixId, opener?: HTMLElement): void {
  const fix = fixFor(id);
  fixOpener = opener;
  fixRoot.replaceChildren(h("div", { class: "sheet-backdrop fix-backdrop", "data-act": "fix-close" },
    h("section", { class: "sheet fix", role: "dialog", "aria-modal": "true", "aria-labelledby": "fix-title" },
      h("h2", { id: "fix-title", class: "sheet-title" }, fix.title),
      h("ol", { class: "fix-steps" }, fix.steps.map((line) => h("li", {}, line.split(/(\/fl telegram setup|\/fl telegram on|\/reload)/).map((part, i) => (i % 2 ? h("code", {}, part) : part))))),
      h("button", { class: "btn btn-primary", "data-act": "fix-close", id: "fix-done" }, "Done"))));
  fixRoot.hidden = false;
  document.body.classList.add("sheet-open");
  root.inert = true;
  tg?.BackButton?.show();
  fixRoot.querySelector<HTMLElement>("#fix-done")!.focus();
}
function closeFix(): void {
  if (fixRoot.hidden) return;
  fixRoot.hidden = true;
  fixRoot.replaceChildren();
  document.body.classList.remove("sheet-open");
  root.inert = false;
  render();
  fixOpener?.focus({ preventScroll: true });
  fixOpener = undefined;
}
fixRoot.addEventListener("click", (event) => {
  const el = (event.target as HTMLElement).closest<HTMLElement>("[data-act=fix-close]");
  if (el && (el.id === "fix-done" || event.target === el)) closeFix();
});
fixRoot.addEventListener("keydown", (event) => event.key === "Escape" && closeFix());

// ── MA-17: search (search.ts) and filters (filters.ts), in the app only ──
const searchIndex = new SearchIndex();
const searchRoot = document.getElementById("search")!;
/** The search dialog while open: its query, what opened it (focus goes back), the debounce. */
let search: { query: string; opener?: HTMLElement; timer?: ReturnType<typeof setTimeout> } | undefined;
/** The Feed tab's kinds and window (its session filter is its route's, as before). */
let feedTabFilter: Pick<FeedFilter, "kinds" | "time"> = {};
/** A filter being named for saving (its scope), and why a save was refused. */
let naming: "feed" | "children" | undefined;
const filterStore = new FilterStore({
  cloud: tg?.CloudStorage && supports("6.9") ? tg.CloudStorage : undefined,
  local: (() => {
    try {
      return window.localStorage;
    } catch {
      return undefined;
    }
  })(),
  now: Date.now,
  changed: () => queueMicrotask(() => render()),
});
const searchRows = () => (state.list.data ?? []).map((summary) => ({ summary, snapshot: state.sessions.get(summary.sessionId)?.data, cached: isCached(summary.sessionId) }));
function openSearch(opener?: HTMLElement): void {
  search = { query: "", ...(opener ? { opener } : {}) };
  searchRoot.replaceChildren(h("div", { class: "sheet-backdrop search-backdrop", "data-act": "search-close" },
    h("section", { class: "sheet search", role: "dialog", "aria-modal": "true", "aria-labelledby": "search-title" },
      h("div", { class: "search-head" },
        h("h2", { id: "search-title", class: "sheet-title" }, "Search"),
        h("button", { class: "link", "data-act": "search-close", "aria-label": "Close search" }, "Done")),
      h("input", { id: "search-input", class: "field", type: "search", placeholder: "Sessions, children, questions, the Feed…", autocomplete: "off", "aria-controls": "search-results", "aria-describedby": "search-count" }),
      h("p", { id: "search-count", class: "hint search-count", role: "status", "aria-live": "polite" }, "Type to search what the app has loaded."),
      h("div", { id: "search-results", class: "search-results" }))));
  searchRoot.hidden = false;
  document.body.classList.add("sheet-open");
  // MA-4's modal rule: the page behind is out of reach until it closes.
  root.inert = true;
  tg?.BackButton?.show();
  searchRoot.querySelector<HTMLInputElement>("#search-input")!.focus();
  // What the list names but the app hasn't loaded yet (the same reads as opening each): searched once it is in.
  const missing = (state.list.data ?? []).map((row) => row.sessionId).filter((id) => needsLive(state.sessions.get(id), loadingSessions.has(id), false));
  if (missing.length) void Promise.all(missing.map(loadSession)).then(() => {
    afterLoad();
    showSearch();
  });
}
function closeSearch(): void {
  if (!search) return;
  clearTimeout(search.timer);
  const opener = search.opener;
  search = undefined;
  searchRoot.hidden = true;
  searchRoot.replaceChildren();
  document.body.classList.remove("sheet-open");
  root.inert = false;
  render();
  opener?.focus({ preventScroll: true });
}
/** The results for the query now (the index brought up to date first: only changed sessions are indexed again). */
function showSearch(): void {
  if (!search) return;
  searchIndex.update(searchRows());
  const groups = searchIndex.query(search.query);
  const total = groups.reduce((sum, group) => sum + group.total, 0);
  searchRoot.querySelector("#search-count")!.textContent = !search.query.trim() ? "Type to search what the app has loaded." : total ? `${total} result${total === 1 ? "" : "s"}` : "No results";
  const marked = (text: string) => highlight(text, search!.query).map((part) => (part.hit ? h("mark", {}, part.text) : part.text));
  searchRoot.querySelector("#search-results")!.replaceChildren(...groups.map((group) => h("section", { class: "search-group", "aria-label": group.label },
    h("h3", { class: "search-group-title" }, `${group.label}${group.total > group.results.length ? ` · ${group.results.length} of ${group.total}` : ""}`),
    h("ul", { role: "list" }, group.results.map((result) => h("li", {},
      h("button", { class: "search-result", "data-act": "search-go", "data-result": result.key, "data-group": group.kind },
        h("span", { class: "search-title" }, marked(result.title)),
        h("span", { class: "hint search-sub" }, result.sub ? [marked(result.sub), " · "] : null, result.session, result.cached ? " · cached" : ""))))))));
}
function searchGo(key: string): void {
  const result = searchIndex.query(search?.query ?? "", Infinity).flatMap((group) => group.results).find((item) => item.key === key);
  closeSearch();
  if (!result) return;
  // MA-3's focus: a needs-you card is found, scrolled to and flashed once its session is live.
  if (result.target.focus) cardFocus = result.target.focus;
  go(result.target.route);
  if (result.target.focus) landFocus();
}
searchRoot.addEventListener("input", (event) => {
  if (!search || (event.target as HTMLElement).id !== "search-input") return;
  search.query = (event.target as HTMLInputElement).value;
  clearTimeout(search.timer);
  search.timer = setTimeout(showSearch, 150);
});
searchRoot.addEventListener("keydown", (event) => {
  if (!search) return;
  if (event.key === "Escape") return closeSearch();
  const items = [...searchRoot.querySelectorAll<HTMLElement>("#search-input, .search-result")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    items[Math.max(0, Math.min(items.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
  } else if (event.key === "Enter" && at === 0) {
    event.preventDefault();
    clearTimeout(search.timer);
    showSearch();
    searchRoot.querySelector<HTMLElement>(".search-result")?.click();
  }
});
searchRoot.addEventListener("click", (event) => {
  const el = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (!el || !searchRoot.contains(el)) return;
  if (el.dataset.act === "search-close" && (el === event.target || !el.classList.contains("search-backdrop"))) return closeSearch();
  if (el.dataset.act === "search-go") searchGo(el.dataset.result!);
});

/** The filter of a scope where it is shown now: a session's (its route), or the Feed tab's. */
function currentFilter(scope: "feed" | "children"): FeedFilter & ChildFilter {
  const route = top();
  if (route.view === "session") return scope === "feed"
    ? { ...(route.feedChild ? { child: route.feedChild } : {}), ...(route.feedKinds?.length ? { kinds: route.feedKinds } : {}), ...(route.feedTime ? { time: route.feedTime } : {}) }
    : { ...(route.childStates?.length ? { states: route.childStates } : {}), ...(route.childUnread ? { unread: true as const } : {}) };
  if (route.view === "tabs") return { ...(route.feedSession ? { session: route.feedSession } : {}), ...feedTabFilter };
  return {};
}
function setFilter(scope: "feed" | "children", next: FeedFilter & ChildFilter): void {
  const route = top();
  haptic("selection");
  if (route.view === "session") {
    const { feedChild: _c, feedKinds: _k, feedTime: _t, childStates: _s, childUnread: _u, ...rest } = route;
    const keep = scope === "feed" ? { ...(route.childStates ? { childStates: route.childStates } : {}), ...(route.childUnread ? { childUnread: route.childUnread } : {}) }
      : { ...(route.feedChild ? { feedChild: route.feedChild } : {}), ...(route.feedKinds ? { feedKinds: route.feedKinds } : {}), ...(route.feedTime ? { feedTime: route.feedTime } : {}) };
    const set = scope === "feed"
      ? { ...(next.child ? { feedChild: next.child } : {}), ...(next.kinds?.length ? { feedKinds: next.kinds } : {}), ...(next.time ? { feedTime: next.time } : {}) }
      : { ...(next.states?.length ? { childStates: next.states } : {}), ...(next.unread ? { childUnread: true as const } : {}) };
    state.stack[state.stack.length - 1] = { ...rest, ...keep, ...set } as Route;
  } else if (route.view === "tabs") {
    feedTabFilter = { ...(next.kinds?.length ? { kinds: next.kinds } : {}), ...(next.time ? { time: next.time } : {}) };
    state.stack[state.stack.length - 1] = { ...route, ...(next.session ? { feedSession: next.session } : { feedSession: undefined }) };
  }
  savePrefs();
  render();
}
const toggle = <T,>(list: readonly T[] | undefined, value: T) => (list?.includes(value) ? list.filter((item) => item !== value) : [...(list ?? []), value]);
/** The chips of a scope's filter, Clear, the saved ones (apply, ✕) and Save (named first). */
function filterBar(scope: "feed" | "children"): HTMLElement {
  const now = currentFilter(scope);
  const count = activeCount(now);
  const chip = (act: string, value: string, label: string, on: boolean) => h("button", { class: "chip-btn", "data-act": act, "data-scope": scope, "data-value": value, "aria-pressed": String(on), "data-key": `${act}-${value}` }, label);
  const saved = filterStore.list(scope);
  const ready = filterStore.ready();
  return h("div", { class: "filter-bar", "data-key": `filter-bar-${scope}` },
    scope === "feed"
      ? [h("div", { class: "filter-row", role: "group", "aria-label": "Kind", "data-key": "kinds" }, FEED_KINDS.map((kind) => chip("filter-kind", kind.value, kind.label, !!now.kinds?.includes(kind.value)))),
        h("div", { class: "filter-row", role: "group", "aria-label": "When", "data-key": "time" }, TIME_WINDOWS.map((window) => chip("filter-time", window.value, window.label, now.time === window.value)))]
      : h("div", { class: "filter-row", role: "group", "aria-label": "State", "data-key": "states" }, [...CHILD_GROUPS.map((group) => chip("filter-state", group.value, group.label, !!now.states?.includes(group.value))), chip("filter-unread", "1", "• Unread", !!now.unread)]),
    h("div", { class: "filter-row saved-filters", role: "group", "aria-label": "Saved filters", "data-key": "saved" },
      count ? h("button", { class: "chip-btn", "data-act": "filter-clear", "data-scope": scope, "data-key": "clear" }, `✕ Clear (${count})`) : null,
      saved.map((item) => h("span", { class: "saved-chip", "data-key": item.id },
        h("button", { class: "chip-btn", "data-act": "filter-apply", "data-scope": scope, "data-fid": item.id }, `★ ${item.name}`),
        h("button", { class: "saved-remove", "data-act": "filter-remove", "data-fid": item.id, "aria-label": `Remove the saved filter ${item.name}`, disabled: !ready }, "✕"))),
      count && naming !== scope ? h("button", { class: "chip-btn", "data-act": "filter-save", "data-scope": scope, disabled: !ready || saved.length >= FILTERS_MAX, "data-key": "save" }, saved.length >= FILTERS_MAX ? `At most ${FILTERS_MAX}` : "＋ Save") : null),
    naming === scope ? h("div", { class: "filter-name", "data-key": "naming" },
      h("input", { id: "filter-name", class: "field", maxlength: String(FILTER_NAME_MAX), placeholder: "Name this filter", "aria-label": "Name this filter", autocomplete: "off" }),
      h("button", { class: "btn btn-primary", "data-act": "filter-name-save", "data-scope": scope }, "Save"),
      h("button", { class: "btn btn-quiet", "data-act": "filter-name-cancel" }, "Cancel")) : null,
    !ready ? h("p", { class: "hint", "data-key": "store" }, filterStore.note() ?? "Waiting for Telegram storage: saved filters can't change yet.",
      filterStore.stuck() ? [" ", h("button", { class: "link", "data-act": "filters-device-only" }, "Use on this device only")] : null) : null);
}

function remoteScreen(): HTMLElement[] {
  const groups = remoteGroups(loadedSessions(), remoteFilter, Date.now());
  const filters = (act: string, options: Array<[string, string]>, current: string, label: string) => h("div", { class: "filter-row", role: "group", "aria-label": label, "data-key": act },
    options.map(([value, text]) => h("button", { class: "chip-btn", "data-act": act, "data-value": value, "aria-pressed": String(value === current), "data-key": value }, text)));
  return [
    header("Remote actions", "The last 24 h, from Telegram and this app. Biometrics and holds are checks on this phone only."),
    networkBanner(),
    filters("remote-surface", SURFACES, remoteFilter.surface, "Where from"),
    filters("remote-result", RESULTS, remoteFilter.result, "Result"),
    // MA-17: a window within the 24 h.
    filters("remote-time", [["all", "Any time"], ...TIME_WINDOWS.map((window): [string, string] => [window.value, window.label])], remoteFilter.time ?? "all", "When"),
    state.list.loading && !state.list.data ? skeleton(3) : groups.length ? h("div", { "data-key": "groups" }, groups.map((group) =>
      h("section", { class: "card remote-group", "aria-label": group.title, "data-key": group.sessionId },
        h("h2", {}, group.title),
        h("ul", { class: "remote-list", role: "list" }, group.entries.map((row) => remoteRow(row)))))) :
      emptyState("🛡", "Nothing done remotely", remoteFilter.surface === "all" && remoteFilter.result === "all" && !remoteFilter.time ? "Answers, approvals, orders, stops and closes from Telegram or this app show here for 24 h." : "Nothing matches these filters."),
  ].filter(Boolean) as HTMLElement[];
}
function remoteRow(row: RemoteRow): HTMLElement {
  const note = row.message ?? (row.excerpt ? `“${row.excerpt}”` : undefined);
  return h("li", { "data-key": row.key }, h("button", { class: "remote-row", "data-act": "remote-open", "data-key-ref": row.key },
    h("span", { class: "remote-icon", "aria-hidden": "true" }, row.surface === "telegram" ? "💬" : "📲"),
    h("span", { class: "remote-main" },
      h("span", { class: "remote-title" }, remoteTitle(row)),
      note && h("span", { class: "hint remote-note" }, note)),
    h("span", { class: "remote-side" },
      h("span", { class: `pill remote-result tone-${RESULT_TONE[row.result] ?? "dim"}` }, row.result),
      h("span", { class: "hint remote-at" }, ago(row.at, Date.now())))));
}
function openRemote(key: string): void {
  for (const group of remoteGroups(loadedSessions(), remoteFilter, Date.now())) {
    const row = group.entries.find((item) => item.key === key);
    if (!row) continue;
    const outcome = remoteOpen(row, group.sessionId, state.sessions.get(group.sessionId)?.data, cards());
    if ("toast" in outcome) return (haptic("warning"), showToast(outcome.toast));
    if ("child" in outcome) return go({ view: "child", id: group.sessionId, child: outcome.child });
    if ("session" in outcome) return go({ view: "session", id: outcome.session, seg: "lead" });
    cardFocus = { kind: "card", sessionId: group.sessionId, ref: row.ref! };
    state.stack = [{ view: "tabs", tab: "needs" }];
    render(true);
    return landFocus();
  }
}

// ── MA-8: launch a child, through the lead (launch.ts: the form's model) ──
/** The form's drafts, by session (until sent or the app closes); the requests on their way, by session. */
const launchDrafts = new Map<string, LaunchDraft>();
/** rv-53: completion recorded by the action handler (actions' onChange), not by a render. */
const launchTracks = new LaunchTracks();
function launchOptionsOf(id: string): LaunchOptions | undefined {
  return state.sessions.get(id)?.data?.launch;
}
function draftOf(id: string): LaunchDraft | undefined {
  const options = launchOptionsOf(id);
  if (!options) return undefined;
  if (!launchDrafts.has(id)) launchDrafts.set(id, newDraft(options));
  return launchDrafts.get(id);
}
function editLaunch(change: (draft: LaunchDraft) => LaunchDraft, redraw = true): void {
  const route = top();
  if (route.view !== "launch") return;
  const draft = draftOf(route.id);
  if (!draft) return;
  launchDrafts.set(route.id, change(draft));
  if (redraw) render();
  else syncLaunchForm(route.id);
}
function launchScreen(route: Extract<Route, { view: "launch" }>): HTMLElement[] {
  const snapshot = state.sessions.get(route.id)?.data;
  const options = snapshot?.launch;
  const draft = draftOf(route.id);
  if (!snapshot || !options || !draft) return [header("New child"), snapshot ? emptyState("🚫", "This lead takes no launch requests", "It needs Telegram input on (an M2 lead).") : skeleton(4)];
  const view = launchFormView(draft, options, snapshot.children.map((child) => child.name));
  const blocked = blockedFor(route.id);
  const field = (id: string, label: string, control: HTMLElement, hint?: string) => h("div", { class: "launch-field", "data-key": id }, h("label", { class: "field-label", for: id }, label), control, hint && h("p", { class: "hint" }, hint));
  return [
    header("New child", `Asks the lead of ${snapshot.title}: it decides and launches, with its approval.`),
    (networkBanner(route.id) ?? offlineBanner(route.id))!,
    h("section", { class: "card launch-form", "aria-label": "New child", "data-key": "form" },
      field("launch-profile", "Profile", h("select", { id: "launch-profile", class: "field", "data-launch": "profile" }, options.profiles.map((profile) => h("option", { value: profile.name }, profile.description ? `${profile.name} — ${profile.description}` : profile.name)))),
      field("launch-cwd", "Working dir", h("select", { id: "launch-cwd", class: "field", "data-launch": "cwd" }, options.cwds.map((cwd) => h("option", { value: cwd.key }, cwd.path))), "The session's recent dirs; the lead sees the real path."),
      h("button", { class: "switch-row", role: "switch", "aria-checked": String(draft.worktree), "data-act": "launch-worktree", "data-key": "worktree", disabled: !canWorktree(draft.profile, options) && !draft.worktree, "aria-describedby": "worktree-help" },
        h("span", {}, "In a new worktree"), h("span", { class: `toggle${draft.worktree ? " on" : ""}`, "aria-hidden": "true" })),
      h("p", { class: "hint", id: "worktree-help", "data-key": "worktree-help" }, canWorktree(draft.profile, options) ? "A checkout of its own, from committed HEAD." : `${draft.profile} works where it's started: no worktree.`),
      field("launch-name", "Name (optional)", h("input", { id: "launch-name", class: "field", "data-launch": "name", maxlength: "48", autocomplete: "off", autocapitalize: "none", spellcheck: "false", placeholder: "lowercase, e.g. odds-fix" })),
      h("div", { class: "launch-field", "data-key": "templates" }, h("p", { class: "field-label", id: "tpl-label" }, "Template"),
        h("div", { class: "filter-row", role: "group", "aria-labelledby": "tpl-label" }, options.templates.map((template) =>
          h("button", { class: "chip-btn", "data-act": "launch-template", "data-template": template.id, "aria-pressed": String(draft.template === template.id), "data-key": template.id }, template.label)))),
      LAUNCH_SECTIONS.map((section) => field(`launch-${section}`, section === "Goal" ? "Goal (required)" : section,
        h("textarea", { id: `launch-${section}`, class: "field launch-text", rows: section === "Goal" ? "2" : "3", "data-launch": "section", "data-section": section }))),
      h("p", { class: "sheet-help", "data-key": "help" }, h("span", { class: "launch-problem", role: "status" }, view.problems[0] ?? ""), h("span", { class: `sheet-count launch-count${view.over ? " over" : ""}` }, view.count)),
      blocked ? h("p", { class: "hint", "data-key": "blocked" }, blocked) : null,
      h("button", { class: "btn btn-primary launch-send", "data-act": "launch-send", disabled: !view.canSend || !!blocked, "data-key": "send" }, "Ask the lead to launch"),
      h("p", { class: "hint", "data-key": "how" }, "A request, not a launch: the lead checks it against its goal and rules and launches with its approval dialog (it shows in Needs you). Biometrics or a hold confirm it here.")),
  ].filter(Boolean) as HTMLElement[];
}
/** The form's fields from the draft (a render keeps nodes, not what is typed in them), and its count and first problem. */
function syncLaunchForm(id: string): void {
  const draft = launchDrafts.get(id);
  const options = launchOptionsOf(id);
  const snapshot = state.sessions.get(id)?.data;
  if (!draft || !options || !snapshot) return;
  const set = (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null, value: string) => {
    if (el && el.value !== value) el.value = value;
  };
  set(root.querySelector<HTMLSelectElement>("#launch-profile"), draft.profile);
  set(root.querySelector<HTMLSelectElement>("#launch-cwd"), draft.cwdKey);
  set(root.querySelector<HTMLInputElement>("#launch-name"), draft.name);
  for (const area of root.querySelectorAll<HTMLTextAreaElement>("textarea[data-section]")) set(area, draft.sections[area.dataset.section as LaunchSection]);
  const view = launchFormView(draft, options, snapshot.children.map((child) => child.name));
  const count = root.querySelector<HTMLElement>(".launch-count");
  if (count) {
    count.textContent = view.count;
    count.classList.toggle("over", view.over);
  }
  const problem = root.querySelector<HTMLElement>(".launch-problem");
  if (problem) problem.textContent = view.problems[0] ?? "";
  const send = root.querySelector<HTMLButtonElement>(".launch-send");
  if (send) send.disabled = !view.canSend || !!blockedFor(id);
}
root.addEventListener("input", (event) => {
  const el = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  const what = el.dataset?.launch;
  if (!what) return;
  if (what === "profile") editLaunch((draft) => setProfile(draft, el.value, launchOptionsOf(top().view === "launch" ? (top() as { id: string }).id : "")));
  else if (what === "cwd") editLaunch((draft) => ({ ...draft, cwdKey: el.value }), false);
  else if (what === "name") editLaunch((draft) => ({ ...draft, name: el.value }), false);
  else if (what === "section") editLaunch((draft) => ({ ...draft, sections: { ...draft.sections, [el.dataset.section as LaunchSection]: el.value } }), false);
});
/** Ask the lead, past the guard (MA-6: a launch is risky); then back to the session, the request tracked there. */
async function sendLaunch(): Promise<void> {
  const route = top();
  if (route.view !== "launch") return;
  const id = route.id;
  const draft = launchDrafts.get(id);
  const options = launchOptionsOf(id);
  const snapshot = state.sessions.get(id)?.data;
  if (!draft || !options || !snapshot || !launchFormView(draft, options, snapshot.children.map((child) => child.name)).canSend) return;
  const texts = { confirm: launchConfirmText(draft, options), reason: `Launch ${draft.profile}` };
  if (!(await guard("launch", texts.confirm, texts.reason))) return;
  const body = launchBody(draft);
  const key = `${id}:launch:${Date.now()}`;
  const said = `launch request (${draft.profile})`;
  void act(key, id, body, said, undefined, texts);
  launchTracks.add(id, { key, profile: draft.profile, ...(body.name ? { name: body.name } : {}), at: Date.now(), known: snapshot.children.map((child) => child.name) });
  launchDrafts.delete(id);
  back();
}
/** The session's requests on their way: the action's outcome, then whether the lead launched it. */
function launchTracksView(id: string, snapshot: Snapshot): HTMLElement | null {
  const tracks = launchTracks.rows(id, snapshot, Date.now());
  if (!tracks.length) return null;
  return h("div", { class: "stack launch-tracks", "data-key": "launch-tracks" }, tracks.map((track) => {
    const pending = actions.tracked.get(track.key);
    const follow = track.follow;
    return h("section", { class: "card launch-track", "aria-label": "Launch request", "data-key": track.key },
      h("p", { class: "launch-track-title" }, `🚀 Launch request · ${track.profile}${track.name ? ` · ${track.name}` : ""}`),
      pending ? pendingLine(track.key) : track.sent ? h("p", { class: "hint", "data-key": "sent" }, "✓ sent to the lead") : null,
      follow?.state === "launched" ? h("div", { class: "outcome outcome-ok", role: "status", "data-key": "follow" }, h("span", {}, `launched ✓ ${follow.child} `),
        h("button", { class: "link", "data-act": "open-child", "data-id": id, "data-child": follow.child }, "Open"))
        : follow?.state === "late" ? h("p", { class: "hint", "data-key": "follow" }, "Not launched yet: ask the lead (Lead tab).")
        : follow ? h("p", { class: "hint", "data-key": "follow" }, "Waiting for the lead's launch: its approval shows in Needs you.") : null);
  }));
}

/** MA-10: an action's place: a check's row (accept or reject), the status (pause or resume), complete. */
const goalActionKey = (id: string, op: string, check?: number) => `${id}:goal:${check !== undefined ? `check:${check}` : op === "resume" ? "pause" : op}`;

// ── MA-9: Settings › Flock (model.ts flockSettingsView: the values are the snapshot's, never what was asked) ──
function flockSettingsCards(): HTMLElement[] {
  return loadedSessions().filter(({ summary, snapshot }) => summary.online && snapshot).map(({ summary, snapshot }) => {
    const id = summary.sessionId;
    const blocked = actBlocked(summary.online, state.network, takesActions(snapshot), isCached(id));
    return h("section", { class: "card settings flock-settings", "aria-label": `Flock · ${summary.title}`, "data-key": `flock-${id}` },
      h("h2", {}, `Flock · ${summary.title}`),
      flockSettingsView(snapshot!).map((row) => {
        const key = `${id}:setting:${row.name}`;
        const off = row.disabled ?? blocked ?? (row.value === undefined ? "this Pi doesn't say (update pi-flock)" : undefined);
        const control = row.kind === "toggle"
          ? h("button", { class: "switch-row", role: "switch", "aria-checked": row.value === undefined ? "mixed" : String(row.value === "on"), "data-act": "setting", "data-id": id, "data-name": row.name, "data-value": row.value === "on" ? "off" : "on", disabled: !!off, "data-key": "control" },
            h("span", {}, row.label), h("span", { class: `toggle${row.value === "on" ? " on" : ""}`, "aria-hidden": "true" }))
          : h("div", { class: "setting-choice", "data-key": "control" },
            h("p", { class: "setting-label", id: `lbl-${id}-${row.name}` }, row.label, h("span", { class: "hint" }, row.value === undefined ? " · unknown" : row.current ? ` · ${row.current}` : "")),
            h("div", { class: "filter-row", role: "group", "aria-labelledby": `lbl-${id}-${row.name}` }, row.options.map((option) =>
              h("button", { class: "chip-btn", "data-act": "setting", "data-id": id, "data-name": row.name, "data-value": option, "aria-pressed": String(row.value === option), disabled: !!off, "data-key": option }, option))));
        return h("div", { class: "setting-row", "data-key": row.name }, control,
          h("p", { class: "hint setting-hint", "data-key": "hint" }, off ?? row.hint),
          actions.tracked.has(key) ? h("div", { "data-key": "outcome" }, pendingLine(key)) : null);
      }));
  });
}
async function changeSetting(el: HTMLElement): Promise<void> {
  const id = el.dataset.id!;
  const name = el.dataset.name as SettingName;
  const value = el.dataset.value!;
  const snapshot = state.sessions.get(id)?.data;
  const row = snapshot && flockSettingsView(snapshot).find((item) => item.name === name);
  if (!row || row.value === value || row.disabled) return;
  // Easily undone, so a confirm only (no second factor); review off and telegram off warn in it.
  const confirm = settingConfirmText(name, value, summaryOf(id)?.title ?? snapshot!.title);
  if (!(await confirmAsk(confirm))) return;
  // rv-54: kept with it: Retry asks this again.
  await act(`${id}:setting:${name}`, id, { kind: "setting", name, value }, `${name} ${value}`, undefined, { confirm, reason: `${name} ${value}` });
}

// ── MA-12: Settings › Notifications (model.ts notifyView: what Pi applies, read from the snapshot) ──
const deviceTz = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
})();
const allZones = (): string[] => {
  try {
    return (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    return [];
  }
};
/** Quiet hours being edited, per session, until saved or cancelled. */
const quietDrafts = new Map<string, QuietHours>();
const notifyKey = (id: string, what: string) => `${id}:notify:${what}`;
const sameQuiet = (a: QuietHours | null | undefined, b: QuietHours | null | undefined) => (!a && !b) || (!!a && !!b && a.start === b.start && a.end === b.end && a.tz === b.tz);
// ── MA-14: Usage (model.ts usageView) and Settings › Budget ──
function usageCard(id: string, snapshot: Snapshot): HTMLElement | null {
  const view = usageView(snapshot.cost);
  if (!view) return null;
  return h("section", { class: "card usage", "aria-label": "Usage", "data-key": "usage" },
    h("div", { class: "usage-head", "data-key": "head" },
      h("h2", {}, "Usage"),
      h("p", { class: "usage-totals" }, h("span", {}, h("b", {}, view.today), " today"), h("span", {}, h("b", {}, view.week), " this week"))),
    h("ol", { class: "usage-rows", "data-key": "rows" }, view.rows.map((row) => h("li", { class: `usage-row${row.lead ? " lead" : ""}`, "data-key": row.lead ? "\u0000lead" : row.name },
      h("span", { class: "usage-name" }, row.name),
      h("span", { class: "usage-bar", "aria-hidden": "true" }, h("i", { "data-pct": String(row.pct) })),
      h("span", { class: "usage-amounts" }, h("span", { class: "hint" }, row.today), " · ", row.week)))),
    h("p", { class: "hint usage-foot", "data-key": "foot" }, view.note ?? "Pi's own accounting: today and this week (from Monday), in the operator's time zone.",
      " ", h("button", { class: "link", "data-act": "open-settings", "data-key": "budget-link" }, snapshot.cost?.budget ? "Budget…" : "Set a budget…")));
}
/** The limits being edited, per session (the fields' text), until saved. */
const budgetDrafts = new Map<string, { daily: string; weekly: string }>();
function budgetCards(): HTMLElement[] {
  return loadedSessions().filter(({ summary, snapshot }) => summary.online && snapshot?.cost).map(({ summary, snapshot }) => {
    const id = summary.sessionId;
    const off = actBlocked(summary.online, state.network, takesActions(snapshot), isCached(id));
    const saved = budgetView(snapshot!.cost);
    const draft = budgetDrafts.get(id) ?? saved;
    const key = `${id}:budget`;
    const field = (period: "daily" | "weekly", label: string) => h("label", { class: "budget-field", "data-key": period }, label,
      h("span", { class: "budget-input" }, "$", h("input", { type: "number", inputmode: "decimal", min: "0.01", step: "0.01", class: "field", "data-budget": period, "data-id": id, value: draft[period], placeholder: "none", disabled: !!off })));
    const changed = draft.daily !== saved.daily || draft.weekly !== saved.weekly;
    return h("section", { class: "card settings budget-settings", "aria-label": `Budget · ${summary.title}`, "data-key": `budget-${id}` },
      h("h2", {}, `Budget · ${summary.title}`),
      h("p", { class: "hint", "data-key": "about" }, "A daily and a weekly limit for this session (USD). At 80 % and 100 % Telegram rings once each (Notifications › Budget warnings) and a banner shows here. Empty: no limit."),
      h("div", { class: "budget-fields", "data-key": "fields" }, field("daily", "Daily"), field("weekly", "Weekly")),
      h("div", { class: "row-actions", "data-key": "save" },
        h("button", { class: "btn btn-primary", "data-act": "budget-save", "data-id": id, disabled: !!off || !changed }, "Save budget"),
        h("button", { class: "btn btn-quiet", "data-act": "budget-none", "data-id": id, disabled: !!off || (!saved.daily && !saved.weekly) }, "No budget")),
      off ? h("p", { class: "hint", "data-key": "off" }, off) : null,
      actions.tracked.has(key) ? h("div", { "data-key": "outcome" }, pendingLine(key)) : null);
  });
}
/** Empty is none; anything else a positive amount (else it isn't sent: Pi would refuse it anyway). */
const budgetValue = (text: string): number | null | undefined => {
  if (!text.trim()) return null;
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : undefined;
};
async function saveBudget(id: string, none = false): Promise<void> {
  if (blockedFor(id)) return;
  const saved = budgetView(state.sessions.get(id)?.data?.cost);
  const draft = none ? { daily: "", weekly: "" } : budgetDrafts.get(id) ?? saved;
  const daily = budgetValue(draft.daily);
  const weekly = budgetValue(draft.weekly);
  if (daily === undefined || weekly === undefined) return showToast("A budget is a positive amount in dollars, or empty for none.");
  budgetDrafts.delete(id);
  const said = `budget daily ${daily ?? "none"}, weekly ${weekly ?? "none"}`;
  await act(`${id}:budget`, id, { kind: "budget", daily, weekly }, said);
}
root.addEventListener("input", (event) => {
  const el = event.target as HTMLInputElement;
  const period = el.dataset?.budget as "daily" | "weekly" | undefined;
  const id = el.dataset?.id;
  if (!period || !id) return;
  const first = !budgetDrafts.has(id);
  budgetDrafts.set(id, { ...(budgetDrafts.get(id) ?? budgetView(state.sessions.get(id)?.data?.cost)), [period]: el.value });
  if (first) render();
  else {
    const card = el.closest(".budget-settings");
    const saved = budgetView(state.sessions.get(id)?.data?.cost);
    const draft = budgetDrafts.get(id)!;
    const save = card?.querySelector<HTMLButtonElement>("[data-act=budget-save]");
    if (save) save.disabled = !!blockedFor(id) || (draft.daily === saved.daily && draft.weekly === saved.weekly);
  }
});
function notifyCards(): HTMLElement[] {
  return loadedSessions().filter(({ summary, snapshot }) => summary.online && snapshot?.notify).map(({ summary, snapshot }) => {
    const id = summary.sessionId;
    const view = notifyView(snapshot!)!;
    const off = view.disabled ?? actBlocked(summary.online, state.network, takesActions(snapshot), isCached(id));
    const editing = quietDrafts.get(id);
    const shown = editing ?? view.quiet;
    const zones = [...new Set([shown?.tz, deviceTz, ...allZones()].filter((zone): zone is string => !!zone))];
    const quietKey = notifyKey(id, "quiet");
    return h("section", { class: "card settings notify-settings", "aria-label": `Notifications · ${summary.title}`, "data-key": `notify-${id}` },
      h("h2", {}, `Notifications · ${summary.title}`),
      h("p", { class: "hint", "data-key": "about" }, "What reaches Telegram: 🔔 ring, 🔕 silent, or off (not sent; this app still shows it)."),
      view.rows.map((row) => {
        const key = notifyKey(id, row.type);
        const lockedOff = row.options.find((option) => option.disabled)?.disabled;
        return h("div", { class: "setting-row", "data-key": row.type },
          h("div", { class: "setting-choice", "data-key": "control" },
            h("p", { class: "setting-label", id: `nl-${id}-${row.type}` }, row.label),
            h("div", { class: "filter-row segmented", role: "radiogroup", "aria-labelledby": `nl-${id}-${row.type}` }, row.options.map((option) =>
              h("button", { class: "chip-btn", role: "radio", "aria-checked": String(row.mode === option.mode), "data-act": "notify", "data-id": id, "data-type": row.type, "data-mode": option.mode,
                disabled: !!(off ?? option.disabled), ...(option.disabled ? { "aria-label": `${option.label}: ${option.disabled}` } : {}), "data-key": option.mode }, option.label)))),
          h("p", { class: "hint setting-hint", "data-key": "hint" }, off ?? (lockedOff ? `${row.hint} It ${lockedOff.replace(/: ring or silent$/, "")}: never off.` : row.hint)),
          actions.tracked.has(key) ? h("div", { "data-key": "outcome" }, pendingLine(key)) : null);
      }),
      h("div", { class: "setting-row quiet-row", "data-key": "quiet" },
        h("button", { class: "switch-row", role: "switch", "aria-checked": String(!!shown), "data-act": "quiet-toggle", "data-id": id, disabled: !!off, "data-key": "control" },
          h("span", {}, "Quiet hours"), h("span", { class: `toggle${shown ? " on" : ""}`, "aria-hidden": "true" })),
        shown ? h("div", { class: "quiet-fields", "data-key": "fields" },
          h("label", { class: "quiet-field", "data-key": "start" }, "From", h("input", { type: "time", class: "field", "data-quiet": "start", "data-id": id, value: shown.start, disabled: !!off })),
          h("label", { class: "quiet-field", "data-key": "end" }, "Until", h("input", { type: "time", class: "field", "data-quiet": "end", "data-id": id, value: shown.end, disabled: !!off })),
          h("label", { class: "quiet-field quiet-tz", "data-key": "tz" }, "Time zone", h("select", { class: "field", "data-quiet": "tz", "data-id": id, disabled: !!off },
            zones.map((zone) => h("option", { value: zone, selected: zone === shown.tz }, zone === deviceTz ? `${zone} (this device)` : zone))))) : null,
        h("p", { class: "hint setting-hint", "data-key": "hint" }, view.quiet ? `Now ${view.quiet.start}–${view.quiet.end} ${view.quiet.tz}: a ring is silent then; answers still work.` : "A ring is silent in these hours; answers still work."),
        editing ? h("div", { class: "row-actions", "data-key": "save" },
          h("button", { class: "btn btn-primary quiet-save", "data-act": "quiet-save", "data-id": id, disabled: !!off || sameQuiet(editing, view.quiet) }, "Save quiet hours"),
          h("button", { class: "btn btn-quiet", "data-act": "quiet-cancel", "data-id": id }, "Cancel")) : null,
        actions.tracked.has(quietKey) ? h("div", { "data-key": "outcome" }, pendingLine(quietKey)) : null));
  });
}
/** One kind's mode: a confirm only when it turns off (Retry asks it again); pending and result on its row. */
async function changeNotify(el: HTMLElement): Promise<void> {
  const id = el.dataset.id!;
  const type = el.dataset.type as NotifyKind;
  const mode = el.dataset.mode as NotifyMode;
  const snapshot = state.sessions.get(id)?.data;
  const row = snapshot && notifyView(snapshot)?.rows.find((item) => item.type === type);
  if (!row || row.mode === mode || row.options.find((option) => option.mode === mode)?.disabled || blockedFor(id)) return;
  const change: NotifyChange = { type, mode };
  const confirm = notifyConfirmText(change, summaryOf(id)?.title ?? snapshot!.title);
  if (confirm && !(await confirmAsk(confirm))) return;
  await act(notifyKey(id, type), id, { kind: "notify", type, mode }, notifySaid(change), undefined, confirm ? { confirm, reason: notifySaid(change) } : undefined);
}
async function saveQuiet(id: string, quiet: QuietHours | null): Promise<void> {
  if (blockedFor(id)) return;
  quietDrafts.delete(id);
  await act(notifyKey(id, "quiet"), id, { kind: "notify", quiet }, notifySaid({ quiet }));
}
root.addEventListener("input", (event) => {
  const el = event.target as HTMLInputElement | HTMLSelectElement;
  const field = el.dataset?.quiet as keyof QuietHours | undefined;
  const id = el.dataset?.id;
  if (!field || !id || !el.value) return;
  const saved = state.sessions.get(id)?.data?.notify?.quiet;
  const draft = { ...quietDraft(quietDrafts.get(id) ?? saved, deviceTz), [field]: el.value };
  const first = !quietDrafts.has(id);
  quietDrafts.set(id, draft);
  if (first) return render();
  const save = el.closest(".notify-settings")?.querySelector<HTMLButtonElement>(".quiet-save");
  if (save) save.disabled = sameQuiet(draft, saved) || !!blockedFor(id);
});

function settingsScreen(): HTMLElement[] {
  const set = chipStore.get();
  const note = chipStore.note();
  // wo-18: a fresh device edits nothing until Telegram's storage has answered (read-only, with Retry).
  const waiting = !chipStore.ready();
  const full = set.chips.length >= CHIPS_MAX || waiting;
  return [
    header("Settings"),
    waiting ? h("div", { class: "banner banner-warn", role: "status", "data-key": "chips-waiting" }, h("span", {}, "Waiting for Telegram storage… The quick actions can't change until it answers. "),
      h("button", { class: "link", "data-act": "chips-retry" }, "Retry"),
      // rv-49: it failed or didn't answer: keep them on this device until it does.
      chipStore.stuck() ? h("button", { class: "link", "data-act": "chips-device-only" }, "Use on this device only") : null) : note ? banner("warn", note, "chip-note") : null,
    h("section", { class: "card settings", "aria-labelledby": "qa-title", "data-key": "qa" },
      h("h2", { id: "qa-title" }, "Quick actions"),
      h("p", { class: "hint" }, "Chips above the message box: plain text to the lead or a child, through the same steer and order. A tap fills the message; press and hold sends after a confirm."),
      h("button", { class: "switch-row", role: "switch", "aria-checked": String(set.sendNow), "data-act": "chips-send-now", "data-key": "send-now", disabled: waiting },
        h("span", {}, "Chips send immediately"), h("span", { class: `toggle${set.sendNow ? " on" : ""}`, "aria-hidden": "true" })),
      h("ol", { class: "chip-list", "data-key": "list" }, set.chips.map((chip, i) => h("li", { class: "chip-row", "data-key": chip.id },
        h("div", { class: "chip-row-main" },
          h("p", { class: "chip-row-label" }, chip.label, h("span", { class: "pill chip-target" }, TARGET_LABEL[chip.target])),
          h("p", { class: "hint chip-row-text" }, chip.text)),
        h("div", { class: "chip-row-actions" },
          h("button", { class: "icon-btn", "data-act": "chip-move", "data-chip": chip.id, "data-by": "-1", disabled: i === 0 || waiting, "aria-label": `Move ${chip.label} up` }, "↑"),
          h("button", { class: "icon-btn", "data-act": "chip-move", "data-chip": chip.id, "data-by": "1", disabled: i === set.chips.length - 1 || waiting, "aria-label": `Move ${chip.label} down` }, "↓"),
          h("button", { class: "link", "data-act": "chip-edit", "data-chip": chip.id, disabled: waiting, "aria-label": `Edit ${chip.label}` }, "Edit"))))),
      h("div", { class: "row-actions" },
        h("button", { class: "btn btn-primary", "data-act": "chip-edit", disabled: full }, waiting ? "Add a quick action" : full ? `At most ${CHIPS_MAX}` : "Add a quick action"),
        h("button", { class: "btn btn-quiet", "data-act": "chips-reset", disabled: waiting }, "Reset to defaults"))),
    // MA-6: the second confirmation, and the audit trail.
    h("section", { class: "card settings", "aria-labelledby": "safety-title", "data-key": "safety" },
      h("h2", { id: "safety-title" }, "Safety"),
      h("button", { class: "switch-row", role: "switch", "aria-checked": String(!!set.bioApprovals), "data-act": "bio-approvals", "data-key": "bio", disabled: waiting, "aria-describedby": "bio-help" },
        h("span", {}, "Require biometrics for approvals"), h("span", { class: `toggle${set.bioApprovals ? " on" : ""}`, "aria-hidden": "true" })),
      h("p", { id: "bio-help", class: "hint" }, biometricNote()),
      h("button", { class: "nav-row", "data-act": "open-remote", "data-key": "remote" }, h("span", {}, "Remote actions (24 h)"), icon(ICONS.chevron))),
    // MA-9: each online session's switches, as its snapshot says (changed through the lead's own /fl setters).
    ...flockSettingsCards(),
    // MA-12: what rings on Telegram, per online session (kept on its Pi, applied by its publisher).
    ...notifyCards(),
    // MA-14: each online session's budget.
    ...budgetCards(),
    // MA-16: each online session's worktrees.
    ...loadedSessions().filter(({ summary, snapshot }) => summary.online && snapshot?.worktrees).map(({ summary, snapshot }) => h("section", { class: "card settings", "aria-label": `Worktrees · ${summary.title}`, "data-key": `wt-${summary.sessionId}` },
      h("button", { class: "nav-row", "data-act": "open-worktrees", "data-id": summary.sessionId }, h("span", {}, `Worktrees · ${summary.title} (${snapshot!.worktrees!.filter((row) => row.prunable).length} prunable)`), icon(ICONS.chevron)))),
    // MA-7: what this app, its relay and each Pi are, and how the data comes in.
    h("section", { class: "card settings", "aria-labelledby": "health-title", "data-key": "health" },
      h("h2", { id: "health-title" }, "Health"),
      h("dl", { class: "health-list" }, healthView({
        relayVersion, appBuild: BUILD_ID, live: state.live, reconnects, roundTrip: lastRoundTrip, open: openMetrics,
        // MA-18: a session's own failing checks too (offline, a budget alert), each with "Fix this". rv-63: every listed
        // session, loaded or not ("Pi offline" needs only the list's summary).
        sessions: loadedSessions().map(({ summary, snapshot }) => ({ title: summary.title, loaded: !!snapshot, pi: snapshot?.pi, online: summary.online, ...(budgetBanner(snapshot?.cost) ? { budget: budgetBanner(snapshot?.cost)!.text.replace(/^\S+\s/, "") } : {}) })),
      }).map((row) => h("div", { class: `health-row${row.tone === "warn" ? " warn" : ""}`, "data-key": row.label },
        h("dt", {}, row.label), h("dd", {}, row.value, row.hint && h("span", { class: "hint health-hint" }, row.hint),
          row.fix ? h("button", { class: "link fix-link", "data-act": "open-fix", "data-fix": row.fix, "aria-label": `Fix this: ${row.label}` }, "Fix this") : null)))),
      // MA-15: what this device keeps to open instantly, and how to drop it.
      h("p", { class: "hint", "data-key": "cache-note" }, "To open instantly, this device keeps the last session list and up to 5 opened sessions (as the relay sent them: redacted; never diffs, reports, the conversation or drafts), for this Telegram account only."),
      h("div", { class: "row-actions", "data-key": "cache" }, h("button", { class: "btn btn-quiet", "data-act": "clear-cache" }, "Clear cache"))),
  ].filter(Boolean) as HTMLElement[];
}
// The bottom buttons are the sheet's while it is open (Send, Cancel), else the view's context actions.
tg?.MainButton?.onClick(() => (sheet ? sendSheet() : void runBottom(bottom.main?.act, bottom.gateKey)));
tg?.SecondaryButton?.onClick(() => (sheet ? closeSheet() : void runBottom(bottom.secondary?.act, bottom.gateKey)));
sheetRoot.addEventListener("input", (event) => {
  if (!sheet) return;
  const field = (event.target as HTMLElement).dataset?.field;
  // MA-4: the editor's label and target.
  if (sheet.chip && (field === "label" || field === "target")) {
    sheet.chip.chip = { ...sheet.chip.chip, [field]: (event.target as HTMLInputElement).value };
    return syncSheet();
  }
  if (!(event.target instanceof HTMLTextAreaElement)) return;
  sheet.text = event.target.value;
  syncSheet();
});
sheetRoot.addEventListener("change", (event) => {
  if (sheet?.chip && (event.target as HTMLElement).dataset?.field === "target") {
    sheet.chip.chip = { ...sheet.chip.chip, target: (event.target as HTMLSelectElement).value as Chip["target"] };
    syncSheet();
  }
});
sheetRoot.addEventListener("keydown", (event) => {
  // rv-50: Escape cancels a hold too (it isn't a sheet).
  if (event.key === "Escape") return holdCancel ? holdCancel() : closeSheet();
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) sendSheet();
});

// ── Views ──
const pill = (text: string, cls = "") => h("span", { class: `pill ${cls}` }, text);
const elapsed = (sec: number, at: number) => h("span", { class: "elapsed", "data-sec": sec, "data-at": at }, formatElapsed(sec + (Date.now() - at) / 1000));
const agoText = (at: number) => h("span", { "data-ago": at }, ago(at, Date.now()));
const emptyState = (glyph: string, title: string, hint?: string, action?: HTMLElement) =>
  h("div", { class: "empty", role: "status" }, h("div", { class: "empty-glyph", "aria-hidden": "true" }, glyph), h("p", { class: "empty-title" }, title), hint && h("p", { class: "hint" }, hint), action);
const skeleton = (n: number, tall = false) => h("div", { class: "skeletons", "aria-busy": "true", "aria-label": "Loading" }, Array.from({ length: n }, (_, i) => h("div", { class: `skeleton${tall ? " tall" : ""}`, "data-key": `sk${i}` })));
const banner = (tone: "warn" | "dim", text: Child, key: string) => h("div", { class: `banner banner-${tone}`, role: "status", "data-key": key }, text);

// ── MA-16: Worktrees (model.ts worktreesView): the flock's, from its lead; pruned by the lead on request ──
const pruneTracks = new PruneTracks();
function worktreesScreen(route: Extract<Route, { view: "worktrees" }>): HTMLElement[] {
  const snapshot = state.sessions.get(route.id)?.data;
  const title = summaryOf(route.id)?.title ?? snapshot?.title ?? "Session";
  if (!snapshot) return [header("Worktrees"), skeleton(3)];
  const view = worktreesView(snapshot);
  if (!view) return [header(`Worktrees · ${title}`), emptyState("⎇", "Not from this Pi", "Its pi-flock is older: update it to see its worktrees here.")];
  const count = view.groups.reduce((sum, group) => sum + group.rows.length, 0);
  const blocked = blockedFor(route.id);
  const key = `${route.id}:prune`;
  const tracks = pruneTracks.rows(route.id, snapshot, Date.now());
  return [
    header(`Worktrees · ${title}`, `${count} worktree${count === 1 ? "" : "s"} · ${view.prunable} prunable`),
    (networkBanner(route.id) ?? offlineBanner(route.id))!,
    view.prunable ? h("div", { class: "prune-all", "data-key": "prune-all" },
      h("button", { class: "btn btn-primary", "data-act": "prune-request", "data-id": route.id, disabled: !!blocked, "data-key": "btn" }, `Prune ${view.prunable} worktree${view.prunable === 1 ? "" : "s"}`),
      h("p", { class: "hint", "data-key": "hint" }, blocked ?? "Pi removes each one and its branch with flock's prune (never forced), checking each again first: any that changed is skipped.")) : null,
    tracks.length ? h("div", { class: "stack prune-tracks", "data-key": "tracks" }, tracks.map((track) => h("section", { class: "card prune-track", "data-key": track.key },
      h("p", { class: "launch-track-title" }, `🧹 Prune · ${track.keys.length} worktree${track.keys.length === 1 ? "" : "s"}`),
      actions.tracked.has(track.key) ? pendingLine(track.key) : null,
      track.follow ? h("div", { class: `outcome ${track.tone === "ok" ? "outcome-ok" : track.tone === "partial" ? "outcome-busy" : "outcome-error"}`, role: "status", "data-key": "follow" }, track.follow) : null))) : null,
    count ? null : emptyState("🌿", "No flock worktrees", "Children with worktree: true leave theirs here until they're pruned."),
    ...view.groups.map((group) => h("section", { class: "card worktrees", "aria-label": `Worktrees of ${group.repo}`, "data-key": `repo-${group.repo}` },
      h("h2", {}, group.repo),
      h("ul", { class: "worktree-rows", "data-key": "rows" }, group.rows.map((row) => h("li", { class: "worktree-row", "data-key": row.key },
        h("div", { class: "worktree-main" },
          h("p", { class: "worktree-path mono" }, row.path),
          h("p", { class: "hint worktree-branch" }, `⎇ ${row.branch}`, row.child ? [" · ", h("button", { class: "link", "data-act": "open-child", "data-id": route.id, "data-child": row.child }, row.child)] : null),
          h("span", { class: "chips" }, row.chips.map((chip) => pill(chip, chip === "prunable" ? "pill-ok" : chip === "merged" || chip === "clean" ? "pill-dim" : "pill-warn"))),
          row.reason ? h("p", { class: "hint worktree-reason" }, row.reason) : null),
        row.prunable ? h("button", { class: "chip-btn", "data-act": "prune-request", "data-id": route.id, "data-key-ref": row.key, disabled: !!blocked, "aria-label": `Prune ${row.path}` }, "Prune") : null))))),
    actions.tracked.has(key) && !tracks.length ? h("div", { "data-key": "outcome" }, pendingLine(key)) : null,
  ].filter(Boolean) as HTMLElement[];
}
/** All prunable ones, or the one tapped: the guard first (MA-6: risky), then exactly their keys (rv-62), Pi prunes them. */
async function requestPrune(id: string, one?: string): Promise<void> {
  const snapshot = state.sessions.get(id)?.data;
  const rows = (snapshot?.worktrees ?? []).filter((row) => row.prunable && (!one || row.key === one));
  if (!rows.length || blockedFor(id)) return;
  const texts = { confirm: pruneConfirmText(rows, summaryOf(id)?.title ?? snapshot!.title), reason: `Prune ${rows.length} worktree${rows.length === 1 ? "" : "s"}` };
  if (!(await guard("prune", texts.confirm, texts.reason))) return;
  const key = `${id}:prune`;
  pruneTracks.add(id, { key, keys: rows.map((row) => row.key), at: Date.now() });
  // rv-62: the confirmed keys, always: what the operator saw is what Pi prunes (never "whatever is prunable then").
  await act(key, id, { kind: "prune-request", keys: rows.map((row) => row.key) }, texts.reason.toLowerCase(), undefined, texts);
}

function header(title: string, sub?: Child, opts: { refresh?: boolean; launch?: string; worktrees?: string } = {}) {
  return h("header", { class: "head", "data-key": "head" },
    h("div", { class: "head-row" },
      h("h1", { tabindex: "-1" }, title),
      // MA-8: ask the lead for a new child.
      // MA-16: the session's worktrees.
      opts.worktrees && h("button", { class: "icon-btn wt-btn", "data-act": "open-worktrees", "data-id": opts.worktrees, "aria-label": "Worktrees" }, "⎇"),
      opts.launch && h("button", { class: "icon-btn", "data-act": "open-launch", "data-id": opts.launch, "aria-label": "New child" }, icon(ICONS.plus)),
      // MA-4: Settings (quick actions), from the tabs.
      // MA-6: what was done remotely (24 h).
      // MA-17: search what the app has loaded.
      opts.refresh && h("button", { class: "icon-btn search-btn", "data-act": "open-search", "aria-label": "Search" }, "🔎"),
      opts.refresh && h("button", { class: "icon-btn", "data-act": "open-remote", "aria-label": "Remote actions (24 h)" }, icon(ICONS.shield)),
      opts.refresh && h("button", { class: "icon-btn", "data-act": "open-settings", "aria-label": "Settings" }, icon(ICONS.settings)),
      opts.refresh && h("button", { class: `icon-btn${state.refreshing ? " spinning" : ""}`, "data-act": "refresh", "aria-label": "Refresh" }, icon(ICONS.refresh))),
    sub && h("p", { class: "sub" }, sub),
    // MA-15: how old what shows can be, at a glance.
    ((hint) => (hint ? h("p", { class: "hint opened-hint", "data-opened": "1", "data-key": "opened" }, hint) : null))(openedHint(openedAt, Date.now())));
}

/** Banners every screen may need: no connection. */
/** MA-7: why what shows may be old (model.ts healthBanner): the relay, that Pi (`id`), the stream; a Retry where it helps. */
function healthNow(id?: string) {
  // rv-61: the list's refresh or this session's own failed (a sibling's success doesn't hide it), or the last call did.
  return healthBanner({ network: state.network && !unreachable(state.list, id ? state.sessions.get(id) : undefined), live: state.live, ageMs: id ? ageOf(id) : undefined, streamDownMs: streamDownSince === undefined ? 0 : Date.now() - streamDownSince });
}
function networkBanner(id?: string): HTMLElement | null {
  const now = healthNow(id);
  if (!now) return null;
  return h("div", { class: "banner banner-warn health-banner", role: "status", "data-key": `health-${now.reason}` },
    h("span", {}, `${now.reason === "relay" ? "📡" : now.reason === "pi" ? "💤" : "⏸"} ${now.text} `),
    now.retry && h("button", { class: "link", "data-act": "health-retry", "data-retry": now.retry }, "Retry"));
}
/** A session's freshness (model.ts freshness): its own text and colour, kept current by the clock below. */
/** MA-7's freshness; MA-15: cached data says so, and when it was cached. */
const chipFor = (id: string) => (isCached(id) ? cachedChip(cachedAt(id)!, Date.now()) : freshness(ageOf(id)));
function freshChip(id: string): HTMLElement | null {
  const now = chipFor(id);
  return now ? h("span", { class: `fresh fresh-${now.tone}`, "data-fresh": id, title: isCached(id) ? "From this device's cache: refreshing…" : "When the relay last heard from this Pi" }, now.text) : null;
}
/** The chips and, when its reason changed, the banner: between renders (a keepalive, the clock). */
let shownHealth: string | undefined;
function tickHealth(): void {
  for (const el of root.querySelectorAll<HTMLElement>("[data-fresh]")) {
    const now = chipFor(el.dataset.fresh!);
    if (!now) continue;
    el.textContent = now.text;
    el.className = `fresh fresh-${now.tone}`;
  }
  // MA-15: "opened n s ago" for the first seconds, then gone.
  for (const el of root.querySelectorAll<HTMLElement>("[data-opened]")) {
    const hint = openedHint(openedAt, Date.now());
    if (hint) el.textContent = hint;
    else el.remove();
  }
  const route = top();
  const reason = healthNow(noSession(route) ? undefined : route.id)?.reason ?? "";
  if (reason !== shownHealth) render();
}

function pendingLine(key: string): HTMLElement | null {
  const pending = actions.tracked.get(key);
  if (!pending) return null;
  const view = pendingView(pending);
  return h("div", { class: `outcome outcome-${view.tone}`, role: "status", "aria-live": "polite", "data-key": "outcome" },
    view.tone === "busy" && h("span", { class: "dots", "aria-hidden": "true" }),
    h("span", {}, view.text),
    view.retry && h("button", { class: "link", "data-act": "retry", "data-key-ref": key }, "Retry"));
}

/** `inSession`: on its own session's screen, where the session's name would only repeat the title. */
function needsCardView(card: NeedsCard, settledOnly = false, inSession = false): HTMLElement {
  const pending = actions.tracked.get(card.key);
  const busy = !!pending && !pendingView(pending).settled;
  const done = !!pending && pendingView(pending).settled && !pendingView(pending).retry;
  const blocked = card.disabled;
  const disabled = busy || !!blocked || settledOnly;
  const buttons = (() => {
    if (done || settledOnly) return null;
    const action = card.action;
    if (!action) return h("p", { class: "hint note" }, "Answer it on the laptop: it waits in the child's own pane.");
    const btn = (label: string, act: string, cls: string, extra: Record<string, unknown> = {}) =>
      h("button", { class: `btn ${cls}`, "data-act": act, "data-card": card.key, disabled, ...extra }, label);
    if (action.kind === "answer") {
      return h("div", { class: "choices" },
        (action.choices ?? []).map((choice, i) => btn(choice, "choice", "btn-choice", { "data-choice": i, "data-key": `c${i}` })),
        action.allowText && btn(action.choices?.length ? "Write another answer…" : "Write an answer…", "write", action.choices?.length ? "btn-quiet" : "btn-primary", { "data-key": "write" }));
    }
    if (action.kind === "approve") return h("div", { class: "row-actions" }, btn("Approve", "approve", "btn-primary", { "data-yes": "1" }), btn("Decline", "approve", "btn-danger", { "data-yes": "0" }));
    return h("div", { class: "row-actions three" }, btn("🦉 Review", "gate", "btn-primary", { "data-decision": "review" }), btn("Skip", "gate", "btn-quiet", { "data-decision": "skip" }), btn("👔 Lead decides", "gate", "btn-quiet", { "data-decision": "lead" }));
  })();
  return h("article", { class: `card needs-card${done ? " resolved" : ""}${!card.online ? " offline" : ""}${card.key === flashKey ? " focus-flash" : ""}`, "data-key": card.key, "aria-label": `${card.label}${card.child ? ` from ${card.child}` : ""}` },
    h("div", { class: "card-meta" },
      h("span", { class: "kind" }, h("span", { "aria-hidden": "true" }, card.icon), ` ${card.label}`),
      card.child && pill(card.child, "pill-child"),
      card.waited && h("span", { class: "waited" }, h("span", { class: "sr" }, "waiting "), card.waited)),
    h("p", { class: "needs-text" }, card.text),
    inSession ? null : h("p", { class: "card-session" }, card.session),
    // M3: decide with context: the commit's diff and its report.
    card.child && (card.commit || card.reportAt) && !done ? h("div", { class: "context-links", "data-key": "context" },
      card.commit && h("button", { class: "chip-btn", "data-act": "open-diff", "data-id": card.sessionId, "data-child": card.child, "data-commit": card.commit }, "🧾 View diff"),
      card.reportAt && h("button", { class: "chip-btn", "data-act": "open-report", "data-id": card.sessionId, "data-child": card.child, "data-at": card.reportAt }, "📨 Report")) : null,
    pendingLine(card.key),
    blocked && !done ? h("p", { class: "blocked" }, blocked) : null,
    buttons);
}

/** The cards plus, for a few seconds, the ones just settled from here (their outcome stays readable). */
function needsList(filter?: string): HTMLElement[] {
  const live = cards().filter((card) => !filter || card.sessionId === filter);
  const shown = new Set(live.map((card) => card.key));
  const gone = [...actions.tracked.values()].filter((pending) => pending.card && !shown.has(pending.key) && (!filter || pending.sessionId === filter));
  // Just settled from here first: what you did, and how it went, stays in view.
  return [...gone.map((pending) => needsCardView(pending.card!, true, !!filter)), ...live.map((card) => needsCardView(card, false, !!filter))];
}

function needsTab(): HTMLElement[] {
  const list = needsList();
  const all = cards();
  const count = needsBadge(all);
  const sub = count ? `${count} waiting on you` : "Nothing waits on you";
  if (!state.list.data) return [header("Needs you", sub, { refresh: true }), networkBanner()!, state.list.loading ? skeleton(2, true) : emptyState("📡", "Can't reach the relay", "Retrying every few seconds.")].filter(Boolean) as HTMLElement[];
  return [header("Needs you", sub, { refresh: true }), networkBanner()!,
    list.length ? h("div", { class: "stack", "data-key": "needs" }, list) : emptyState("🌱", "Nothing needs you", "Go touch grass. New questions, approvals and review decisions show up here.")].filter(Boolean) as HTMLElement[];
}

function sessionsTab(): HTMLElement[] {
  const { data, loading } = state.list;
  const body = data
    ? data.length
      ? h("ul", { class: "stack", role: "list", "data-key": "sessions" }, sessionCards(data, Date.now()).map((card) => h("li", { "data-key": card.id },
        h("button", { class: `card session-card${card.needsYou ? " has-needs" : ""}`, "data-act": "open-session", "data-id": card.id, "aria-label": `${card.title}, ${card.online ? "online" : "offline"}${card.needsYou ? `, ${card.needsYou} need you` : ""}` },
          h("div", { class: "card-top" },
            h("span", { class: `dot ${card.online ? "on" : "off"}`, "aria-hidden": "true" }),
            h("span", { class: "card-title" }, card.title),
            freshChip(card.id),
            card.needsYou > 0 && pill(`🙋 ${card.needsYou}`, "pill-needs"),
            // MA-13: the TUI's unread children.
            card.unread > 0 && pill(`• ${card.unread} unread`, "pill-unread")),
          h("div", { class: "counts" }, card.counts.length ? card.counts.map((count) => h("span", { class: "count" }, `${count.emoji} ${count.n} ${count.label}`)) : h("span", { class: "hint" }, "no children")),
          h("div", { class: "card-foot" }, card.online ? "online · " : "offline · ", agoText(data.find((row) => row.sessionId === card.id)!.updatedAt),
            // MA-14: what it cost today.
            card.cost ? [" · ", h("span", { class: "card-cost" }, card.cost)] : null),
          h("span", { class: "chevron" }, icon(ICONS.chevron))))))
      : emptyState("🪺", "No lead sessions yet", "In a lead's pane: /fl telegram on. Its flock shows up here.")
    : loading ? skeleton(3) : emptyState("📡", "Can't reach the relay", "Retrying every few seconds.", h("button", { class: "btn btn-primary", "data-act": "refresh" }, "Retry"));
  return [header("Sessions", `${data?.filter((row) => row.online).length ?? 0} online`, { refresh: true }), networkBanner()!, body].filter(Boolean) as HTMLElement[];
}

/** `sessionId`: the rows' session, when they all share one (M3: a report line opens the report). */
function feedList(rows: Array<FeedRow & { session?: string; sessionId?: string }>, empty: string, key: string, sessionId?: string) {
  if (!rows.length) return emptyState("🍞", empty);
  return h("ul", { class: "card feed", role: "list", "data-key": key }, rows.map((row) => {
    const session = row.sessionId ?? sessionId;
    const body = [
      h("span", { class: "feed-icon", "aria-hidden": "true" }, row.icon),
      h("span", { class: "feed-main" },
        h("span", { class: "feed-meta" }, h("time", {}, row.at), row.child && h("span", { class: "feed-child" }, row.child), row.session && h("span", { class: "feed-session" }, row.session)),
        h("span", { class: "feed-text" }, row.text)),
    ];
    const opens = row.kind === "report" && row.child && session;
    return h("li", { class: `feed-row kind-${row.kind}` }, opens
      ? h("button", { class: "feed-open", "data-act": "open-report", "data-id": session, "data-child": row.child, "data-at": row.ts, "aria-label": `Open the report: ${row.text}` }, body, h("span", { class: "chevron" }, icon(ICONS.chevron)))
      : body);
  }));
}

function feedTab(route: Extract<Route, { view: "tabs" }>): HTMLElement[] {
  const sessions = loadedSessions().filter(({ snapshot }) => snapshot);
  const filter = route.feedSession && sessions.some(({ summary }) => summary.sessionId === route.feedSession) ? route.feedSession : undefined;
  return [header("Feed", "Every session's events, newest first", { refresh: true }), networkBanner()!,
    sessions.length > 1 ? h("div", { class: "filters", role: "group", "aria-label": "Filter by session", "data-key": "filters" },
      [undefined, ...sessions.map(({ summary }) => summary.sessionId)].map((id) => h("button", { class: "filter", "aria-pressed": String(filter === id), "data-act": "feed-session", "data-id": id ?? "" }, id ? summaryOf(id)!.title : "All"))) : null,
    // MA-17: kind and time too.
    filterBar("feed"),
    !state.list.data && state.list.loading ? skeleton(4) : feedList(mergedFeed(loadedSessions(), Date.now(), filter).filter((row) => filterFeed([{ at: row.ts, kind: row.kind, child: row.child }], feedTabFilter, Date.now()).length), activeCount(currentFilter("feed")) ? "Nothing matches these filters" : "No events yet", "feed")].filter(Boolean) as HTMLElement[];
}

function tabBar(active: Tab): HTMLElement {
  const badge = needsBadge(cards());
  const labels: Record<Tab, string> = { needs: "Needs you", sessions: "Sessions", feed: "Feed" };
  return h("nav", { class: "tabbar", "aria-label": "Sections", "data-key": "tabbar" }, TABS.map((tab) => h("button", {
    class: "tab", "data-act": "tab", "data-tab": tab, "aria-current": tab === active ? "page" : undefined, "data-key": tab,
    "aria-label": tab === "needs" && badge ? `${labels[tab]}, ${badge} waiting` : labels[tab],
  }, h("span", { class: "tab-icon" }, icon(ICONS[tab]), tab === "needs" && badge ? h("span", { class: "badge" }, String(badge)) : null,
    // MA-17: the Feed tab's active filters.
    tab === "feed" && activeCount(feedTabFilter) ? h("span", { class: "badge badge-filter", "aria-label": `${activeCount(feedTabFilter)} filters on` }, `⚲${activeCount(feedTabFilter)}`) : null), h("span", { class: "tab-label" }, labels[tab]))));
}

function childRowView(id: string, row: ChildRow, at: number) {
  // MA-5: a child that can be closed gets its Close here too (the outcome shows under its row).
  const snap = state.sessions.get(id)?.data?.children.find((item) => item.name === row.name);
  const closable = snap && !closeProblem(snap);
  const closeKey = `${id}:close:${row.name}`;
  return h("li", { "data-key": row.name, class: closable ? "closable" : "" }, h("button", { class: `row tone-${row.tone}${row.unread ? " unread" : ""}`, "data-act": "open-child", "data-id": id, "data-child": row.name, "aria-label": `${row.name}: ${row.label}${row.unread ? ", unread" : ""}` },
    h("span", { class: "glyph", "aria-hidden": "true" }, row.emoji),
    h("span", { class: "row-main" },
      // MA-13: the TUI's unread dot.
      h("span", { class: "row-title" }, row.unread ? h("span", { class: "unread-dot", "aria-hidden": "true" }) : null, h("span", { class: "name" }, row.name), row.profile !== "repo" && pill(row.profile, "pill-dim")),
      h("span", { class: "row-label" }, row.label),
      (row.questions > 0 || row.review) && h("span", { class: "chips" }, row.questions > 0 && pill(`❓ ${row.questions}${row.toUser ? " → you" : ""}`, row.toUser ? "pill-needs" : "pill-question"), row.review && reviewPill(row.review))),
    h("span", { class: "row-side" }, elapsed(row.elapsedSec, at), h("span", { class: "chevron" }, icon(ICONS.chevron)))),
    closable ? h("button", { class: "chip-btn row-close", "data-act": "close-child", "data-id": id, "data-child": row.name, disabled: !!blockedFor(id), "aria-label": `Close ${row.name}` }, "Close") : null,
    actions.tracked.has(closeKey) ? h("div", { class: "row-outcome", "data-key": "outcome" }, pendingLine(closeKey)) : null);
}
const reviewPill = (review: ReviewChip) => pill(`🦉 ${review.text}`, `pill-review-${review.tone}`);

function offlineBanner(id: string): HTMLElement | null {
  const summary = summaryOf(id);
  return summary && !summary.online ? banner("dim", ["💤 Pi is offline since ", agoText(summary.updatedAt), " · actions are off until it's back"], "offline") : null;
}

/** The bottom bar of a session or a child: compose (steer / order) and stop; disabled and explained while offline. */
function composeBar(id: string, target: ComposeTarget, opts: { stop?: boolean } = {}, floaters: HTMLElement | null = null): HTMLElement {
  const blocked = blockedFor(id);
  const view = composeView(target, "", { busy: sessionBusy(id), online: !!summaryOf(id)?.online, network: state.network, accepting: takesActions(state.sessions.get(id)?.data) });
  // rv-48: the newest of this bar's sends (its own, a chip's about the child, the stop), with Retry when it failed.
  const shown = barKeys(id, target.kind === "order" ? target : { kind: "steer" }).map((key) => actions.tracked.get(key)).filter(Boolean).sort((a, b) => b!.at - a!.at)[0];
  // MA-4: quick actions above it: the session's (to the lead) or this child's.
  const scope = target.kind === "order" ? "child" : "session";
  const child = target.kind === "order" ? target.child : undefined;
  const chips = chipsFor(chipStore.get(), scope);
  const chipCtx = chipContext(id, child);
  return h("div", { class: "composebar", "data-key": "composebar" },
    floaters,
    shown ? pendingLine(shown.key) : null,
    blocked && h("p", { class: "blocked" }, blocked),
    chips.length ? h("div", { class: "qa-chips", role: "toolbar", "aria-label": "Quick actions", "data-key": "chips" }, chips.map((chip) =>
      h("button", { class: "qa-chip", "data-act": "chip", "data-longpress": "chip-press", "data-chip": chip.id, "data-id": id, "data-child": child, disabled: !!blocked, "data-key": chip.id,
        "aria-label": `${chipLabel(chip, chipCtx)}: ${chipStore.get().sendNow ? "sends after a confirm" : "fills the message; press and hold to send"}` }, chipLabel(chip, chipCtx)))) : null,
    h("div", { class: "composebar-row" },
      h("button", { class: "compose-open", "data-act": "compose", "data-id": id, "data-target": JSON.stringify(target), disabled: !!blocked, "aria-label": view.title },
        h("span", { class: "compose-label" }, target.kind === "order" ? `Order ${target.child}…` : sessionBusy(id) ? "Steer the lead…" : "Message the lead…"),
        h("span", { class: "compose-mode" }, view.label)),
      opts.stop && sessionBusy(id) && h("button", { class: "icon-btn stop", "data-act": "stop", "data-id": id, disabled: !!blocked, "aria-label": "Stop the lead's turn" }, icon(ICONS.stop))));
}

function sessionScreen(route: Extract<Route, { view: "session" }>): HTMLElement[] {
  const loaded = state.sessions.get(route.id);
  const snapshot = loaded?.data;
  if (!snapshot) {
    if (loaded?.error === "gone") return [header("Session ended"), emptyState("🏁", "This session is gone", "Its lead quit, or it went quiet for a day.")];
    if (loaded?.error === "network") return [header("Session"), emptyState("📡", "Can't reach the relay", "Retrying every few seconds.", h("button", { class: "btn btn-primary", "data-act": "refresh" }, "Retry"))];
    return [header("Session"), skeleton(4)];
  }
  // rv-45: opened (not chosen): Children when something there waits on you, else the Lead conversation.
  if (route.auto) {
    route.seg = openingSegment(snapshot);
    delete route.auto;
    if (route.seg === "lead") leadToBottom = true;
  }
  const online = summaryOf(route.id)?.online ?? true;
  const view = sessionView(snapshot, online, Date.now());
  // MA-17: a segment's active filters, counted on it.
  const filtersOn = (name: Segment) => (name === "feed" ? activeCount({ ...(route.feedChild ? { child: route.feedChild } : {}), kinds: route.feedKinds, ...(route.feedTime ? { time: route.feedTime } : {}) }) : name === "children" ? activeCount({ states: route.childStates, ...(route.childUnread ? { unread: true as const } : {}) }) : 0);
  const seg = (name: Segment, label: string, badge?: number) => h("button", {
    role: "tab", id: `seg-${name}`, "aria-selected": String(route.seg === name), "aria-controls": "panel", class: "seg", "data-act": "seg", "data-seg": name, "data-key": name,
    ...(filtersOn(name) ? { "aria-label": `${label}, ${filtersOn(name)} filter${filtersOn(name) === 1 ? "" : "s"} on` } : {}),
  }, label, filtersOn(name) ? h("span", { class: "seg-filters", "aria-hidden": "true" }, `⚲${filtersOn(name)}`) : null, badge ? h("span", { class: "seg-badge" }, String(badge)) : null);
  const names = feedChildren(snapshot.feed);
  const filter = route.feedChild && names.includes(route.feedChild) ? route.feedChild : undefined;
  const needs = needsList(route.id);
  const panel = (() => {
    if (route.seg === "lead") return leadPanel(route.id, snapshot);
    if (route.seg === "goal") {
      if (!view.goal) return emptyState("🥅", "No goal", "In the lead: /fl goal set <objective>.");
      const pct = view.goal.total ? Math.round((view.goal.done / view.goal.total) * 100) : 0;
      // MA-10: the controls (accept/reject each check, pause or resume, complete), read-only when the session can't act.
      const controls = goalControls(snapshot, blockedFor(route.id));
      // One key per place (a check's row; pause/resume; complete): its outcome stays put when the op there flips.
      const goalKey = (op: string, check?: number) => goalActionKey(route.id, op, check);
      const goalButton = (op: string, label: string, aria: string, check?: number, cls = "chip-btn") => h("button", {
        class: cls, "data-act": "goal-op", "data-id": route.id, "data-op": op, ...(check !== undefined ? { "data-check": String(check) } : {}),
        disabled: !!controls?.blocked, "aria-label": aria, "data-key": `${op}${check ?? ""}`,
      }, label);
      return h("div", { class: "stack" },
        h("section", { class: "card goal", "aria-label": "Goal" },
          h("div", { class: "goal-top" }, h("p", { class: "goal-text" }, view.goal.objective), pill(view.goal.status, `pill-goal-${view.goal.status}`)),
          snapshot.goal?.ticket ? h("p", { class: "hint goal-ticket" }, `Ticket ${snapshot.goal.ticket}`) : null,
          controls && (controls.pause || controls.complete) ? h("div", { class: "row-actions goal-actions", "data-key": "goal-actions" },
            controls.pause ? goalButton(controls.pause, controls.pause === "pause" ? "Pause" : "Resume", controls.pause === "pause" ? "Pause the goal" : "Resume the goal", undefined, "btn btn-quiet") : null,
            controls.complete ? goalButton("complete", "Complete…", "Complete the goal", undefined, "btn btn-primary") : null) : null,
          controls?.blocked ? h("p", { class: "hint", "data-key": "goal-blocked" }, controls.blocked) : null,
          ["pause", "complete"].map((op) => (actions.tracked.has(goalKey(op)) ? h("div", { "data-key": `out-${op}` }, pendingLine(goalKey(op))) : null)),
          h("div", { class: "progress-row" },
            h("div", { class: "progress", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": view.goal.total, "aria-valuenow": view.goal.done, "aria-label": "Checks accepted" }, h("div", { class: "progress-bar", "data-pct": pct })),
            h("span", { class: "hint" }, `${view.goal.done}/${view.goal.total} checks`)),
          view.goal.checks.length ? h("ul", { class: "checks" }, view.goal.checks.map((check, i) => {
            const op = controls?.checks[i]?.op;
            const key = goalKey("accept", i);
            return h("li", { class: `${check.accepted ? "accepted" : ""}${op ? " with-op" : ""}`, "data-key": `k${i}` },
              h("span", { class: "check-mark", "aria-hidden": "true" }, check.accepted ? "✓" : ""), h("span", { class: "sr" }, check.accepted ? "accepted: " : "open: "),
              h("span", { class: "check-text" }, check.text),
              op ? goalButton(op, op === "accept" ? "✓ Accept" : "✗ Reject", `${op === "accept" ? "Accept" : "Reject"} check ${i + 1}`, i, `chip-btn check-op${op === "reject" ? " danger-text" : ""}`) : null,
              actions.tracked.has(key) ? h("div", { class: "check-outcome", "data-key": "out" }, pendingLine(key)) : null);
          })) : null),
        h("section", { class: "card", "aria-label": "Switches" }, h("h2", {}, "Switches"), h("ul", { class: "switches" }, view.switches.map((item) => h("li", { class: `switch ${item.on ? "on" : "off"}${item.value === "error" ? " error" : ""}` },
          h("span", { class: "switch-dot", "aria-hidden": "true" }), h("span", {}, item.name), h("span", { class: "switch-value" }, item.value && item.name === "review" ? item.value : item.on ? "on" : "off"))))));
    }
    if (route.seg === "feed") {
      return [names.length > 1 ? h("div", { class: "filters", role: "group", "aria-label": "Filter by child", "data-key": "filters" },
        [undefined, ...names].map((name) => h("button", { class: "filter", "aria-pressed": String(filter === name), "data-act": "feed-child", "data-child": name ?? "" }, name ?? "All"))) : null,
        // MA-17: kind and time too, saved filters, and Clear.
        filterBar("feed"),
        feedList(feedRows(filterFeed(snapshot.feed, { kinds: route.feedKinds, time: route.feedTime }, Date.now()), Date.now(), filter), activeCount(currentFilter("feed")) ? "Nothing matches these filters" : "No events yet", "sfeed", route.id)];
    }
    // MA-13: the TUI's `M`, from here.
    const seenKey = `${route.id}:seen:all`;
    const markAll = view.unread > 0 || actions.tracked.has(seenKey) ? h("div", { class: "mark-seen", "data-key": "mark-seen" },
      view.unread > 0 ? h("button", { class: "btn btn-quiet", "data-act": "seen-all", "data-id": route.id, disabled: !!blockedFor(route.id), "data-key": "btn" }, `✓ Mark all seen · ${view.unread} unread`) : null,
      actions.tracked.has(seenKey) ? h("div", { "data-key": "outcome" }, pendingLine(seenKey)) : null) : null;
    return [needs.length ? h("div", { class: "stack", "data-key": "needs" }, needs) : null, markAll,
      // MA-17: by state and unread; "closed" lists the closed ones (their Feed opens).
      view.children.length || closedChildren(snapshot).length ? filterBar("children") : null,
      ((shown) => (shown.length ? h("ul", { class: "card rows", role: "list", "data-key": "children" }, shown.map((row) => childRowView(route.id, row, snapshot.updatedAt)))
        : view.children.length && !route.childStates?.includes("closed") ? emptyState("🔎", "No child matches", "Clear the filters to see them all.") : !view.children.length ? emptyState("💤", "No children", "The pond is quiet.") : null))(
        ((names) => view.children.filter((row) => names.has(row.name)))(new Set(filterChildren(snapshot.children, { states: route.childStates, ...(route.childUnread ? { unread: true as const } : {}) }).map((item) => item.name)))),
      route.childStates?.includes("closed") ? ((closed) => (closed.length ? h("ul", { class: "card rows closed-rows", role: "list", "aria-label": "Closed children", "data-key": "closed" }, closed.map((item) => h("li", { "data-key": item.name },
        h("button", { class: "row tone-done", "data-act": "feed-child-of", "data-id": route.id, "data-child": item.name, "aria-label": `${item.name}: closed, its Feed` },
          h("span", { class: "glyph", "aria-hidden": "true" }, "🏁"),
          h("span", { class: "row-main" }, h("span", { class: "row-title" }, h("span", { class: "name" }, item.name)), h("span", { class: "row-label" }, `closed · ${ago(item.at, Date.now())}`)))))) : emptyState("🏁", "No closed children", "Closed ones show here while the Feed remembers them.")))(closedChildren(snapshot)) : null,
      // MA-14: what the flock cost, below its children.
      usageCard(route.id, snapshot)];
  })();
  const segLabel = { lead: "Lead conversation", children: "Children", goal: "Goal", feed: "Feed" }[route.seg];
  // The Lead's floating controls over the compose bar: new messages while scrolled up, and the way to its top.
  const newPill = route.seg === "lead" ? newMessages.pill(route.id) : undefined;
  const floaters = route.seg === "lead" && (newPill || farFromTop) ? h("div", { class: "floaters", "data-key": "floaters" },
    newPill ? h("button", { class: "new-pill", "data-act": "lead-newest", "data-id": route.id, "aria-live": "polite", "data-key": "pill" }, newPill) : null,
    farFromTop ? h("button", { class: "chip-btn to-top", "data-act": "lead-top", "aria-label": "To the earliest loaded messages", "data-key": "top" }, "⤒ Earlier") : null) : null;
  return [
    // The app shell's sticky top: the header and the segments, always in reach.
    h("div", { class: "shell-top", "data-key": "shell-top" },
    // MA-7: how fresh, and the lead's model and context (subtle).
    header(view.title, [view.cwd, " · ", online ? (snapshot.lead?.busy ? "lead working" : "lead idle") : "offline", " · ", agoText(snapshot.updatedAt), " ", freshChip(route.id),
      snapshot.pi?.model || snapshot.pi?.contextPct !== undefined ? h("span", { class: "pi-line" }, [snapshot.pi.model, snapshot.pi.contextPct !== undefined ? `${snapshot.pi.contextPct}% context` : undefined].filter(Boolean).join(" · ")) : null],
      { ...(snapshot.launch && online ? { launch: route.id } : {}), ...(snapshot.worktrees ? { worktrees: route.id } : {}) }),
    h("div", { class: "segs", role: "tablist", "aria-label": "Session", "data-key": "segs" }, sessionSegments(snapshot.lead?.recent).map((name) => name === "lead"
      ? seg("lead", "Lead", route.seg === "lead" ? undefined : state.unseen.get(route.id)?.size || undefined)
      : name === "children" ? seg("children", "Children", view.children.filter((row) => row.unread).length || undefined) : name === "goal" ? seg("goal", "Goal") : seg("feed", "Feed", view.unread || undefined)))),
    (networkBanner(route.id) ?? offlineBanner(route.id))!,
    // MA-14: 80 % of a budget warns, 100 % is over.
    ((alert) => (alert ? h("div", { class: `banner budget-banner ${alert.tone === "over" ? "banner-over" : "banner-warn"}`, role: "status", "data-key": "budget" }, alert.text) : null))(budgetBanner(snapshot.cost)),
    launchTracksView(route.id, snapshot),
    h("div", { id: "panel", role: "tabpanel", "aria-labelledby": `seg-${route.seg}`, "data-key": `panel-${route.seg}` },
      h("h2", { class: "sr", id: "panel-title", tabindex: "-1", "data-key": "panel-title" }, segLabel), panel),
    composeBar(route.id, { kind: "steer" }, { stop: true }, floaters),
  ].filter(Boolean) as HTMLElement[];
}

/** An outbox entry with its action's state: the tracked one, or sent once its action was let go. */
function outgoing(sent: Outgoing & { key: string }): Outgoing {
  const tracked = actions.tracked.get(sent.key);
  if (tracked?.id === sent.id) return { ...sent, status: tracked.status, ...(tracked.message ? { message: tracked.message } : {}) };
  return { ...sent, status: ["rejected", "error", "expired", "failed", "unknown"].includes(sent.status) ? sent.status : "done" };
}
/** Sent ones wait this long for the stored message, failed ones show this long. */
const OUTBOX_KEEP_MS = 10 * 60_000;
const OUTBOX_ERROR_MS = 2 * 60_000;

/**
 * MA-1: the lead conversation as chat bubbles (the lead left, me right with where I sent it from), the snapshot's last
 * turns at once and the rest once fetched; "Load earlier" fetches the page before. The compose bar stays below.
 * rv-45: a cut preview offers its whole text; a gap after a reconnect is paged back; my messages on their way show grey.
 */
function leadPanel(sessionId: string, snapshot: Snapshot): HTMLElement | HTMLElement[] {
  const recent = snapshot.lead?.recent;
  leadSeenNow(sessionId, recent);
  const known = state.conversation.get(sessionId);
  const latestKey = conversationKey(sessionId);
  if (!known && !actions.tracked.has(latestKey) && !store.error(latestKey) && !isCached(sessionId) && summaryOf(sessionId)?.online && state.network) setTimeout(() => !state.conversation.has(sessionId) && syncConversation(sessionId), 0);
  const items = known ? mergeConversation(known.items, recent).items : mergeConversation([], recent).items;
  const now = Date.now();
  const list = (state.outbox.get(sessionId) ?? []).map((sent) => ({ ...outgoing(sent), key: sent.key, at: sent.at }));
  const bubbles = outboxView(list, items);
  // The replaced ones go, and those kept too long.
  state.outbox.set(sessionId, list.filter((sent) => bubbles.some((bubble) => bubble.key === `out:${sent.id}`) && now - sent.at < (bubbles.find((bubble) => bubble.key === `out:${sent.id}`)!.state === "error" ? OUTBOX_ERROR_MS : OUTBOX_KEEP_MS)));
  const shown = bubbles.filter((bubble) => state.outbox.get(sessionId)!.some((sent) => `out:${sent.id}` === bubble.key));
  const earliest = items[0]?.at;
  const gapKey = known?.gap ? conversationKey(sessionId, known.gap.cursor) : "";
  const earlierKey = earliest ? conversationKey(sessionId, earliest) : "";
  const keys = [latestKey, earlierKey, gapKey].filter(Boolean);
  // rv-52: done with its page still downloading is loading too.
  const loading = (key: string) => fullReplyView(actions.tracked.get(key), undefined).loading;
  const lost = keys.map((key) => actions.tracked.get(key)).find((item) => item && pendingView(item).settled && item.status !== "done");
  const failed = keys.map((key) => store.error(key)).find(Boolean) ?? (lost ? fetchProgress(lost.status, "conversation", lost.message).text : undefined);
  const retry = (cls: string) => h("button", { class: cls, "data-act": "lead-retry", "data-id": sessionId, "data-at": earliest }, "Try again");
  if (!items.length && !shown.length) {
    // rv-61: cached data asks for nothing: the conversation (never cached) comes with the live data.
    if (isCached(sessionId)) return emptyState("🗂", "Cached data", "The conversation loads once the live data is in (refreshing…).");
    if (failed) return emptyState("🙈", "Couldn't load the conversation", failed, retry("btn btn-primary"));
    if (loading(latestKey) || (!known && summaryOf(sessionId)?.online && state.network)) return h("div", { "data-key": "lead-loading" }, h("p", { class: "hint lead-note", role: "status" }, "Loading the conversation…"), skeleton(3));
    return emptyState("💬", "No conversation yet", "Message the lead below: its replies show up here.");
  }
  const head = known?.more
    ? h("button", { class: "link lead-earlier", "data-act": "lead-earlier", "data-id": sessionId, "data-at": earliest, disabled: loading(earlierKey) }, loading(earlierKey) ? "Loading…" : "Load earlier")
    : !known && loading(latestKey) ? h("p", { class: "hint lead-note", role: "status" }, "Loading earlier messages…") : null;
  const full = (at: number) => conversationKey(sessionId, at + 1);
  return [
    h("div", { class: "lead-top", "data-key": "lead-top" }, head,
      known?.gap && h("p", { class: "hint lead-note", role: "status" }, "Catching up on messages missed while away…"),
      failed && h("p", { class: "hint lead-note", role: "status" }, `Couldn't load the conversation: ${failed} `, retry("link"))),
    h("ol", { class: "chat", "aria-label": "Conversation with the lead", "data-key": "chat" }, conversationView(items, now).map((group) =>
      h("li", { class: `chat-group chat-${group.side}`, "data-key": group.key },
        group.stamp && h("p", { class: "chat-stamp" }, h("time", {}, group.stamp)),
        group.bubbles.map((bubble) => {
          const cut = items.find((item) => `${item.role}:${item.at}` === bubble.key)?.cut;
          const more = cut ? fullReplyView(actions.tracked.get(full(bubble.at)), store.error(full(bubble.at))) : undefined;
          return h("div", { class: "bubble md", "data-key": bubble.key }, blocksView(bubble.blocks),
            more?.failed && h("p", { class: "hint", role: "status" }, `Couldn't load the full reply: ${more.failed}`),
            more && h("button", { class: "link bubble-more", "data-act": "lead-full", "data-id": sessionId, "data-at": bubble.at, disabled: more.loading }, more.label));
        }),
        h("p", { class: "chat-meta" }, group.side === "left" ? "Lead" : ["You", group.tag && h("span", { class: "chat-tag" }, ` · ${group.tag}`)]))),
      shown.map((bubble) => h("li", { class: `chat-group chat-right chat-out chat-${bubble.state}`, "data-key": bubble.key },
        h("div", { class: "bubble" }, h("p", { class: "md-p" }, bubble.text)),
        h("p", { class: "chat-meta", role: "status" }, bubble.state === "sending" ? "Sending…" : bubble.state === "sent" ? "Sent · the lead gets it next" : `Not sent: ${bubble.note}`)))),
  ];
}

function childScreen(route: Extract<Route, { view: "child" }>): HTMLElement[] {
  const snapshot = state.sessions.get(route.id)?.data;
  const child = snapshot && childView(snapshot, route.child, Date.now());
  // A closed child has no row any more, but its timeline (and its reports and diffs) can still be fetched.
  if (!snapshot) return [header(route.child), skeleton(3)];
  const row = snapshot.children.find((item) => item.name === route.child);
  const seg = route.seg ?? (child ? "overview" : "timeline");
  const segBtn = (name: ChildSegment, label: string) => h("button", { role: "tab", class: "seg", "aria-selected": String(seg === name), "data-act": "child-seg", "data-seg": name, "data-key": name }, label);
  const head = child
    ? h("header", { class: `hero tone-${child.tone}`, "data-key": "hero" },
      h("div", { class: "hero-glyph", "aria-hidden": "true" }, child.emoji),
      h("h1", { tabindex: "-1" }, child.name),
      h("p", { class: "hero-label" }, child.label),
      // MA-11: what it does now; the time counted here (the clock below).
      ((line) => (line ? h("p", { class: "activity-line", role: "status", "data-key": "activity" }, line.text, line.elapsed ? [" · ", h("span", { "data-since": String(line.since) }, line.elapsed)] : null) : null))(activityLine(row?.activity, Date.now())),
      h("p", { class: "hint" }, pill(child.profile, "pill-dim"), " · running ", elapsed(child.elapsedSec, snapshot.updatedAt)))
    : header(route.child, "closed");
  const overview = () => !child ? [emptyState("🫡", "Closed", "This child is no longer running: its timeline is still here.")] : [
    (row?.reportAt || row?.commit || snapshot.peek) ? h("div", { class: "row-actions", "data-key": "links" },
      // MA-11: its pane, on request (only where Pi allows Peek).
      snapshot.peek ? h("button", { class: "btn btn-quiet", "data-act": "open-peek", "data-id": route.id, "data-child": route.child }, "👁 Peek") : null,
      row?.reportAt ? h("button", { class: "btn btn-quiet", "data-act": "open-report", "data-id": route.id, "data-child": route.child, "data-at": row?.reportAt }, "📨 Latest report") : null,
      row?.commit ? h("button", { class: "btn btn-quiet", "data-act": "open-diff", "data-id": route.id, "data-child": route.child, "data-commit": row?.commit }, "🧾 View diff") : null) : null,
    (child.order || child.ref) ? h("dl", { class: "card facts", "data-key": "facts" },
      child.order ? [h("dt", {}, "Order"), h("dd", {}, child.order)] : null,
      child.ref ? [h("dt", {}, "Branch"), h("dd", { class: "mono" }, child.ref)] : null) : null,
    child.questionList.length ? h("section", { class: "card", "data-key": "questions" }, h("h2", {}, "Questions"), h("ul", { class: "list" }, child.questionList.map((question) =>
      h("li", {}, h("span", { class: "hint mono" }, question.id), " ", question.toUser && pill("→ you", "pill-needs"), h("p", {}, question.text))))) : null,
    child.reviews.length ? h("section", { class: "card", "data-key": "reviews" }, h("h2", {}, "Reviews"), h("ul", { class: "list" }, child.reviews.map((review) =>
      h("li", { class: "review" }, h("span", { class: "mono hint" }, review.id), " ", reviewPill(review), review.model && h("span", { class: "hint model" }, review.model))))) : null,
    // MA-5: Close, the TUI's own (its pane and session; the worktree stays); why not, when it can't be.
    row ? (() => {
      const problem = closeProblem(row);
      return h("div", { class: "close-row", "data-key": "close" },
        h("button", { class: "btn btn-quiet danger-text", "data-act": "close-child", "data-id": route.id, "data-child": route.child, disabled: !!problem || !!blockedFor(route.id) }, `Close ${route.child}`),
        problem ? h("p", { class: "hint" }, `Can't close now: ${problem}.`) : h("p", { class: "hint" }, "Its pane and session close; the worktree stays."));
    })() : null,
    h("h2", { class: "section-head", "data-key": "recent" }, "Recent events"),
    feedList(child.feed, "Nothing from this child yet", "cfeed", route.id),
  ];
  return [
    head, (networkBanner(route.id) ?? offlineBanner(route.id))!,
    h("div", { class: "segs", role: "tablist", "aria-label": route.child, "data-key": "csegs" }, segBtn("overview", "Overview"), segBtn("timeline", "Timeline")),
    h("div", { role: "tabpanel", "data-key": `cpanel-${seg}` }, seg === "timeline" ? timelinePanel(route.id, route.child) : overview()),
    row?.canOrder ? composeBar(route.id, { kind: "order", child: route.child }) : null,
  ].filter(Boolean) as HTMLElement[];
}

/** A fetch under way, or why it failed (with Try again); offline: why it can't be fetched now. */
function fetching(sessionId: string, spec: Spec, key: string, rows = 4): HTMLElement {
  const tracked = actions.tracked.get(key);
  const lost = store.error(key);
  if (!tracked && !lost) {
    // rv-61: cached data asks Pi for nothing: it is fetched once the live data is in.
    if (isCached(sessionId)) return emptyState("🗂", "Cached data", "It is fetched once the live data is in (refreshing…).");
    if (!state.network) return emptyState("📡", "No connection to the relay", "It is fetched once the connection is back.");
    if (!summaryOf(sessionId)?.online) return emptyState("💤", "Pi is offline", "It can't build this now: it is fetched when the session is back.");
  }
  const progress = lost ? fetchProgress("unknown", spec.what, lost) : fetchProgress(tracked?.status ?? "sending", spec.what, tracked?.message);
  if (progress.error) {
    return h("div", { class: "empty", role: "status", "data-key": "fetch-error" },
      h("div", { class: "empty-glyph", "aria-hidden": "true" }, "🙈"),
      h("p", { class: "empty-title" }, `No ${spec.what}`),
      h("p", { class: "hint" }, progress.text),
      h("button", { class: "btn btn-primary", "data-act": "refetch", "data-key-ref": key }, "Try again"));
  }
  return h("div", { "data-key": "fetching", "aria-busy": "true" },
    h("ol", { class: "steps", "aria-label": "Progress" }, ["Asked", "Pi took it", "Building", "Ready"].map((label, i) =>
      h("li", { class: i < progress.step ? "done" : i === progress.step ? "now" : "", "aria-current": i === progress.step ? "step" : undefined }, label))),
    h("p", { class: "hint fetch-text", role: "status", "aria-live": "polite" }, progress.text),
    skeleton(rows));
}

function timelinePanel(sessionId: string, child: string): HTMLElement {
  const spec: Spec = { what: "timeline", child };
  const { artifact, key } = artifactFor<TimelineArtifact>(sessionId, spec);
  if (!artifact) return fetching(sessionId, spec, key);
  const rows = timelineView(artifact, Date.now());
  if (!rows.length) return emptyState("🪺", "Nothing yet", "Orders, reports and reviews show up here.");
  return h("ol", { class: "timeline", "data-key": "timeline" }, rows.map((item, index) => {
    const opens = item.opens;
    return h("li", { class: `tl-item tl-${item.kind}`, id: `tl-${index}`, "data-key": `t${index}` },
      h("span", { class: "tl-dot", "aria-hidden": "true" }, item.icon),
      h("div", { class: "tl-body" },
        h("div", { class: "tl-meta" }, h("time", {}, item.time), item.id && h("span", { class: "mono" }, item.id), item.chip && pill(item.chip.text, `pill-tl-${item.chip.tone}`)),
        h("p", { class: "tl-title" }, item.title),
        item.fixes && item.fixes.index >= 0 ? h("button", { class: "link", "data-act": "jump", "data-target": `tl-${item.fixes.index}` }, item.fixes.label) : item.fixes ? h("span", { class: "hint" }, item.fixes.label) : null,
        opens ? h("div", { class: "tl-links" },
          opens.report ? h("button", { class: "chip-btn", "data-act": "open-report", "data-id": sessionId, "data-child": child, "data-at": opens.report }, "📨 Report") : null,
          opens.diff ? h("button", { class: "chip-btn", "data-act": "open-diff", "data-id": sessionId, "data-child": child, "data-commit": opens.diff }, "🧾 Diff") : null) : null));
  }));
}

/** The inline nodes as text (links open through Telegram, http(s) only). */
function inlineView(nodes: Inline[]): Child[] {
  return nodes.map((node) => node.t === "code" ? h("code", {}, node.s) : node.t === "b" ? h("strong", {}, node.s)
    : node.t === "a" ? h("a", { href: node.href, "data-act": "link", "data-href": node.href, rel: "noopener noreferrer" }, node.s) : node.s);
}
function blocksView(blocks: Block[]): Child[] {
  return blocks.map((block) => {
    if (block.t === "h") return h(block.level <= 2 ? "h3" : "h4", { class: "md-h" }, inlineView(block.inline));
    if (block.t === "p") return h("p", { class: "md-p" }, inlineView(block.inline));
    if (block.t === "code") return h("pre", { class: "md-pre" }, h("code", {}, block.text));
    return h(block.t, { class: "md-list" }, block.items.map((item) => h("li", {}, inlineView(item))));
  });
}

/** The open review decision of a child (its gate card), if any: the report and diff views offer it. */
const reportOf = (route: Extract<Route, { view: "report" }>) => store.get(specKey(route.id, { what: "report", child: route.child, eventAt: route.at }), "report") as ReportArtifact | undefined;
/**
 * rv-44: the review decision this very view may act on: the gate of the report's (or diff's) own commit, and for a report
 * its own time; an older report or another commit gets none (model.ts gateForView).
 */
function gateOf(route: Extract<Route, { view: "report" | "diff" }>) {
  if (route.view === "diff") return gateForView(cards(), route.id, { child: route.child, commit: route.commit });
  const report = reportOf(route);
  return gateForView(cards(), route.id, { child: route.child, ...(report?.commit ? { commit: report.commit } : {}), at: route.at });
}

function reportScreen(route: Extract<Route, { view: "report" }>): HTMLElement[] {
  const spec: Spec = { what: "report", child: route.child, eventAt: route.at };
  const { artifact, key } = artifactFor<ReportArtifact>(route.id, spec);
  if (!artifact) return [header("Report", route.child), networkBanner(route.id)!, fetching(route.id, spec, key, 5)].filter(Boolean) as HTMLElement[];
  const view = reportView(artifact);
  const gate = gateOf(route);
  return [
    h("header", { class: "head", "data-key": "head" },
      h("p", { class: "eyebrow" }, `${route.child}${view.order ? ` · ${view.order}` : ""} · `, agoText(artifact.at)),
      h("h1", { tabindex: "-1", class: "report-title" }, view.title),
      h("div", { class: "report-meta" }, pill(view.status, `pill-status tone-bg-${view.tone}`), view.ref && h("span", { class: "mono" }, view.ref))),
    networkBanner(route.id)!,
    gate ? pendingLine(gate.key) : null,
    h("article", { class: "card report", "data-key": "report" }, view.sections.map((section, i) =>
      h("section", { class: "report-section", "data-key": `r${i}` }, section.heading ? h("h2", {}, section.heading) : null, blocksView(section.blocks)))),
    actionBar(route),
  ].filter(Boolean) as HTMLElement[];
}

/** The diff viewer's state per diff: files the user expanded or folded, lines allowed, and the user's wrap and size. */
const diffState = new Map<string, { expanded: Set<string>; folded: Set<string>; budget: number }>();
const diffPrefs = { wrap: false, size: 12 };

// ── MA-11: Peek (model.ts peekView): a child's pane as captured on request; text size and wrap as in the diff ──
function peekScreen(route: Extract<Route, { view: "peek" }>): HTMLElement[] {
  const spec: Spec = { what: "pane", child: route.child };
  const asked = store.wants(specKey(route.id, spec));
  const { artifact, key } = artifactFor<PaneArtifact>(route.id, spec);
  const expired = artifact || actions.tracked.has(key) ? undefined : store.expired(key) as PaneArtifact | undefined;
  const banner = h("div", { class: "banner banner-warn", role: "note", "data-key": "sensitive" }, "⚠️ May contain sensitive output (what a tool printed): redacted, not stored.");
  const pane = artifact ?? expired;
  // rv-56: nothing asked (back here without a tap: history, a reload): a capture waits for one.
  const idle = !pane && !asked && !actions.tracked.has(key) && !store.error(key);
  if (idle) return [header(`Peek · ${route.child}`), banner, emptyState("👁", "Not captured", "A capture is taken only when you ask.", h("button", { class: "btn btn-primary", "data-act": "peek-refresh" }, "Capture now"))];
  if (!pane) return [header(`Peek · ${route.child}`), (networkBanner(route.id) ?? offlineBanner(route.id))!, banner, fetching(route.id, spec, key, 6)].filter(Boolean) as HTMLElement[];
  const view = peekView(artifact, undefined, Date.now(), expired);
  if (view.state !== "shown" && view.state !== "expired") return [header(`Peek · ${route.child}`)];
  return [
    header(`Peek · ${route.child}`, ["captured ", h("span", { "data-ago": String(pane.at) }, ago(pane.at, Date.now())), view.truncated ? " · its oldest lines left out" : "", view.state === "expired" ? ` · ${view.note}` : ""]),
    (networkBanner(route.id) ?? offlineBanner(route.id))!,
    banner,
    h("div", { class: "diff-tools", role: "group", "aria-label": "Display", "data-key": "tools" },
      h("button", { class: "chip-btn", "data-act": "peek-refresh", "aria-label": "Capture again" }, "↻ Refresh"),
      h("button", { class: "chip-btn", "data-act": "diff-wrap", "aria-pressed": String(diffPrefs.wrap) }, "↩ Wrap"),
      h("button", { class: "chip-btn", "data-act": "diff-size", "data-delta": "-1", "aria-label": "Smaller text", disabled: diffPrefs.size <= 10 }, "A−"),
      h("button", { class: "chip-btn", "data-act": "diff-size", "data-delta": "1", "aria-label": "Larger text", disabled: diffPrefs.size >= 18 }, "A+")),
    h("pre", { class: `card pane-view mono${diffPrefs.wrap ? " wrap" : ""}${view.state === "expired" ? " expired" : ""}`, "aria-label": `${route.child}'s pane`, "data-key": `pane-${pane.at}` }, view.lines.length ? view.lines.join("\n") : "(empty)"),
  ].filter(Boolean) as HTMLElement[];
}

function diffScreen(route: Extract<Route, { view: "diff" }>): HTMLElement[] {
  const spec: Spec = { what: "diff", child: route.child, commit: route.commit };
  const { artifact, key } = artifactFor<DiffArtifact>(route.id, spec);
  if (!artifact) return [header("Diff", `${route.child} · ${route.commit.slice(0, 7)}`), networkBanner(route.id)!, fetching(route.id, spec, key, 8)].filter(Boolean) as HTMLElement[];
  const local = diffState.get(key) ?? { expanded: new Set<string>(), folded: new Set<string>(), budget: DIFF_BUDGET };
  diffState.set(key, local);
  const view = diffView(artifact, local.expanded, local.budget);
  const gate = gateOf(route);
  // MA-2: this diff's draft comments, and what sending them would do.
  const dkey = draftsKey(route.id, route.child, artifact.commit);
  drafts.load(dkey);
  const set = drafts.get(dkey);
  const row = state.sessions.get(route.id)?.data?.children.find((item) => item.name === route.child);
  // Lead's note: the older-commit warning once there is a draft on this diff (and in the send's confirm).
  const older = olderCommit(artifact.commit, row?.commit, set?.comments.length ?? 0);
  const sendKey = `${route.id}:difforder:${dkey}`;
  const blocked = set ? blockedFor(route.id) : undefined;
  return [
    h("header", { class: "head", "data-key": "head" },
      h("p", { class: "eyebrow" }, `${route.child} · ${artifact.base ? `${artifact.base}…` : ""}${artifact.commit.slice(0, 7)}`),
      h("h1", { tabindex: "-1" }, "Diff"),
      h("p", { class: "sub" }, h("span", { class: "add-text" }, `+${view.summary.added}`), " ", h("span", { class: "del-text" }, `−${view.summary.removed}`), ` · ${view.summary.files} file${view.summary.files === 1 ? "" : "s"}`)),
    networkBanner(route.id)!,
    gate ? pendingLine(gate.key) : null,
    actions.tracked.has(sendKey) ? h("div", { "data-key": "send-outcome" }, pendingLine(sendKey)) : null,
    view.banner ? banner("warn", `✂️ ${view.banner}`, "trunc") : null,
    older ? banner("warn", `🕰 ${older}`, "older") : null,
    set && !row?.canOrder ? banner("dim", `💤 ${route.child} isn't running: your comments go to the lead instead.`, "to-lead") : null,
    set && blocked ? banner("dim", `Sending is off: ${blocked}`, "send-off") : null,
    !drafts.ready(dkey) ? h("div", { class: "banner banner-warn", role: "status", "data-key": "drafts-waiting" }, h("span", {}, "Waiting for Telegram storage… Comments can't be saved until it answers. "),
      h("button", { class: "link", "data-act": "drafts-retry", "data-key-ref": dkey }, "Retry"),
      drafts.stuck(dkey) ? h("button", { class: "link", "data-act": "drafts-device-only", "data-key-ref": dkey }, "Use on this device only") : null)
      : drafts.note(dkey) || draftNotes.get(dkey) ? banner("warn", (draftNotes.get(dkey) ?? drafts.note(dkey))!, "draft-note") : null,
    h("div", { class: "diff-tools", role: "group", "aria-label": "Display", "data-key": "tools" },
      h("button", { class: "chip-btn", "data-act": "diff-wrap", "aria-pressed": String(diffPrefs.wrap) }, "↩ Wrap"),
      h("button", { class: "chip-btn", "data-act": "diff-size", "data-delta": "-1", "aria-label": "Smaller text", disabled: diffPrefs.size <= 10 }, "A−"),
      h("button", { class: "chip-btn", "data-act": "diff-size", "data-delta": "1", "aria-label": "Larger text", disabled: diffPrefs.size >= 18 }, "A+")),
    h("ul", { class: "card diff-list", role: "list", "data-key": "list" }, view.list.map((row, i) =>
      h("li", {}, h("button", { class: "diff-list-row", "data-act": "jump", "data-target": `df-${i}` },
        h("span", { class: "mono diff-list-file" }, row.file),
        row.binary ? h("span", { class: "hint" }, "binary") : [h("span", { class: "add-text" }, `+${row.added}`), h("span", { class: "del-text" }, `−${row.removed}`)],
        h("span", { class: "bar", "aria-hidden": "true" }, Array.from({ length: 5 }, (_, k) => h("i", { class: k < row.plus ? "p" : k < row.plus + row.minus ? "m" : "" }))))))),
    h("div", { class: `diff-files${diffPrefs.wrap ? " wrap" : ""}`, "data-key": "files" }, view.files.map((file, i) => {
      const folded = local.folded.has(file.file);
      const body = file.binary ? h("p", { class: "hint dnote" }, "Binary file: not shown.")
        : file.statOnly ? h("p", { class: "hint dnote" }, "Too large to include: the stat only.")
        : file.collapsed ? h("button", { class: "dmore", "data-act": "expand-file", "data-file": file.file }, `Large file: show its ${file.lines} lines`)
        : hunksView(file.file, file.hunks, file.shown, set);
      return h("section", { class: "dfile", id: `df-${i}`, "data-key": file.file },
        h("button", { class: "dfile-head", "data-act": "fold-file", "data-file": file.file, "aria-expanded": String(!folded) },
          h("span", { class: "mono dfile-name" }, file.file), h("span", { class: "add-text" }, `+${file.added}`), h("span", { class: "del-text" }, `−${file.removed}`),
          h("span", { class: `chevron${folded ? "" : " open"}` }, icon(ICONS.chevron))),
        folded ? null : body);
    })),
    view.more > 0 ? h("button", { class: "btn btn-quiet dshow", "data-act": "diff-more", "data-key-ref": key, "data-key": "more" }, `Show ${Math.min(view.more, DIFF_BUDGET)} more lines (${view.more} left)`) : null,
    actionBar(route),
  ].filter(Boolean) as HTMLElement[];
}

/**
 * A file's hunks, the first `shown` lines. MA-2: each line's number is a button (Comment on it: a tap, the keyboard,
 * a screen reader); a long press on the line does the same; a line's draft comment shows under it, with a dot.
 */
function hunksView(file: string, hunks: DiffArtifact["files"][number]["hunks"], shown: number, set: DraftSet | undefined): HTMLElement {
  let left = shown;
  const numbered = numberLines(hunks);
  return h("div", { class: "dhunks" }, hunks.map((hunk, index) => {
    if (left <= 0) return null;
    const lines = numbered.filter((line) => line.hunk === index).slice(0, left);
    left -= lines.length;
    return h("div", { class: "dhunk" }, h("div", { class: "dhh mono" }, hunk.header),
      lines.map((line) => {
        const draft = set?.comments.find((item) => item.file === file && item.anchor === line.anchor);
        const where = `${file} line ${line.line}${line.t === "-" ? " (removed)" : ""}`;
        return [
          h("div", { class: `dl ${line.t === "+" ? "add" : line.t === "-" ? "del" : "ctx"}${draft ? " commented" : ""}`, "data-file": file, "data-anchor": line.anchor, "data-key": line.anchor },
            h("button", { class: "dnum", "data-act": "comment", "data-file": file, "data-anchor": line.anchor, "aria-label": `${draft ? "Edit the comment on" : "Comment on"} ${where}` }, String(line.line)),
            h("span", { class: "dsign", "aria-hidden": "true" }, line.t), h("span", { class: "dtext" }, line.s)),
          draft && h("div", { class: "dcomment", "data-key": `c-${line.anchor}` },
            h("span", { class: "dcomment-dot", "aria-hidden": "true" }),
            h("p", { class: "dcomment-note" }, h("span", { class: "sr" }, `Your comment on ${where}: `), draft.note),
            h("div", { class: "dcomment-actions" },
              h("button", { class: "link", "data-act": "comment", "data-file": file, "data-anchor": line.anchor, "aria-label": `Edit the comment on ${where}` }, "Edit"),
              h("button", { class: "link danger", "data-act": "comment-delete", "data-file": file, "data-anchor": line.anchor, "aria-label": `Delete the comment on ${where}` }, "Delete"))),
        ];
      }));
  }));
}

// ── MA-2: draft comments on a diff (comments.ts): kept per (session, child, commit) in CloudStorage for 24 h ──
/**
 * rv-46: the drafts (comments.ts DraftStore): in memory, on this device and in CloudStorage; a failed CloudStorage
 * write or clear is said; expired ones go before they are shown or sent.
 */
const drafts = new DraftStore({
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
/** A send's action key → the drafts it carried, as they were, and its action id (rv-46: only those go when it is done). */
const draftSends = new Map<string, { key: string; id: string; comments: DraftComment[] }>();
/** Why a send was refused (too long). */
const draftNotes = new Map<string, string>();
/** rv-46: a send of this diff's comments still on its way: no second one. */
const sendingDrafts = (sendKey: string) => {
  const tracked = actions.tracked.get(sendKey);
  return !!tracked && !pendingView(tracked).settled;
};
/** The comment sheet for a diff line: the line with ±2 around it; its draft to edit, if it has one. */
function openComment(el: HTMLElement): void {
  const route = top();
  if (route.view !== "diff") return;
  const artifact = store.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }), "diff") as DiffArtifact | undefined;
  const file = artifact?.files.find((item) => item.file === el.dataset.file);
  if (!artifact || !file) return;
  const lines = numberLines(file.hunks);
  const line = lines.find((item) => item.anchor === el.dataset.anchor);
  if (!line) return;
  const key = draftsKey(route.id, route.child, artifact.commit);
  const draft = drafts.get(key)?.comments.find((item) => item.file === file.file && item.anchor === line.anchor);
  haptic("selection");
  openSheet({
    target: { kind: "comment", file: file.file, anchor: line.anchor, line: line.line, editing: !!draft }, sessionId: route.id, key: `${route.id}:comment`, text: draft?.note ?? "", opener: el,
    quote: quoteContext(lines, line.anchor), draft: { key, child: route.child, t: line.t, s: line.s },
  });
}
/** Send the drafts: one order to the child (or, when it isn't running, a steer to the lead), after a confirm. */
async function sendComments(route: Extract<Route, { view: "diff" }>): Promise<void> {
  const artifact = store.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }), "diff") as DiffArtifact | undefined;
  if (!artifact) return;
  const key = draftsKey(route.id, route.child, artifact.commit);
  const set = drafts.get(key);
  const sendKey = `${route.id}:difforder:${key}`;
  if (!set || sendingDrafts(sendKey)) return;
  const blocked = blockedFor(route.id);
  if (blocked) return void haptic("error");
  const row = state.sessions.get(route.id)?.data?.children.find((item) => item.name === route.child);
  const toLead = !row?.canOrder;
  // In the diff's order: by file, then line.
  const order = new Map(artifact.files.map((file, i) => [file.file, i]));
  const comments = [...set.comments].sort((a, b) => (order.get(a.file) ?? 0) - (order.get(b.file) ?? 0) || a.line - b.line);
  const body = diffOrderBody({ commit: artifact.commit, comments });
  const text = "text" in body ? (toLead ? leadFallback(route.child, body.text) : body.text) : "";
  if (!text || text.length > ACTION_TEXT_MAX) {
    draftNotes.set(key, DIFF_ORDER_TOO_LONG);
    haptic("error");
    return render();
  }
  draftNotes.delete(key);
  const older = olderCommit(artifact.commit, row?.commit, comments.length) ? row?.commit : undefined;
  if (!(await confirmAsk(diffConfirmText({ child: route.child, commit: artifact.commit, comments, toLead, ...(older ? { older } : {}) })))) return;
  // The confirm waited: still not sending, still these comments.
  if (sendingDrafts(sendKey) || drafts.get(key) !== set) return;
  const n = `${comments.length} comment${comments.length === 1 ? "" : "s"}`;
  const sending = act(sendKey, route.id, toLead ? { kind: "steer", text } : { kind: "order", child: route.child, text }, toLead ? `${n} to the lead` : `${n} to ${route.child}`);
  const id = actions.tracked.get(sendKey)?.id;
  if (id) draftSends.set(sendKey, { key, id, comments: comments.map((item) => ({ ...item })) });
  render();
  await sending;
}

// ── M3: the view's context action: Telegram's BottomButton and SecondaryButton (else a bar of our own) ──
/** The view's buttons, and (rv-44) the exact gate card they decide: a click acts on that card's ref only. */
function bottomFor(route: Route): BottomButtons & { gateKey?: string } {
  if (route.view !== "report" && route.view !== "diff") return {};
  const gate = gateOf(route);
  const pending = gate && actions.tracked.get(gate.key);
  const gateOpen = gate?.action && !pending ? { ref: gate.action.ref, ...(gate.commit ? { commit: gate.commit } : {}) } : undefined;
  const bound = gateOpen ? { gateKey: gate!.key } : {};
  if (route.view === "report") {
    const report = reportOf(route);
    return { ...bottomButtons(route, { ...(gateOpen ? { gate: gateOpen } : {}), ...(report?.commit ? { commit: report.commit } : {}) }), ...bound };
  }
  const previous = state.stack.at(-2);
  const fromReport = previous?.view === "report" && previous.child === route.child;
  const reportAt = reportAtFor(route);
  const artifact = store.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }), "diff") as DiffArtifact | undefined;
  const dkey = artifact ? draftsKey(route.id, route.child, artifact.commit) : "";
  const comments = artifact ? drafts.get(dkey)?.comments.length ?? 0 : 0;
  const sending = !!artifact && sendingDrafts(`${route.id}:difforder:${dkey}`);
  return { ...bottomButtons(route, { ...(gateOpen ? { gate: gateOpen } : {}), ...(reportAt ? { reportAt } : {}), fromReport, comments, sending }), ...bound };
}

/** Outside Telegram (no BottomButton): the same actions as a bar of our own. */
function actionBar(route: Route): HTMLElement | null {
  if (useBottomButtons()) return null;
  const buttons = bottomFor(route);
  if (!buttons.main && !buttons.secondary) return null;
  return h("div", { class: "composebar actionbar", "data-key": "actionbar" }, h("div", { class: "row-actions" },
    buttons.secondary ? h("button", { class: "btn btn-quiet", "data-act": "bottom", "data-bottom": buttons.secondary.act, "data-gate": buttons.gateKey }, buttons.secondary.text) : null,
    buttons.main ? h("button", { class: "btn btn-primary", "data-act": "bottom", "data-bottom": buttons.main.act, "data-gate": buttons.gateKey }, buttons.main.text) : null));
}

let bottom: BottomButtons & { gateKey?: string } = {};
function syncBottom(): void {
  if (sheet || !useBottomButtons()) return;
  bottom = bottomFor(top());
  const main = tg!.MainButton!;
  if (bottom.main) main.setParams({ text: bottom.main.text, is_visible: true, is_active: true });
  else main.hide();
  const secondary = tg!.SecondaryButton;
  if (secondary && supports("7.10")) {
    if (bottom.secondary) secondary.setParams({ text: bottom.secondary.text, is_visible: true, position: "left" });
    else secondary.hide();
  }
}

/** A context action, from Telegram's buttons or our own bar; a gate action only on the card the buttons were bound to. */
async function runBottom(name: string | undefined, gateKey: string | undefined): Promise<void> {
  const route = top();
  if (!name || (route.view !== "report" && route.view !== "diff")) return;
  if (name === "back") return back();
  if (name === "send-comments" && route.view === "diff") return sendComments(route);
  if (name === "open-diff" && route.view === "report") {
    const report = reportOf(route);
    if (report?.commit) go({ view: "diff", id: route.id, child: route.child, commit: report.commit });
    return;
  }
  if (name === "open-report") {
    const at = route.view === "diff" ? reportAtFor(route) : undefined;
    if (at) go({ view: "report", id: route.id, child: route.child, at });
    return;
  }
  // Anything else but a review decision (`sending`: a send on its way) does nothing.
  if (name !== "gate-review" && name !== "gate-skip") return;
  // rv-44: the card the buttons showed for, still this view's own gate; else nothing is decided.
  const gate = gateOf(route);
  if (!gate?.action || gate.key !== gateKey) return;
  const decision = name === "gate-skip" ? "skip" : "review";
  if (decision === "skip" && !(await confirmAsk("Skip the review? The work goes on without one."))) return;
  await act(gate.key, gate.sessionId, { kind: "gate", ref: gate.action.ref, decision }, decision, gate);
}
function reportAtFor(route: Extract<Route, { view: "diff" }>): number | undefined {
  const gate = gateOf(route);
  const row = state.sessions.get(route.id)?.data?.children.find((item) => item.name === route.child);
  return gate?.commit?.startsWith(route.commit) ? gate.reportAt : row?.commit?.startsWith(route.commit) ? row.reportAt : undefined;
}

function deniedView(): HTMLElement[] {
  return [header("Flock"), emptyState("🔒", "Open this from Telegram", "Use the Flock button in your chat with the bot. If it was open for a day, close and reopen it.")];
}

function renderStatus(): void {
  const text = { connecting: "connecting…", live: "live", polling: "polling", offline: "offline" }[state.live];
  status.className = `live live-${state.live}`;
  status.textContent = text;
}

/** The first conversation bubble below the sticky top, and where it is now. */
function firstBubbleInView(): { key: string; top: number } | undefined {
  const below = root.querySelector<HTMLElement>(".shell-top")?.getBoundingClientRect().bottom ?? 0;
  for (const bubble of root.querySelectorAll<HTMLElement>(".chat .bubble[data-key]")) {
    const box = bubble.getBoundingClientRect();
    if (box.bottom > below) return { key: bubble.dataset.key!, top: box.top };
  }
  return undefined;
}
/** The sticky top's and the compose bar's heights, for the content's padding and for scrolling a field into view. */
function measureShell(): void {
  const style = document.documentElement.style;
  style.setProperty("--shell-top-h", `${root.querySelector<HTMLElement>(".shell-top, .screen > .head")?.offsetHeight ?? 0}px`);
  style.setProperty("--bar-h", `${root.querySelector<HTMLElement>(".composebar")?.offsetHeight ?? 0}px`);
}

function render(moved = false): void {
  const route = top();
  const parts = state.denied ? deniedView() : route.view === "tabs" ? (route.tab === "needs" ? needsTab() : route.tab === "sessions" ? sessionsTab() : feedTab(route))
    : route.view === "session" ? sessionScreen(route) : route.view === "child" ? childScreen(route) : route.view === "report" ? reportScreen(route) : route.view === "settings" ? settingsScreen() : route.view === "remote" ? remoteScreen() : route.view === "launch" ? launchScreen(route) : route.view === "peek" ? peekScreen(route) : route.view === "worktrees" ? worktreesScreen(route) : diffScreen(route);
  const screenKey = state.denied ? "denied" : route.view === "tabs" ? `tab-${route.tab}` : route.view === "session" ? `s-${route.id}`
    : route.view === "child" ? `c-${route.id}-${route.child}` : route.view === "report" ? `r-${route.id}-${route.child}-${route.at}` : route.view === "settings" ? "settings" : route.view === "remote" ? "remote" : route.view === "launch" ? `l-${route.id}` : route.view === "peek" ? `p-${route.id}-${route.child}` : route.view === "worktrees" ? `w-${route.id}` : `d-${route.id}-${route.child}-${route.commit}`;
  const screen = h("div", { class: `screen screen-${route.view}${route.view !== "tabs" ? " has-compose" : ""}`, "data-key": screenKey }, parts);
  const next = h("div", {}, screen, !state.denied && route.view === "tabs" ? tabBar(route.tab) : null);
  // "Load earlier" (or a gap filled) adds bubbles above: the first bubble in view keeps its place (iOS has no
  // overflow-anchor). Not when the newest is to be shown anyway.
  const anchor = route.view === "session" && route.seg === "lead" && !leadToBottom ? firstBubbleInView() : undefined;
  morphChildren(root, next);
  // MA-15: the first render with data (and whether the cache gave it), and the first with live data.
  if (state.list.data && openMetrics.firstMs === undefined) {
    openMetrics.firstMs = performance.now();
    openMetrics.firstFrom = state.list.cachedAt !== undefined ? "cache" : "live";
  }
  const routeId = "id" in route ? (route as { id?: string }).id : undefined;
  if (state.list.data && state.list.cachedAt === undefined && openMetrics.liveMs === undefined && (!routeId || (state.sessions.get(routeId)?.data && !state.sessions.get(routeId)?.cachedAt))) openMetrics.liveMs = performance.now();
  if (routeId && !openedSessions.has(routeId)) {
    openedSessions.add(routeId);
    const shown = state.sessions.get(routeId);
    if (shown?.data && !shown.cachedAt) cacheLater(`s:${routeId}`, () => void deviceCache.saveSession(routeId, shown.data!));
  }
  if (anchor) {
    const shift = anchorShift(anchor, root.querySelector<HTMLElement>(`.chat .bubble[data-key="${CSS.escape(anchor.key)}"]`)?.getBoundingClientRect().top);
    if (shift) window.scrollBy(0, shift);
  }
  measureShell();
  for (const bar of root.querySelectorAll<HTMLElement>(".progress-bar")) bar.style.width = `${bar.dataset.pct}%`;
  for (const bar of root.querySelectorAll<HTMLElement>(".usage-bar > i")) bar.style.width = `${bar.dataset.pct}%`;
  // CSSOM, not a style attribute (the CSP allows no inline styles).
  document.documentElement.style.setProperty("--diff-size", `${diffPrefs.size}px`);
  if (moved) root.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  if (leadToBottom && route.view === "session" && route.seg === "lead") {
    leadToBottom = false;
    scrollToPlace("bottom");
    newMessages.reachedBottom(route.id);
  }
  if (state.stack.length > 1 || sheet) tg?.BackButton?.show();
  else tg?.BackButton?.hide();
  document.title = route.view === "tabs" ? "Flock" : route.view === "settings" ? "Settings · Flock" : route.view === "remote" ? "Remote actions · Flock" : route.view === "launch" ? "New child · Flock" : route.view === "peek" ? `Peek ${route.child} · Flock` : route.view === "worktrees" ? "Worktrees · Flock" : route.view === "session" ? `${summaryOf(route.id)?.title ?? "Session"} · Flock` : `${route.child} · Flock`;
  if (route.view === "launch") syncLaunchForm(route.id);
  // MA-13: a child on screen (the app in view, its session able to act) for 1.5 s is seen, as in the TUI.
  // rv-58: only while Telegram has the app active (another Mini App tab deactivates it, the document stays visible).
  const shownChild = state.denied ? undefined : seenTarget(route, { visible: document.visibilityState === "visible", active: telegramActive(), blocked: blockedFor });
  const shownRow = shownChild && state.sessions.get(shownChild.sessionId)?.data?.children.find((child) => child.name === shownChild.child);
  // rv-58: its newest event's time, so a newer one is seen again; an older Pi's plain flag counts as 0.
  seenDwell.show(shownChild, shownRow?.unread ? shownRow.unreadAt ?? 0 : undefined);
  // rv-57: quiet hours' live fields as the draft or the saved hours say (Cancel, a change from elsewhere).
  if (route.view === "settings") syncQuietInputs(root.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-quiet]"), (id) => quietDrafts.get(id) ?? state.sessions.get(id)?.data?.notify?.quiet, document.activeElement);
  if (sheet) syncSheet();
  else syncBottom();
  renderStatus();
  shownHealth = healthNow(noSession(route) ? undefined : route.id)?.reason ?? "";
}

// ── Controls: one delegated handler ──
const findCard = (key: string) => cards().find((card) => card.key === key);
const handlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  tab: (el) => replace({ view: "tabs", tab: el.dataset.tab as Tab }),
  seg: (el) => {
    const route = top();
    if (route.view !== "session") return;
    // Each segment keeps its own place for the visit: the Lead opens at its newest, the others at their top.
    saveSessionPlace(route);
    const seg = el.dataset.seg as Segment;
    scrollMemory.chose(route.id, seg);
    replace({ ...route, seg });
    scrollToPlace(scrollMemory.openAt(route.id, seg));
    root.querySelector<HTMLElement>("#panel-title")?.focus({ preventScroll: true });
  },
  // The pill: to the newest; "⤒ Earlier": to the top (Load earlier is there).
  "lead-newest": (el) => {
    window.scrollTo({ top: pageHeight(), behavior: reducedMotion() ? "auto" : "smooth" });
    newMessages.reachedBottom(el.dataset.id!);
    render();
  },
  "lead-top": () => window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" }),
  "lead-earlier": async (el) => {
    const before = Number(el.dataset.at);
    if (await askAgain(conversationKey(el.dataset.id!, before))) fetchConversation(el.dataset.id!, before);
  },
  // rv-45 5: a cut preview's whole text: the page before just after it holds it.
  "lead-full": async (el) => {
    const before = Number(el.dataset.at) + 1;
    if (await askAgain(conversationKey(el.dataset.id!, before))) fetchConversation(el.dataset.id!, before);
  },
  "lead-retry": async (el) => {
    const id = el.dataset.id!;
    // rv-45 4: the failed page again, from where it was (the first, Load earlier's, or the gap's cursor).
    const gap = state.conversation.get(id)?.gap;
    await Promise.all([conversationKey(id), ...(el.dataset.at ? [conversationKey(id, Number(el.dataset.at))] : []), ...(gap ? [conversationKey(id, gap.cursor)] : [])].map(askAgain));
    syncConversation(id);
    render();
  },
  "feed-child-of": (el) => {
    const route = top();
    if (route.view === "session") replace({ ...route, seg: "feed", feedChild: el.dataset.child || undefined });
  },
  "feed-child": (el) => {
    const route = top();
    if (route.view === "session") replace({ ...route, feedChild: el.dataset.child || undefined });
  },
  "feed-session": (el) => {
    const route = top();
    if (route.view === "tabs") replace({ ...route, feedSession: el.dataset.id || undefined });
  },
  "open-session": (el) => {
    const id = el.dataset.id!;
    // Back to a session of this visit: its last segment, where it was (the Lead at its newest unless left scrolled up).
    const last = scrollMemory.lastSegment(id) as Segment | undefined;
    if (!last) return go({ view: "session", id, seg: "children", auto: true });
    go({ view: "session", id, seg: last });
    const at = scrollMemory.openAt(id, last);
    if (at === "bottom" && last === "lead") leadToBottom = true;
    scrollToPlace(at);
  },
  "open-child": (el) => go({ view: "child", id: el.dataset.id!, child: el.dataset.child! }),
  refresh: () => {
    haptic("light");
    return refresh();
  },
  choice: async (el) => {
    const card = findCard(el.dataset.card!);
    const index = Number(el.dataset.choice);
    const label = card?.action?.choices?.[index];
    if (!card?.action || label === undefined) return;
    const texts = { confirm: `Answer “${label}”?\n\n${card.text}`, reason: `Answer ${card.child ?? "the lead"}` };
    if (!(await guard("answer", texts.confirm, texts.reason))) return;
    return act(card.key, card.sessionId, { kind: "answer", ref: card.action.ref, choice: index }, label, card, texts);
  },
  write: (el) => {
    const card = findCard(el.dataset.card!);
    if (!card?.action) return;
    openSheet({ target: { kind: "answer", ref: card.action.ref, prompt: card.text }, sessionId: card.sessionId, key: card.key, text: "", opener: el, card, context: `${card.child ? `${card.child}: ` : ""}${card.text}` });
  },
  approve: async (el) => {
    const card = findCard(el.dataset.card!);
    if (!card?.action) return;
    const yes = el.dataset.yes === "1";
    // MA-6: a decline is risky (a confirm, then biometrics when there are); an approval only with the setting on.
    const texts = { confirm: `${yes ? "Approve" : "Decline"} this launch?\n\n${card.text}`, reason: `${yes ? "Approve" : "Decline"} the launch` };
    if (!(await guard(guardKind({ kind: "approve", yes }), texts.confirm, texts.reason))) return;
    return act(card.key, card.sessionId, { kind: "approve", ref: card.action.ref, yes }, yes ? "approve" : "decline", card, texts);
  },
  gate: async (el) => {
    const card = findCard(el.dataset.card!);
    if (!card?.action) return;
    const decision = el.dataset.decision as "review" | "skip" | "lead";
    if (decision === "skip" && !(await confirmAsk("Skip the review? The work goes on without one."))) return;
    return act(card.key, card.sessionId, { kind: "gate", ref: card.action.ref, decision }, decision === "lead" ? "lead decides" : decision, card);
  },
  compose: (el) => {
    const target = JSON.parse(el.dataset.target!) as ComposeTarget;
    const id = el.dataset.id!;
    openSheet({ target, sessionId: id, key: target.kind === "order" ? `${id}:order:${target.child}` : `${id}:steer`, text: "", opener: el });
  },
  stop: async (el) => {
    const id = el.dataset.id!;
    const texts = { confirm: "Stop the lead's current turn?", reason: "Stop the lead" };
    if (!(await guard("stop", texts.confirm, texts.reason))) return;
    return act(`${id}:stop`, id, { kind: "stop" }, "stop", undefined, texts);
  },
  retry: (el) => {
    const pending = actions.tracked.get(el.dataset.keyRef!);
    if (!pending) return;
    // rv-43: a POST that may not have arrived goes again as itself (same id and body): never twice on the relay.
    // rv-50: through the guard again, as the policy is now (the setting may have gone on since).
    // MA-7: asking what the first confirm asked (an unmerged branch, a stalled turn, the launch declined).
    // rv-54: a setting asks its first confirm again (no second factor); the rest pass the guard.
    // rv-55: never while the session can't act, before or after the confirmation.
    if (pending.status === "failed") return actions.retry(pending.key, (body, tracked) => retryCheck(body, tracked, { confirm: confirmAsk, guard, blocked: () => blockedFor(tracked.sessionId) }));
    // Pi settled it (expired, an error): ask again from the top, the card's buttons are back.
    const card = pending.card ?? findCard(pending.key);
    actions.drop(pending.key);
    render();
    if (card) root.querySelector<HTMLElement>(`[data-key="${CSS.escape(card.key)}"] button`)?.focus();
  },
  // M3
  "child-seg": (el) => {
    const route = top();
    if (route.view === "child") replace({ ...route, seg: el.dataset.seg as ChildSegment });
  },
  "open-diff": (el) => go({ view: "diff", id: el.dataset.id!, child: el.dataset.child!, commit: el.dataset.commit! }),
  "open-report": (el) => go({ view: "report", id: el.dataset.id!, child: el.dataset.child!, at: Number(el.dataset.at) }),
  // rv-52: a free key is fetched afresh by its view (artifactFor).
  refetch: (el) => void askAgain(el.dataset.keyRef!),
  jump: (el) => {
    haptic("selection");
    document.getElementById(el.dataset.target!)?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  },
  "expand-file": (el) => {
    const route = top();
    if (route.view !== "diff") return;
    diffState.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }))?.expanded.add(el.dataset.file!);
    render();
  },
  "fold-file": (el) => {
    const route = top();
    if (route.view !== "diff") return;
    const local = diffState.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }));
    if (!local) return;
    if (local.folded.has(el.dataset.file!)) local.folded.delete(el.dataset.file!);
    else local.folded.add(el.dataset.file!);
    haptic("selection");
    render();
  },
  "diff-more": (el) => {
    const local = diffState.get(el.dataset.keyRef!);
    if (!local) return;
    local.budget += DIFF_BUDGET;
    render();
  },
  "diff-wrap": () => {
    diffPrefs.wrap = !diffPrefs.wrap;
    savePrefs();
    render();
  },
  "diff-size": (el) => {
    diffPrefs.size = Math.min(18, Math.max(10, diffPrefs.size + Number(el.dataset.delta)));
    savePrefs();
    render();
  },
  link: (el) => {
    const href = el.dataset.href ?? "";
    if (!/^https?:\/\//i.test(href)) return;
    if (tg?.openLink && supports("6.4")) tg.openLink(href);
    else window.open(href, "_blank", "noopener,noreferrer");
  },
  bottom: (el) => runBottom(el.dataset.bottom, el.dataset.gate),
  "sheet-send": () => sendSheet(),
  "sheet-cancel": () => closeSheet(),
  "sheet-close": () => closeSheet(),
  "open-settings": () => go({ view: "settings" }),
  "open-remote": () => go({ view: "remote" }),
  "open-peek": (el) => {
    store.ask(specKey(el.dataset.id!, { what: "pane", child: el.dataset.child! }));
    go({ view: "peek", id: el.dataset.id!, child: el.dataset.child! });
  },
  // MA-11: a new capture: the one shown goes, the view asks Pi again (never on its own).
  "peek-refresh": () => {
    const route = top();
    if (route.view !== "peek") return;
    const key = specKey(route.id, { what: "pane", child: route.child });
    const tracked = actions.tracked.get(key);
    if (tracked && !pendingView(tracked).settled) return;
    haptic("light");
    actions.drop(key);
    store.drop(key);
    render();
  },
  setting: (el) => changeSetting(el),
  notify: (el) => changeNotify(el),
  // MA-12: on: edit 22:00–07:30 in the device's zone (Save sends it); off: none (saved) or the draft dropped.
  "clear-cache": async () => {
    for (const timer of cacheSoon.values()) clearTimeout(timer);
    cacheSoon.clear();
    // rv-61: success only once every entry is gone; a failed one stays indexed for the next Clear.
    if (!(await deviceCache.clear())) {
      haptic("error");
      return showToast("Not all of the cache could be cleared: tap Clear cache again.");
    }
    haptic("success");
    showToast("Cache cleared: this device keeps nothing of flock's until the next refresh.");
  },
  "budget-save": (el) => void saveBudget(el.dataset.id!),
  "budget-none": (el) => void saveBudget(el.dataset.id!, true),
  "seen-all": (el) => void act(`${el.dataset.id!}:seen:all`, el.dataset.id!, { kind: "seen", all: true }, "mark all seen"),
  "quiet-toggle": (el) => {
    const id = el.dataset.id!;
    const saved = state.sessions.get(id)?.data?.notify?.quiet;
    if (quietDrafts.has(id) && !saved) quietDrafts.delete(id);
    else if (saved) void saveQuiet(id, null);
    else quietDrafts.set(id, quietDraft(null, deviceTz));
    render();
  },
  "quiet-save": (el) => {
    const draft = quietDrafts.get(el.dataset.id!);
    if (draft) void saveQuiet(el.dataset.id!, draft);
  },
  "quiet-cancel": (el) => {
    quietDrafts.delete(el.dataset.id!);
    render();
  },
  // MA-10: a goal op (complete asks first; Retry asks it again).
  "goal-op": async (el) => {
    const id = el.dataset.id!;
    const op = el.dataset.op as GoalOp;
    const check = el.dataset.check !== undefined ? Number(el.dataset.check) : undefined;
    const goal = state.sessions.get(id)?.data?.goal;
    if (!goal || blockedFor(id)) return;
    const key = goalActionKey(id, op, check);
    const said = op === "accept" || op === "reject" ? `${op} check ${check! + 1}` : `${op} the goal`;
    // rv-55: bound to the goal as shown (its revision, the check's text); Pi refuses it once the goal changed.
    const body = goalBody(goal, op, check);
    if (op === "complete") {
      // rv-55: closing the goal is risky: the confirm, then biometrics (or a hold); the relay wants a fresh sign-in too.
      const texts = { confirm: goalConfirmText(goal, summaryOf(id)?.title ?? id), reason: "Complete the goal" };
      if (!(await guard(guardKind(body), texts.confirm, texts.reason)) || blockedFor(id)) return;
      return act(key, id, body, said, undefined, texts);
    }
    return act(key, id, body, said);
  },
  // MA-8: the "New child" form and its controls (inputs: the listener after the handlers).
  "open-launch": (el) => go({ view: "launch", id: el.dataset.id! }),
  "open-worktrees": (el) => go({ view: "worktrees", id: el.dataset.id! }),
  "prune-request": (el) => requestPrune(el.dataset.id!, el.dataset.keyRef),
  "launch-worktree": () => editLaunch((draft) => {
    const route = top();
    // rv-53: only for a profile that can have one (the switch is off and disabled otherwise).
    if (!draft.worktree && !canWorktree(draft.profile, route.view === "launch" ? launchOptionsOf(route.id) : undefined)) return draft;
    return { ...draft, worktree: !draft.worktree, worktreeTouched: true };
  }),
  "launch-template": async (el) => {
    const route = top();
    const options = route.view === "launch" ? state.sessions.get(route.id)?.data?.launch : undefined;
    const template = options?.templates.find((item) => item.id === el.dataset.template);
    const draft = route.view === "launch" ? launchDrafts.get(route.id) : undefined;
    if (!options || !template || !draft) return;
    if (launchFormView(draft, options, []).dirty && !(await confirmAsk(`Replace the work order with the ${template.label} template?`))) return;
    editLaunch((current) => applyTemplate(current, template));
  },
  "launch-send": () => void sendLaunch(),
  // MA-7: the stale banner's Retry: fetch again, or try the live stream now.
  "health-retry": (el) => {
    haptic("light");
    if (el.dataset.retry === "reconnect") return reconnect();
    return refresh();
  },
  "remote-surface": (el) => ((remoteFilter = { ...remoteFilter, surface: el.dataset.value as RemoteFilter["surface"] }), haptic("selection"), render()),
  "remote-result": (el) => ((remoteFilter = { ...remoteFilter, result: el.dataset.value as RemoteFilter["result"] }), haptic("selection"), render()),
  "remote-time": (el) => {
    const { time: _time, ...rest } = remoteFilter;
    remoteFilter = el.dataset.value === "all" ? rest : { ...rest, time: el.dataset.value as TimeWindow };
    haptic("selection");
    render();
  },
  // MA-17: search and filters.
  "open-search": (el) => openSearch(el),
  "open-fix": (el) => openFix(el.dataset.fix as FixId, el),
  "filter-kind": (el) => setFilter("feed", { ...currentFilter("feed"), kinds: toggle(currentFilter("feed").kinds, el.dataset.value as FeedKind) }),
  "filter-time": (el) => {
    const now = currentFilter("feed");
    const { time: _time, ...rest } = now;
    setFilter("feed", now.time === el.dataset.value ? rest : { ...rest, time: el.dataset.value as TimeWindow });
  },
  "filter-state": (el) => setFilter("children", { ...currentFilter("children"), states: toggle(currentFilter("children").states, el.dataset.value as ChildGroup) }),
  "filter-unread": () => {
    const { unread, ...rest } = currentFilter("children");
    setFilter("children", unread ? rest : { ...rest, unread: true });
  },
  "filter-clear": (el) => setFilter(el.dataset.scope as "feed" | "children", {}),
  "filter-apply": (el) => {
    const saved = filterStore.list().find((item) => item.id === el.dataset.fid);
    if (saved) setFilter(saved.scope, saved.filter as FeedFilter & ChildFilter);
  },
  "filter-remove": (el) => void filterStore.remove(el.dataset.fid!),
  "filter-save": (el) => {
    naming = el.dataset.scope as "feed" | "children";
    render();
    root.querySelector<HTMLInputElement>("#filter-name")?.focus();
  },
  "filter-name-cancel": () => {
    naming = undefined;
    render();
  },
  "filter-name-save": (el) => {
    const scope = el.dataset.scope as "feed" | "children";
    const name = root.querySelector<HTMLInputElement>("#filter-name")?.value.trim() ?? "";
    if (!name) return showToast("Name the filter first.");
    // The chips' rule: nothing goes to Telegram's storage before it has been read (a fresh device waits).
    if (!filterStore.save({ id: uuid(), name, scope, filter: currentFilter(scope) })) return showToast(filterStore.note() ?? "Couldn't save the filter yet.");
    naming = undefined;
    haptic("success");
    render();
  },
  "filters-device-only": () => filterStore.useDeviceOnly(),
  "remote-open": (el) => openRemote(el.dataset.keyRef!),
  "bio-approvals": () => void chipStore.set({ ...chipStore.get(), bioApprovals: !chipStore.get().bioApprovals, savedAt: Date.now() }),
  // MA-5: close a child, after a confirm (an unmerged branch warned); the outcome shows where it was tapped.
  "close-child": async (el) => {
    const id = el.dataset.id!;
    const child = state.sessions.get(id)?.data?.children.find((item) => item.name === el.dataset.child);
    if (!child) return;
    const problem = closeProblem(child);
    if (problem) return showToast(problem);
    const texts = { confirm: closeConfirmText(child), reason: `Close ${child.name}` };
    if (!(await guard("close", texts.confirm, texts.reason))) return;
    await act(`${id}:close:${child.name}`, id, { kind: "close", child: child.name }, `close ${child.name}`, undefined, texts);
  },
  // wo-18: Telegram's storage asked again (a fresh device waits for it before any edit).
  "chips-retry": () => chipStore.retry(),
  "drafts-retry": (el) => drafts.retry(el.dataset.keyRef!),
  "chips-device-only": () => chipStore.useDeviceOnly(),
  "drafts-device-only": (el) => drafts.useDeviceOnly(el.dataset.keyRef!),
  chip: (el) => useChip(el, "tap"),
  "chip-press": (el) => useChip(el, "press"),
  "chip-edit": (el) => openChipEditor(chipStore.get().chips.find((chip) => chip.id === el.dataset.chip), el),
  "chip-move": (el) => void chipStore.set(moveChip(chipStore.get(), el.dataset.chip!, Number(el.dataset.by) as -1 | 1, Date.now())),
  "chip-delete": async (el) => {
    if (!(await confirmAsk("Delete this quick action?"))) return;
    closeSheet();
    chipStore.set(removeChip(chipStore.get(), el.dataset.chip!, Date.now()));
  },
  "chips-reset": async () => {
    if (!(await confirmAsk("Reset the quick actions to the defaults? Your own go."))) return;
    chipStore.set(resetChips(chipStore.get(), Date.now()));
  },
  "chips-send-now": () => void chipStore.set({ ...chipStore.get(), sendNow: !chipStore.get().sendNow, savedAt: Date.now() }),
  comment: (el) => openComment(el),
  "comment-delete": async (el) => {
    const route = top();
    if (route.view !== "diff") return;
    const artifact = store.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }), "diff") as DiffArtifact | undefined;
    if (!artifact || !(await confirmAsk("Delete this comment?"))) return;
    const key = draftsKey(route.id, route.child, artifact.commit);
    if (sheet) closeSheet();
    drafts.set(key, removeDraft(drafts.get(key), el.dataset.file!, el.dataset.anchor!, Date.now()));
  },
};
const onActivate = (event: Event) => {
  const target = event.target as Element;
  const el = target.closest<HTMLElement>("[data-act]");
  if (!el) return;
  // A click inside the sheet never closes it through the backdrop.
  if (el.dataset.act === "sheet-close" && target.closest(".sheet")) return;
  if (el instanceof HTMLButtonElement && el.disabled) return;
  // A link opens through Telegram (handlers.link), never in this view.
  if (el instanceof HTMLAnchorElement) event.preventDefault();
  void handlers[el.dataset.act!]?.(el);
};
root.addEventListener("click", onActivate);
sheetRoot.addEventListener("click", onActivate);
// MA-2: a long press on a diff line comments on it (its number button does the same with a tap or the keyboard).
let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | undefined;
let pressed = false;
root.addEventListener("pointerdown", (event) => {
  // A new touch: a long press whose click never came (iOS may not send one) doesn't swallow this one's.
  pressed = false;
  // MA-4: a quick action's chip too (press and hold sends it).
  const chip = (event.target as Element).closest<HTMLElement>("[data-longpress]");
  const line = chip ? undefined : (event.target as Element).closest<HTMLElement>(".dl[data-anchor]");
  if (chip?.matches(":disabled") || (!chip && (!line || (event.target as Element).closest("button")))) return;
  clearTimeout(press?.timer);
  press = { x: event.clientX, y: event.clientY, timer: setTimeout(() => {
    press = undefined;
    pressed = true;
    if (chip) void handlers[chip.dataset.longpress!]?.(chip);
    else openComment(line!);
  }, 500) };
});
const unpress = () => {
  clearTimeout(press?.timer);
  press = undefined;
};
root.addEventListener("pointermove", (event) => {
  if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) unpress();
});
root.addEventListener("pointerup", unpress);
root.addEventListener("pointercancel", unpress);
// The click that ends a long press isn't a tap.
root.addEventListener("click", (event) => {
  if (!pressed) return;
  pressed = false;
  event.stopPropagation();
}, true);

// The clock: elapsed times and "ago" tick here, without a render.
setInterval(() => {
  const now = Date.now();
  for (const el of root.querySelectorAll<HTMLElement>(".elapsed")) el.textContent = formatElapsed(Number(el.dataset.sec) + (now - Number(el.dataset.at)) / 1000);
  for (const el of root.querySelectorAll<HTMLElement>("[data-ago]")) el.textContent = ago(Number(el.dataset.ago), now);
  // MA-11: an activity's time, counted here.
  for (const el of root.querySelectorAll<HTMLElement>("[data-since]")) el.textContent = shortSpan(now - Number(el.dataset.since));
  // MA-7: freshness ages here too (no request: the relay's stamps and events only).
  tickHealth();
}, 1_000);

// ── Telegram look ──
function applyTheme(): void {
  const html = document.documentElement;
  for (const [key, value] of Object.entries(tg?.themeParams ?? {})) html.style.setProperty(`--tg-theme-${key.replace(/_/g, "-")}`, value);
  html.dataset.scheme = tg?.colorScheme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  if (supports("6.1")) {
    tg!.setHeaderColor?.("secondary_bg_color");
    tg!.setBackgroundColor?.("secondary_bg_color");
  }
  if (supports("7.10")) tg!.setBottomBarColor?.("secondary_bg_color");
}
function applyInsets(): void {
  const html = document.documentElement;
  for (const [name, inset] of [["safe-area", tg?.safeAreaInset], ["content-safe-area", tg?.contentSafeAreaInset]] as const) {
    for (const [side, px] of Object.entries(inset ?? {})) html.style.setProperty(`--tg-${name}-inset-${side}`, `${px}px`);
  }
}

applyTheme();
applyInsets();
tg?.onEvent?.("themeChanged", applyTheme);
tg?.onEvent?.("safeAreaChanged", applyInsets);
tg?.onEvent?.("contentSafeAreaChanged", applyInsets);
// The shell: the Lead's pill goes at the bottom, "⤒ Earlier" past a screen; once a frame at most.
let scrollTick = false;
window.addEventListener("scroll", () => {
  if (scrollTick) return;
  scrollTick = true;
  requestAnimationFrame(() => {
    scrollTick = false;
    const route = top();
    if (route.view !== "session" || route.seg !== "lead") return;
    const far = window.scrollY > window.innerHeight;
    const cleared = atBottom() && newMessages.reachedBottom(route.id);
    if (cleared || far !== farFromTop) {
      farFromTop = far;
      render();
    }
  });
}, { passive: true });
/** A focused field stays in view above the compose bar and below the sticky top (html's scroll-padding) as the keyboard opens. */
const keepFocusedInView = () => {
  const el = document.activeElement;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) el.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
};
document.addEventListener("focusin", () => requestAnimationFrame(keepFocusedInView));
tg?.onEvent?.("viewportChanged", () => {
  measureShell();
  keepFocusedInView();
});
window.addEventListener("resize", () => {
  measureShell();
  keepFocusedInView();
});
// rv-58: Telegram's own activity (Bot API 8.0): a deactivated app (another Mini App tab, the chat in front) sees nothing.
tg?.onEvent?.("activated", () => {
  tgActive = true;
  void refresh();
});
tg?.onEvent?.("deactivated", () => {
  tgActive = false;
  render();
});
tg?.BackButton?.onClick(back);
document.addEventListener("visibilitychange", () => (document.visibilityState === "visible" ? void refresh() : render()));
window.addEventListener("online", () => void refresh());
render(true);
tg?.ready();
tg?.expand();
if (supports("8.0") && ["ios", "android"].includes(tg!.platform)) {
  try {
    tg!.requestFullscreen?.();
  } catch {}
}
if (!state.denied) {
  // MA-15: the cache first (no network): shown at once, replaced by the live load.
  void loadCache();
  void loadPrefs().then((prefs) => {
    state.prefs = prefs;
    if (typeof prefs?.diffWrap === "boolean") diffPrefs.wrap = prefs.diffWrap;
    if (typeof prefs?.diffSize === "number") diffPrefs.size = Math.min(18, Math.max(10, prefs.diffSize));
    state.prefsLoaded = true;
    afterLoad();
  });
  void refresh();
  void reconnect();
}
