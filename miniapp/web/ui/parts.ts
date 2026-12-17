import { agoText, banner, type Child, h, icon, ICONS, pill } from "./dom.ts";
import { actions, remover } from "../data.ts";
import { removeKind } from "../forget.ts";
import { cachedChip, freshness, healthBanner, openedHint, pendingView, type ReviewChip } from "../model.ts";
import { unreachable } from "../open-flow.ts";
import { ageOf, cachedAt, health, isCached, openedAt, state, summaryOf } from "../state.ts";

// MA-R1: the parts several screens share: the header, health and offline banners, freshness, an action's outcome.
export function header(title: string, sub?: Child, opts: { refresh?: boolean; launch?: string; worktrees?: string } = {}) {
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
export function healthNow(id?: string) {
  // rv-61: the list's refresh or this session's own failed (a sibling's success doesn't hide it), or the last call did.
  return healthBanner({ network: state.network && !unreachable(state.list, id ? state.sessions.get(id) : undefined), live: state.live, ageMs: id ? ageOf(id) : undefined, streamDownMs: health.streamDownSince === undefined ? 0 : Date.now() - health.streamDownSince });
}
export function networkBanner(id?: string): HTMLElement | null {
  const now = healthNow(id);
  if (!now) return null;
  return h("div", { class: "banner banner-warn health-banner", role: "status", "data-key": `health-${now.reason}` },
    h("span", {}, `${now.reason === "relay" ? "📡" : now.reason === "pi" ? "💤" : "⏸"} ${now.text} `),
    now.retry && h("button", { class: "link", "data-act": "health-retry", "data-retry": now.retry }, "Retry"),
    // MA-19: Pi offline: the session can be removed.
    now.reason === "pi" && id && removeKind(state.list, id) === "relay" && removeButton(id, `Remove ${summaryOf(id)?.title ?? id}`));
}
/** MA-19: a session's Remove (screens/sessions.ts removeSession: a confirm, and the relay re-checks it is offline). */
export const removeButton = (id: string, label: string) => h("button", { class: "link remove-session", "data-act": "remove-session", "data-id": id, disabled: !!remover.current, "aria-label": label }, remover.current === id ? "Removing…" : "Remove");
/** A session's freshness (model.ts freshness): its own text and colour, kept current by the clock below. */
/** MA-7's freshness; MA-15: cached data says so, and when it was cached. */
export const chipFor = (id: string) => (isCached(id) ? cachedChip(cachedAt(id)!, Date.now()) : freshness(ageOf(id)));
export function freshChip(id: string): HTMLElement | null {
  const now = chipFor(id);
  return now ? h("span", { class: `fresh fresh-${now.tone}`, "data-fresh": id, title: isCached(id) ? "From this device's cache: refreshing…" : "When the relay last heard from this Pi" }, now.text) : null;
}

export function pendingLine(key: string): HTMLElement | null {
  const pending = actions.tracked.get(key);
  if (!pending) return null;
  const view = pendingView(pending);
  return h("div", { class: `outcome outcome-${view.tone}`, role: "status", "aria-live": "polite", "data-key": "outcome" },
    view.tone === "busy" && h("span", { class: "dots", "aria-hidden": "true" }),
    h("span", {}, view.text),
    view.retry && h("button", { class: "link", "data-act": "retry", "data-key-ref": key }, "Retry"));
}

export const reviewPill = (review: ReviewChip) => pill(`🦉 ${review.text}`, `pill-review-${review.tone}`);

export function offlineBanner(id: string): HTMLElement | null {
  const summary = summaryOf(id);
  // MA-19: and, offline in the live list, it can be removed (the relay re-checks it is offline).
  return summary && !summary.online ? banner("dim", ["💤 Pi is offline since ", agoText(summary.updatedAt), " · actions are off until it's back ",
    removeKind(state.list, id) === "relay" && removeButton(id, `Remove ${summary.title}`)], "offline") : null;
}
