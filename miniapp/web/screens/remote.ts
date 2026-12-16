import { TIME_WINDOWS, type TimeWindow } from "../filters.ts";
import { ago, type RemoteFilter, remoteGroups, remoteOpen, type RemoteRow, remoteTitle } from "../model.ts";
import { cards, go, landFocus, loadedSessions, render, setCardFocus, state } from "../state.ts";
import { haptic } from "../tg.ts";
import { emptyState, h, skeleton } from "../ui/dom.ts";
import { header, networkBanner } from "../ui/parts.ts";
import { showToast } from "../ui/toast.ts";

// MA-R1: the Remote actions screen (MA-6).
let remoteFilter: RemoteFilter = { surface: "all", result: "all" };
const SURFACES: Array<[RemoteFilter["surface"], string]> = [["all", "All"], ["telegram", "💬 Telegram"], ["miniapp", "📲 Mini App"]];
const RESULTS: Array<[RemoteFilter["result"], string]> = [["all", "Any result"], ["done", "Done"], ["already", "Already"], ["rejected", "Refused"], ["error", "Error"], ["expired", "Expired"]];
const RESULT_TONE: Record<string, string> = { done: "ok", already: "dim", rejected: "warn", expired: "warn", error: "bad" };

export function remoteScreen(): HTMLElement[] {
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
    setCardFocus({ kind: "card", sessionId: group.sessionId, ref: row.ref! });
    state.stack = [{ view: "tabs", tab: "needs" }];
    render(true);
    return landFocus();
  }
}

export const remoteHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "remote-surface": (el) => ((remoteFilter = { ...remoteFilter, surface: el.dataset.value as RemoteFilter["surface"] }), haptic("selection"), render()),
  "remote-result": (el) => ((remoteFilter = { ...remoteFilter, result: el.dataset.value as RemoteFilter["result"] }), haptic("selection"), render()),
  "remote-time": (el) => {
    const { time: _time, ...rest } = remoteFilter;
    remoteFilter = el.dataset.value === "all" ? rest : { ...rest, time: el.dataset.value as TimeWindow };
    haptic("selection");
    render();
  },
  "remote-open": (el) => openRemote(el.dataset.keyRef!),
};
