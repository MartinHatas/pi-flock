import { actions, artifactFor, askAgain } from "../data.ts";
import { ago, fetchProgress, gateForView, peekView, pendingView, type Route, timelineView } from "../model.ts";
import { cards, diffPrefs, go, isCached, render, type Spec, specKey, state, store, summaryOf, top } from "../state.ts";
import { haptic } from "../tg.ts";
import { emptyState, h, pill, skeleton } from "../ui/dom.ts";
import { header, networkBanner, offlineBanner } from "../ui/parts.ts";
import { type PaneArtifact, type ReportArtifact, type TimelineArtifact } from "../../shared/snapshot.ts";

// MA-R1: what is fetched from Pi on demand: the progress of a fetch, a child's Timeline, Peek, and the review gate
// a report or diff view may decide.
/** A fetch under way, or why it failed (with Try again); offline: why it can't be fetched now. */
export function fetching(sessionId: string, spec: Spec, key: string, rows = 4): HTMLElement {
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

export function timelinePanel(sessionId: string, child: string): HTMLElement {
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

/** The open review decision of a child (its gate card), if any: the report and diff views offer it. */
export const reportOf = (route: Extract<Route, { view: "report" }>) => store.get(specKey(route.id, { what: "report", child: route.child, eventAt: route.at }), "report") as ReportArtifact | undefined;
/**
 * rv-44: the review decision this very view may act on: the gate of the report's (or diff's) own commit, and for a report
 * its own time; an older report or another commit gets none (model.ts gateForView).
 */
export function gateOf(route: Extract<Route, { view: "report" | "diff" }>) {
  if (route.view === "diff") return gateForView(cards(), route.id, { child: route.child, commit: route.commit });
  const report = reportOf(route);
  return gateForView(cards(), route.id, { child: route.child, ...(report?.commit ? { commit: report.commit } : {}), at: route.at });
}

// ── MA-11: Peek (model.ts peekView): a child's pane as captured on request; text size and wrap as in the diff ──
export function peekScreen(route: Extract<Route, { view: "peek" }>): HTMLElement[] {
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

export const artifactHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "open-diff": (el) => go({ view: "diff", id: el.dataset.id!, child: el.dataset.child!, commit: el.dataset.commit! }),
  "open-report": (el) => go({ view: "report", id: el.dataset.id!, child: el.dataset.child!, at: Number(el.dataset.at) }),
  // rv-52: a free key is fetched afresh by its view (artifactFor).
  refetch: (el) => void askAgain(el.dataset.keyRef!),
  jump: (el) => {
    haptic("selection");
    document.getElementById(el.dataset.target!)?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  },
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
};
