import type { ActionEvent, ActionRequest, SessionEvent, SessionSummary, Snapshot } from "../shared/snapshot.ts";
import {
  actBlocked, advance, ago, childView, composeView, feedChildren, feedRows, formatElapsed, hapticFor, mergedFeed, needsBadge, needsCards, needsGrew, openingRoutes,
  pendingView, sessionCards, sessionView, startRoutes, TABS,
  type ChildRow, type ComposeTarget, type FeedRow, type NeedsCard, type Pending, type Remembered, type ReviewChip, type Route, type Segment, type Tab,
} from "./model.ts";

/**
 * TG-7: the Mini App. M1 read-only dashboard; M2 acts: answers, approvals, review decisions, messages to the lead and
 * orders to children, through the relay (docs/miniapp.md). Tabs Needs you · Sessions · Feed; a session's segments
 * Children · Goal · Feed; a child's screen. Data from the relay with the Telegram initData as auth; live over SSE read
 * with fetch, else polling. Rendering builds the view as DOM and morphs it into the page (no innerHTML, no framework),
 * with every control's behaviour in one delegated `data-act` handler.
 */

// ── Telegram ──
type BottomButton = {
  setParams(params: Record<string, unknown>): void; show(): void; hide(): void; onClick(fn: () => void): void; offClick(fn: () => void): void;
  showProgress?(leaveActive?: boolean): void; hideProgress?(): void;
};
type WebApp = {
  initData: string; initDataUnsafe?: { start_param?: string }; platform: string; colorScheme?: string; themeParams?: Record<string, string>;
  safeAreaInset?: Record<string, number>; contentSafeAreaInset?: Record<string, number>;
  ready(): void; expand(): void; isVersionAtLeast?(version: string): boolean; requestFullscreen?(): void;
  setHeaderColor?(color: string): void; setBackgroundColor?(color: string): void; setBottomBarColor?(color: string): void;
  onEvent?(event: string, handler: () => void): void;
  showConfirm?(message: string, callback: (ok: boolean) => void): void;
  BackButton?: { show(): void; hide(): void; onClick(fn: () => void): void };
  MainButton?: BottomButton; SecondaryButton?: BottomButton;
  HapticFeedback?: { notificationOccurred(type: string): void; selectionChanged(): void; impactOccurred(style: string): void };
  CloudStorage?: { getItem(key: string, cb: (error: unknown, value?: string) => void): void; setItem(key: string, value: string, cb?: (error: unknown) => void): void };
};
const tg: WebApp | undefined = (window as unknown as { Telegram?: { WebApp?: WebApp } }).Telegram?.WebApp;
const supports = (version: string) => !!tg?.isVersionAtLeast?.(version);
const POLL_MS = 3_000;
const PENDING_POLL_MS = 2_000;
const SSE_RETRY_MS = 15_000;
/** A settled action's card stays this long with its outcome, then makes room. */
const SETTLED_SHOW_MS = 6_000;
const PREFS_KEY = "flock_ui";

const haptic = (kind: "success" | "error" | "warning" | "selection" | "light") => {
  try {
    if (kind === "selection") tg?.HapticFeedback?.selectionChanged();
    else if (kind === "light") tg?.HapticFeedback?.impactOccurred("light");
    else tg?.HapticFeedback?.notificationOccurred(kind);
  } catch {}
};
const confirmAsk = (message: string) => new Promise<boolean>((resolve) => {
  if (tg?.showConfirm && supports("6.2")) tg.showConfirm(message, (ok) => resolve(!!ok));
  else resolve(window.confirm(message));
});
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16)));

// ── State ──
type Loaded<T> = { data?: T; error?: "network" | "gone"; loading?: boolean };
const deepLink = startRoutes(location.search, tg?.initDataUnsafe?.start_param);
const state = {
  stack: deepLink as Route[],
  /** The opening route was decided (deep link, or once data and prefs are in). */
  placed: deepLink.length > 1,
  list: { loading: true } as Loaded<SessionSummary[]>,
  sessions: new Map<string, Loaded<Snapshot>>(),
  denied: !tg?.initData,
  network: true,
  refreshing: false,
  live: "connecting" as "connecting" | "live" | "polling" | "offline",
  /** Actions in flight or just settled, by the card or compose bar they belong to; `card` keeps a settled card on screen. */
  pending: new Map<string, Pending & { card?: NeedsCard; sessionId: string }>(),
  seenNeeds: undefined as Set<string> | undefined,
  prefs: undefined as Remembered | undefined,
  prefsLoaded: false,
};
const top = () => state.stack.at(-1)!;
const summaryOf = (id: string) => state.list.data?.find((row) => row.sessionId === id);
const loadedSessions = () => (state.list.data ?? []).map((summary) => ({ summary, snapshot: state.sessions.get(summary.sessionId)?.data }));
const cards = () => needsCards(loadedSessions(), Date.now(), state.network);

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
  feed: "M5 4h14v16H5z|M8 8h8|M8 12h8|M8 16h5",
  refresh: "M20 11a8 8 0 1 0-2.3 5.6|M20 5v6h-6",
  send: "M4 12l16-8-6 16-2.5-6.5z",
  stop: "M7 7h10v10H7z",
  chevron: "M9 6l6 6-6 6",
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
async function api<T>(path: string): Promise<T | "gone"> {
  let response: Response;
  try {
    response = await fetch(`/api/v1/app/${path}`, { headers: headers(), cache: "no-store" });
  } catch (error) {
    state.network = false;
    throw error;
  }
  state.network = true;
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
    state.list = { data: data === "gone" ? [] : data };
  } catch {
    state.list = { ...state.list, loading: false, error: "network" };
  }
}

async function loadSession(id: string): Promise<void> {
  const known = state.sessions.get(id);
  if (!known) state.sessions.set(id, { loading: true });
  try {
    const data = await api<Snapshot>(`sessions/${encodeURIComponent(id)}`);
    state.sessions.set(id, data === "gone" ? { error: "gone" } : { data });
  } catch {
    state.sessions.set(id, { ...known, loading: false, error: "network" });
  }
}

/** The list, then every session that can need you or is on screen. */
async function refresh(): Promise<void> {
  state.refreshing = true;
  render();
  await loadList();
  const route = top();
  const wanted = new Set((state.list.data ?? []).filter((row) => row.online || row.needsYou > 0).map((row) => row.sessionId));
  if (route.view !== "tabs") wanted.add(route.id);
  await Promise.all([...wanted].map(loadSession));
  state.refreshing = false;
  afterLoad();
}

/** After data came in: the opening route once, haptics for new needs-you items, and a render. */
function afterLoad(): void {
  const all = cards();
  if (!state.placed && state.prefsLoaded && state.list.data) {
    state.placed = true;
    state.stack = openingRoutes(deepLink, needsBadge(all), state.prefs, state.list.data.map((row) => row.sessionId));
    const route = top();
    if (route.view === "session" && !state.sessions.get(route.id)?.data) void loadSession(route.id).then(() => render());
  }
  const { grew, keys } = needsGrew(state.seenNeeds, all);
  if (grew) haptic("warning");
  state.seenNeeds = keys;
  render();
}

const debounced = new Map<string, ReturnType<typeof setTimeout>>();
const soon = (key: string, run: () => void, ms = 250) => {
  clearTimeout(debounced.get(key));
  debounced.set(key, setTimeout(run, ms));
};

function onSessionEvent(event: SessionEvent): void {
  if (event.removed) state.sessions.delete(event.sessionId);
  else soon(`s:${event.sessionId}`, () => void loadSession(event.sessionId).then(afterLoad));
  soon("list", () => void loadList().then(afterLoad), 400);
}

function onActionEvent(event: ActionEvent): void {
  for (const [key, pending] of state.pending) {
    if (pending.id !== event.id) continue;
    settle(key, event.status, event.message);
  }
}

/** A pending action's new state: haptics, a render, and once settled, the session fetched and the card let go later. */
function settle(key: string, status: Pending["status"], message?: string): void {
  const pending = state.pending.get(key);
  if (!pending) return;
  const next = advance(pending, status, message);
  if (next === pending) return;
  const feel = hapticFor(pending.status, next.status);
  if (feel) haptic(feel);
  state.pending.set(key, { ...next, ...(pending.card ? { card: pending.card } : {}), sessionId: pending.sessionId });
  if (pendingView(next).settled) {
    soon(`s:${pending.sessionId}`, () => void loadSession(pending.sessionId).then(afterLoad), 150);
    setTimeout(() => {
      const now = state.pending.get(key);
      if (now?.id === next.id && pendingView(now).settled && !pendingView(now).retry) {
        state.pending.delete(key);
        render();
      }
    }, SETTLED_SHOW_MS);
  }
  render();
}

/** POSTs an action for `key` (a card or a compose bar); a failed one is retried with the same id. */
/** An action's body without its id (the id is added here). */
type ActionBody = ActionRequest extends infer A ? (A extends unknown ? Omit<A, "id"> : never) : never;
async function act(key: string, sessionId: string, body: ActionBody, said: string, card?: NeedsCard): Promise<void> {
  const before = state.pending.get(key);
  const id = before?.status === "failed" ? before.id : uuid();
  state.pending.set(key, { id, key, said, status: "sending", at: Date.now(), sessionId, ...(card ? { card } : {}) });
  render();
  let response: Response;
  try {
    response = await fetch(`/api/v1/app/sessions/${encodeURIComponent(sessionId)}/actions`, {
      method: "POST", headers: { ...headers(), "content-type": "application/json" }, body: JSON.stringify({ id, ...body }), cache: "no-store",
    });
  } catch {
    state.network = false;
    return settle(key, "failed", "No connection: not sent. Retry?");
  }
  state.network = true;
  if (response.status === 202) {
    const reply = (await response.json().catch(() => ({}))) as { status?: Pending["status"] };
    return settle(key, reply.status ?? "queued");
  }
  const error = ((await response.json().catch(() => ({}))) as { error?: string }).error;
  const why: Record<number, string> = {
    401: "Your Telegram sign-in is over an hour old: close and reopen the app to act.",
    409: "Pi is offline: not sent.",
    429: "Too many actions in a minute: wait a moment.",
  };
  settle(key, "failed", why[response.status] ?? (error ? `Not sent: ${error}` : `Not sent (HTTP ${response.status})`));
}

/** Without the stream, pending actions are asked after every 2 s. */
setInterval(() => {
  if (state.live === "live") return;
  for (const pending of state.pending.values()) {
    if (pending.status !== "queued" && pending.status !== "picked") continue;
    void api<ActionEvent>(`sessions/${encodeURIComponent(pending.sessionId)}/actions/${pending.id}`).then((event) => {
      if (event !== "gone") onActionEvent(event);
    }, () => {});
  }
}, PENDING_POLL_MS);

let pollTimer: ReturnType<typeof setInterval> | undefined;
const setLive = (live: typeof state.live) => {
  if (state.live === live) return;
  state.live = live;
  renderStatus();
};
function poll(on: boolean): void {
  clearInterval(pollTimer);
  pollTimer = on ? setInterval(() => void refresh().then(() => setLive(state.network ? "polling" : "offline")), POLL_MS) : undefined;
}

/** SSE over fetch (EventSource can't send the header); on any failure, polling until the stream is back. */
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
    state.network = true;
    poll(false);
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
        const lines = block.split("\n");
        const name = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() ?? "message";
        const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
        if (!data) continue;
        try {
          if (name === "action") onActionEvent(JSON.parse(data) as ActionEvent);
          else onSessionEvent(JSON.parse(data) as SessionEvent);
        } catch {}
      }
    }
  } catch {}
  setLive(state.network ? "polling" : "offline");
  poll(true);
  // A stream that ran (the relay ends them every 30 min) comes back at once; a failing one is tried again later.
  setTimeout(() => void connect(), streamed ? 1_000 : SSE_RETRY_MS);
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
  const value = JSON.stringify({ ...(tab ? { tab } : {}), ...(session ? { session } : {}) });
  try {
    if (tg?.CloudStorage && supports("6.9")) tg.CloudStorage.setItem(PREFS_KEY, value);
    else localStorage.setItem(PREFS_KEY, value);
  } catch {}
}

// ── Navigation ──
const scrolls = new Map<string, number>();
const routeKey = (route: Route) => JSON.stringify(route);
function go(route: Route): void {
  scrolls.set(routeKey(top()), window.scrollY);
  state.stack.push(route);
  state.placed = true;
  haptic("selection");
  if (route.view !== "tabs" && !state.sessions.get(route.id)?.data) void loadSession(route.id).then(afterLoad);
  savePrefs();
  render(true);
  window.scrollTo(0, 0);
}
function back(): void {
  if (sheet) return closeSheet();
  if (state.stack.length < 2) return;
  state.stack.pop();
  savePrefs();
  render(true);
  window.scrollTo(0, scrolls.get(routeKey(top())) ?? 0);
}
/** A tab, segment or filter: the same screen, no history step. */
function replace(route: Route): void {
  state.stack[state.stack.length - 1] = route;
  state.placed = true;
  haptic("selection");
  savePrefs();
  render();
  if (route.view === "tabs" || route.view === "session") window.scrollTo(0, 0);
}

// ── Compose sheet ──
type Sheet = { target: ComposeTarget; sessionId: string; key: string; text: string; opener?: HTMLElement; card?: NeedsCard; context?: string };
let sheet: Sheet | undefined;
const sessionBusy = (id: string) => !!state.sessions.get(id)?.data?.lead?.busy;
const sheetView = (open: Sheet) => composeView(open.target, open.text, { busy: sessionBusy(open.sessionId), online: !!summaryOf(open.sessionId)?.online, network: state.network });
const useBottomButtons = () => !!tg?.MainButton && supports("6.1");

function openSheet(open: Sheet): void {
  sheet = open;
  sheetRoot.replaceChildren(buildSheet(open));
  sheetRoot.hidden = false;
  document.body.classList.add("sheet-open");
  const area = sheetRoot.querySelector("textarea")!;
  area.value = open.text;
  area.focus();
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
      h("label", { class: "sr", for: "compose" }, view.title),
      h("textarea", { id: "compose", rows: "4", maxlength: "4200", placeholder: view.placeholder, "aria-describedby": "compose-help" }),
      h("p", { id: "compose-help", class: "sheet-help" }, h("span", { class: "sheet-reason" }), h("span", { class: "sheet-count" })),
      useBottomButtons() ? null : h("div", { class: "sheet-actions" },
        h("button", { class: "btn btn-quiet", "data-act": "sheet-cancel" }, "Cancel"),
        h("button", { class: "btn btn-primary", "data-act": "sheet-send" }, view.label))));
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
  if (useBottomButtons()) {
    tg!.MainButton!.setParams({ text: view.label, is_active: view.canSend, is_visible: true });
    if (tg!.SecondaryButton && supports("7.10")) tg!.SecondaryButton.setParams({ text: "Cancel", is_visible: true, position: "left" });
  }
}
function sendSheet(): void {
  if (!sheet || !sheetView(sheet).canSend) return;
  const { target, sessionId, key, card } = sheet;
  const text = sheet.text.trim();
  closeSheet();
  if (target.kind === "steer") void act(key, sessionId, { kind: "steer", text }, `“${short(text)}”`);
  else if (target.kind === "order") void act(key, sessionId, { kind: "order", child: target.child, text }, `order to ${target.child}`);
  else void act(key, sessionId, { kind: "answer", ref: target.ref, text }, `“${short(text)}”`, card);
}
const short = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
tg?.MainButton?.onClick(() => sendSheet());
tg?.SecondaryButton?.onClick(() => closeSheet());
sheetRoot.addEventListener("input", (event) => {
  if (!sheet || !(event.target instanceof HTMLTextAreaElement)) return;
  sheet.text = event.target.value;
  syncSheet();
});
sheetRoot.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeSheet();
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

function header(title: string, sub?: Child, opts: { refresh?: boolean } = {}) {
  return h("header", { class: "head", "data-key": "head" },
    h("div", { class: "head-row" },
      h("h1", { tabindex: "-1" }, title),
      opts.refresh && h("button", { class: `icon-btn${state.refreshing ? " spinning" : ""}`, "data-act": "refresh", "aria-label": "Refresh" }, icon(ICONS.refresh))),
    sub && h("p", { class: "sub" }, sub));
}

/** Banners every screen may need: no connection. */
const networkBanner = () => (!state.network ? banner("warn", "📡 No connection to the relay · showing the last data · retrying", "net") : null);

function pendingLine(key: string): HTMLElement | null {
  const pending = state.pending.get(key);
  if (!pending) return null;
  const view = pendingView(pending);
  return h("div", { class: `outcome outcome-${view.tone}`, role: "status", "aria-live": "polite", "data-key": "outcome" },
    view.tone === "busy" && h("span", { class: "dots", "aria-hidden": "true" }),
    h("span", {}, view.text),
    view.retry && h("button", { class: "link", "data-act": "retry", "data-key-ref": key }, "Retry"));
}

/** `inSession`: on its own session's screen, where the session's name would only repeat the title. */
function needsCardView(card: NeedsCard, settledOnly = false, inSession = false): HTMLElement {
  const pending = state.pending.get(card.key);
  const busy = !!pending && !pendingView(pending).settled;
  const done = !!pending && pendingView(pending).settled && !pendingView(pending).retry;
  const blocked = card.disabled;
  const disabled = busy || !!blocked || settledOnly;
  const actions = (() => {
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
  return h("article", { class: `card needs-card${done ? " resolved" : ""}${!card.online ? " offline" : ""}`, "data-key": card.key, "aria-label": `${card.label}${card.child ? ` from ${card.child}` : ""}` },
    h("div", { class: "card-meta" },
      h("span", { class: "kind" }, h("span", { "aria-hidden": "true" }, card.icon), ` ${card.label}`),
      card.child && pill(card.child, "pill-child"),
      card.waited && h("span", { class: "waited" }, h("span", { class: "sr" }, "waiting "), card.waited)),
    h("p", { class: "needs-text" }, card.text),
    inSession ? null : h("p", { class: "card-session" }, card.session),
    pendingLine(card.key),
    blocked && !done ? h("p", { class: "blocked" }, blocked) : null,
    actions);
}

/** The cards plus, for a few seconds, the ones just settled from here (their outcome stays readable). */
function needsList(filter?: string): HTMLElement[] {
  const live = cards().filter((card) => !filter || card.sessionId === filter);
  const shown = new Set(live.map((card) => card.key));
  const gone = [...state.pending.values()].filter((pending) => pending.card && !shown.has(pending.key) && (!filter || pending.sessionId === filter));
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
            card.needsYou > 0 && pill(`🙋 ${card.needsYou}`, "pill-needs")),
          h("div", { class: "counts" }, card.counts.length ? card.counts.map((count) => h("span", { class: "count" }, `${count.emoji} ${count.n} ${count.label}`)) : h("span", { class: "hint" }, "no children")),
          h("div", { class: "card-foot" }, card.online ? "online · " : "offline · ", agoText(data.find((row) => row.sessionId === card.id)!.updatedAt)),
          h("span", { class: "chevron" }, icon(ICONS.chevron))))))
      : emptyState("🪺", "No lead sessions yet", "In a lead's pane: /fl telegram on. Its flock shows up here.")
    : loading ? skeleton(3) : emptyState("📡", "Can't reach the relay", "Retrying every few seconds.", h("button", { class: "btn btn-primary", "data-act": "refresh" }, "Retry"));
  return [header("Sessions", `${data?.filter((row) => row.online).length ?? 0} online`, { refresh: true }), networkBanner()!, body].filter(Boolean) as HTMLElement[];
}

function feedList(rows: Array<FeedRow & { session?: string }>, empty: string, key: string) {
  if (!rows.length) return emptyState("🍞", empty);
  return h("ul", { class: "card feed", role: "list", "data-key": key }, rows.map((row) => h("li", { class: `feed-row kind-${row.kind}` },
    h("span", { class: "feed-icon", "aria-hidden": "true" }, row.icon),
    h("span", { class: "feed-main" },
      h("span", { class: "feed-meta" }, h("time", {}, row.at), row.child && h("span", { class: "feed-child" }, row.child), row.session && h("span", { class: "feed-session" }, row.session)),
      h("span", { class: "feed-text" }, row.text)))));
}

function feedTab(route: Extract<Route, { view: "tabs" }>): HTMLElement[] {
  const sessions = loadedSessions().filter(({ snapshot }) => snapshot);
  const filter = route.feedSession && sessions.some(({ summary }) => summary.sessionId === route.feedSession) ? route.feedSession : undefined;
  return [header("Feed", "Every session's events, newest first", { refresh: true }), networkBanner()!,
    sessions.length > 1 ? h("div", { class: "filters", role: "group", "aria-label": "Filter by session", "data-key": "filters" },
      [undefined, ...sessions.map(({ summary }) => summary.sessionId)].map((id) => h("button", { class: "filter", "aria-pressed": String(filter === id), "data-act": "feed-session", "data-id": id ?? "" }, id ? summaryOf(id)!.title : "All"))) : null,
    !state.list.data && state.list.loading ? skeleton(4) : feedList(mergedFeed(loadedSessions(), Date.now(), filter), "No events yet", "feed")].filter(Boolean) as HTMLElement[];
}

function tabBar(active: Tab): HTMLElement {
  const badge = needsBadge(cards());
  const labels: Record<Tab, string> = { needs: "Needs you", sessions: "Sessions", feed: "Feed" };
  return h("nav", { class: "tabbar", "aria-label": "Sections", "data-key": "tabbar" }, TABS.map((tab) => h("button", {
    class: "tab", "data-act": "tab", "data-tab": tab, "aria-current": tab === active ? "page" : undefined, "data-key": tab,
    "aria-label": tab === "needs" && badge ? `${labels[tab]}, ${badge} waiting` : labels[tab],
  }, h("span", { class: "tab-icon" }, icon(ICONS[tab]), tab === "needs" && badge ? h("span", { class: "badge" }, String(badge)) : null), h("span", { class: "tab-label" }, labels[tab]))));
}

function childRowView(id: string, row: ChildRow, at: number) {
  return h("li", { "data-key": row.name }, h("button", { class: `row tone-${row.tone}`, "data-act": "open-child", "data-id": id, "data-child": row.name, "aria-label": `${row.name}: ${row.label}` },
    h("span", { class: "glyph", "aria-hidden": "true" }, row.emoji),
    h("span", { class: "row-main" },
      h("span", { class: "row-title" }, h("span", { class: "name" }, row.name), row.profile !== "repo" && pill(row.profile, "pill-dim")),
      h("span", { class: "row-label" }, row.label),
      (row.questions > 0 || row.review) && h("span", { class: "chips" }, row.questions > 0 && pill(`❓ ${row.questions}${row.toUser ? " → you" : ""}`, row.toUser ? "pill-needs" : "pill-question"), row.review && reviewPill(row.review))),
    h("span", { class: "row-side" }, elapsed(row.elapsedSec, at), h("span", { class: "chevron" }, icon(ICONS.chevron)))));
}
const reviewPill = (review: ReviewChip) => pill(`🦉 ${review.text}`, `pill-review-${review.tone}`);

function offlineBanner(id: string): HTMLElement | null {
  const summary = summaryOf(id);
  return summary && !summary.online ? banner("dim", ["💤 Pi is offline since ", agoText(summary.updatedAt), " · actions are off until it's back"], "offline") : null;
}

/** The bottom bar of a session or a child: compose (steer / order) and stop; disabled and explained while offline. */
function composeBar(id: string, target: ComposeTarget, opts: { stop?: boolean } = {}): HTMLElement {
  const key = target.kind === "order" ? `${id}:order:${target.child}` : `${id}:steer`;
  const blocked = actBlocked(!!summaryOf(id)?.online, state.network);
  const view = composeView(target, "", { busy: sessionBusy(id), online: !!summaryOf(id)?.online, network: state.network });
  const stopKey = `${id}:stop`;
  return h("div", { class: "composebar", "data-key": "composebar" },
    pendingLine(state.pending.has(key) ? key : stopKey),
    blocked && h("p", { class: "blocked" }, blocked),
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
  const online = summaryOf(route.id)?.online ?? true;
  const view = sessionView(snapshot, online, Date.now());
  const seg = (name: Segment, label: string, badge?: number) => h("button", {
    role: "tab", id: `seg-${name}`, "aria-selected": String(route.seg === name), "aria-controls": "panel", class: "seg", "data-act": "seg", "data-seg": name, "data-key": name,
  }, label, badge ? h("span", { class: "seg-badge" }, String(badge)) : null);
  const names = feedChildren(snapshot.feed);
  const filter = route.feedChild && names.includes(route.feedChild) ? route.feedChild : undefined;
  const needs = needsList(route.id);
  const panel = (() => {
    if (route.seg === "goal") {
      if (!view.goal) return emptyState("🥅", "No goal", "In the lead: /fl goal set <objective>.");
      const pct = view.goal.total ? Math.round((view.goal.done / view.goal.total) * 100) : 0;
      return h("div", { class: "stack" },
        h("section", { class: "card goal", "aria-label": "Goal" },
          h("div", { class: "goal-top" }, h("p", { class: "goal-text" }, view.goal.objective), pill(view.goal.status, `pill-goal-${view.goal.status}`)),
          h("div", { class: "progress-row" },
            h("div", { class: "progress", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": view.goal.total, "aria-valuenow": view.goal.done, "aria-label": "Checks accepted" }, h("div", { class: "progress-bar", "data-pct": pct })),
            h("span", { class: "hint" }, `${view.goal.done}/${view.goal.total} checks`)),
          view.goal.checks.length ? h("ul", { class: "checks" }, view.goal.checks.map((check, i) => h("li", { class: check.accepted ? "accepted" : "", "data-key": `k${i}` },
            h("span", { class: "check-mark", "aria-hidden": "true" }, check.accepted ? "✓" : ""), h("span", { class: "sr" }, check.accepted ? "accepted: " : "open: "), check.text))) : null),
        h("section", { class: "card", "aria-label": "Switches" }, h("h2", {}, "Switches"), h("ul", { class: "switches" }, view.switches.map((item) => h("li", { class: `switch ${item.on ? "on" : "off"}${item.value === "error" ? " error" : ""}` },
          h("span", { class: "switch-dot", "aria-hidden": "true" }), h("span", {}, item.name), h("span", { class: "switch-value" }, item.value && item.name === "review" ? item.value : item.on ? "on" : "off"))))));
    }
    if (route.seg === "feed") {
      return [names.length > 1 ? h("div", { class: "filters", role: "group", "aria-label": "Filter by child", "data-key": "filters" },
        [undefined, ...names].map((name) => h("button", { class: "filter", "aria-pressed": String(filter === name), "data-act": "feed-child", "data-child": name ?? "" }, name ?? "All"))) : null,
        feedList(feedRows(snapshot.feed, Date.now(), filter), "No events yet", "sfeed")];
    }
    return [needs.length ? h("div", { class: "stack", "data-key": "needs" }, needs) : null,
      view.children.length ? h("ul", { class: "card rows", role: "list", "data-key": "children" }, view.children.map((row) => childRowView(route.id, row, snapshot.updatedAt))) : emptyState("💤", "No children", "The pond is quiet.")];
  })();
  return [
    header(view.title, [view.cwd, " · ", online ? (snapshot.lead?.busy ? "lead working" : "lead idle") : "offline", " · ", agoText(snapshot.updatedAt)]),
    networkBanner()!, offlineBanner(route.id)!,
    h("div", { class: "segs", role: "tablist", "aria-label": "Session", "data-key": "segs" }, seg("children", "Children"), seg("goal", "Goal"), seg("feed", "Feed", view.unread || undefined)),
    h("div", { id: "panel", role: "tabpanel", "aria-labelledby": `seg-${route.seg}`, "data-key": `panel-${route.seg}` }, panel),
    composeBar(route.id, { kind: "steer" }, { stop: true }),
  ].filter(Boolean) as HTMLElement[];
}

function childScreen(route: Extract<Route, { view: "child" }>): HTMLElement[] {
  const snapshot = state.sessions.get(route.id)?.data;
  const child = snapshot && childView(snapshot, route.child, Date.now());
  if (!snapshot || !child) return [header(route.child), snapshot ? emptyState("🫡", "Closed", "This child is no longer running.") : skeleton(3)];
  const canOrder = snapshot.children.find((item) => item.name === route.child)?.canOrder;
  return [
    h("header", { class: `hero tone-${child.tone}`, "data-key": "hero" },
      h("div", { class: "hero-glyph", "aria-hidden": "true" }, child.emoji),
      h("h1", { tabindex: "-1" }, child.name),
      h("p", { class: "hero-label" }, child.label),
      h("p", { class: "hint" }, pill(child.profile, "pill-dim"), " · running ", elapsed(child.elapsedSec, snapshot.updatedAt))),
    networkBanner()!, offlineBanner(route.id)!,
    (child.order || child.ref) ? h("dl", { class: "card facts", "data-key": "facts" },
      child.order ? [h("dt", {}, "Order"), h("dd", {}, child.order)] : null,
      child.ref ? [h("dt", {}, "Branch"), h("dd", { class: "mono" }, child.ref)] : null) : null,
    child.questionList.length ? h("section", { class: "card", "data-key": "questions" }, h("h2", {}, "Questions"), h("ul", { class: "list" }, child.questionList.map((question) =>
      h("li", {}, h("span", { class: "hint mono" }, question.id), " ", question.toUser && pill("→ you", "pill-needs"), h("p", {}, question.text))))) : null,
    child.reviews.length ? h("section", { class: "card", "data-key": "reviews" }, h("h2", {}, "Reviews"), h("ul", { class: "list" }, child.reviews.map((review) =>
      h("li", { class: "review" }, h("span", { class: "mono hint" }, review.id), " ", reviewPill(review), review.model && h("span", { class: "hint model" }, review.model))))) : null,
    h("h2", { class: "section-head", "data-key": "recent" }, "Recent events"),
    feedList(child.feed, "Nothing from this child yet", "cfeed"),
    canOrder ? composeBar(route.id, { kind: "order", child: route.child }) : null,
  ].filter(Boolean) as HTMLElement[];
}

function deniedView(): HTMLElement[] {
  return [header("Flock"), emptyState("🔒", "Open this from Telegram", "Use the Flock button in your chat with the bot. If it was open for a day, close and reopen it.")];
}

function renderStatus(): void {
  const text = { connecting: "connecting…", live: "live", polling: "polling", offline: "offline" }[state.live];
  status.className = `live live-${state.live}`;
  status.textContent = text;
}

function render(moved = false): void {
  const route = top();
  const parts = state.denied ? deniedView() : route.view === "tabs" ? (route.tab === "needs" ? needsTab() : route.tab === "sessions" ? sessionsTab() : feedTab(route)) : route.view === "session" ? sessionScreen(route) : childScreen(route);
  const screenKey = state.denied ? "denied" : route.view === "tabs" ? `tab-${route.tab}` : route.view === "session" ? `s-${route.id}` : `c-${route.id}-${route.child}`;
  const screen = h("div", { class: `screen screen-${route.view}${route.view !== "tabs" ? " has-compose" : ""}`, "data-key": screenKey }, parts);
  const next = h("div", {}, screen, !state.denied && route.view === "tabs" ? tabBar(route.tab) : null);
  morphChildren(root, next);
  for (const bar of root.querySelectorAll<HTMLElement>(".progress-bar")) bar.style.width = `${bar.dataset.pct}%`;
  if (moved) root.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  if (state.stack.length > 1 || sheet) tg?.BackButton?.show();
  else tg?.BackButton?.hide();
  document.title = route.view === "tabs" ? "Flock" : route.view === "child" ? `${route.child} · Flock` : `${summaryOf(route.id)?.title ?? "Session"} · Flock`;
  if (sheet) syncSheet();
  renderStatus();
}

// ── Controls: one delegated handler ──
const findCard = (key: string) => cards().find((card) => card.key === key);
const handlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  tab: (el) => replace({ view: "tabs", tab: el.dataset.tab as Tab }),
  seg: (el) => {
    const route = top();
    if (route.view === "session") replace({ ...route, seg: el.dataset.seg as Segment });
  },
  "feed-child": (el) => {
    const route = top();
    if (route.view === "session") replace({ ...route, feedChild: el.dataset.child || undefined });
  },
  "feed-session": (el) => {
    const route = top();
    if (route.view === "tabs") replace({ ...route, feedSession: el.dataset.id || undefined });
  },
  "open-session": (el) => go({ view: "session", id: el.dataset.id!, seg: "children" }),
  "open-child": (el) => go({ view: "child", id: el.dataset.id!, child: el.dataset.child! }),
  refresh: () => {
    haptic("light");
    return refresh();
  },
  choice: (el) => {
    const card = findCard(el.dataset.card!);
    const index = Number(el.dataset.choice);
    const label = card?.action?.choices?.[index];
    if (!card?.action || label === undefined) return;
    return act(card.key, card.sessionId, { kind: "answer", ref: card.action.ref, choice: index }, label, card);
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
    if (!yes && !(await confirmAsk(`Decline this launch?\n\n${card.text}`))) return;
    return act(card.key, card.sessionId, { kind: "approve", ref: card.action.ref, yes }, yes ? "approve" : "decline", card);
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
    if (!(await confirmAsk("Stop the lead's current turn?"))) return;
    return act(`${id}:stop`, id, { kind: "stop" }, "stop");
  },
  retry: (el) => {
    const pending = state.pending.get(el.dataset.keyRef!);
    if (!pending) return;
    const card = pending.card ?? findCard(pending.key);
    // A retry asks again from the top: the card's buttons are back.
    state.pending.delete(pending.key);
    render();
    if (card) root.querySelector<HTMLElement>(`[data-key="${CSS.escape(card.key)}"] button`)?.focus();
  },
  "sheet-send": () => sendSheet(),
  "sheet-cancel": () => closeSheet(),
  "sheet-close": () => closeSheet(),
};
const onActivate = (event: Event) => {
  const target = event.target as Element;
  const el = target.closest<HTMLElement>("[data-act]");
  if (!el) return;
  // A click inside the sheet never closes it through the backdrop.
  if (el.dataset.act === "sheet-close" && target.closest(".sheet")) return;
  if (el instanceof HTMLButtonElement && el.disabled) return;
  void handlers[el.dataset.act!]?.(el);
};
root.addEventListener("click", onActivate);
sheetRoot.addEventListener("click", onActivate);

// The clock: elapsed times and "ago" tick here, without a render.
setInterval(() => {
  const now = Date.now();
  for (const el of root.querySelectorAll<HTMLElement>(".elapsed")) el.textContent = formatElapsed(Number(el.dataset.sec) + (now - Number(el.dataset.at)) / 1000);
  for (const el of root.querySelectorAll<HTMLElement>("[data-ago]")) el.textContent = ago(Number(el.dataset.ago), now);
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
tg?.onEvent?.("activated", () => void refresh());
tg?.BackButton?.onClick(back);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void refresh());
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
  void loadPrefs().then((prefs) => {
    state.prefs = prefs;
    state.prefsLoaded = true;
    afterLoad();
  });
  void refresh();
  void connect();
}
