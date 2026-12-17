/**
 * TG-7: the Mini App. M1 read-only dashboard; M2 acts: answers, approvals, review decisions, messages to the lead and
 * orders to children, through the relay (docs/miniapp.md). Tabs Needs you · Sessions · Feed; a session's segments
 * Children · Goal · Feed; a child's screen (Overview · Timeline). M3: a report's diff and the report itself, fetched
 * from Pi on demand as artifacts; Telegram's BottomButton and SecondaryButton carry each view's context action. Data from the relay with the Telegram initData as auth; live over SSE read
 * with fetch, else polling. Rendering builds the view as DOM and morphs it into the page (no innerHTML, no framework),
 * with every control's behaviour in one delegated `data-act` handler.
 */

import { oneAtATime } from "./actions.ts";
import { actions, headers, leadNews, loadList, loadSession, seenDwell, soon } from "./data.ts";
import { activeCount } from "./filters.ts";
import { retryCheck } from "./guard.ts";
import { ago, type BottomButtons, focusOutcome, formatElapsed, keepaliveOnly, needsBadge, needsGrew, openedHint, openingRoutes, type Route, sessionsToLoad, shortSpan, syncQuietInputs, type Tab, TABS } from "./model.ts";
import { focusReady, hydrate, needsLive } from "./open-flow.ts";
import { loadPrefs, savePrefs } from "./prefs.ts";
import { artifactHandlers, peekScreen } from "./screens/artifacts.ts";
import { bottomFor, diffHandlers, diffScreen, openComment, reportScreen, runBottom } from "./screens/diff.ts";
import { feedHandlers, feedTab, feedTabFilter, initFilters } from "./screens/feed.ts";
import { initLaunch, launchHandlers, launchScreen, syncLaunchForm } from "./screens/launch.ts";
import { findCard, needsHandlers, needsTab } from "./screens/needs.ts";
import { remoteHandlers, remoteScreen } from "./screens/remote.ts";
import { closeSearch, initSearch, search, searchHandlers } from "./screens/search.ts";
import { childScreen, sessionHandlers, sessionScreen } from "./screens/session.ts";
import { sessionsHandlers, sessionsTab } from "./screens/sessions.ts";
import { closeFix, fixRoot, initBudget, initFix, initQuiet, quietDrafts, settingsHandlers, settingsScreen } from "./screens/settings.ts";
import { worktreesHandlers, worktreesScreen } from "./screens/worktrees.ts";
import { anchorShift } from "./scroll.ts";
import { seenTarget } from "./seen.ts";
import { atBottom, blockedFor, cacheLater, cardFocus, cards, chipStore, deepLink, deviceCache, diffPrefs, farFromTop, health, heard, leadToBottom, loadingSessions, newMessages, openedAt, openedSessions, openMetrics, reducedMotion, initChips, initDrafts, registerShell, saveSessionPlace, scrollToPlace, setCardFocus, setFarFromTop, setFlashKey, setLeadToBottom, setTgActive, state, summaryOf, telegramActive, top } from "./state.ts";
import { confirmAsk, haptic, supports, tg, useBottomButtons } from "./tg.ts";
import { emptyState, h, icon, ICONS, morphChildren, root, sheetRoot } from "./ui/dom.ts";
import { chipFor, header, healthNow } from "./ui/parts.ts";
import { closeSheet, guard, holdCancel, initGuard, initSheet, sendSheet, sheet, sheetHandlers, syncSheet } from "./ui/sheets.ts";
import { showToast } from "./ui/toast.ts";
import { type ActionEvent, type SessionEvent } from "../shared/snapshot.ts";

/**
 * MA-R1: the shell: boot, routing, the tabs, the stream and the refreshes; the screens are screens/*, the shared state
 * state.ts. Everything that ran at import time runs here, in the same order.
 */
registerShell({ render, afterLoad, landFocus, go, back, replace });
const POLL_MS = 3_000;
const PENDING_POLL_MS = 2_000;
const SSE_RETRY_MS = 15_000;
const status = document.getElementById("status")!;

let everStreamed = false;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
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
  setCardFocus(undefined);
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
  setFlashKey(outcome.card);
  render();
  setTimeout(() => {
    setFlashKey(undefined);
    render();
  }, 2_400);
  haptic("selection");
}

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
 * rv-43: without the stream, outstanding actions are asked after every 2 s; with it, those older than 10 s (an event
 * lost in a quiet drop). A reconnect asks about all of them at once (connect()).
 */
setInterval(() => void actions.reconcile(state.live === "live" ? 10_000 : 0), PENDING_POLL_MS);
initChips();
chipStore.load();
initGuard();
initFix();
initFilters();
initSearch();
initLaunch();
initBudget();
initQuiet();

let pollTimer: ReturnType<typeof setInterval> | undefined;
const setLive = (live: typeof state.live) => {
  if (state.live === live) return;
  state.live = live;
  if (live === "live") health.streamDownSince = undefined;
  else health.streamDownSince ??= Date.now();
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
    if (everStreamed) health.reconnects++;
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
    setLeadToBottom(false);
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

// The bottom buttons are the sheet's while it is open (Send, Cancel), else the view's context actions.
tg?.MainButton?.onClick(() => (sheet ? sendSheet() : void runBottom(bottom.main?.act, bottom.gateKey)));
tg?.SecondaryButton?.onClick(() => (sheet ? closeSheet() : void runBottom(bottom.secondary?.act, bottom.gateKey)));
initSheet();
initDrafts();

// ── Controls: one delegated handler ──
const handlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  tab: (el) => replace({ view: "tabs", tab: el.dataset.tab as Tab }),
  refresh: () => {
    haptic("light");
    return refresh();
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
  link: (el) => {
    const href = el.dataset.href ?? "";
    if (!/^https?:\/\//i.test(href)) return;
    if (tg?.openLink && supports("6.4")) tg.openLink(href);
    else window.open(href, "_blank", "noopener,noreferrer");
  },
  "open-settings": () => go({ view: "settings" }),
  "open-remote": () => go({ view: "remote" }),
  // MA-7: the stale banner's Retry: fetch again, or try the live stream now.
  "health-retry": (el) => {
    haptic("light");
    if (el.dataset.retry === "reconnect") return reconnect();
    return refresh();
  },
  ...sessionHandlers,
  ...sessionsHandlers,
  ...needsHandlers,
  ...feedHandlers,
  ...artifactHandlers,
  ...diffHandlers,
  ...sheetHandlers,
  ...settingsHandlers,
  ...launchHandlers,
  ...worktreesHandlers,
  ...remoteHandlers,
  ...searchHandlers,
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
      setFarFromTop(far);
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
  setTgActive(true);
  void refresh();
});
tg?.onEvent?.("deactivated", () => {
  setTgActive(false);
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
