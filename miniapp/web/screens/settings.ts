import { type Chip, CHIPS_MAX, moveChip, removeChip, resetChips, TARGET_LABEL } from "../chips.ts";
import { act, actions, removeSessions, removing } from "../data.ts";
import { offlineIds } from "../forget.ts";
import { actBlocked, budgetBanner, budgetView, fixFor, type FixId, flockSettingsView, healthView, notifyConfirmText, notifySaid, notifyView, quietDraft, settingConfirmText, takesActions } from "../model.ts";
import { blockedFor, cacheSoon, chipStore, deviceCache, health, isCached, loadedSessions, openMetrics, render, state, summaryOf } from "../state.ts";
import { confirmAsk, haptic, tg } from "../tg.ts";
import { banner, h, icon, ICONS, root } from "../ui/dom.ts";
import { header, pendingLine } from "../ui/parts.ts";
import { biometric, closeSheet, openSheet } from "../ui/sheets.ts";
import { showToast } from "../ui/toast.ts";
import { type NotifyChange, type NotifyKind, type NotifyMode, type QuietHours } from "../../shared/notify.ts";
import { BUILD_ID, type SettingName } from "../../shared/snapshot.ts";

// MA-R1: Settings: quick actions, Safety, each session's Flock switches, notifications, budget and worktrees link,
// Health and its Fix this (MA-18).
/** What the device offers, for Settings. */
function biometricNote(): string {
  const bio = biometric();
  if (!bio) return "This Telegram has no biometrics: approvals and answers then ask for a confirm. Close and stop always need a confirm and a 1.5 s hold.";
  if (!bio.isInited || !bio.isBiometricAvailable) return "No biometrics on this device: approvals and answers then ask for a confirm. Close and stop always need a confirm and a 1.5 s hold.";
  if (bio.isAccessRequested && !bio.isAccessGranted) return "Biometrics are turned off for Flock in Telegram's settings: a confirm (and a hold for close and stop) instead.";
  return "Decline, stop and close always ask for your fingerprint or face (a confirm and a 1.5 s hold without them). On: approvals and answers too. A check on this phone only: Pi trusts Telegram's signed sign-in and the pairing.";
}
function openChipEditor(chip: Chip | undefined, opener: HTMLElement): void {
  const edit = chip ?? { id: `c${Date.now().toString(36)}`, label: "", text: "", target: "lead" as const };
  openSheet({ target: { kind: "steer" }, sessionId: "", key: "chip-edit", text: edit.text, opener, chip: { chip: { ...edit }, isNew: !chip } });
}

// ── MA-18: "Fix this": what to do about a failing Health check (instructions only: nothing is set up remotely) ──
export const fixRoot = document.getElementById("fix")!;
let fixOpener: HTMLElement | undefined;
function openFix(id: FixId, opener?: HTMLElement): void {
  const fix = fixFor(id);
  fixOpener = opener;
  fixRoot.replaceChildren(h("div", { class: "sheet-backdrop fix-backdrop", "data-act": "fix-close" },
    h("section", { class: "sheet fix", role: "dialog", "aria-modal": "true", "aria-labelledby": "fix-title" },
      h("h2", { id: "fix-title", class: "sheet-title" }, fix.title),
      h("ol", { class: "fix-steps" }, fix.steps.map((line) => h("li", {}, line.split(/(\/fl telegram setup|\/fl telegram on|\/reload)/).map((part, i) => (i % 2 ? h("code", {}, part) : part))))),
      h("button", { class: "btn btn-primary", "data-act": "fix-close", id: "fix-done" }, "Done"))));
  fixRoot.hidden = false;
  document.body.classList.add("sheet-open");
  root.inert = true;
  tg?.BackButton?.show();
  fixRoot.querySelector<HTMLElement>("#fix-done")!.focus();
}
export function closeFix(): void {
  if (fixRoot.hidden) return;
  fixRoot.hidden = true;
  fixRoot.replaceChildren();
  document.body.classList.remove("sheet-open");
  root.inert = false;
  render();
  fixOpener?.focus({ preventScroll: true });
  fixOpener = undefined;
}
/** MA-R1: Fix this's listeners (the shell calls it in the boot order). */
export function initFix(): void {
  fixRoot.addEventListener("click", (event) => {
    const el = (event.target as HTMLElement).closest<HTMLElement>("[data-act=fix-close]");
    if (el && (el.id === "fix-done" || event.target === el)) closeFix();
  });
  fixRoot.addEventListener("keydown", (event) => event.key === "Escape" && closeFix());
}

// ── MA-9: Settings › Flock (model.ts flockSettingsView: the values are the snapshot's, never what was asked) ──
function flockSettingsCards(): HTMLElement[] {
  return loadedSessions().filter(({ summary, snapshot }) => summary.online && snapshot).map(({ summary, snapshot }) => {
    const id = summary.sessionId;
    const blocked = actBlocked(summary.online, state.network, takesActions(snapshot), isCached(id));
    return h("section", { class: "card settings flock-settings", "aria-label": `Flock · ${summary.title}`, "data-key": `flock-${id}` },
      h("h2", {}, `Flock · ${summary.title}`),
      flockSettingsView(snapshot!).map((row) => {
        const key = `${id}:setting:${row.name}`;
        const off = row.disabled ?? blocked ?? (row.value === undefined ? "this Pi doesn't say (update pi-flock)" : undefined);
        const control = row.kind === "toggle"
          ? h("button", { class: "switch-row", role: "switch", "aria-checked": row.value === undefined ? "mixed" : String(row.value === "on"), "data-act": "setting", "data-id": id, "data-name": row.name, "data-value": row.value === "on" ? "off" : "on", disabled: !!off, "data-key": "control" },
            h("span", {}, row.label), h("span", { class: `toggle${row.value === "on" ? " on" : ""}`, "aria-hidden": "true" }))
          : h("div", { class: "setting-choice", "data-key": "control" },
            h("p", { class: "setting-label", id: `lbl-${id}-${row.name}` }, row.label, h("span", { class: "hint" }, row.value === undefined ? " · unknown" : row.current ? ` · ${row.current}` : "")),
            h("div", { class: "filter-row", role: "group", "aria-labelledby": `lbl-${id}-${row.name}` }, row.options.map((option) =>
              h("button", { class: "chip-btn", "data-act": "setting", "data-id": id, "data-name": row.name, "data-value": option, "aria-pressed": String(row.value === option), disabled: !!off, "data-key": option }, option))));
        return h("div", { class: "setting-row", "data-key": row.name }, control,
          h("p", { class: "hint setting-hint", "data-key": "hint" }, off ?? row.hint),
          actions.tracked.has(key) ? h("div", { "data-key": "outcome" }, pendingLine(key)) : null);
      }));
  });
}
async function changeSetting(el: HTMLElement): Promise<void> {
  const id = el.dataset.id!;
  const name = el.dataset.name as SettingName;
  const value = el.dataset.value!;
  const snapshot = state.sessions.get(id)?.data;
  const row = snapshot && flockSettingsView(snapshot).find((item) => item.name === name);
  if (!row || row.value === value || row.disabled) return;
  // Easily undone, so a confirm only (no second factor); review off and telegram off warn in it.
  const confirm = settingConfirmText(name, value, summaryOf(id)?.title ?? snapshot!.title);
  if (!(await confirmAsk(confirm))) return;
  // rv-54: kept with it: Retry asks this again.
  await act(`${id}:setting:${name}`, id, { kind: "setting", name, value }, `${name} ${value}`, undefined, { confirm, reason: `${name} ${value}` });
}

// ── MA-12: Settings › Notifications (model.ts notifyView: what Pi applies, read from the snapshot) ──
const deviceTz = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
})();
const allZones = (): string[] => {
  try {
    return (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    return [];
  }
};
/** Quiet hours being edited, per session, until saved or cancelled. */
export const quietDrafts = new Map<string, QuietHours>();
const notifyKey = (id: string, what: string) => `${id}:notify:${what}`;
const sameQuiet = (a: QuietHours | null | undefined, b: QuietHours | null | undefined) => (!a && !b) || (!!a && !!b && a.start === b.start && a.end === b.end && a.tz === b.tz);
// ── MA-14: Usage (model.ts usageView) and Settings › Budget ──
/** The limits being edited, per session (the fields' text), until saved. */
const budgetDrafts = new Map<string, { daily: string; weekly: string }>();
function budgetCards(): HTMLElement[] {
  return loadedSessions().filter(({ summary, snapshot }) => summary.online && snapshot?.cost).map(({ summary, snapshot }) => {
    const id = summary.sessionId;
    const off = actBlocked(summary.online, state.network, takesActions(snapshot), isCached(id));
    const saved = budgetView(snapshot!.cost);
    const draft = budgetDrafts.get(id) ?? saved;
    const key = `${id}:budget`;
    const field = (period: "daily" | "weekly", label: string) => h("label", { class: "budget-field", "data-key": period }, label,
      h("span", { class: "budget-input" }, "$", h("input", { type: "number", inputmode: "decimal", min: "0.01", step: "0.01", class: "field", "data-budget": period, "data-id": id, value: draft[period], placeholder: "none", disabled: !!off })));
    const changed = draft.daily !== saved.daily || draft.weekly !== saved.weekly;
    return h("section", { class: "card settings budget-settings", "aria-label": `Budget · ${summary.title}`, "data-key": `budget-${id}` },
      h("h2", {}, `Budget · ${summary.title}`),
      h("p", { class: "hint", "data-key": "about" }, "A daily and a weekly limit for this session (USD). At 80 % and 100 % Telegram rings once each (Notifications › Budget warnings) and a banner shows here. Empty: no limit."),
      h("div", { class: "budget-fields", "data-key": "fields" }, field("daily", "Daily"), field("weekly", "Weekly")),
      h("div", { class: "row-actions", "data-key": "save" },
        h("button", { class: "btn btn-primary", "data-act": "budget-save", "data-id": id, disabled: !!off || !changed }, "Save budget"),
        h("button", { class: "btn btn-quiet", "data-act": "budget-none", "data-id": id, disabled: !!off || (!saved.daily && !saved.weekly) }, "No budget")),
      off ? h("p", { class: "hint", "data-key": "off" }, off) : null,
      actions.tracked.has(key) ? h("div", { "data-key": "outcome" }, pendingLine(key)) : null);
  });
}
/** Empty is none; anything else a positive amount (else it isn't sent: Pi would refuse it anyway). */
const budgetValue = (text: string): number | null | undefined => {
  if (!text.trim()) return null;
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : undefined;
};
async function saveBudget(id: string, none = false): Promise<void> {
  if (blockedFor(id)) return;
  const saved = budgetView(state.sessions.get(id)?.data?.cost);
  const draft = none ? { daily: "", weekly: "" } : budgetDrafts.get(id) ?? saved;
  const daily = budgetValue(draft.daily);
  const weekly = budgetValue(draft.weekly);
  if (daily === undefined || weekly === undefined) return showToast("A budget is a positive amount in dollars, or empty for none.");
  budgetDrafts.delete(id);
  const said = `budget daily ${daily ?? "none"}, weekly ${weekly ?? "none"}`;
  await act(`${id}:budget`, id, { kind: "budget", daily, weekly }, said);
}
/** MA-R1: the budget fields' listener (the shell calls it in the boot order). */
export function initBudget(): void {
  root.addEventListener("input", (event) => {
    const el = event.target as HTMLInputElement;
    const period = el.dataset?.budget as "daily" | "weekly" | undefined;
    const id = el.dataset?.id;
    if (!period || !id) return;
    const first = !budgetDrafts.has(id);
    budgetDrafts.set(id, { ...(budgetDrafts.get(id) ?? budgetView(state.sessions.get(id)?.data?.cost)), [period]: el.value });
    if (first) render();
    else {
      const card = el.closest(".budget-settings");
      const saved = budgetView(state.sessions.get(id)?.data?.cost);
      const draft = budgetDrafts.get(id)!;
      const save = card?.querySelector<HTMLButtonElement>("[data-act=budget-save]");
      if (save) save.disabled = !!blockedFor(id) || (draft.daily === saved.daily && draft.weekly === saved.weekly);
    }
  });
}
function notifyCards(): HTMLElement[] {
  return loadedSessions().filter(({ summary, snapshot }) => summary.online && snapshot?.notify).map(({ summary, snapshot }) => {
    const id = summary.sessionId;
    const view = notifyView(snapshot!)!;
    const off = view.disabled ?? actBlocked(summary.online, state.network, takesActions(snapshot), isCached(id));
    const editing = quietDrafts.get(id);
    const shown = editing ?? view.quiet;
    const zones = [...new Set([shown?.tz, deviceTz, ...allZones()].filter((zone): zone is string => !!zone))];
    const quietKey = notifyKey(id, "quiet");
    return h("section", { class: "card settings notify-settings", "aria-label": `Notifications · ${summary.title}`, "data-key": `notify-${id}` },
      h("h2", {}, `Notifications · ${summary.title}`),
      h("p", { class: "hint", "data-key": "about" }, "What reaches Telegram: 🔔 ring, 🔕 silent, or off (not sent; this app still shows it)."),
      view.rows.map((row) => {
        const key = notifyKey(id, row.type);
        const lockedOff = row.options.find((option) => option.disabled)?.disabled;
        return h("div", { class: "setting-row", "data-key": row.type },
          h("div", { class: "setting-choice", "data-key": "control" },
            h("p", { class: "setting-label", id: `nl-${id}-${row.type}` }, row.label),
            h("div", { class: "filter-row segmented", role: "radiogroup", "aria-labelledby": `nl-${id}-${row.type}` }, row.options.map((option) =>
              h("button", { class: "chip-btn", role: "radio", "aria-checked": String(row.mode === option.mode), "data-act": "notify", "data-id": id, "data-type": row.type, "data-mode": option.mode,
                disabled: !!(off ?? option.disabled), ...(option.disabled ? { "aria-label": `${option.label}: ${option.disabled}` } : {}), "data-key": option.mode }, option.label)))),
          h("p", { class: "hint setting-hint", "data-key": "hint" }, off ?? (lockedOff ? `${row.hint} It ${lockedOff.replace(/: ring or silent$/, "")}: never off.` : row.hint)),
          actions.tracked.has(key) ? h("div", { "data-key": "outcome" }, pendingLine(key)) : null);
      }),
      h("div", { class: "setting-row quiet-row", "data-key": "quiet" },
        h("button", { class: "switch-row", role: "switch", "aria-checked": String(!!shown), "data-act": "quiet-toggle", "data-id": id, disabled: !!off, "data-key": "control" },
          h("span", {}, "Quiet hours"), h("span", { class: `toggle${shown ? " on" : ""}`, "aria-hidden": "true" })),
        shown ? h("div", { class: "quiet-fields", "data-key": "fields" },
          h("label", { class: "quiet-field", "data-key": "start" }, "From", h("input", { type: "time", class: "field", "data-quiet": "start", "data-id": id, value: shown.start, disabled: !!off })),
          h("label", { class: "quiet-field", "data-key": "end" }, "Until", h("input", { type: "time", class: "field", "data-quiet": "end", "data-id": id, value: shown.end, disabled: !!off })),
          h("label", { class: "quiet-field quiet-tz", "data-key": "tz" }, "Time zone", h("select", { class: "field", "data-quiet": "tz", "data-id": id, disabled: !!off },
            zones.map((zone) => h("option", { value: zone, selected: zone === shown.tz }, zone === deviceTz ? `${zone} (this device)` : zone))))) : null,
        h("p", { class: "hint setting-hint", "data-key": "hint" }, view.quiet ? `Now ${view.quiet.start}–${view.quiet.end} ${view.quiet.tz}: a ring is silent then; answers still work.` : "A ring is silent in these hours; answers still work."),
        editing ? h("div", { class: "row-actions", "data-key": "save" },
          h("button", { class: "btn btn-primary quiet-save", "data-act": "quiet-save", "data-id": id, disabled: !!off || sameQuiet(editing, view.quiet) }, "Save quiet hours"),
          h("button", { class: "btn btn-quiet", "data-act": "quiet-cancel", "data-id": id }, "Cancel")) : null,
        actions.tracked.has(quietKey) ? h("div", { "data-key": "outcome" }, pendingLine(quietKey)) : null));
  });
}
/** One kind's mode: a confirm only when it turns off (Retry asks it again); pending and result on its row. */
async function changeNotify(el: HTMLElement): Promise<void> {
  const id = el.dataset.id!;
  const type = el.dataset.type as NotifyKind;
  const mode = el.dataset.mode as NotifyMode;
  const snapshot = state.sessions.get(id)?.data;
  const row = snapshot && notifyView(snapshot)?.rows.find((item) => item.type === type);
  if (!row || row.mode === mode || row.options.find((option) => option.mode === mode)?.disabled || blockedFor(id)) return;
  const change: NotifyChange = { type, mode };
  const confirm = notifyConfirmText(change, summaryOf(id)?.title ?? snapshot!.title);
  if (confirm && !(await confirmAsk(confirm))) return;
  await act(notifyKey(id, type), id, { kind: "notify", type, mode }, notifySaid(change), undefined, confirm ? { confirm, reason: notifySaid(change) } : undefined);
}
async function saveQuiet(id: string, quiet: QuietHours | null): Promise<void> {
  if (blockedFor(id)) return;
  quietDrafts.delete(id);
  await act(notifyKey(id, "quiet"), id, { kind: "notify", quiet }, notifySaid({ quiet }));
}
/** MA-R1: the quiet hours' fields' listener (the shell calls it in the boot order). */
export function initQuiet(): void {
  root.addEventListener("input", (event) => {
    const el = event.target as HTMLInputElement | HTMLSelectElement;
    const field = el.dataset?.quiet as keyof QuietHours | undefined;
    const id = el.dataset?.id;
    if (!field || !id || !el.value) return;
    const saved = state.sessions.get(id)?.data?.notify?.quiet;
    const draft = { ...quietDraft(quietDrafts.get(id) ?? saved, deviceTz), [field]: el.value };
    const first = !quietDrafts.has(id);
    quietDrafts.set(id, draft);
    if (first) return render();
    const save = el.closest(".notify-settings")?.querySelector<HTMLButtonElement>(".quiet-save");
    if (save) save.disabled = sameQuiet(draft, saved) || !!blockedFor(id);
  });
}

export function settingsScreen(): HTMLElement[] {
  const set = chipStore.get();
  const note = chipStore.note();
  // wo-18: a fresh device edits nothing until Telegram's storage has answered (read-only, with Retry).
  const waiting = !chipStore.ready();
  const full = set.chips.length >= CHIPS_MAX || waiting;
  return [
    header("Settings"),
    waiting ? h("div", { class: "banner banner-warn", role: "status", "data-key": "chips-waiting" }, h("span", {}, "Waiting for Telegram storage… The quick actions can't change until it answers. "),
      h("button", { class: "link", "data-act": "chips-retry" }, "Retry"),
      // rv-49: it failed or didn't answer: keep them on this device until it does.
      chipStore.stuck() ? h("button", { class: "link", "data-act": "chips-device-only" }, "Use on this device only") : null) : note ? banner("warn", note, "chip-note") : null,
    h("section", { class: "card settings", "aria-labelledby": "qa-title", "data-key": "qa" },
      h("h2", { id: "qa-title" }, "Quick actions"),
      h("p", { class: "hint" }, "Chips above the message box: plain text to the lead or a child, through the same steer and order. A tap fills the message; press and hold sends after a confirm."),
      h("button", { class: "switch-row", role: "switch", "aria-checked": String(set.sendNow), "data-act": "chips-send-now", "data-key": "send-now", disabled: waiting },
        h("span", {}, "Chips send immediately"), h("span", { class: `toggle${set.sendNow ? " on" : ""}`, "aria-hidden": "true" })),
      h("ol", { class: "chip-list", "data-key": "list" }, set.chips.map((chip, i) => h("li", { class: "chip-row", "data-key": chip.id },
        h("div", { class: "chip-row-main" },
          h("p", { class: "chip-row-label" }, chip.label, h("span", { class: "pill chip-target" }, TARGET_LABEL[chip.target])),
          h("p", { class: "hint chip-row-text" }, chip.text)),
        h("div", { class: "chip-row-actions" },
          h("button", { class: "icon-btn", "data-act": "chip-move", "data-chip": chip.id, "data-by": "-1", disabled: i === 0 || waiting, "aria-label": `Move ${chip.label} up` }, "↑"),
          h("button", { class: "icon-btn", "data-act": "chip-move", "data-chip": chip.id, "data-by": "1", disabled: i === set.chips.length - 1 || waiting, "aria-label": `Move ${chip.label} down` }, "↓"),
          h("button", { class: "link", "data-act": "chip-edit", "data-chip": chip.id, disabled: waiting, "aria-label": `Edit ${chip.label}` }, "Edit"))))),
      h("div", { class: "row-actions" },
        h("button", { class: "btn btn-primary", "data-act": "chip-edit", disabled: full }, waiting ? "Add a quick action" : full ? `At most ${CHIPS_MAX}` : "Add a quick action"),
        h("button", { class: "btn btn-quiet", "data-act": "chips-reset", disabled: waiting }, "Reset to defaults"))),
    // MA-6: the second confirmation, and the audit trail.
    h("section", { class: "card settings", "aria-labelledby": "safety-title", "data-key": "safety" },
      h("h2", { id: "safety-title" }, "Safety"),
      h("button", { class: "switch-row", role: "switch", "aria-checked": String(!!set.bioApprovals), "data-act": "bio-approvals", "data-key": "bio", disabled: waiting, "aria-describedby": "bio-help" },
        h("span", {}, "Require biometrics for approvals"), h("span", { class: `toggle${set.bioApprovals ? " on" : ""}`, "aria-hidden": "true" })),
      h("p", { id: "bio-help", class: "hint" }, biometricNote()),
      h("button", { class: "nav-row", "data-act": "open-remote", "data-key": "remote" }, h("span", {}, "Remote actions (24 h)"), icon(ICONS.chevron))),
    // MA-9: each online session's switches, as its snapshot says (changed through the lead's own /fl setters).
    ...flockSettingsCards(),
    // MA-12: what rings on Telegram, per online session (kept on its Pi, applied by its publisher).
    ...notifyCards(),
    // MA-14: each online session's budget.
    ...budgetCards(),
    // MA-16: each online session's worktrees.
    ...loadedSessions().filter(({ summary, snapshot }) => summary.online && snapshot?.worktrees).map(({ summary, snapshot }) => h("section", { class: "card settings", "aria-label": `Worktrees · ${summary.title}`, "data-key": `wt-${summary.sessionId}` },
      h("button", { class: "nav-row", "data-act": "open-worktrees", "data-id": summary.sessionId }, h("span", {}, `Worktrees · ${summary.title} (${snapshot!.worktrees!.filter((row) => row.prunable).length} prunable)`), icon(ICONS.chevron)))),
    // MA-19: the offline sessions, removed at once (none offline: no card).
    ((offline) => offline.length ? h("section", { class: "card settings", "aria-labelledby": "offline-title", "data-key": "offline" },
      h("h2", { id: "offline-title" }, "Offline sessions"),
      h("p", { class: "hint" }, "A session whose Pi went quiet stays listed for a day. Removing it is safe: if its Pi comes back, it shows up again."),
      h("div", { class: "row-actions" }, h("button", { class: "btn btn-quiet", "data-act": "clear-offline", disabled: removing.has("*"), "aria-label": `Clear ${offline.length} offline ${offline.length === 1 ? "session" : "sessions"}` }, removing.has("*") ? "Clearing…" : `Clear offline (${offline.length})`))) : null)(offlineIds(state.list)),
    // MA-7: what this app, its relay and each Pi are, and how the data comes in.
    h("section", { class: "card settings", "aria-labelledby": "health-title", "data-key": "health" },
      h("h2", { id: "health-title" }, "Health"),
      h("dl", { class: "health-list" }, healthView({
        relayVersion: health.relayVersion, appBuild: BUILD_ID, live: state.live, reconnects: health.reconnects, roundTrip: health.lastRoundTrip, open: openMetrics,
        // MA-18: a session's own failing checks too (offline, a budget alert), each with "Fix this". rv-63: every listed
        // session, loaded or not ("Pi offline" needs only the list's summary).
        sessions: loadedSessions().map(({ summary, snapshot }) => ({ title: summary.title, loaded: !!snapshot, pi: snapshot?.pi, online: summary.online, ...(budgetBanner(snapshot?.cost) ? { budget: budgetBanner(snapshot?.cost)!.text.replace(/^\S+\s/, "") } : {}) })),
      }).map((row) => h("div", { class: `health-row${row.tone === "warn" ? " warn" : ""}`, "data-key": row.label },
        h("dt", {}, row.label), h("dd", {}, row.value, row.hint && h("span", { class: "hint health-hint" }, row.hint),
          row.fix ? h("button", { class: "link fix-link", "data-act": "open-fix", "data-fix": row.fix, "aria-label": `Fix this: ${row.label}` }, "Fix this") : null)))),
      // MA-15: what this device keeps to open instantly, and how to drop it.
      h("p", { class: "hint", "data-key": "cache-note" }, "To open instantly, this device keeps the last session list and up to 5 opened sessions (as the relay sent them: redacted; never diffs, reports, the conversation or drafts), for this Telegram account only."),
      h("div", { class: "row-actions", "data-key": "cache" }, h("button", { class: "btn btn-quiet", "data-act": "clear-cache" }, "Clear cache"))),
  ].filter(Boolean) as HTMLElement[];
}

/** MA-19: every offline session off the relay; exactly those it names go here (one back meanwhile stays, and is said). */
async function clearOffline(): Promise<void> {
  const asked = offlineIds(state.list);
  if (!asked.length || removing.has("*")) return;
  if (!(await confirmAsk(`Remove the ${asked.length === 1 ? "offline session" : `${asked.length} offline sessions`}? Any whose Pi comes back shows up again.`)) || removing.has("*")) return;
  const outcome = await removeSessions("relay");
  if (outcome.kind !== "removed") {
    haptic("error");
    return showToast("Couldn't clear the offline sessions. Try again.");
  }
  const back = asked.filter((id) => !outcome.ids.includes(id)).length;
  haptic(back ? "warning" : "success");
  showToast(`Removed ${outcome.ids.length} offline ${outcome.ids.length === 1 ? "session" : "sessions"}${back ? `; ${back} came back online: kept` : ""}.`);
}

export const settingsHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "clear-offline": () => clearOffline(),
  setting: (el) => changeSetting(el),
  notify: (el) => changeNotify(el),
  // MA-12: on: edit 22:00–07:30 in the device's zone (Save sends it); off: none (saved) or the draft dropped.
  "clear-cache": async () => {
    for (const timer of cacheSoon.values()) clearTimeout(timer);
    cacheSoon.clear();
    // rv-61: success only once every entry is gone; a failed one stays indexed for the next Clear.
    if (!(await deviceCache.clear())) {
      haptic("error");
      return showToast("Not all of the cache could be cleared: tap Clear cache again.");
    }
    haptic("success");
    showToast("Cache cleared: this device keeps nothing of flock's until the next refresh.");
  },
  "budget-save": (el) => void saveBudget(el.dataset.id!),
  "budget-none": (el) => void saveBudget(el.dataset.id!, true),
  "quiet-toggle": (el) => {
    const id = el.dataset.id!;
    const saved = state.sessions.get(id)?.data?.notify?.quiet;
    if (quietDrafts.has(id) && !saved) quietDrafts.delete(id);
    else if (saved) void saveQuiet(id, null);
    else quietDrafts.set(id, quietDraft(null, deviceTz));
    render();
  },
  "quiet-save": (el) => {
    const draft = quietDrafts.get(el.dataset.id!);
    if (draft) void saveQuiet(el.dataset.id!, draft);
  },
  "quiet-cancel": (el) => {
    quietDrafts.delete(el.dataset.id!);
    render();
  },
  "open-fix": (el) => openFix(el.dataset.fix as FixId, el),
  "bio-approvals": () => void chipStore.set({ ...chipStore.get(), bioApprovals: !chipStore.get().bioApprovals, savedAt: Date.now() }),
  // wo-18: Telegram's storage asked again (a fresh device waits for it before any edit).
  "chips-retry": () => chipStore.retry(),
  "chips-device-only": () => chipStore.useDeviceOnly(),
  "chip-edit": (el) => openChipEditor(chipStore.get().chips.find((chip) => chip.id === el.dataset.chip), el),
  "chip-move": (el) => void chipStore.set(moveChip(chipStore.get(), el.dataset.chip!, Number(el.dataset.by) as -1 | 1, Date.now())),
  "chip-delete": async (el) => {
    if (!(await confirmAsk("Delete this quick action?"))) return;
    closeSheet();
    chipStore.set(removeChip(chipStore.get(), el.dataset.chip!, Date.now()));
  },
  "chips-reset": async () => {
    if (!(await confirmAsk("Reset the quick actions to the defaults? Your own go."))) return;
    chipStore.set(resetChips(chipStore.get(), Date.now()));
  },
  "chips-send-now": () => void chipStore.set({ ...chipStore.get(), sendNow: !chipStore.get().sendNow, savedAt: Date.now() }),
};
