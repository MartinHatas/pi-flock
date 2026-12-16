import { h, root, sheetRoot } from "./dom.ts";
import { showToast } from "./toast.ts";
import { addChip, type Chip, CHIP_LABEL_MAX, CHIP_TARGETS, CHIP_TEXT_MAX, TARGET_LABEL, updateChip, validateChip } from "../chips.ts";
import { type NumberedLine, upsertDraft } from "../comments.ts";
import { act, sendSteer } from "../data.ts";
import { approvalsProtected, type BiometricLike, Hold, HOLD_MS, initBiometrics, secondFactor } from "../guard.ts";
import { type ComposeTarget, composeView, type NeedsCard, takesActions } from "../model.ts";
import { chipStore, drafts, render, state, summaryOf } from "../state.ts";
import { confirmAsk, haptic, supports, tg, useBottomButtons } from "../tg.ts";

// MA-R1: the compose sheet (and the quick-action editor), the second confirmation and its hold-to-confirm, the
// page made inert under them.
// ── Compose sheet ──
/** MA-2 `quote`: a comment's line with ±2 around it; `draft`: where it is kept. */
type Sheet = { target: ComposeTarget; sessionId: string; key: string; text: string; opener?: HTMLElement; card?: NeedsCard; context?: string; quote?: NumberedLine[]; draft?: { key: string; child: string; t: NumberedLine["t"]; s: string };
  /** MA-4: the quick-action editor (Settings): the chip as edited. */
  chip?: { chip: Chip; isNew: boolean } };
export let sheet: Sheet | undefined;
export const sessionBusy = (id: string) => !!state.sessions.get(id)?.data?.lead?.busy;
const sheetView = (open: Sheet) => {
  if (open.chip) {
    // MA-4: the editor: saved here, no connection needed.
    const problem = validateChip({ ...open.chip.chip, text: open.text });
    return { title: open.chip.isNew ? "New quick action" : "Edit quick action", label: "Save", placeholder: "What it says (it can use {child}, {session}, {commit})", canSend: !problem, ...(problem && open.text ? { reason: problem } : {}), count: `${[...open.text].length}/${CHIP_TEXT_MAX}`, over: [...open.text].length > CHIP_TEXT_MAX };
  }
  return composeView(open.target, open.text, { busy: sessionBusy(open.sessionId), online: !!summaryOf(open.sessionId)?.online, network: state.network, accepting: takesActions(state.sessions.get(open.sessionId)?.data) });
};

export function openSheet(open: Sheet): void {
  sheet = open;
  sheetRoot.replaceChildren(buildSheet(open));
  sheetRoot.hidden = false;
  document.body.classList.add("sheet-open");
  // rv-48: modal: the page behind it is out of reach (Tab, screen readers) until it closes.
  root.inert = true;
  const area = sheetRoot.querySelector("textarea")!;
  area.value = open.text;
  if (open.chip) {
    sheetRoot.querySelector<HTMLInputElement>("#chip-label")!.value = open.chip.chip.label;
    sheetRoot.querySelector<HTMLSelectElement>("#chip-target")!.value = open.chip.chip.target;
  }
  (open.chip ? sheetRoot.querySelector<HTMLInputElement>("#chip-label")! : area).focus();
  syncSheet();
  tg?.BackButton?.show();
}
export function closeSheet(): void {
  if (!sheet) return;
  const opener = sheet.opener;
  sheet = undefined;
  sheetRoot.hidden = true;
  sheetRoot.replaceChildren();
  document.body.classList.remove("sheet-open");
  root.inert = false;
  tg?.MainButton?.hide();
  tg?.SecondaryButton?.hide();
  render();
  opener?.focus({ preventScroll: true });
}
function buildSheet(open: Sheet): HTMLElement {
  const view = sheetView(open);
  return h("div", { class: "sheet-backdrop", "data-act": "sheet-close" },
    h("section", { class: "sheet", role: "dialog", "aria-modal": "true", "aria-labelledby": "sheet-title" },
      h("div", { class: "sheet-grip", "aria-hidden": "true" }),
      h("h2", { id: "sheet-title", class: "sheet-title" }, view.title),
      open.context && h("p", { class: "sheet-context" }, open.context),
      open.quote && open.target.kind === "comment" && h("div", { class: "sheet-quote dhunks", "aria-label": "The line and its context" }, open.quote.map((line) =>
        h("div", { class: `dl ${line.t === "+" ? "add" : line.t === "-" ? "del" : "ctx"}${line.anchor === (open.target as { anchor: string }).anchor ? " target" : ""}` },
          h("span", { class: "dnum-static" }, String(line.line)), h("span", { class: "dsign", "aria-hidden": "true" }, line.t), h("span", { class: "dtext" }, line.s)))),
      open.chip && h("div", { class: "chip-form" },
        h("label", { class: "field-label", for: "chip-label" }, `Label (at most ${CHIP_LABEL_MAX})`),
        h("input", { id: "chip-label", class: "field", "data-field": "label", maxlength: String(CHIP_LABEL_MAX), autocomplete: "off" }),
        h("label", { class: "field-label", for: "chip-target" }, "Sends to"),
        h("select", { id: "chip-target", class: "field", "data-field": "target" }, CHIP_TARGETS.map((target) => h("option", { value: target }, TARGET_LABEL[target])))),
      h("label", { class: open.chip ? "field-label" : "sr", for: "compose" }, open.chip ? "Text" : view.title),
      h("textarea", { id: "compose", rows: "4", maxlength: open.chip ? String(CHIP_TEXT_MAX + 50) : "4200", placeholder: view.placeholder, "aria-describedby": "compose-help" }),
      h("p", { id: "compose-help", class: "sheet-help" }, h("span", { class: "sheet-reason" }), h("span", { class: "sheet-count" })),
      // rv-49: Telegram's storage failed or didn't answer: the way out, here (the page behind is out of reach).
      (open.chip || open.draft) && h("p", { class: "sheet-storage", role: "status" }, h("span", {}, "Telegram storage didn't answer: this can't be saved yet. "),
        h("button", { class: "link", "data-act": open.chip ? "chips-device-only" : "drafts-device-only", ...(open.draft ? { "data-key-ref": open.draft.key } : {}) }, "Use on this device only")),
      useBottomButtons() ? null : h("div", { class: "sheet-actions" },
        h("button", { class: "btn btn-quiet", "data-act": "sheet-cancel" }, "Cancel"),
        h("button", { class: "btn btn-primary", "data-act": "sheet-send" }, view.label)),
      open.target.kind === "comment" && open.target.editing && h("button", { class: "link sheet-delete", "data-act": "comment-delete", "data-file": open.target.file, "data-anchor": open.target.anchor }, "Delete comment"),
      open.chip && !open.chip.isNew && h("button", { class: "link sheet-delete", "data-act": "chip-delete", "data-chip": open.chip.chip.id }, "Delete quick action")));
}
/** The sheet's count, reason and send button (Telegram's MainButton when it has one). */
export function syncSheet(): void {
  if (!sheet) return;
  const view = sheetView(sheet);
  sheetRoot.querySelector(".sheet-count")!.textContent = view.count;
  sheetRoot.querySelector(".sheet-count")!.classList.toggle("over", view.over);
  sheetRoot.querySelector(".sheet-reason")!.textContent = view.reason ?? "";
  const send = sheetRoot.querySelector<HTMLButtonElement>("[data-act=sheet-send]");
  if (send) send.disabled = !view.canSend;
  const storage = sheetRoot.querySelector<HTMLElement>(".sheet-storage");
  if (storage) storage.hidden = !(sheet.chip ? chipStore.stuck() : sheet.draft && drafts.stuck(sheet.draft.key));
  if (useBottomButtons()) {
    tg!.MainButton!.setParams({ text: view.label, is_active: view.canSend, is_visible: true });
    if (tg!.SecondaryButton && supports("7.10")) tg!.SecondaryButton.setParams({ text: "Cancel", is_visible: true, position: "left" });
  }
}
export function sendSheet(): void {
  if (!sheet || !sheetView(sheet).canSend) return;
  const { target, sessionId, key, card, draft, chip } = sheet;
  const text = sheet.text.trim();
  // rv-49: a comment or a quick action is saved first; refused (wo-18: Telegram's storage not read yet), the editor
  // stays open with its text.
  if (chip || target.kind === "comment") {
    const refused = chip ? saveChip({ ...chip.chip, text }, chip.isNew)
      : draft && target.kind === "comment" && !drafts.set(draft.key, upsertDraft(drafts.get(draft.key), { file: target.file, anchor: target.anchor, line: target.line, t: draft.t, quote: draft.s, note: text }, Date.now())) ? "Waiting for Telegram storage: the comment wasn't saved." : undefined;
    const saved = !refused;
    if (!saved) return void (haptic("error"), showToast(refused));
    haptic("success");
    return closeSheet();
  }
  // MA-6: with "Require biometrics for approvals" on, an answer passes it first (the sheet stays open until it does).
  if (target.kind === "answer") {
    const texts = { confirm: `Send this answer?\n\n${short(text)}`, reason: `Answer ${card?.child ?? "the lead"}` };
    void guard("answer", texts.confirm, texts.reason).then((ok) => {
      if (!ok || sheet?.key !== key) return;
      closeSheet();
      void act(key, sessionId, { kind: "answer", ref: target.ref, text }, `“${short(text)}”`, card, texts);
    });
    return;
  }
  closeSheet();
  if (target.kind === "steer") sendSteer(sessionId, key, text, `“${short(text)}”`);
  else if (target.kind === "order") void act(key, sessionId, { kind: "order", child: target.child, text }, `order to ${target.child}`);
}
const short = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
/** The editor's Save: a new chip or the edited one; why not, when refused (the editor then stays open). */
function saveChip(chip: Chip, isNew: boolean): string | undefined {
  const next = isNew ? addChip(chipStore.get(), chip, Date.now()) : updateChip(chipStore.get(), chip, Date.now());
  if ("error" in next) return next.error;
  return chipStore.set(next) ? undefined : "Waiting for Telegram storage: nothing saved yet.";
}

// ── MA-6: the second confirmation (guard.ts) and the audit trail ──
export const biometric = (): BiometricLike | undefined => (supports("7.2") ? tg?.BiometricManager : undefined);
/** Telegram's confirm holds 256 characters. */
const confirmText = (text: string) => (text.length > 256 ? `${text.slice(0, 255)}…` : text);
/** May it go: the confirm, biometrics or a hold as `kind` needs (a client-side check only: Pi's gate is initData + pairing). */
export async function guard(kind: string, confirm: string, reason: string): Promise<boolean> {
  // rv-50: the setting not read yet (a fresh device) counts as on.
  const passed = await secondFactor(kind, { confirm: confirmText(confirm), reason }, { bio: biometric(), bioApprovals: approvalsProtected(chipStore), confirm: confirmAsk, hold: holdAsk });
  if (passed === false && kind !== "none") haptic("warning");
  return passed !== false;
}
/** Hold the button 1.5 s (let go early: nothing); Cancel, the backdrop or Back: nothing. Never over a sheet. */
export let holdCancel: (() => void) | undefined;
function holdAsk(reason: string): Promise<boolean> {
  // One at a time: an earlier one still open goes as cancelled.
  holdCancel?.();
  return new Promise((resolve) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    // rv-50: fires only while held (Hold); let go, key up or focus lost first: nothing.
    const hold = new Hold(HOLD_MS, () => (haptic("success"), done(true)));
    const done = (ok: boolean) => {
      hold.release();
      holdCancel = undefined;
      sheetRoot.hidden = true;
      sheetRoot.replaceChildren();
      document.body.classList.remove("sheet-open");
      root.inert = false;
      render();
      opener?.focus({ preventScroll: true });
      resolve(ok);
    };
    const button = h("button", { class: "hold-btn", "aria-describedby": "hold-help" }, h("span", { class: "hold-fill", "aria-hidden": "true" }), h("span", { class: "hold-label" }, `Hold to ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`));
    const start = () => {
      if (hold.holding) return;
      button.classList.add("holding");
      haptic("light");
      hold.press();
    };
    const let_go = () => {
      button.classList.remove("holding");
      hold.release();
    };
    button.addEventListener("pointerdown", (event) => (event.preventDefault(), start()));
    for (const type of ["pointerup", "pointerleave", "pointercancel", "blur"]) button.addEventListener(type, let_go);
    button.addEventListener("contextmenu", (event) => event.preventDefault());
    button.addEventListener("keydown", (event) => {
      if ((event.key === " " || event.key === "Enter") && !event.repeat) (event.preventDefault(), start());
    });
    button.addEventListener("keyup", (event) => (event.key === " " || event.key === "Enter") && let_go());
    const cancel = h("button", { class: "btn btn-quiet hold-cancel" }, "Cancel");
    cancel.addEventListener("click", () => done(false));
    const panel = h("section", { class: "sheet hold-sheet", role: "dialog", "aria-modal": "true", "aria-labelledby": "hold-title" },
      h("div", { class: "sheet-grip", "aria-hidden": "true" }),
      h("h2", { id: "hold-title", class: "sheet-title" }, reason),
      h("p", { id: "hold-help", class: "hint" }, "Press and hold for 1.5 seconds. Let go to stop."),
      button, cancel);
    const backdrop = h("div", { class: "sheet-backdrop" }, panel);
    backdrop.addEventListener("click", (event) => event.target === backdrop && done(false));
    holdCancel = () => done(false);
    sheetRoot.replaceChildren(backdrop);
    sheetRoot.hidden = false;
    document.body.classList.add("sheet-open");
    root.inert = true;
    tg?.BackButton?.show();
    button.focus();
  });
}

// What the device offers is known once Telegram has answered init (Settings says it); drawn after the module has run.
// rv-50: one bounded, exception-safe init, shared with the guard (a throw or no answer: no biometrics, the fallback).
export function initGuard(): void {
  const bio = biometric();
  if (bio) void initBiometrics(bio).then(() => render());
}

/** MA-R1: the sheet's own listeners (the shell calls it in the boot order). */
export function initSheet(): void {
  sheetRoot.addEventListener("input", (event) => {
    if (!sheet) return;
    const field = (event.target as HTMLElement).dataset?.field;
    // MA-4: the editor's label and target.
    if (sheet.chip && (field === "label" || field === "target")) {
      sheet.chip.chip = { ...sheet.chip.chip, [field]: (event.target as HTMLInputElement).value };
      return syncSheet();
    }
    if (!(event.target instanceof HTMLTextAreaElement)) return;
    sheet.text = event.target.value;
    syncSheet();
  });
  sheetRoot.addEventListener("change", (event) => {
    if (sheet?.chip && (event.target as HTMLElement).dataset?.field === "target") {
      sheet.chip.chip = { ...sheet.chip.chip, target: (event.target as HTMLSelectElement).value as Chip["target"] };
      syncSheet();
    }
  });
  sheetRoot.addEventListener("keydown", (event) => {
    // rv-50: Escape cancels a hold too (it isn't a sheet).
    if (event.key === "Escape") return holdCancel ? holdCancel() : closeSheet();
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) sendSheet();
  });
}

export const sheetHandlers: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "sheet-send": () => sendSheet(),
  "sheet-cancel": () => closeSheet(),
  "sheet-close": () => closeSheet(),
};
