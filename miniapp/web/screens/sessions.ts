import { removeSessions, removing } from "../data.ts";
import { removeKind } from "../forget.ts";
import { sessionCards } from "../model.ts";
import { savePrefs } from "../prefs.ts";
import { render, state, summaryOf } from "../state.ts";
import { confirmAsk, haptic } from "../tg.ts";
import { agoText, emptyState, h, icon, ICONS, pill, skeleton } from "../ui/dom.ts";
import { freshChip, header, networkBanner, removeButton } from "../ui/parts.ts";
import { showToast } from "../ui/toast.ts";

// MA-R1: the Sessions tab.
export function sessionsTab(): HTMLElement[] {
  const { data, loading } = state.list;
  const body = data
    ? data.length
      ? h("ul", { class: "stack", role: "list", "data-key": "sessions" }, sessionCards(data, Date.now()).map((card) => {
        const remove = removeKind(state.list, card.id);
        return h("li", { class: "session-row", "data-key": card.id },
          h("button", { class: `card session-card${card.needsYou ? " has-needs" : ""}${remove ? " has-remove" : ""}`, "data-act": "open-session", "data-id": card.id, "aria-label": `${card.title}, ${card.online ? "online" : "offline"}${card.needsYou ? `, ${card.needsYou} need you` : ""}` },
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
            h("span", { class: "chevron" }, icon(ICONS.chevron))),
          // MA-19: an offline session (or one only this device's cache shows) can be removed; a sibling: no button in a button.
          remove && removeButton(card.id, `Remove ${card.title}${remove === "local" ? " from this device" : ""}`));
      }))
      : emptyState("🪺", "No lead sessions yet", "In a lead's pane: /fl telegram on. Its flock shows up here.")
    : loading ? skeleton(3) : emptyState("📡", "Can't reach the relay", "Retrying every few seconds.", h("button", { class: "btn btn-primary", "data-act": "refresh" }, "Retry"));
  return [header("Sessions", `${data?.filter((row) => row.online).length ?? 0} online`, { refresh: true }), networkBanner()!, body].filter(Boolean) as HTMLElement[];
}

/** MA-19: a session's Remove (its row, its offline banner): a plain confirm; the relay re-checks it is offline. */
async function removeSession(id: string): Promise<void> {
  const title = summaryOf(id)?.title ?? id;
  const asked = removeKind(state.list, id);
  if (!asked || removing.has(id)) return;
  if (!(await confirmAsk(asked === "local"
    ? `Remove ${title} from this device? The relay isn't answering; if the session is still there, it shows up again.`
    : `Remove ${title}? It's offline; if its Pi comes back, it shows up again.`))) return;
  // Read again after the confirm: the list may have changed meanwhile (back online, gone, live now).
  const kind = removeKind(state.list, id);
  if (removing.has(id)) return;
  if (!kind) return void (summaryOf(id)?.online && showToast(`${title} came back online: kept.`));
  const outcome = await removeSessions(kind, id);
  if (outcome.kind === "online") {
    haptic("warning");
    return showToast(`${title} came back online: kept.`);
  }
  if (outcome.kind === "failed") {
    haptic("error");
    return showToast(`Couldn't remove ${title}. Try again.`);
  }
  haptic("success");
  showToast(`Removed ${title}${kind === "local" ? " from this device" : ""}.`);
  // Off its screens (a child's too), back to where it was opened from.
  const stack = state.stack.filter((route) => !("id" in route) || route.id !== id);
  if (stack.length !== state.stack.length) {
    state.stack = stack.length ? stack : [{ view: "tabs", tab: "sessions" }];
    savePrefs();
    render(true);
  }
}

export const sessionsHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "remove-session": (el) => removeSession(el.dataset.id!),
};
