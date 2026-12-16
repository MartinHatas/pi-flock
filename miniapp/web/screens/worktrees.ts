import { act, actions } from "../data.ts";
import { pruneConfirmText, type Route, worktreesView } from "../model.ts";
import { blockedFor, go, pruneTracks, state, summaryOf } from "../state.ts";
import { emptyState, h, pill, skeleton } from "../ui/dom.ts";
import { header, networkBanner, offlineBanner, pendingLine } from "../ui/parts.ts";
import { guard } from "../ui/sheets.ts";

// MA-R1: the Worktrees screen (MA-16).
// ── MA-16: Worktrees (model.ts worktreesView): the flock's, from its lead; pruned by the lead on request ──
export function worktreesScreen(route: Extract<Route, { view: "worktrees" }>): HTMLElement[] {
  const snapshot = state.sessions.get(route.id)?.data;
  const title = summaryOf(route.id)?.title ?? snapshot?.title ?? "Session";
  if (!snapshot) return [header("Worktrees"), skeleton(3)];
  const view = worktreesView(snapshot);
  if (!view) return [header(`Worktrees · ${title}`), emptyState("⎇", "Not from this Pi", "Its pi-flock is older: update it to see its worktrees here.")];
  const count = view.groups.reduce((sum, group) => sum + group.rows.length, 0);
  const blocked = blockedFor(route.id);
  const key = `${route.id}:prune`;
  const tracks = pruneTracks.rows(route.id, snapshot, Date.now());
  return [
    header(`Worktrees · ${title}`, `${count} worktree${count === 1 ? "" : "s"} · ${view.prunable} prunable`),
    (networkBanner(route.id) ?? offlineBanner(route.id))!,
    view.prunable ? h("div", { class: "prune-all", "data-key": "prune-all" },
      h("button", { class: "btn btn-primary", "data-act": "prune-request", "data-id": route.id, disabled: !!blocked, "data-key": "btn" }, `Prune ${view.prunable} worktree${view.prunable === 1 ? "" : "s"}`),
      h("p", { class: "hint", "data-key": "hint" }, blocked ?? "Pi removes each one and its branch with flock's prune (never forced), checking each again first: any that changed is skipped.")) : null,
    tracks.length ? h("div", { class: "stack prune-tracks", "data-key": "tracks" }, tracks.map((track) => h("section", { class: "card prune-track", "data-key": track.key },
      h("p", { class: "launch-track-title" }, `🧹 Prune · ${track.keys.length} worktree${track.keys.length === 1 ? "" : "s"}`),
      actions.tracked.has(track.key) ? pendingLine(track.key) : null,
      track.follow ? h("div", { class: `outcome ${track.tone === "ok" ? "outcome-ok" : track.tone === "partial" ? "outcome-busy" : "outcome-error"}`, role: "status", "data-key": "follow" }, track.follow) : null))) : null,
    count ? null : emptyState("🌿", "No flock worktrees", "Children with worktree: true leave theirs here until they're pruned."),
    ...view.groups.map((group) => h("section", { class: "card worktrees", "aria-label": `Worktrees of ${group.repo}`, "data-key": `repo-${group.repo}` },
      h("h2", {}, group.repo),
      h("ul", { class: "worktree-rows", "data-key": "rows" }, group.rows.map((row) => h("li", { class: "worktree-row", "data-key": row.key },
        h("div", { class: "worktree-main" },
          h("p", { class: "worktree-path mono" }, row.path),
          h("p", { class: "hint worktree-branch" }, `⎇ ${row.branch}`, row.child ? [" · ", h("button", { class: "link", "data-act": "open-child", "data-id": route.id, "data-child": row.child }, row.child)] : null),
          h("span", { class: "chips" }, row.chips.map((chip) => pill(chip, chip === "prunable" ? "pill-ok" : chip === "merged" || chip === "clean" ? "pill-dim" : "pill-warn"))),
          row.reason ? h("p", { class: "hint worktree-reason" }, row.reason) : null),
        row.prunable ? h("button", { class: "chip-btn", "data-act": "prune-request", "data-id": route.id, "data-key-ref": row.key, disabled: !!blocked, "aria-label": `Prune ${row.path}` }, "Prune") : null))))),
    actions.tracked.has(key) && !tracks.length ? h("div", { "data-key": "outcome" }, pendingLine(key)) : null,
  ].filter(Boolean) as HTMLElement[];
}
/** All prunable ones, or the one tapped: the guard first (MA-6: risky), then exactly their keys (rv-62), Pi prunes them. */
async function requestPrune(id: string, one?: string): Promise<void> {
  const snapshot = state.sessions.get(id)?.data;
  const rows = (snapshot?.worktrees ?? []).filter((row) => row.prunable && (!one || row.key === one));
  if (!rows.length || blockedFor(id)) return;
  const texts = { confirm: pruneConfirmText(rows, summaryOf(id)?.title ?? snapshot!.title), reason: `Prune ${rows.length} worktree${rows.length === 1 ? "" : "s"}` };
  if (!(await guard("prune", texts.confirm, texts.reason))) return;
  const key = `${id}:prune`;
  pruneTracks.add(id, { key, keys: rows.map((row) => row.key), at: Date.now() });
  // rv-62: the confirmed keys, always: what the operator saw is what Pi prunes (never "whatever is prunable then").
  await act(key, id, { kind: "prune-request", keys: rows.map((row) => row.key) }, texts.reason.toLowerCase(), undefined, texts);
}

export const worktreesHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "open-worktrees": (el) => go({ view: "worktrees", id: el.dataset.id! }),
  "prune-request": (el) => requestPrune(el.dataset.id!, el.dataset.keyRef),
};
