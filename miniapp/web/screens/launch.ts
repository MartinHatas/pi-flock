import { act, actions } from "../data.ts";
import { applyTemplate, canWorktree, launchBody, launchConfirmText, type LaunchDraft, launchFormView, newDraft, setProfile } from "../launch.ts";
import { type Route } from "../model.ts";
import { back, blockedFor, go, launchTracks, render, state, top } from "../state.ts";
import { confirmAsk } from "../tg.ts";
import { emptyState, h, root, skeleton } from "../ui/dom.ts";
import { header, networkBanner, offlineBanner, pendingLine } from "../ui/parts.ts";
import { guard } from "../ui/sheets.ts";
import { LAUNCH_SECTIONS, type LaunchOptions, type LaunchSection } from "../../shared/launch.ts";
import { type Snapshot } from "../../shared/snapshot.ts";

// MA-R1: the New child form (MA-8) and its requests on their way.
// ── MA-8: launch a child, through the lead (launch.ts: the form's model) ──
/** The form's drafts, by session (until sent or the app closes); the requests on their way, by session. */
const launchDrafts = new Map<string, LaunchDraft>();
function launchOptionsOf(id: string): LaunchOptions | undefined {
  return state.sessions.get(id)?.data?.launch;
}
function draftOf(id: string): LaunchDraft | undefined {
  const options = launchOptionsOf(id);
  if (!options) return undefined;
  if (!launchDrafts.has(id)) launchDrafts.set(id, newDraft(options));
  return launchDrafts.get(id);
}
function editLaunch(change: (draft: LaunchDraft) => LaunchDraft, redraw = true): void {
  const route = top();
  if (route.view !== "launch") return;
  const draft = draftOf(route.id);
  if (!draft) return;
  launchDrafts.set(route.id, change(draft));
  if (redraw) render();
  else syncLaunchForm(route.id);
}
export function launchScreen(route: Extract<Route, { view: "launch" }>): HTMLElement[] {
  const snapshot = state.sessions.get(route.id)?.data;
  const options = snapshot?.launch;
  const draft = draftOf(route.id);
  if (!snapshot || !options || !draft) return [header("New child"), snapshot ? emptyState("🚫", "This lead takes no launch requests", "It needs Telegram input on (an M2 lead).") : skeleton(4)];
  const view = launchFormView(draft, options, snapshot.children.map((child) => child.name));
  const blocked = blockedFor(route.id);
  const field = (id: string, label: string, control: HTMLElement, hint?: string) => h("div", { class: "launch-field", "data-key": id }, h("label", { class: "field-label", for: id }, label), control, hint && h("p", { class: "hint" }, hint));
  return [
    header("New child", `Asks the lead of ${snapshot.title}: it decides and launches, with its approval.`),
    (networkBanner(route.id) ?? offlineBanner(route.id))!,
    h("section", { class: "card launch-form", "aria-label": "New child", "data-key": "form" },
      field("launch-profile", "Profile", h("select", { id: "launch-profile", class: "field", "data-launch": "profile" }, options.profiles.map((profile) => h("option", { value: profile.name }, profile.description ? `${profile.name} — ${profile.description}` : profile.name)))),
      field("launch-cwd", "Working dir", h("select", { id: "launch-cwd", class: "field", "data-launch": "cwd" }, options.cwds.map((cwd) => h("option", { value: cwd.key }, cwd.path))), "The session's recent dirs; the lead sees the real path."),
      h("button", { class: "switch-row", role: "switch", "aria-checked": String(draft.worktree), "data-act": "launch-worktree", "data-key": "worktree", disabled: !canWorktree(draft.profile, options) && !draft.worktree, "aria-describedby": "worktree-help" },
        h("span", {}, "In a new worktree"), h("span", { class: `toggle${draft.worktree ? " on" : ""}`, "aria-hidden": "true" })),
      h("p", { class: "hint", id: "worktree-help", "data-key": "worktree-help" }, canWorktree(draft.profile, options) ? "A checkout of its own, from committed HEAD." : `${draft.profile} works where it's started: no worktree.`),
      field("launch-name", "Name (optional)", h("input", { id: "launch-name", class: "field", "data-launch": "name", maxlength: "48", autocomplete: "off", autocapitalize: "none", spellcheck: "false", placeholder: "lowercase, e.g. odds-fix" })),
      h("div", { class: "launch-field", "data-key": "templates" }, h("p", { class: "field-label", id: "tpl-label" }, "Template"),
        h("div", { class: "filter-row", role: "group", "aria-labelledby": "tpl-label" }, options.templates.map((template) =>
          h("button", { class: "chip-btn", "data-act": "launch-template", "data-template": template.id, "aria-pressed": String(draft.template === template.id), "data-key": template.id }, template.label)))),
      LAUNCH_SECTIONS.map((section) => field(`launch-${section}`, section === "Goal" ? "Goal (required)" : section,
        h("textarea", { id: `launch-${section}`, class: "field launch-text", rows: section === "Goal" ? "2" : "3", "data-launch": "section", "data-section": section }))),
      h("p", { class: "sheet-help", "data-key": "help" }, h("span", { class: "launch-problem", role: "status" }, view.problems[0] ?? ""), h("span", { class: `sheet-count launch-count${view.over ? " over" : ""}` }, view.count)),
      blocked ? h("p", { class: "hint", "data-key": "blocked" }, blocked) : null,
      h("button", { class: "btn btn-primary launch-send", "data-act": "launch-send", disabled: !view.canSend || !!blocked, "data-key": "send" }, "Ask the lead to launch"),
      h("p", { class: "hint", "data-key": "how" }, "A request, not a launch: the lead checks it against its goal and rules and launches with its approval dialog (it shows in Needs you). Biometrics or a hold confirm it here.")),
  ].filter(Boolean) as HTMLElement[];
}
/** The form's fields from the draft (a render keeps nodes, not what is typed in them), and its count and first problem. */
export function syncLaunchForm(id: string): void {
  const draft = launchDrafts.get(id);
  const options = launchOptionsOf(id);
  const snapshot = state.sessions.get(id)?.data;
  if (!draft || !options || !snapshot) return;
  const set = (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null, value: string) => {
    if (el && el.value !== value) el.value = value;
  };
  set(root.querySelector<HTMLSelectElement>("#launch-profile"), draft.profile);
  set(root.querySelector<HTMLSelectElement>("#launch-cwd"), draft.cwdKey);
  set(root.querySelector<HTMLInputElement>("#launch-name"), draft.name);
  for (const area of root.querySelectorAll<HTMLTextAreaElement>("textarea[data-section]")) set(area, draft.sections[area.dataset.section as LaunchSection]);
  const view = launchFormView(draft, options, snapshot.children.map((child) => child.name));
  const count = root.querySelector<HTMLElement>(".launch-count");
  if (count) {
    count.textContent = view.count;
    count.classList.toggle("over", view.over);
  }
  const problem = root.querySelector<HTMLElement>(".launch-problem");
  if (problem) problem.textContent = view.problems[0] ?? "";
  const send = root.querySelector<HTMLButtonElement>(".launch-send");
  if (send) send.disabled = !view.canSend || !!blockedFor(id);
}
/** MA-R1: the form's input listener (the shell calls it in the boot order). */
export function initLaunch(): void {
  root.addEventListener("input", (event) => {
    const el = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    const what = el.dataset?.launch;
    if (!what) return;
    if (what === "profile") editLaunch((draft) => setProfile(draft, el.value, launchOptionsOf(top().view === "launch" ? (top() as { id: string }).id : "")));
    else if (what === "cwd") editLaunch((draft) => ({ ...draft, cwdKey: el.value }), false);
    else if (what === "name") editLaunch((draft) => ({ ...draft, name: el.value }), false);
    else if (what === "section") editLaunch((draft) => ({ ...draft, sections: { ...draft.sections, [el.dataset.section as LaunchSection]: el.value } }), false);
  });
}
/** Ask the lead, past the guard (MA-6: a launch is risky); then back to the session, the request tracked there. */
async function sendLaunch(): Promise<void> {
  const route = top();
  if (route.view !== "launch") return;
  const id = route.id;
  const draft = launchDrafts.get(id);
  const options = launchOptionsOf(id);
  const snapshot = state.sessions.get(id)?.data;
  if (!draft || !options || !snapshot || !launchFormView(draft, options, snapshot.children.map((child) => child.name)).canSend) return;
  const texts = { confirm: launchConfirmText(draft, options), reason: `Launch ${draft.profile}` };
  if (!(await guard("launch", texts.confirm, texts.reason))) return;
  const body = launchBody(draft);
  const key = `${id}:launch:${Date.now()}`;
  const said = `launch request (${draft.profile})`;
  void act(key, id, body, said, undefined, texts);
  launchTracks.add(id, { key, profile: draft.profile, ...(body.name ? { name: body.name } : {}), at: Date.now(), known: snapshot.children.map((child) => child.name) });
  launchDrafts.delete(id);
  back();
}
/** The session's requests on their way: the action's outcome, then whether the lead launched it. */
export function launchTracksView(id: string, snapshot: Snapshot): HTMLElement | null {
  const tracks = launchTracks.rows(id, snapshot, Date.now());
  if (!tracks.length) return null;
  return h("div", { class: "stack launch-tracks", "data-key": "launch-tracks" }, tracks.map((track) => {
    const pending = actions.tracked.get(track.key);
    const follow = track.follow;
    return h("section", { class: "card launch-track", "aria-label": "Launch request", "data-key": track.key },
      h("p", { class: "launch-track-title" }, `🚀 Launch request · ${track.profile}${track.name ? ` · ${track.name}` : ""}`),
      pending ? pendingLine(track.key) : track.sent ? h("p", { class: "hint", "data-key": "sent" }, "✓ sent to the lead") : null,
      follow?.state === "launched" ? h("div", { class: "outcome outcome-ok", role: "status", "data-key": "follow" }, h("span", {}, `launched ✓ ${follow.child} `),
        h("button", { class: "link", "data-act": "open-child", "data-id": id, "data-child": follow.child }, "Open"))
        : follow?.state === "late" ? h("p", { class: "hint", "data-key": "follow" }, "Not launched yet: ask the lead (Lead tab).")
        : follow ? h("p", { class: "hint", "data-key": "follow" }, "Waiting for the lead's launch: its approval shows in Needs you.") : null);
  }));
}

export const launchHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  // MA-8: the "New child" form and its controls (inputs: the listener after the handlers).
  "open-launch": (el) => go({ view: "launch", id: el.dataset.id! }),
  "launch-worktree": () => editLaunch((draft) => {
    const route = top();
    // rv-53: only for a profile that can have one (the switch is off and disabled otherwise).
    if (!draft.worktree && !canWorktree(draft.profile, route.view === "launch" ? launchOptionsOf(route.id) : undefined)) return draft;
    return { ...draft, worktree: !draft.worktree, worktreeTouched: true };
  }),
  "launch-template": async (el) => {
    const route = top();
    const options = route.view === "launch" ? state.sessions.get(route.id)?.data?.launch : undefined;
    const template = options?.templates.find((item) => item.id === el.dataset.template);
    const draft = route.view === "launch" ? launchDrafts.get(route.id) : undefined;
    if (!options || !template || !draft) return;
    if (launchFormView(draft, options, []).dirty && !(await confirmAsk(`Replace the work order with the ${template.label} template?`))) return;
    editLaunch((current) => applyTemplate(current, template));
  },
  "launch-send": () => void sendLaunch(),
};
