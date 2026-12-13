import type { SessionEvent, SessionSummary, Snapshot } from "../shared/snapshot.ts";
import {
  ago, childView, feedChildren, feedRows, formatElapsed, needsYouGrew, sessionCards, sessionView, setGoalOpen, startRoutes,
  type ChildRow, type FeedRow, type ReviewChip, type Route,
} from "./model.ts";

/**
 * TG-7: the Mini App (read-only dashboard). Sessions → session (children, feed) → child. Data from the relay with the
 * Telegram initData as auth; live through Server-Sent Events read with fetch (EventSource can't send the header), else
 * polling every 3 s. Every text goes in as a text node: no innerHTML.
 */

type WebApp = {
  initData: string; initDataUnsafe?: { start_param?: string }; platform: string; colorScheme?: string; themeParams?: Record<string, string>;
  safeAreaInset?: Record<string, number>; contentSafeAreaInset?: Record<string, number>;
  ready(): void; expand(): void; isVersionAtLeast?(version: string): boolean; requestFullscreen?(): void;
  setHeaderColor?(color: string): void; setBackgroundColor?(color: string): void; setBottomBarColor?(color: string): void;
  onEvent?(event: string, handler: () => void): void;
  BackButton?: { show(): void; hide(): void; onClick(handler: () => void): void };
  HapticFeedback?: { notificationOccurred(type: string): void; selectionChanged(): void; impactOccurred(style: string): void };
};
const tg: WebApp | undefined = (window as unknown as { Telegram?: { WebApp?: WebApp } }).Telegram?.WebApp;
const POLL_MS = 3_000;
const SSE_RETRY_MS = 15_000;

// ── State ──
type Loaded<T> = { data?: T; error?: "network" | "gone"; loading?: boolean };
const state = {
  stack: startRoutes(location.search, tg?.initDataUnsafe?.start_param) as Route[],
  list: { loading: true } as Loaded<SessionSummary[]>,
  sessions: new Map<string, Loaded<Snapshot>>(),
  /** No (valid) Telegram initData: nothing loads. */
  denied: !tg?.initData,
  live: "connecting" as "connecting" | "live" | "polling" | "offline",
};
const top = () => state.stack.at(-1)!;
const routeKey = (route: Route) => JSON.stringify(route);
const scrolls = new Map<string, number>();
const haptic = (type: "warning" | "selection") => {
  try {
    if (type === "selection") tg?.HapticFeedback?.selectionChanged();
    else tg?.HapticFeedback?.notificationOccurred(type);
  } catch {}
};

// ── DOM ──
type Child = Node | string | number | false | undefined | null | Child[];
function h(tag: string, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false || value === null) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    else if (key === "class") el.className = String(value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  const add = (child: Child) => {
    if (Array.isArray(child)) child.forEach(add);
    else if (child instanceof Node) el.append(child);
    else if (child !== undefined && child !== null && child !== false) el.append(String(child));
  };
  children.forEach(add);
  return el;
}
const root = document.getElementById("app")!;
const status = document.getElementById("status")!;

// ── Data ──
async function api<T>(path: string): Promise<T | "gone"> {
  const response = await fetch(`/api/v1/app/${path}`, { headers: { "x-telegram-init-data": tg?.initData ?? "" }, cache: "no-store" });
  if (response.status === 401) {
    state.denied = true;
    throw new Error("denied");
  }
  if (response.status === 404) return "gone";
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function loadList(): Promise<void> {
  try {
    const data = await api<SessionSummary[]>("sessions");
    const before = state.list.data;
    state.list = { data: data === "gone" ? [] : data };
    if (before && state.list.data!.some((row) => row.needsYou > (before.find((old) => old.sessionId === row.sessionId)?.needsYou ?? 0))) haptic("warning");
  } catch {
    state.list = { ...state.list, loading: false, error: "network" };
  }
  render();
}

async function loadSession(id: string): Promise<void> {
  const known = state.sessions.get(id);
  if (!known) state.sessions.set(id, { loading: true });
  try {
    const data = await api<Snapshot>(`sessions/${encodeURIComponent(id)}`);
    if (data === "gone") state.sessions.set(id, { error: "gone" });
    else {
      if (needsYouGrew(known?.data?.needsYou, data.needsYou)) haptic("warning");
      state.sessions.set(id, { data });
    }
  } catch {
    state.sessions.set(id, { ...known, loading: false, error: "network" });
  }
  render();
}

/** What the current view shows, fetched again. */
function refresh(): Promise<unknown> {
  const route = top();
  return Promise.all([loadList(), ...(route.view === "sessions" ? [] : [loadSession(route.id)])]);
}

const debounced = new Map<string, ReturnType<typeof setTimeout>>();
const soon = (key: string, run: () => void, ms = 250) => {
  clearTimeout(debounced.get(key));
  debounced.set(key, setTimeout(run, ms));
};

function onEvent(event: SessionEvent): void {
  const route = top();
  if (route.view !== "sessions" && route.id === event.sessionId) soon(`s:${event.sessionId}`, () => void loadSession(event.sessionId));
  else state.sessions.delete(event.sessionId);
  soon("list", () => void loadList(), 400);
}

let pollTimer: ReturnType<typeof setInterval> | undefined;
const setLive = (live: typeof state.live) => {
  if (state.live === live) return;
  state.live = live;
  renderStatus();
};
function poll(on: boolean): void {
  clearInterval(pollTimer);
  pollTimer = on ? setInterval(() => void refresh().then(() => setLive(state.list.error ? "offline" : "polling")), POLL_MS) : undefined;
}

/** SSE over fetch; on any failure, polling until the stream is back. */
async function connect(): Promise<void> {
  if (state.denied) return;
  let streamed = false;
  try {
    const response = await fetch("/api/v1/app/events", { headers: { "x-telegram-init-data": tg?.initData ?? "", accept: "text/event-stream" }, cache: "no-store" });
    if (response.status === 401) {
      state.denied = true;
      return render();
    }
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    setLive("live");
    streamed = true;
    poll(false);
    // Whatever changed while the stream was down.
    void refresh();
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
        const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
        if (data) {
          try {
            onEvent(JSON.parse(data) as SessionEvent);
          } catch {}
        }
      }
    }
  } catch {}
  setLive(state.list.error ? "offline" : "polling");
  poll(true);
  // A stream that ran (the relay ends them every 30 min) comes back at once; a failing one is tried again later.
  setTimeout(() => void connect(), streamed ? 1_000 : SSE_RETRY_MS);
}

// ── Navigation ──
function go(route: Route): void {
  scrolls.set(routeKey(top()), window.scrollY);
  state.stack.push(route);
  haptic("selection");
  if (route.view !== "sessions" && !state.sessions.get(route.id)?.data) void loadSession(route.id);
  render(true);
  window.scrollTo(0, 0);
}
function back(): void {
  if (state.stack.length < 2) return;
  state.stack.pop();
  render(true);
  window.scrollTo(0, scrolls.get(routeKey(top())) ?? 0);
}
/** Switch within the session view (tab, feed filter) without a history step. */
function replace(route: Route): void {
  state.stack[state.stack.length - 1] = route;
  haptic("selection");
  render();
}

// ── Views ──
const pill = (text: string, cls = "") => h("span", { class: `pill ${cls}` }, text);
const elapsed = (sec: number, at: number) => h("span", { class: "elapsed", "data-sec": sec, "data-at": at, "aria-label": "elapsed" }, formatElapsed(sec + (Date.now() - at) / 1000));
const agoText = (at: number) => h("span", { "data-ago": at }, ago(at, Date.now()));

function emptyState(icon: string, title: string, hint?: string, action?: HTMLElement) {
  return h("div", { class: "empty", role: "status" }, h("div", { class: "empty-icon", "aria-hidden": "true" }, icon), h("p", { class: "empty-title" }, title), hint && h("p", { class: "hint" }, hint), action);
}
const skeleton = (n: number) => h("div", { class: "section", "aria-busy": "true", "aria-label": "Loading" }, Array.from({ length: n }, () => h("div", { class: "skeleton" })));

function header(title: string, sub?: Child) {
  return h("header", { class: "page-head" }, h("h1", { tabindex: "-1" }, title), sub && h("p", { class: "sub" }, sub));
}

function sessionsView(): HTMLElement {
  const { data, loading, error } = state.list;
  const body = data
    ? data.length
      ? h("ul", { class: "cards", role: "list" }, sessionCards(data, Date.now()).map((card) =>
        h("li", {}, h("button", { class: `card${card.needsYou ? " card-needs" : ""}`, onClick: () => go({ view: "session", id: card.id, tab: "children" }), "aria-label": `${card.title}, ${card.online ? "online" : "offline"}${card.needsYou ? `, ${card.needsYou} need you` : ""}` },
          h("div", { class: "card-top" },
            h("span", { class: `dot ${card.online ? "on" : "off"}`, "aria-hidden": "true" }),
            h("span", { class: "card-title" }, card.title),
            card.needsYou > 0 && pill(`🙋 ${card.needsYou}`, "pill-needs")),
          h("div", { class: "card-counts" }, card.counts.length ? card.counts.map((count) => h("span", { class: "count", title: count.label }, `${count.emoji} ${count.n}`)) : h("span", { class: "hint" }, "no children")),
          h("div", { class: "card-foot hint" }, card.online ? "online · " : "offline · ", agoText(data.find((row) => row.sessionId === card.id)!.updatedAt)),
          h("span", { class: "chevron", "aria-hidden": "true" }, "›"))))
      )
      : emptyState("🪺", "No lead sessions yet", "In a lead's pane: /fl telegram on. Its flock shows up here.")
    : loading ? skeleton(3) : emptyState("📡", "Can't reach the relay", "Retrying every few seconds.", h("button", { class: "button", onClick: () => void refresh() }, "Retry"));
  return h("div", { class: "view" }, header("Flock", "Lead sessions"), error && data ? h("div", { class: "banner banner-warn", role: "status" }, "📡 Can't reach the relay · showing the last data") : null, body);
}

function goalCard(sessionId: string, goal: NonNullable<ReturnType<typeof sessionView>["goal"]>) {
  const pct = goal.total ? Math.round((goal.done / goal.total) * 100) : 0;
  return h("section", { class: "section goal", "aria-label": "Goal" },
    h("div", { class: "goal-top" }, h("span", { class: "goal-icon", "aria-hidden": "true" }, goal.status === "complete" ? "🏆" : goal.status === "paused" ? "💤" : "🥅"), h("p", { class: "goal-text" }, goal.objective), pill(goal.status, `pill-goal-${goal.status}`)),
    goal.total
      // rv-40: drawn open when the user opened it, so a live refresh keeps the checks readable.
      ? h("details", { open: goal.open, onToggle: (event: Event) => setGoalOpen(sessionId, (event.currentTarget as HTMLDetailsElement).open) }, h("summary", {}, h("div", { class: "progress", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": goal.total, "aria-valuenow": goal.done, "aria-label": "Goal checks accepted" }, h("div", { class: "progress-bar", "data-pct": pct })), h("span", { class: "hint" }, `${goal.done}/${goal.total} checks`)),
        h("ul", { class: "checks" }, goal.checks.map((check) => h("li", { class: check.accepted ? "accepted" : "" }, h("span", { "aria-hidden": "true" }, check.accepted ? "✓" : "○"), h("span", { class: "sr" }, check.accepted ? "accepted: " : "open: "), check.text))))
      : h("p", { class: "hint" }, "no checks"));
}

function childRowView(id: string, row: ChildRow, at: number) {
  return h("li", {}, h("button", { class: `row tone-${row.tone}`, onClick: () => go({ view: "child", id, child: row.name }), "aria-label": `${row.name}: ${row.label}` },
    h("span", { class: "glyph", "aria-hidden": "true" }, row.emoji),
    h("span", { class: "row-main" },
      h("span", { class: "row-title" }, h("span", { class: "name" }, row.name), row.profile !== "repo" && pill(row.profile, "pill-dim")),
      h("span", { class: "row-label" }, row.label),
      (row.questions > 0 || row.review) && h("span", { class: "chips" }, row.questions > 0 && pill(`❓ ${row.questions}${row.toUser ? " → you" : ""}`, row.toUser ? "pill-needs" : "pill-question"), row.review && reviewPill(row.review))),
    h("span", { class: "row-side" }, elapsed(row.elapsedSec, at), h("span", { class: "chevron", "aria-hidden": "true" }, "›"))));
}
const reviewPill = (review: ReviewChip) => pill(`🦉 ${review.text}`, `pill-review-${review.tone}`);

function feedList(rows: FeedRow[], empty: string) {
  if (!rows.length) return emptyState("🍞", empty);
  return h("ul", { class: "section feed", role: "list" }, rows.map((row) => h("li", { class: `feed-row kind-${row.kind}` },
    h("span", { class: "feed-icon", "aria-hidden": "true" }, row.icon),
    h("span", { class: "feed-main" }, h("span", { class: "feed-meta hint" }, h("time", {}, row.at), row.child && h("span", { class: "feed-child" }, row.child)), h("span", { class: "feed-text" }, row.text)))));
}

function offline(id: string): Child {
  const summary = state.list.data?.find((row) => row.sessionId === id);
  return summary && !summary.online ? h("div", { class: "banner banner-dim", role: "status" }, "💤 Pi is offline · last update ", agoText(summary.updatedAt)) : null;
}

function sessionScreen(route: Extract<Route, { view: "session" }>): HTMLElement {
  const loaded = state.sessions.get(route.id);
  const snapshot = loaded?.data;
  if (!snapshot) {
    if (loaded?.error === "gone") return h("div", { class: "view" }, header("Session ended"), emptyState("🏁", "This session is gone", "Its lead quit, or it went quiet for a day."));
    if (loaded?.error === "network") return h("div", { class: "view" }, header("Session"), emptyState("📡", "Can't reach the relay", "Retrying every few seconds.", h("button", { class: "button", onClick: () => void refresh() }, "Retry")));
    return h("div", { class: "view" }, header("Session"), skeleton(4));
  }
  const online = state.list.data?.find((row) => row.sessionId === route.id)?.online ?? true;
  const view = sessionView(snapshot, online, Date.now());
  const tab = (name: "children" | "feed", label: string, badge?: number) => h("button", {
    role: "tab", id: `tab-${name}`, "aria-selected": String(route.tab === name), "aria-controls": "panel", class: "tab",
    onClick: () => route.tab !== name && replace({ ...route, tab: name }),
  }, label, badge ? h("span", { class: "tab-badge" }, String(badge)) : null);
  const names = feedChildren(snapshot.feed);
  const filter = route.feedChild && names.includes(route.feedChild) ? route.feedChild : undefined;
  return h("div", { class: "view" },
    header(view.title, [view.cwd, " · ", online ? "online" : "offline", " · updated ", agoText(snapshot.updatedAt)]),
    offline(route.id),
    loaded?.error === "network" ? h("div", { class: "banner banner-warn", role: "status" }, "📡 Can't reach the relay · showing the last data") : null,
    view.needsYou.length ? h("section", { class: "section needs", "aria-label": "Needs you" }, h("h2", {}, "🙋 Needs you"), h("ul", {}, view.needsYou.map((item) => h("li", {}, h("span", { "aria-hidden": "true" }, item.icon), " ", item.child && h("b", {}, `${item.child}: `), item.text)))) : null,
    view.goal ? goalCard(route.id, view.goal) : null,
    h("div", { class: "switches", "aria-label": "Switches" }, view.switches.map((item) => h("span", { class: `switch ${item.on ? "on" : "off"}${item.value === "error" ? " error" : ""}` }, h("span", { class: "switch-dot", "aria-hidden": "true" }, item.on ? "●" : "○"), item.value && item.name === "review" ? `review ${item.value}` : item.name, h("span", { class: "sr" }, item.on ? " on" : " off")))),
    h("div", { class: "tabs", role: "tablist", "aria-label": "Session" }, tab("children", `Children ${view.children.length}`), tab("feed", "Feed", view.unread)),
    h("div", { id: "panel", role: "tabpanel", "aria-labelledby": `tab-${route.tab}` },
      route.tab === "children"
        ? view.children.length ? h("ul", { class: "section rows", role: "list" }, view.children.map((row) => childRowView(route.id, row, snapshot.updatedAt))) : emptyState("💤", "No children", "The pond is quiet.")
        : [
          names.length > 1 ? h("div", { class: "filters", role: "group", "aria-label": "Filter by child" },
            [undefined, ...names].map((name) => h("button", { class: "filter", "aria-pressed": String(filter === name), onClick: () => replace({ ...route, feedChild: name }) }, name ?? "All"))) : null,
          feedList(feedRows(snapshot.feed, Date.now(), filter), "No events yet"),
        ]));
}

function childScreen(route: Extract<Route, { view: "child" }>): HTMLElement {
  const snapshot = state.sessions.get(route.id)?.data;
  const child = snapshot && childView(snapshot, route.child, Date.now());
  if (!snapshot || !child) return h("div", { class: "view" }, header(route.child), snapshot ? emptyState("🫡", "Closed", "This child is no longer running.") : skeleton(3));
  return h("div", { class: "view" },
    h("header", { class: `hero tone-${child.tone}` },
      h("div", { class: "hero-glyph", "aria-hidden": "true" }, child.emoji),
      h("h1", { tabindex: "-1" }, child.name),
      h("p", { class: "hero-label" }, child.label),
      h("p", { class: "hint" }, pill(child.profile, "pill-dim"), " · running ", elapsed(child.elapsedSec, snapshot.updatedAt))),
    offline(route.id),
    (child.order || child.ref) && h("dl", { class: "section facts" },
      child.order && [h("dt", {}, "Order"), h("dd", {}, child.order)],
      child.ref && [h("dt", {}, "Branch"), h("dd", { class: "mono" }, child.ref)]),
    child.questionList.length > 0 && h("section", { class: "section" }, h("h2", {}, "Questions"), h("ul", { class: "list" }, child.questionList.map((question) =>
      h("li", {}, h("span", { class: "hint mono" }, question.id), " ", question.toUser && pill("→ you", "pill-needs"), h("p", {}, question.text))))),
    child.reviews.length > 0 && h("section", { class: "section" }, h("h2", {}, "Reviews"), h("ul", { class: "list" }, child.reviews.map((review) =>
      h("li", { class: "review" }, h("span", { class: "mono hint" }, review.id), " ", reviewPill(review), review.model && h("span", { class: "hint model" }, review.model))))),
    h("section", { class: "section-head" }, h("h2", {}, "Recent events")),
    feedList(child.feed, "Nothing from this child yet"));
}

function deniedView(): HTMLElement {
  return h("div", { class: "view" }, header("Flock"), emptyState("🔒", "Open this from Telegram", "Use the Flock button in your chat with the bot. If it was open for a day, close and reopen it."));
}

function renderStatus(): void {
  const text = { connecting: "connecting…", live: "live", polling: "polling", offline: "offline" }[state.live];
  status.className = `live live-${state.live}`;
  status.textContent = text;
}

let lastKey = "";
function render(moved = false): void {
  const route = top();
  const view = state.denied ? deniedView() : route.view === "sessions" ? sessionsView() : route.view === "session" ? sessionScreen(route) : childScreen(route);
  // A re-render keeps the focused control (by its text) where it was.
  const focused = document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement.textContent : undefined;
  root.replaceChildren(view);
  for (const bar of root.querySelectorAll<HTMLElement>(".progress-bar")) bar.style.width = `${bar.dataset.pct}%`;
  if (moved) root.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  else if (focused) [...root.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent === focused)?.focus({ preventScroll: true });
  if (state.stack.length > 1) tg?.BackButton?.show();
  else tg?.BackButton?.hide();
  if (lastKey !== routeKey(route)) document.title = route.view === "sessions" ? "Flock" : route.view === "child" ? `${route.child} · Flock` : "Session · Flock";
  lastKey = routeKey(route);
  renderStatus();
}

// The clock: elapsed times and "ago" tick here, without a re-render.
setInterval(() => {
  const now = Date.now();
  for (const el of root.querySelectorAll<HTMLElement>(".elapsed")) el.textContent = formatElapsed(Number(el.dataset.sec) + (now - Number(el.dataset.at)) / 1000);
  for (const el of root.querySelectorAll<HTMLElement>("[data-ago]")) el.textContent = ago(Number(el.dataset.ago), now);
}, 1_000);

// ── Telegram ──
function applyTheme(): void {
  const html = document.documentElement;
  for (const [key, value] of Object.entries(tg?.themeParams ?? {})) html.style.setProperty(`--tg-theme-${key.replace(/_/g, "-")}`, value);
  html.dataset.scheme = tg?.colorScheme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  if (tg?.isVersionAtLeast?.("6.1")) {
    tg.setHeaderColor?.("secondary_bg_color");
    tg.setBackgroundColor?.("secondary_bg_color");
  }
  if (tg?.isVersionAtLeast?.("7.10")) tg.setBottomBarColor?.("secondary_bg_color");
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
tg?.onEvent?.("activated", () => void refresh());
tg?.BackButton?.onClick(back);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void refresh());
render(true);
tg?.ready();
tg?.expand();
if (tg?.isVersionAtLeast?.("8.0") && ["ios", "android"].includes(tg.platform)) {
  try {
    tg.requestFullscreen?.();
  } catch {}
}
if (!state.denied) {
  void refresh();
  void connect();
}
