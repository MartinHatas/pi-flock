import { act, actions } from "../data.ts";
import { guardKind } from "../guard.ts";
import { needsBadge, type NeedsCard, pendingView } from "../model.ts";
import { cards, flashKey, state } from "../state.ts";
import { confirmAsk } from "../tg.ts";
import { emptyState, h, pill, skeleton } from "../ui/dom.ts";
import { header, networkBanner, pendingLine } from "../ui/parts.ts";
import { guard, openSheet } from "../ui/sheets.ts";

// MA-R1: the Needs you tab and its cards (answers, approvals, review decisions).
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
export function needsList(filter?: string): HTMLElement[] {
  const live = cards().filter((card) => !filter || card.sessionId === filter);
  const shown = new Set(live.map((card) => card.key));
  const gone = [...actions.tracked.values()].filter((pending) => pending.card && !shown.has(pending.key) && (!filter || pending.sessionId === filter));
  // Just settled from here first: what you did, and how it went, stays in view.
  return [...gone.map((pending) => needsCardView(pending.card!, true, !!filter)), ...live.map((card) => needsCardView(card, false, !!filter))];
}

export function needsTab(): HTMLElement[] {
  const list = needsList();
  const all = cards();
  const count = needsBadge(all);
  const sub = count ? `${count} waiting on you` : "Nothing waits on you";
  if (!state.list.data) return [header("Needs you", sub, { refresh: true }), networkBanner()!, state.list.loading ? skeleton(2, true) : emptyState("📡", "Can't reach the relay", "Retrying every few seconds.")].filter(Boolean) as HTMLElement[];
  return [header("Needs you", sub, { refresh: true }), networkBanner()!,
    list.length ? h("div", { class: "stack", "data-key": "needs" }, list) : emptyState("🌱", "Nothing needs you", "Go touch grass. New questions, approvals and review decisions show up here.")].filter(Boolean) as HTMLElement[];
}

export const findCard = (key: string) => cards().find((card) => card.key === key);
export const needsHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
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
};
