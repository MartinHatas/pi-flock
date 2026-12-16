import { activeCount, CHILD_GROUPS, type ChildFilter, type ChildGroup, FEED_KINDS, type FeedFilter, type FeedKind, FILTER_NAME_MAX, filterFeed, FILTERS_MAX, FilterStore, TIME_WINDOWS, type TimeWindow } from "../filters.ts";
import { type FeedRow, mergedFeed, type Route } from "../model.ts";
import { savePrefs } from "../prefs.ts";
import { loadedSessions, render, replace, state, summaryOf, top, uuid } from "../state.ts";
import { haptic, supports, tg } from "../tg.ts";
import { emptyState, h, icon, ICONS, root, skeleton } from "../ui/dom.ts";
import { header, networkBanner } from "../ui/parts.ts";
import { showToast } from "../ui/toast.ts";

// MA-R1: the Feed tab and a session's Feed segment, and the filters bar (MA-17).
/** The Feed tab's kinds and window (its session filter is its route's, as before). */
export let feedTabFilter: Pick<FeedFilter, "kinds" | "time"> = {};
/** A filter being named for saving (its scope), and why a save was refused. */
let naming: "feed" | "children" | undefined;
let filterStore!: FilterStore;
/** rv-66: built where main built it (after Fix this, before search's listeners), not at import: it reads Telegram and storage. */
export function initFilters(): void {
  filterStore = new FilterStore({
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
}

/** The filter of a scope where it is shown now: a session's (its route), or the Feed tab's. */
export function currentFilter(scope: "feed" | "children"): FeedFilter & ChildFilter {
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
export function filterBar(scope: "feed" | "children"): HTMLElement {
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

/** `sessionId`: the rows' session, when they all share one (M3: a report line opens the report). */
export function feedList(rows: Array<FeedRow & { session?: string; sessionId?: string }>, empty: string, key: string, sessionId?: string) {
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

export function feedTab(route: Extract<Route, { view: "tabs" }>): HTMLElement[] {
  const sessions = loadedSessions().filter(({ snapshot }) => snapshot);
  const filter = route.feedSession && sessions.some(({ summary }) => summary.sessionId === route.feedSession) ? route.feedSession : undefined;
  return [header("Feed", "Every session's events, newest first", { refresh: true }), networkBanner()!,
    sessions.length > 1 ? h("div", { class: "filters", role: "group", "aria-label": "Filter by session", "data-key": "filters" },
      [undefined, ...sessions.map(({ summary }) => summary.sessionId)].map((id) => h("button", { class: "filter", "aria-pressed": String(filter === id), "data-act": "feed-session", "data-id": id ?? "" }, id ? summaryOf(id)!.title : "All"))) : null,
    // MA-17: kind and time too.
    filterBar("feed"),
    !state.list.data && state.list.loading ? skeleton(4) : feedList(mergedFeed(loadedSessions(), Date.now(), filter).filter((row) => filterFeed([{ at: row.ts, kind: row.kind, child: row.child }], feedTabFilter, Date.now()).length), activeCount(currentFilter("feed")) ? "Nothing matches these filters" : "No events yet", "feed")].filter(Boolean) as HTMLElement[];
}

export const feedHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "feed-child": (el) => {
    const route = top();
    if (route.view === "session") replace({ ...route, feedChild: el.dataset.child || undefined });
  },
  "feed-session": (el) => {
    const route = top();
    if (route.view === "tabs") replace({ ...route, feedSession: el.dataset.id || undefined });
  },
  // MA-17: search and filters.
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
};
