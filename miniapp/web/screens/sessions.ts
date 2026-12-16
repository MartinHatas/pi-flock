import { sessionCards } from "../model.ts";
import { state } from "../state.ts";
import { agoText, emptyState, h, icon, ICONS, pill, skeleton } from "../ui/dom.ts";
import { freshChip, header, networkBanner } from "../ui/parts.ts";

// MA-R1: the Sessions tab.
export function sessionsTab(): HTMLElement[] {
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
