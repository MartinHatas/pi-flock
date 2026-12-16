import { timelinePanel } from "./artifacts.ts";
import { currentFilter, feedList, filterBar } from "./feed.ts";
import { launchTracksView } from "./launch.ts";
import { needsList } from "./needs.ts";
import { barKeys, chipAction, chipConfirmText, chipGesture, chipLabel, chipSendKey, chipsFor } from "../chips.ts";
import { act, actions, askAgain, conversationKey, fetchConversation, leadSeenNow, outgoing, sendSteer, syncConversation } from "../data.ts";
import { activeCount, closedChildren, filterChildren, filterFeed } from "../filters.ts";
import { guardKind } from "../guard.ts";
import { activityLine, ago, budgetBanner, type ChildRow, type ChildSegment, childView, closeConfirmText, closeProblem, type ComposeTarget, composeView, conversationView, feedChildren, feedRows, fetchProgress, fullReplyView, goalBody, goalConfirmText, goalControls, mergeConversation, openingSegment, outboxView, pendingView, type Route, type Segment, sessionSegments, sessionView, takesActions, usageView } from "../model.ts";
import { blockedFor, chipStore, farFromTop, go, isCached, newMessages, pageHeight, reducedMotion, render, replace, saveSessionPlace, scrollMemory, scrollToPlace, setLeadToBottom, state, store, summaryOf, top } from "../state.ts";
import { confirmAsk, haptic } from "../tg.ts";
import { agoText, blocksView, elapsed, emptyState, h, icon, ICONS, pill, root, skeleton } from "../ui/dom.ts";
import { freshChip, header, networkBanner, offlineBanner, pendingLine, reviewPill } from "../ui/parts.ts";
import { guard, openSheet, sessionBusy } from "../ui/sheets.ts";
import { showToast } from "../ui/toast.ts";
import { type GoalOp, type Snapshot } from "../../shared/snapshot.ts";

// MA-R1: a session's screen (Lead · Children · Goal · Feed) and a child's, their compose bar and quick actions.
/** MA-10: an action's place: a check's row (accept or reject), the status (pause or resume), complete. */
const goalActionKey = (id: string, op: string, check?: number) => `${id}:goal:${check !== undefined ? `check:${check}` : op === "resume" ? "pause" : op}`;

function usageCard(id: string, snapshot: Snapshot): HTMLElement | null {
  const view = usageView(snapshot.cost);
  if (!view) return null;
  return h("section", { class: "card usage", "aria-label": "Usage", "data-key": "usage" },
    h("div", { class: "usage-head", "data-key": "head" },
      h("h2", {}, "Usage"),
      h("p", { class: "usage-totals" }, h("span", {}, h("b", {}, view.today), " today"), h("span", {}, h("b", {}, view.week), " this week"))),
    h("ol", { class: "usage-rows", "data-key": "rows" }, view.rows.map((row) => h("li", { class: `usage-row${row.lead ? " lead" : ""}`, "data-key": row.lead ? "\u0000lead" : row.name },
      h("span", { class: "usage-name" }, row.name),
      h("span", { class: "usage-bar", "aria-hidden": "true" }, h("i", { "data-pct": String(row.pct) })),
      h("span", { class: "usage-amounts" }, h("span", { class: "hint" }, row.today), " · ", row.week)))),
    h("p", { class: "hint usage-foot", "data-key": "foot" }, view.note ?? "Pi's own accounting: today and this week (from Monday), in the operator's time zone.",
      " ", h("button", { class: "link", "data-act": "open-settings", "data-key": "budget-link" }, snapshot.cost?.budget ? "Budget…" : "Set a budget…")));
}

/** What a chip's placeholders become here: the session's title, the child, its latest commit. */
function chipContext(sessionId: string, child?: string) {
  const snapshot = state.sessions.get(sessionId)?.data;
  const commit = child ? snapshot?.children.find((row) => row.name === child)?.commit : undefined;
  return { session: snapshot?.title ?? summaryOf(sessionId)?.title ?? "this session", ...(child ? { child } : {}), ...(commit ? { commit } : {}) };
}
/** A chip tapped (fills the compose box) or pressed (sends after a confirm; a tap too with `chips send immediately`). */
async function useChip(el: HTMLElement, gesture: "tap" | "press"): Promise<void> {
  const chip = chipStore.get().chips.find((item) => item.id === el.dataset.chip);
  const sessionId = el.dataset.id!;
  if (!chip) return;
  const child = el.dataset.child || undefined;
  const built = chipAction(chip, chipContext(sessionId, child));
  if ("error" in built) {
    haptic("error");
    return showToast(built.error);
  }
  const { body, said } = built;
  // rv-48: tracked where it was used (a chip about the child, on its screen), so its outcome and Retry show there.
  const key = chipSendKey(sessionId, body, chip.target === "lead-about-child" ? child : undefined);
  if (chipGesture(gesture, chipStore.get().sendNow) === "fill") {
    haptic("selection");
    return openSheet({ target: body.kind === "order" ? { kind: "order", child: body.child } : { kind: "steer" }, sessionId, key, text: body.text, opener: el });
  }
  const to = body.kind === "order" ? body.child : "the lead";
  if (!(await confirmAsk(chipConfirmText(said, to, body.text)))) return;
  // No success haptic here: the action's own (done, or an error) says how it went.
  if (body.kind === "order") void act(key, sessionId, body, `order to ${body.child}`);
  else sendSteer(sessionId, key, body.text, `“${said}”`);
}

function childRowView(id: string, row: ChildRow, at: number) {
  // MA-5: a child that can be closed gets its Close here too (the outcome shows under its row).
  const snap = state.sessions.get(id)?.data?.children.find((item) => item.name === row.name);
  const closable = snap && !closeProblem(snap);
  const closeKey = `${id}:close:${row.name}`;
  return h("li", { "data-key": row.name, class: closable ? "closable" : "" }, h("button", { class: `row tone-${row.tone}${row.unread ? " unread" : ""}`, "data-act": "open-child", "data-id": id, "data-child": row.name, "aria-label": `${row.name}: ${row.label}${row.unread ? ", unread" : ""}` },
    h("span", { class: "glyph", "aria-hidden": "true" }, row.emoji),
    h("span", { class: "row-main" },
      // MA-13: the TUI's unread dot.
      h("span", { class: "row-title" }, row.unread ? h("span", { class: "unread-dot", "aria-hidden": "true" }) : null, h("span", { class: "name" }, row.name), row.profile !== "repo" && pill(row.profile, "pill-dim")),
      h("span", { class: "row-label" }, row.label),
      (row.questions > 0 || row.review) && h("span", { class: "chips" }, row.questions > 0 && pill(`❓ ${row.questions}${row.toUser ? " → you" : ""}`, row.toUser ? "pill-needs" : "pill-question"), row.review && reviewPill(row.review))),
    h("span", { class: "row-side" }, elapsed(row.elapsedSec, at), h("span", { class: "chevron" }, icon(ICONS.chevron)))),
    closable ? h("button", { class: "chip-btn row-close", "data-act": "close-child", "data-id": id, "data-child": row.name, disabled: !!blockedFor(id), "aria-label": `Close ${row.name}` }, "Close") : null,
    actions.tracked.has(closeKey) ? h("div", { class: "row-outcome", "data-key": "outcome" }, pendingLine(closeKey)) : null);
}

/** The bottom bar of a session or a child: compose (steer / order) and stop; disabled and explained while offline. */
function composeBar(id: string, target: ComposeTarget, opts: { stop?: boolean } = {}, floaters: HTMLElement | null = null): HTMLElement {
  const blocked = blockedFor(id);
  const view = composeView(target, "", { busy: sessionBusy(id), online: !!summaryOf(id)?.online, network: state.network, accepting: takesActions(state.sessions.get(id)?.data) });
  // rv-48: the newest of this bar's sends (its own, a chip's about the child, the stop), with Retry when it failed.
  const shown = barKeys(id, target.kind === "order" ? target : { kind: "steer" }).map((key) => actions.tracked.get(key)).filter(Boolean).sort((a, b) => b!.at - a!.at)[0];
  // MA-4: quick actions above it: the session's (to the lead) or this child's.
  const scope = target.kind === "order" ? "child" : "session";
  const child = target.kind === "order" ? target.child : undefined;
  const chips = chipsFor(chipStore.get(), scope);
  const chipCtx = chipContext(id, child);
  return h("div", { class: "composebar", "data-key": "composebar" },
    floaters,
    shown ? pendingLine(shown.key) : null,
    blocked && h("p", { class: "blocked" }, blocked),
    chips.length ? h("div", { class: "qa-chips", role: "toolbar", "aria-label": "Quick actions", "data-key": "chips" }, chips.map((chip) =>
      h("button", { class: "qa-chip", "data-act": "chip", "data-longpress": "chip-press", "data-chip": chip.id, "data-id": id, "data-child": child, disabled: !!blocked, "data-key": chip.id,
        "aria-label": `${chipLabel(chip, chipCtx)}: ${chipStore.get().sendNow ? "sends after a confirm" : "fills the message; press and hold to send"}` }, chipLabel(chip, chipCtx)))) : null,
    h("div", { class: "composebar-row" },
      h("button", { class: "compose-open", "data-act": "compose", "data-id": id, "data-target": JSON.stringify(target), disabled: !!blocked, "aria-label": view.title },
        h("span", { class: "compose-label" }, target.kind === "order" ? `Order ${target.child}…` : sessionBusy(id) ? "Steer the lead…" : "Message the lead…"),
        h("span", { class: "compose-mode" }, view.label)),
      opts.stop && sessionBusy(id) && h("button", { class: "icon-btn stop", "data-act": "stop", "data-id": id, disabled: !!blocked, "aria-label": "Stop the lead's turn" }, icon(ICONS.stop))));
}

export function sessionScreen(route: Extract<Route, { view: "session" }>): HTMLElement[] {
  const loaded = state.sessions.get(route.id);
  const snapshot = loaded?.data;
  if (!snapshot) {
    if (loaded?.error === "gone") return [header("Session ended"), emptyState("🏁", "This session is gone", "Its lead quit, or it went quiet for a day.")];
    if (loaded?.error === "network") return [header("Session"), emptyState("📡", "Can't reach the relay", "Retrying every few seconds.", h("button", { class: "btn btn-primary", "data-act": "refresh" }, "Retry"))];
    return [header("Session"), skeleton(4)];
  }
  // rv-45: opened (not chosen): Children when something there waits on you, else the Lead conversation.
  if (route.auto) {
    route.seg = openingSegment(snapshot);
    delete route.auto;
    if (route.seg === "lead") setLeadToBottom(true);
  }
  const online = summaryOf(route.id)?.online ?? true;
  const view = sessionView(snapshot, online, Date.now());
  // MA-17: a segment's active filters, counted on it.
  const filtersOn = (name: Segment) => (name === "feed" ? activeCount({ ...(route.feedChild ? { child: route.feedChild } : {}), kinds: route.feedKinds, ...(route.feedTime ? { time: route.feedTime } : {}) }) : name === "children" ? activeCount({ states: route.childStates, ...(route.childUnread ? { unread: true as const } : {}) }) : 0);
  const seg = (name: Segment, label: string, badge?: number) => h("button", {
    role: "tab", id: `seg-${name}`, "aria-selected": String(route.seg === name), "aria-controls": "panel", class: "seg", "data-act": "seg", "data-seg": name, "data-key": name,
    ...(filtersOn(name) ? { "aria-label": `${label}, ${filtersOn(name)} filter${filtersOn(name) === 1 ? "" : "s"} on` } : {}),
  }, label, filtersOn(name) ? h("span", { class: "seg-filters", "aria-hidden": "true" }, `⚲${filtersOn(name)}`) : null, badge ? h("span", { class: "seg-badge" }, String(badge)) : null);
  const names = feedChildren(snapshot.feed);
  const filter = route.feedChild && names.includes(route.feedChild) ? route.feedChild : undefined;
  const needs = needsList(route.id);
  const panel = (() => {
    if (route.seg === "lead") return leadPanel(route.id, snapshot);
    if (route.seg === "goal") {
      if (!view.goal) return emptyState("🥅", "No goal", "In the lead: /fl goal set <objective>.");
      const pct = view.goal.total ? Math.round((view.goal.done / view.goal.total) * 100) : 0;
      // MA-10: the controls (accept/reject each check, pause or resume, complete), read-only when the session can't act.
      const controls = goalControls(snapshot, blockedFor(route.id));
      // One key per place (a check's row; pause/resume; complete): its outcome stays put when the op there flips.
      const goalKey = (op: string, check?: number) => goalActionKey(route.id, op, check);
      const goalButton = (op: string, label: string, aria: string, check?: number, cls = "chip-btn") => h("button", {
        class: cls, "data-act": "goal-op", "data-id": route.id, "data-op": op, ...(check !== undefined ? { "data-check": String(check) } : {}),
        disabled: !!controls?.blocked, "aria-label": aria, "data-key": `${op}${check ?? ""}`,
      }, label);
      return h("div", { class: "stack" },
        h("section", { class: "card goal", "aria-label": "Goal" },
          h("div", { class: "goal-top" }, h("p", { class: "goal-text" }, view.goal.objective), pill(view.goal.status, `pill-goal-${view.goal.status}`)),
          snapshot.goal?.ticket ? h("p", { class: "hint goal-ticket" }, `Ticket ${snapshot.goal.ticket}`) : null,
          controls && (controls.pause || controls.complete) ? h("div", { class: "row-actions goal-actions", "data-key": "goal-actions" },
            controls.pause ? goalButton(controls.pause, controls.pause === "pause" ? "Pause" : "Resume", controls.pause === "pause" ? "Pause the goal" : "Resume the goal", undefined, "btn btn-quiet") : null,
            controls.complete ? goalButton("complete", "Complete…", "Complete the goal", undefined, "btn btn-primary") : null) : null,
          controls?.blocked ? h("p", { class: "hint", "data-key": "goal-blocked" }, controls.blocked) : null,
          ["pause", "complete"].map((op) => (actions.tracked.has(goalKey(op)) ? h("div", { "data-key": `out-${op}` }, pendingLine(goalKey(op))) : null)),
          h("div", { class: "progress-row" },
            h("div", { class: "progress", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": view.goal.total, "aria-valuenow": view.goal.done, "aria-label": "Checks accepted" }, h("div", { class: "progress-bar", "data-pct": pct })),
            h("span", { class: "hint" }, `${view.goal.done}/${view.goal.total} checks`)),
          view.goal.checks.length ? h("ul", { class: "checks" }, view.goal.checks.map((check, i) => {
            const op = controls?.checks[i]?.op;
            const key = goalKey("accept", i);
            return h("li", { class: `${check.accepted ? "accepted" : ""}${op ? " with-op" : ""}`, "data-key": `k${i}` },
              h("span", { class: "check-mark", "aria-hidden": "true" }, check.accepted ? "✓" : ""), h("span", { class: "sr" }, check.accepted ? "accepted: " : "open: "),
              h("span", { class: "check-text" }, check.text),
              op ? goalButton(op, op === "accept" ? "✓ Accept" : "✗ Reject", `${op === "accept" ? "Accept" : "Reject"} check ${i + 1}`, i, `chip-btn check-op${op === "reject" ? " danger-text" : ""}`) : null,
              actions.tracked.has(key) ? h("div", { class: "check-outcome", "data-key": "out" }, pendingLine(key)) : null);
          })) : null),
        h("section", { class: "card", "aria-label": "Switches" }, h("h2", {}, "Switches"), h("ul", { class: "switches" }, view.switches.map((item) => h("li", { class: `switch ${item.on ? "on" : "off"}${item.value === "error" ? " error" : ""}` },
          h("span", { class: "switch-dot", "aria-hidden": "true" }), h("span", {}, item.name), h("span", { class: "switch-value" }, item.value && item.name === "review" ? item.value : item.on ? "on" : "off"))))));
    }
    if (route.seg === "feed") {
      return [names.length > 1 ? h("div", { class: "filters", role: "group", "aria-label": "Filter by child", "data-key": "filters" },
        [undefined, ...names].map((name) => h("button", { class: "filter", "aria-pressed": String(filter === name), "data-act": "feed-child", "data-child": name ?? "" }, name ?? "All"))) : null,
        // MA-17: kind and time too, saved filters, and Clear.
        filterBar("feed"),
        feedList(feedRows(filterFeed(snapshot.feed, { kinds: route.feedKinds, time: route.feedTime }, Date.now()), Date.now(), filter), activeCount(currentFilter("feed")) ? "Nothing matches these filters" : "No events yet", "sfeed", route.id)];
    }
    // MA-13: the TUI's `M`, from here.
    const seenKey = `${route.id}:seen:all`;
    const markAll = view.unread > 0 || actions.tracked.has(seenKey) ? h("div", { class: "mark-seen", "data-key": "mark-seen" },
      view.unread > 0 ? h("button", { class: "btn btn-quiet", "data-act": "seen-all", "data-id": route.id, disabled: !!blockedFor(route.id), "data-key": "btn" }, `✓ Mark all seen · ${view.unread} unread`) : null,
      actions.tracked.has(seenKey) ? h("div", { "data-key": "outcome" }, pendingLine(seenKey)) : null) : null;
    return [needs.length ? h("div", { class: "stack", "data-key": "needs" }, needs) : null, markAll,
      // MA-17: by state and unread; "closed" lists the closed ones (their Feed opens).
      view.children.length || closedChildren(snapshot).length ? filterBar("children") : null,
      ((shown) => (shown.length ? h("ul", { class: "card rows", role: "list", "data-key": "children" }, shown.map((row) => childRowView(route.id, row, snapshot.updatedAt)))
        : view.children.length && !route.childStates?.includes("closed") ? emptyState("🔎", "No child matches", "Clear the filters to see them all.") : !view.children.length ? emptyState("💤", "No children", "The pond is quiet.") : null))(
        ((names) => view.children.filter((row) => names.has(row.name)))(new Set(filterChildren(snapshot.children, { states: route.childStates, ...(route.childUnread ? { unread: true as const } : {}) }).map((item) => item.name)))),
      route.childStates?.includes("closed") ? ((closed) => (closed.length ? h("ul", { class: "card rows closed-rows", role: "list", "aria-label": "Closed children", "data-key": "closed" }, closed.map((item) => h("li", { "data-key": item.name },
        h("button", { class: "row tone-done", "data-act": "feed-child-of", "data-id": route.id, "data-child": item.name, "aria-label": `${item.name}: closed, its Feed` },
          h("span", { class: "glyph", "aria-hidden": "true" }, "🏁"),
          h("span", { class: "row-main" }, h("span", { class: "row-title" }, h("span", { class: "name" }, item.name)), h("span", { class: "row-label" }, `closed · ${ago(item.at, Date.now())}`)))))) : emptyState("🏁", "No closed children", "Closed ones show here while the Feed remembers them.")))(closedChildren(snapshot)) : null,
      // MA-14: what the flock cost, below its children.
      usageCard(route.id, snapshot)];
  })();
  const segLabel = { lead: "Lead conversation", children: "Children", goal: "Goal", feed: "Feed" }[route.seg];
  // The Lead's floating controls over the compose bar: new messages while scrolled up, and the way to its top.
  const newPill = route.seg === "lead" ? newMessages.pill(route.id) : undefined;
  const floaters = route.seg === "lead" && (newPill || farFromTop) ? h("div", { class: "floaters", "data-key": "floaters" },
    newPill ? h("button", { class: "new-pill", "data-act": "lead-newest", "data-id": route.id, "aria-live": "polite", "data-key": "pill" }, newPill) : null,
    farFromTop ? h("button", { class: "chip-btn to-top", "data-act": "lead-top", "aria-label": "To the earliest loaded messages", "data-key": "top" }, "⤒ Earlier") : null) : null;
  return [
    // The app shell's sticky top: the header and the segments, always in reach.
    h("div", { class: "shell-top", "data-key": "shell-top" },
    // MA-7: how fresh, and the lead's model and context (subtle).
    header(view.title, [view.cwd, " · ", online ? (snapshot.lead?.busy ? "lead working" : "lead idle") : "offline", " · ", agoText(snapshot.updatedAt), " ", freshChip(route.id),
      snapshot.pi?.model || snapshot.pi?.contextPct !== undefined ? h("span", { class: "pi-line" }, [snapshot.pi.model, snapshot.pi.contextPct !== undefined ? `${snapshot.pi.contextPct}% context` : undefined].filter(Boolean).join(" · ")) : null],
      { ...(snapshot.launch && online ? { launch: route.id } : {}), ...(snapshot.worktrees ? { worktrees: route.id } : {}) }),
    h("div", { class: "segs", role: "tablist", "aria-label": "Session", "data-key": "segs" }, sessionSegments(snapshot.lead?.recent).map((name) => name === "lead"
      ? seg("lead", "Lead", route.seg === "lead" ? undefined : state.unseen.get(route.id)?.size || undefined)
      : name === "children" ? seg("children", "Children", view.children.filter((row) => row.unread).length || undefined) : name === "goal" ? seg("goal", "Goal") : seg("feed", "Feed", view.unread || undefined)))),
    (networkBanner(route.id) ?? offlineBanner(route.id))!,
    // MA-14: 80 % of a budget warns, 100 % is over.
    ((alert) => (alert ? h("div", { class: `banner budget-banner ${alert.tone === "over" ? "banner-over" : "banner-warn"}`, role: "status", "data-key": "budget" }, alert.text) : null))(budgetBanner(snapshot.cost)),
    launchTracksView(route.id, snapshot),
    h("div", { id: "panel", role: "tabpanel", "aria-labelledby": `seg-${route.seg}`, "data-key": `panel-${route.seg}` },
      h("h2", { class: "sr", id: "panel-title", tabindex: "-1", "data-key": "panel-title" }, segLabel), panel),
    composeBar(route.id, { kind: "steer" }, { stop: true }, floaters),
  ].filter(Boolean) as HTMLElement[];
}

/** Sent ones wait this long for the stored message, failed ones show this long. */
const OUTBOX_KEEP_MS = 10 * 60_000;
const OUTBOX_ERROR_MS = 2 * 60_000;

/**
 * MA-1: the lead conversation as chat bubbles (the lead left, me right with where I sent it from), the snapshot's last
 * turns at once and the rest once fetched; "Load earlier" fetches the page before. The compose bar stays below.
 * rv-45: a cut preview offers its whole text; a gap after a reconnect is paged back; my messages on their way show grey.
 */
function leadPanel(sessionId: string, snapshot: Snapshot): HTMLElement | HTMLElement[] {
  const recent = snapshot.lead?.recent;
  leadSeenNow(sessionId, recent);
  const known = state.conversation.get(sessionId);
  const latestKey = conversationKey(sessionId);
  if (!known && !actions.tracked.has(latestKey) && !store.error(latestKey) && !isCached(sessionId) && summaryOf(sessionId)?.online && state.network) setTimeout(() => !state.conversation.has(sessionId) && syncConversation(sessionId), 0);
  const items = known ? mergeConversation(known.items, recent).items : mergeConversation([], recent).items;
  const now = Date.now();
  const list = (state.outbox.get(sessionId) ?? []).map((sent) => ({ ...outgoing(sent), key: sent.key, at: sent.at }));
  const bubbles = outboxView(list, items);
  // The replaced ones go, and those kept too long.
  state.outbox.set(sessionId, list.filter((sent) => bubbles.some((bubble) => bubble.key === `out:${sent.id}`) && now - sent.at < (bubbles.find((bubble) => bubble.key === `out:${sent.id}`)!.state === "error" ? OUTBOX_ERROR_MS : OUTBOX_KEEP_MS)));
  const shown = bubbles.filter((bubble) => state.outbox.get(sessionId)!.some((sent) => `out:${sent.id}` === bubble.key));
  const earliest = items[0]?.at;
  const gapKey = known?.gap ? conversationKey(sessionId, known.gap.cursor) : "";
  const earlierKey = earliest ? conversationKey(sessionId, earliest) : "";
  const keys = [latestKey, earlierKey, gapKey].filter(Boolean);
  // rv-52: done with its page still downloading is loading too.
  const loading = (key: string) => fullReplyView(actions.tracked.get(key), undefined).loading;
  const lost = keys.map((key) => actions.tracked.get(key)).find((item) => item && pendingView(item).settled && item.status !== "done");
  const failed = keys.map((key) => store.error(key)).find(Boolean) ?? (lost ? fetchProgress(lost.status, "conversation", lost.message).text : undefined);
  const retry = (cls: string) => h("button", { class: cls, "data-act": "lead-retry", "data-id": sessionId, "data-at": earliest }, "Try again");
  if (!items.length && !shown.length) {
    // rv-61: cached data asks for nothing: the conversation (never cached) comes with the live data.
    if (isCached(sessionId)) return emptyState("🗂", "Cached data", "The conversation loads once the live data is in (refreshing…).");
    if (failed) return emptyState("🙈", "Couldn't load the conversation", failed, retry("btn btn-primary"));
    if (loading(latestKey) || (!known && summaryOf(sessionId)?.online && state.network)) return h("div", { "data-key": "lead-loading" }, h("p", { class: "hint lead-note", role: "status" }, "Loading the conversation…"), skeleton(3));
    return emptyState("💬", "No conversation yet", "Message the lead below: its replies show up here.");
  }
  const head = known?.more
    ? h("button", { class: "link lead-earlier", "data-act": "lead-earlier", "data-id": sessionId, "data-at": earliest, disabled: loading(earlierKey) }, loading(earlierKey) ? "Loading…" : "Load earlier")
    : !known && loading(latestKey) ? h("p", { class: "hint lead-note", role: "status" }, "Loading earlier messages…") : null;
  const full = (at: number) => conversationKey(sessionId, at + 1);
  return [
    h("div", { class: "lead-top", "data-key": "lead-top" }, head,
      known?.gap && h("p", { class: "hint lead-note", role: "status" }, "Catching up on messages missed while away…"),
      failed && h("p", { class: "hint lead-note", role: "status" }, `Couldn't load the conversation: ${failed} `, retry("link"))),
    h("ol", { class: "chat", "aria-label": "Conversation with the lead", "data-key": "chat" }, conversationView(items, now).map((group) =>
      h("li", { class: `chat-group chat-${group.side}`, "data-key": group.key },
        group.stamp && h("p", { class: "chat-stamp" }, h("time", {}, group.stamp)),
        group.bubbles.map((bubble) => {
          const cut = items.find((item) => `${item.role}:${item.at}` === bubble.key)?.cut;
          const more = cut ? fullReplyView(actions.tracked.get(full(bubble.at)), store.error(full(bubble.at))) : undefined;
          return h("div", { class: "bubble md", "data-key": bubble.key }, blocksView(bubble.blocks),
            more?.failed && h("p", { class: "hint", role: "status" }, `Couldn't load the full reply: ${more.failed}`),
            more && h("button", { class: "link bubble-more", "data-act": "lead-full", "data-id": sessionId, "data-at": bubble.at, disabled: more.loading }, more.label));
        }),
        h("p", { class: "chat-meta" }, group.side === "left" ? "Lead" : ["You", group.tag && h("span", { class: "chat-tag" }, ` · ${group.tag}`)]))),
      shown.map((bubble) => h("li", { class: `chat-group chat-right chat-out chat-${bubble.state}`, "data-key": bubble.key },
        h("div", { class: "bubble" }, h("p", { class: "md-p" }, bubble.text)),
        h("p", { class: "chat-meta", role: "status" }, bubble.state === "sending" ? "Sending…" : bubble.state === "sent" ? "Sent · the lead gets it next" : `Not sent: ${bubble.note}`)))),
  ];
}

export function childScreen(route: Extract<Route, { view: "child" }>): HTMLElement[] {
  const snapshot = state.sessions.get(route.id)?.data;
  const child = snapshot && childView(snapshot, route.child, Date.now());
  // A closed child has no row any more, but its timeline (and its reports and diffs) can still be fetched.
  if (!snapshot) return [header(route.child), skeleton(3)];
  const row = snapshot.children.find((item) => item.name === route.child);
  const seg = route.seg ?? (child ? "overview" : "timeline");
  const segBtn = (name: ChildSegment, label: string) => h("button", { role: "tab", class: "seg", "aria-selected": String(seg === name), "data-act": "child-seg", "data-seg": name, "data-key": name }, label);
  const head = child
    ? h("header", { class: `hero tone-${child.tone}`, "data-key": "hero" },
      h("div", { class: "hero-glyph", "aria-hidden": "true" }, child.emoji),
      h("h1", { tabindex: "-1" }, child.name),
      h("p", { class: "hero-label" }, child.label),
      // MA-11: what it does now; the time counted here (the clock below).
      ((line) => (line ? h("p", { class: "activity-line", role: "status", "data-key": "activity" }, line.text, line.elapsed ? [" · ", h("span", { "data-since": String(line.since) }, line.elapsed)] : null) : null))(activityLine(row?.activity, Date.now())),
      h("p", { class: "hint" }, pill(child.profile, "pill-dim"), " · running ", elapsed(child.elapsedSec, snapshot.updatedAt)))
    : header(route.child, "closed");
  const overview = () => !child ? [emptyState("🫡", "Closed", "This child is no longer running: its timeline is still here.")] : [
    (row?.reportAt || row?.commit || snapshot.peek) ? h("div", { class: "row-actions", "data-key": "links" },
      // MA-11: its pane, on request (only where Pi allows Peek).
      snapshot.peek ? h("button", { class: "btn btn-quiet", "data-act": "open-peek", "data-id": route.id, "data-child": route.child }, "👁 Peek") : null,
      row?.reportAt ? h("button", { class: "btn btn-quiet", "data-act": "open-report", "data-id": route.id, "data-child": route.child, "data-at": row?.reportAt }, "📨 Latest report") : null,
      row?.commit ? h("button", { class: "btn btn-quiet", "data-act": "open-diff", "data-id": route.id, "data-child": route.child, "data-commit": row?.commit }, "🧾 View diff") : null) : null,
    (child.order || child.ref) ? h("dl", { class: "card facts", "data-key": "facts" },
      child.order ? [h("dt", {}, "Order"), h("dd", {}, child.order)] : null,
      child.ref ? [h("dt", {}, "Branch"), h("dd", { class: "mono" }, child.ref)] : null) : null,
    child.questionList.length ? h("section", { class: "card", "data-key": "questions" }, h("h2", {}, "Questions"), h("ul", { class: "list" }, child.questionList.map((question) =>
      h("li", {}, h("span", { class: "hint mono" }, question.id), " ", question.toUser && pill("→ you", "pill-needs"), h("p", {}, question.text))))) : null,
    child.reviews.length ? h("section", { class: "card", "data-key": "reviews" }, h("h2", {}, "Reviews"), h("ul", { class: "list" }, child.reviews.map((review) =>
      h("li", { class: "review" }, h("span", { class: "mono hint" }, review.id), " ", reviewPill(review), review.model && h("span", { class: "hint model" }, review.model))))) : null,
    // MA-5: Close, the TUI's own (its pane and session; the worktree stays); why not, when it can't be.
    row ? (() => {
      const problem = closeProblem(row);
      return h("div", { class: "close-row", "data-key": "close" },
        h("button", { class: "btn btn-quiet danger-text", "data-act": "close-child", "data-id": route.id, "data-child": route.child, disabled: !!problem || !!blockedFor(route.id) }, `Close ${route.child}`),
        problem ? h("p", { class: "hint" }, `Can't close now: ${problem}.`) : h("p", { class: "hint" }, "Its pane and session close; the worktree stays."));
    })() : null,
    h("h2", { class: "section-head", "data-key": "recent" }, "Recent events"),
    feedList(child.feed, "Nothing from this child yet", "cfeed", route.id),
  ];
  return [
    head, (networkBanner(route.id) ?? offlineBanner(route.id))!,
    h("div", { class: "segs", role: "tablist", "aria-label": route.child, "data-key": "csegs" }, segBtn("overview", "Overview"), segBtn("timeline", "Timeline")),
    h("div", { role: "tabpanel", "data-key": `cpanel-${seg}` }, seg === "timeline" ? timelinePanel(route.id, route.child) : overview()),
    row?.canOrder ? composeBar(route.id, { kind: "order", child: route.child }) : null,
  ].filter(Boolean) as HTMLElement[];
}

export const sessionHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  seg: (el) => {
    const route = top();
    if (route.view !== "session") return;
    // Each segment keeps its own place for the visit: the Lead opens at its newest, the others at their top.
    saveSessionPlace(route);
    const seg = el.dataset.seg as Segment;
    scrollMemory.chose(route.id, seg);
    replace({ ...route, seg });
    scrollToPlace(scrollMemory.openAt(route.id, seg));
    root.querySelector<HTMLElement>("#panel-title")?.focus({ preventScroll: true });
  },
  // The pill: to the newest; "⤒ Earlier": to the top (Load earlier is there).
  "lead-newest": (el) => {
    window.scrollTo({ top: pageHeight(), behavior: reducedMotion() ? "auto" : "smooth" });
    newMessages.reachedBottom(el.dataset.id!);
    render();
  },
  "lead-top": () => window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" }),
  "lead-earlier": async (el) => {
    const before = Number(el.dataset.at);
    if (await askAgain(conversationKey(el.dataset.id!, before))) fetchConversation(el.dataset.id!, before);
  },
  // rv-45 5: a cut preview's whole text: the page before just after it holds it.
  "lead-full": async (el) => {
    const before = Number(el.dataset.at) + 1;
    if (await askAgain(conversationKey(el.dataset.id!, before))) fetchConversation(el.dataset.id!, before);
  },
  "lead-retry": async (el) => {
    const id = el.dataset.id!;
    // rv-45 4: the failed page again, from where it was (the first, Load earlier's, or the gap's cursor).
    const gap = state.conversation.get(id)?.gap;
    await Promise.all([conversationKey(id), ...(el.dataset.at ? [conversationKey(id, Number(el.dataset.at))] : []), ...(gap ? [conversationKey(id, gap.cursor)] : [])].map(askAgain));
    syncConversation(id);
    render();
  },
  "feed-child-of": (el) => {
    const route = top();
    if (route.view === "session") replace({ ...route, seg: "feed", feedChild: el.dataset.child || undefined });
  },
  "open-session": (el) => {
    const id = el.dataset.id!;
    // Back to a session of this visit: its last segment, where it was (the Lead at its newest unless left scrolled up).
    const last = scrollMemory.lastSegment(id) as Segment | undefined;
    if (!last) return go({ view: "session", id, seg: "children", auto: true });
    go({ view: "session", id, seg: last });
    const at = scrollMemory.openAt(id, last);
    if (at === "bottom" && last === "lead") setLeadToBottom(true);
    scrollToPlace(at);
  },
  "open-child": (el) => go({ view: "child", id: el.dataset.id!, child: el.dataset.child! }),
  compose: (el) => {
    const target = JSON.parse(el.dataset.target!) as ComposeTarget;
    const id = el.dataset.id!;
    openSheet({ target, sessionId: id, key: target.kind === "order" ? `${id}:order:${target.child}` : `${id}:steer`, text: "", opener: el });
  },
  stop: async (el) => {
    const id = el.dataset.id!;
    const texts = { confirm: "Stop the lead's current turn?", reason: "Stop the lead" };
    if (!(await guard("stop", texts.confirm, texts.reason))) return;
    return act(`${id}:stop`, id, { kind: "stop" }, "stop", undefined, texts);
  },
  // M3
  "child-seg": (el) => {
    const route = top();
    if (route.view === "child") replace({ ...route, seg: el.dataset.seg as ChildSegment });
  },
  "seen-all": (el) => void act(`${el.dataset.id!}:seen:all`, el.dataset.id!, { kind: "seen", all: true }, "mark all seen"),
  // MA-10: a goal op (complete asks first; Retry asks it again).
  "goal-op": async (el) => {
    const id = el.dataset.id!;
    const op = el.dataset.op as GoalOp;
    const check = el.dataset.check !== undefined ? Number(el.dataset.check) : undefined;
    const goal = state.sessions.get(id)?.data?.goal;
    if (!goal || blockedFor(id)) return;
    const key = goalActionKey(id, op, check);
    const said = op === "accept" || op === "reject" ? `${op} check ${check! + 1}` : `${op} the goal`;
    // rv-55: bound to the goal as shown (its revision, the check's text); Pi refuses it once the goal changed.
    const body = goalBody(goal, op, check);
    if (op === "complete") {
      // rv-55: closing the goal is risky: the confirm, then biometrics (or a hold); the relay wants a fresh sign-in too.
      const texts = { confirm: goalConfirmText(goal, summaryOf(id)?.title ?? id), reason: "Complete the goal" };
      if (!(await guard(guardKind(body), texts.confirm, texts.reason)) || blockedFor(id)) return;
      return act(key, id, body, said, undefined, texts);
    }
    return act(key, id, body, said);
  },
  // MA-5: close a child, after a confirm (an unmerged branch warned); the outcome shows where it was tapped.
  "close-child": async (el) => {
    const id = el.dataset.id!;
    const child = state.sessions.get(id)?.data?.children.find((item) => item.name === el.dataset.child);
    if (!child) return;
    const problem = closeProblem(child);
    if (problem) return showToast(problem);
    const texts = { confirm: closeConfirmText(child), reason: `Close ${child.name}` };
    if (!(await guard("close", texts.confirm, texts.reason))) return;
    await act(`${id}:close:${child.name}`, id, { kind: "close", child: child.name }, `close ${child.name}`, undefined, texts);
  },
  chip: (el) => useChip(el, "tap"),
  "chip-press": (el) => useChip(el, "press"),
};
