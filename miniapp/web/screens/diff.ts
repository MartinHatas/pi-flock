import { fetching, gateOf, reportOf } from "./artifacts.ts";
import { diffConfirmText, type DraftSet, draftsKey, numberLines, olderCommit, quoteContext, removeDraft } from "../comments.ts";
import { act, actions, artifactFor } from "../data.ts";
import { type BottomButtons, bottomButtons, DIFF_BUDGET, diffView, pendingView, reportView, type Route } from "../model.ts";
import { savePrefs } from "../prefs.ts";
import { back, blockedFor, diffPrefs, drafts, draftSends, go, render, type Spec, specKey, state, store, top } from "../state.ts";
import { confirmAsk, haptic, useBottomButtons } from "../tg.ts";
import { agoText, banner, blocksView, h, icon, ICONS, pill } from "../ui/dom.ts";
import { header, networkBanner, pendingLine } from "../ui/parts.ts";
import { closeSheet, openSheet, sheet } from "../ui/sheets.ts";
import { DIFF_ORDER_TOO_LONG, diffOrderBody, leadFallback } from "../../shared/diff-order.ts";
import { ACTION_TEXT_MAX, type DiffArtifact, type ReportArtifact } from "../../shared/snapshot.ts";

// MA-R1: the report and diff screens, the diff's draft comments (MA-2), and the view's context action (M3).
export function reportScreen(route: Extract<Route, { view: "report" }>): HTMLElement[] {
  const spec: Spec = { what: "report", child: route.child, eventAt: route.at };
  const { artifact, key } = artifactFor<ReportArtifact>(route.id, spec);
  if (!artifact) return [header("Report", route.child), networkBanner(route.id)!, fetching(route.id, spec, key, 5)].filter(Boolean) as HTMLElement[];
  const view = reportView(artifact);
  const gate = gateOf(route);
  return [
    h("header", { class: "head", "data-key": "head" },
      h("p", { class: "eyebrow" }, `${route.child}${view.order ? ` · ${view.order}` : ""} · `, agoText(artifact.at)),
      h("h1", { tabindex: "-1", class: "report-title" }, view.title),
      h("div", { class: "report-meta" }, pill(view.status, `pill-status tone-bg-${view.tone}`), view.ref && h("span", { class: "mono" }, view.ref))),
    networkBanner(route.id)!,
    gate ? pendingLine(gate.key) : null,
    h("article", { class: "card report", "data-key": "report" }, view.sections.map((section, i) =>
      h("section", { class: "report-section", "data-key": `r${i}` }, section.heading ? h("h2", {}, section.heading) : null, blocksView(section.blocks)))),
    actionBar(route),
  ].filter(Boolean) as HTMLElement[];
}

/** The diff viewer's state per diff: files the user expanded or folded, lines allowed, and the user's wrap and size. */
const diffState = new Map<string, { expanded: Set<string>; folded: Set<string>; budget: number }>();

export function diffScreen(route: Extract<Route, { view: "diff" }>): HTMLElement[] {
  const spec: Spec = { what: "diff", child: route.child, commit: route.commit };
  const { artifact, key } = artifactFor<DiffArtifact>(route.id, spec);
  if (!artifact) return [header("Diff", `${route.child} · ${route.commit.slice(0, 7)}`), networkBanner(route.id)!, fetching(route.id, spec, key, 8)].filter(Boolean) as HTMLElement[];
  const local = diffState.get(key) ?? { expanded: new Set<string>(), folded: new Set<string>(), budget: DIFF_BUDGET };
  diffState.set(key, local);
  const view = diffView(artifact, local.expanded, local.budget);
  const gate = gateOf(route);
  // MA-2: this diff's draft comments, and what sending them would do.
  const dkey = draftsKey(route.id, route.child, artifact.commit);
  drafts.load(dkey);
  const set = drafts.get(dkey);
  const row = state.sessions.get(route.id)?.data?.children.find((item) => item.name === route.child);
  // Lead's note: the older-commit warning once there is a draft on this diff (and in the send's confirm).
  const older = olderCommit(artifact.commit, row?.commit, set?.comments.length ?? 0);
  const sendKey = `${route.id}:difforder:${dkey}`;
  const blocked = set ? blockedFor(route.id) : undefined;
  return [
    h("header", { class: "head", "data-key": "head" },
      h("p", { class: "eyebrow" }, `${route.child} · ${artifact.base ? `${artifact.base}…` : ""}${artifact.commit.slice(0, 7)}`),
      h("h1", { tabindex: "-1" }, "Diff"),
      h("p", { class: "sub" }, h("span", { class: "add-text" }, `+${view.summary.added}`), " ", h("span", { class: "del-text" }, `−${view.summary.removed}`), ` · ${view.summary.files} file${view.summary.files === 1 ? "" : "s"}`)),
    networkBanner(route.id)!,
    gate ? pendingLine(gate.key) : null,
    actions.tracked.has(sendKey) ? h("div", { "data-key": "send-outcome" }, pendingLine(sendKey)) : null,
    view.banner ? banner("warn", `✂️ ${view.banner}`, "trunc") : null,
    older ? banner("warn", `🕰 ${older}`, "older") : null,
    set && !row?.canOrder ? banner("dim", `💤 ${route.child} isn't running: your comments go to the lead instead.`, "to-lead") : null,
    set && blocked ? banner("dim", `Sending is off: ${blocked}`, "send-off") : null,
    !drafts.ready(dkey) ? h("div", { class: "banner banner-warn", role: "status", "data-key": "drafts-waiting" }, h("span", {}, "Waiting for Telegram storage… Comments can't be saved until it answers. "),
      h("button", { class: "link", "data-act": "drafts-retry", "data-key-ref": dkey }, "Retry"),
      drafts.stuck(dkey) ? h("button", { class: "link", "data-act": "drafts-device-only", "data-key-ref": dkey }, "Use on this device only") : null)
      : drafts.note(dkey) || draftNotes.get(dkey) ? banner("warn", (draftNotes.get(dkey) ?? drafts.note(dkey))!, "draft-note") : null,
    h("div", { class: "diff-tools", role: "group", "aria-label": "Display", "data-key": "tools" },
      h("button", { class: "chip-btn", "data-act": "diff-wrap", "aria-pressed": String(diffPrefs.wrap) }, "↩ Wrap"),
      h("button", { class: "chip-btn", "data-act": "diff-size", "data-delta": "-1", "aria-label": "Smaller text", disabled: diffPrefs.size <= 10 }, "A−"),
      h("button", { class: "chip-btn", "data-act": "diff-size", "data-delta": "1", "aria-label": "Larger text", disabled: diffPrefs.size >= 18 }, "A+")),
    h("ul", { class: "card diff-list", role: "list", "data-key": "list" }, view.list.map((row, i) =>
      h("li", {}, h("button", { class: "diff-list-row", "data-act": "jump", "data-target": `df-${i}` },
        h("span", { class: "mono diff-list-file" }, row.file),
        row.binary ? h("span", { class: "hint" }, "binary") : [h("span", { class: "add-text" }, `+${row.added}`), h("span", { class: "del-text" }, `−${row.removed}`)],
        h("span", { class: "bar", "aria-hidden": "true" }, Array.from({ length: 5 }, (_, k) => h("i", { class: k < row.plus ? "p" : k < row.plus + row.minus ? "m" : "" }))))))),
    h("div", { class: `diff-files${diffPrefs.wrap ? " wrap" : ""}`, "data-key": "files" }, view.files.map((file, i) => {
      const folded = local.folded.has(file.file);
      const body = file.binary ? h("p", { class: "hint dnote" }, "Binary file: not shown.")
        : file.statOnly ? h("p", { class: "hint dnote" }, "Too large to include: the stat only.")
        : file.collapsed ? h("button", { class: "dmore", "data-act": "expand-file", "data-file": file.file }, `Large file: show its ${file.lines} lines`)
        : hunksView(file.file, file.hunks, file.shown, set);
      return h("section", { class: "dfile", id: `df-${i}`, "data-key": file.file },
        h("button", { class: "dfile-head", "data-act": "fold-file", "data-file": file.file, "aria-expanded": String(!folded) },
          h("span", { class: "mono dfile-name" }, file.file), h("span", { class: "add-text" }, `+${file.added}`), h("span", { class: "del-text" }, `−${file.removed}`),
          h("span", { class: `chevron${folded ? "" : " open"}` }, icon(ICONS.chevron))),
        folded ? null : body);
    })),
    view.more > 0 ? h("button", { class: "btn btn-quiet dshow", "data-act": "diff-more", "data-key-ref": key, "data-key": "more" }, `Show ${Math.min(view.more, DIFF_BUDGET)} more lines (${view.more} left)`) : null,
    actionBar(route),
  ].filter(Boolean) as HTMLElement[];
}

/**
 * A file's hunks, the first `shown` lines. MA-2: each line's number is a button (Comment on it: a tap, the keyboard,
 * a screen reader); a long press on the line does the same; a line's draft comment shows under it, with a dot.
 */
function hunksView(file: string, hunks: DiffArtifact["files"][number]["hunks"], shown: number, set: DraftSet | undefined): HTMLElement {
  let left = shown;
  const numbered = numberLines(hunks);
  return h("div", { class: "dhunks" }, hunks.map((hunk, index) => {
    if (left <= 0) return null;
    const lines = numbered.filter((line) => line.hunk === index).slice(0, left);
    left -= lines.length;
    return h("div", { class: "dhunk" }, h("div", { class: "dhh mono" }, hunk.header),
      lines.map((line) => {
        const draft = set?.comments.find((item) => item.file === file && item.anchor === line.anchor);
        const where = `${file} line ${line.line}${line.t === "-" ? " (removed)" : ""}`;
        return [
          h("div", { class: `dl ${line.t === "+" ? "add" : line.t === "-" ? "del" : "ctx"}${draft ? " commented" : ""}`, "data-file": file, "data-anchor": line.anchor, "data-key": line.anchor },
            h("button", { class: "dnum", "data-act": "comment", "data-file": file, "data-anchor": line.anchor, "aria-label": `${draft ? "Edit the comment on" : "Comment on"} ${where}` }, String(line.line)),
            h("span", { class: "dsign", "aria-hidden": "true" }, line.t), h("span", { class: "dtext" }, line.s)),
          draft && h("div", { class: "dcomment", "data-key": `c-${line.anchor}` },
            h("span", { class: "dcomment-dot", "aria-hidden": "true" }),
            h("p", { class: "dcomment-note" }, h("span", { class: "sr" }, `Your comment on ${where}: `), draft.note),
            h("div", { class: "dcomment-actions" },
              h("button", { class: "link", "data-act": "comment", "data-file": file, "data-anchor": line.anchor, "aria-label": `Edit the comment on ${where}` }, "Edit"),
              h("button", { class: "link danger", "data-act": "comment-delete", "data-file": file, "data-anchor": line.anchor, "aria-label": `Delete the comment on ${where}` }, "Delete"))),
        ];
      }));
  }));
}

/** Why a send was refused (too long). */
const draftNotes = new Map<string, string>();
/** rv-46: a send of this diff's comments still on its way: no second one. */
const sendingDrafts = (sendKey: string) => {
  const tracked = actions.tracked.get(sendKey);
  return !!tracked && !pendingView(tracked).settled;
};
/** The comment sheet for a diff line: the line with ±2 around it; its draft to edit, if it has one. */
export function openComment(el: HTMLElement): void {
  const route = top();
  if (route.view !== "diff") return;
  const artifact = store.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }), "diff") as DiffArtifact | undefined;
  const file = artifact?.files.find((item) => item.file === el.dataset.file);
  if (!artifact || !file) return;
  const lines = numberLines(file.hunks);
  const line = lines.find((item) => item.anchor === el.dataset.anchor);
  if (!line) return;
  const key = draftsKey(route.id, route.child, artifact.commit);
  const draft = drafts.get(key)?.comments.find((item) => item.file === file.file && item.anchor === line.anchor);
  haptic("selection");
  openSheet({
    target: { kind: "comment", file: file.file, anchor: line.anchor, line: line.line, editing: !!draft }, sessionId: route.id, key: `${route.id}:comment`, text: draft?.note ?? "", opener: el,
    quote: quoteContext(lines, line.anchor), draft: { key, child: route.child, t: line.t, s: line.s },
  });
}
/** Send the drafts: one order to the child (or, when it isn't running, a steer to the lead), after a confirm. */
async function sendComments(route: Extract<Route, { view: "diff" }>): Promise<void> {
  const artifact = store.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }), "diff") as DiffArtifact | undefined;
  if (!artifact) return;
  const key = draftsKey(route.id, route.child, artifact.commit);
  const set = drafts.get(key);
  const sendKey = `${route.id}:difforder:${key}`;
  if (!set || sendingDrafts(sendKey)) return;
  const blocked = blockedFor(route.id);
  if (blocked) return void haptic("error");
  const row = state.sessions.get(route.id)?.data?.children.find((item) => item.name === route.child);
  const toLead = !row?.canOrder;
  // In the diff's order: by file, then line.
  const order = new Map(artifact.files.map((file, i) => [file.file, i]));
  const comments = [...set.comments].sort((a, b) => (order.get(a.file) ?? 0) - (order.get(b.file) ?? 0) || a.line - b.line);
  const body = diffOrderBody({ commit: artifact.commit, comments });
  const text = "text" in body ? (toLead ? leadFallback(route.child, body.text) : body.text) : "";
  if (!text || text.length > ACTION_TEXT_MAX) {
    draftNotes.set(key, DIFF_ORDER_TOO_LONG);
    haptic("error");
    return render();
  }
  draftNotes.delete(key);
  const older = olderCommit(artifact.commit, row?.commit, comments.length) ? row?.commit : undefined;
  if (!(await confirmAsk(diffConfirmText({ child: route.child, commit: artifact.commit, comments, toLead, ...(older ? { older } : {}) })))) return;
  // The confirm waited: still not sending, still these comments.
  if (sendingDrafts(sendKey) || drafts.get(key) !== set) return;
  const n = `${comments.length} comment${comments.length === 1 ? "" : "s"}`;
  const sending = act(sendKey, route.id, toLead ? { kind: "steer", text } : { kind: "order", child: route.child, text }, toLead ? `${n} to the lead` : `${n} to ${route.child}`);
  const id = actions.tracked.get(sendKey)?.id;
  if (id) draftSends.set(sendKey, { key, id, comments: comments.map((item) => ({ ...item })) });
  render();
  await sending;
}

// ── M3: the view's context action: Telegram's BottomButton and SecondaryButton (else a bar of our own) ──
/** The view's buttons, and (rv-44) the exact gate card they decide: a click acts on that card's ref only. */
export function bottomFor(route: Route): BottomButtons & { gateKey?: string } {
  if (route.view !== "report" && route.view !== "diff") return {};
  const gate = gateOf(route);
  const pending = gate && actions.tracked.get(gate.key);
  const gateOpen = gate?.action && !pending ? { ref: gate.action.ref, ...(gate.commit ? { commit: gate.commit } : {}) } : undefined;
  const bound = gateOpen ? { gateKey: gate!.key } : {};
  if (route.view === "report") {
    const report = reportOf(route);
    return { ...bottomButtons(route, { ...(gateOpen ? { gate: gateOpen } : {}), ...(report?.commit ? { commit: report.commit } : {}) }), ...bound };
  }
  const previous = state.stack.at(-2);
  const fromReport = previous?.view === "report" && previous.child === route.child;
  const reportAt = reportAtFor(route);
  const artifact = store.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }), "diff") as DiffArtifact | undefined;
  const dkey = artifact ? draftsKey(route.id, route.child, artifact.commit) : "";
  const comments = artifact ? drafts.get(dkey)?.comments.length ?? 0 : 0;
  const sending = !!artifact && sendingDrafts(`${route.id}:difforder:${dkey}`);
  return { ...bottomButtons(route, { ...(gateOpen ? { gate: gateOpen } : {}), ...(reportAt ? { reportAt } : {}), fromReport, comments, sending }), ...bound };
}

/** Outside Telegram (no BottomButton): the same actions as a bar of our own. */
function actionBar(route: Route): HTMLElement | null {
  if (useBottomButtons()) return null;
  const buttons = bottomFor(route);
  if (!buttons.main && !buttons.secondary) return null;
  return h("div", { class: "composebar actionbar", "data-key": "actionbar" }, h("div", { class: "row-actions" },
    buttons.secondary ? h("button", { class: "btn btn-quiet", "data-act": "bottom", "data-bottom": buttons.secondary.act, "data-gate": buttons.gateKey }, buttons.secondary.text) : null,
    buttons.main ? h("button", { class: "btn btn-primary", "data-act": "bottom", "data-bottom": buttons.main.act, "data-gate": buttons.gateKey }, buttons.main.text) : null));
}

/** A context action, from Telegram's buttons or our own bar; a gate action only on the card the buttons were bound to. */
export async function runBottom(name: string | undefined, gateKey: string | undefined): Promise<void> {
  const route = top();
  if (!name || (route.view !== "report" && route.view !== "diff")) return;
  if (name === "back") return back();
  if (name === "send-comments" && route.view === "diff") return sendComments(route);
  if (name === "open-diff" && route.view === "report") {
    const report = reportOf(route);
    if (report?.commit) go({ view: "diff", id: route.id, child: route.child, commit: report.commit });
    return;
  }
  if (name === "open-report") {
    const at = route.view === "diff" ? reportAtFor(route) : undefined;
    if (at) go({ view: "report", id: route.id, child: route.child, at });
    return;
  }
  // Anything else but a review decision (`sending`: a send on its way) does nothing.
  if (name !== "gate-review" && name !== "gate-skip") return;
  // rv-44: the card the buttons showed for, still this view's own gate; else nothing is decided.
  const gate = gateOf(route);
  if (!gate?.action || gate.key !== gateKey) return;
  const decision = name === "gate-skip" ? "skip" : "review";
  if (decision === "skip" && !(await confirmAsk("Skip the review? The work goes on without one."))) return;
  await act(gate.key, gate.sessionId, { kind: "gate", ref: gate.action.ref, decision }, decision, gate);
}
function reportAtFor(route: Extract<Route, { view: "diff" }>): number | undefined {
  const gate = gateOf(route);
  const row = state.sessions.get(route.id)?.data?.children.find((item) => item.name === route.child);
  return gate?.commit?.startsWith(route.commit) ? gate.reportAt : row?.commit?.startsWith(route.commit) ? row.reportAt : undefined;
}

export const diffHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "expand-file": (el) => {
    const route = top();
    if (route.view !== "diff") return;
    diffState.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }))?.expanded.add(el.dataset.file!);
    render();
  },
  "fold-file": (el) => {
    const route = top();
    if (route.view !== "diff") return;
    const local = diffState.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }));
    if (!local) return;
    if (local.folded.has(el.dataset.file!)) local.folded.delete(el.dataset.file!);
    else local.folded.add(el.dataset.file!);
    haptic("selection");
    render();
  },
  "diff-more": (el) => {
    const local = diffState.get(el.dataset.keyRef!);
    if (!local) return;
    local.budget += DIFF_BUDGET;
    render();
  },
  "diff-wrap": () => {
    diffPrefs.wrap = !diffPrefs.wrap;
    savePrefs();
    render();
  },
  "diff-size": (el) => {
    diffPrefs.size = Math.min(18, Math.max(10, diffPrefs.size + Number(el.dataset.delta)));
    savePrefs();
    render();
  },
  bottom: (el) => runBottom(el.dataset.bottom, el.dataset.gate),
  "drafts-retry": (el) => drafts.retry(el.dataset.keyRef!),
  "drafts-device-only": (el) => drafts.useDeviceOnly(el.dataset.keyRef!),
  comment: (el) => openComment(el),
  "comment-delete": async (el) => {
    const route = top();
    if (route.view !== "diff") return;
    const artifact = store.get(specKey(route.id, { what: "diff", child: route.child, commit: route.commit }), "diff") as DiffArtifact | undefined;
    if (!artifact || !(await confirmAsk("Delete this comment?"))) return;
    const key = draftsKey(route.id, route.child, artifact.commit);
    if (sheet) closeSheet();
    drafts.set(key, removeDraft(drafts.get(key), el.dataset.file!, el.dataset.anchor!, Date.now()));
  },
};
