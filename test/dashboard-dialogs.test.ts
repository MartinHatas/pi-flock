// The dashboard steps aside for any dialog that takes the keyboard (wo-2): driven through pi-tui's real focus path
// (TuiMainScreen.setFocus, its overlay focus restore) with a ctx.ui that mounts dialogs as Pi's interactive mode does.
import { settle } from "./helpers.ts";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Container, CURSOR_MARKER, TuiMainScreen } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { FlockDashboard } from "../pi-extension/subagents/flock-dashboard.ts";
import { runFlock } from "../pi-extension/subagents/flock-command.ts";
import { askUserQuestionTool } from "../pi-extension/subagents/lead-question.ts";
import { askInPane } from "../pi-extension/subagents/question-dialog.ts";
import { approvePane, askReview, BATCH_WINDOW_MS, REVIEW_BATCH_WINDOW_MS } from "../pi-extension/subagents/approval.ts";
import { buildTimeline } from "../pi-extension/subagents/timeline.ts";

before(() => initTheme());

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b_[^\x07]*\x07/g, "");
const [ESC, DOWN, PGDN] = ["\x1b", "\x1b[B", "\x1b[6~"];
const WIDTH = 120;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A real pi-tui screen and a ctx.ui that mounts components as Pi 1.9's interactive mode does (showExtensionCustom,
 * pushExtensionDialog, showTopExtensionDialog): an overlay through `showOverlay` (closed with its handle's `hide()`), an
 * inline dialog in place of the editor, focused with `setFocus`; closing it puts the editor back and focuses it.
 */
function pi() {
  const terminal: any = { start() {}, stop() {}, drainInput: async () => {}, write() {}, columns: WIDTH, rows: 40, kittyProtocolActive: false, moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {} };
  const tui: any = new TuiMainScreen(terminal);
  const editor = { focused: false, invalidate() {}, render: () => ["> editor"], handleInput() {} };
  const editorContainer = new Container();
  tui.addChild(editorContainer);
  const dialogs: any[] = [];
  const showTop = () => {
    const top = dialogs.at(-1) ?? editor;
    editorContainer.clear();
    editorContainer.addChild(top);
    tui.setFocus(top);
  };
  showTop();
  const ui = {
    notify() {},
    custom: (factory: Function, options: any) => new Promise((resolve) => {
      let component: any;
      let handle: any;
      let closed = false;
      const close = (result: unknown) => {
        if (closed) return;
        closed = true;
        if (options?.overlay) handle?.hide();
        else {
          const index = dialogs.indexOf(component);
          if (index !== -1) {
            dialogs.splice(index, 1);
            if (index === dialogs.length) showTop();
          }
        }
        resolve(result);
        component?.dispose?.();
      };
      Promise.resolve(factory(tui, {}, {}, close)).then((made) => {
        if (closed) return;
        component = made;
        if (options?.overlay) {
          handle = tui.showOverlay(made, typeof options.overlayOptions === "function" ? options.overlayOptions() : options.overlayOptions);
          options.onHandle?.(handle);
        } else {
          dialogs.push(made);
          showTop();
        }
      });
    }),
  };
  /** The screen as composited: the base (editor or dialog) with the visible overlays drawn over it. */
  const screen = () => strip(tui.compositeOverlays(tui.render(WIDTH), WIDTH, 40).join("\n"));
  /** A key as the terminal sends it, through pi-tui's input routing; then a frame. */
  const key = (...data: string[]) => data.forEach((item) => { tui.handleTerminalInput(item); screen(); });
  return { tui, ui, screen, key, focused: () => tui.getFocusedComponent() };
}

/** Dashboard data: web reported a long report (its details scroll); nothing needs the user. */
const view = () => {
  const report = Array.from({ length: 40 }, (_, i) => `report line ${i + 1}`).join("\n");
  const kid = (name: string, extra: any = {}) => ({ name, glyph: "●", identity: name, status: "working", cwd: `/r/${name}`, queued: [], questions: [], reminded: false, ...extra });
  return {
    name: "🦆 ● flock", title: "2 working", flockOn: true, autoSpawn: false, children: [kid("api"), kid("web", { report: { re: "wo-2", chip: "◐ partial", text: report } })],
    timeline: (name: string) => buildTimeline({ name, entries: [], lastReport: name === "web" ? { re: "wo-2", status: "partial", chip: "partial", text: report } : undefined }),
  };
};

/** `/fl` on a fake lead host whose dashboard data is `view()`; the loop runs until Esc closes the dashboard. */
function openDashboard(ui: any) {
  const data = view();
  const host: any = {
    state: () => ({ children: [], flockOn: true, autoSpawn: false }),
    dashboard: () => data,
    worktrees: () => [],
    reviewDialogs: async () => {},
  };
  return runFlock("", { hasUI: true, ui } as any, host);
}

/** Opened on web's details, a page down: the place the dashboard must come back to. */
async function atPlace(p: ReturnType<typeof pi>) {
  const closed = openDashboard(p.ui);
  await settle();
  const dashboard = p.focused();
  assert.ok(dashboard instanceof FlockDashboard, "the dashboard has the keyboard");
  p.key(DOWN, DOWN, "\r", PGDN);
  const place = p.screen();
  assert.match(place, /│ › ● web/);
  assert.match(place, /╰ ↑↓ scroll · PgUp\/Dn page · Home\/End · ← back · f focus pane · (\d+)–\d+ of \d+/);
  assert.doesNotMatch(place, /· 1–\d+ of \d+/, "scrolled");
  return { closed, dashboard, place };
}

/**
 * The three parts: (1) a dialog arriving takes the keyboard and is what the screen shows: no dashboard drawn over it;
 * (2) answering it brings the dashboard back at the same tab, child, focus and scroll; (3) Esc on the visible dashboard
 * closes it, two Escs (details, then list), and nothing else.
 */
async function stepsAside(arrive: (ui: any) => Promise<unknown>, title: RegExp, answer: string[], answered: (result: any) => void, delay = 0) {
  const p = pi();
  const { closed, dashboard, place } = await atPlace(p);
  const asked = arrive(p.ui);
  await wait(delay);
  await settle();
  // (1) The dialog is focused and drawn; the dashboard draws nothing, so its frame is gone from the screen.
  assert.notEqual(p.focused(), dashboard, "the dialog has the keyboard");
  const covered = p.screen();
  assert.match(covered, title, covered);
  assert.doesNotMatch(covered, /├─ Children|report line|\[Children\]/, "the dashboard is not drawn over the dialog");
  // (2) Answer it: focus returns to the dashboard, exactly where it was.
  p.key(...answer);
  answered(await asked);
  await settle();
  assert.equal(p.focused(), dashboard, "the keyboard is back on the dashboard");
  assert.equal(p.screen(), place, "same tab, child, focus and scroll");
  // (3) Esc acts on what is visible: the details, then the dashboard closes; no dialog is left to cancel.
  p.key(ESC, ESC);
  assert.equal(await closed, undefined);
  assert.doesNotMatch(p.screen(), /├─ Children/);
  assert.equal(p.focused().render(WIDTH)[0], "> editor");
}

/** Microtasks until the dashboard has lost the keyboard: the dialog is mounted, its first frame not drawn yet (a timer). */
async function handoff(p: ReturnType<typeof pi>, dashboard: unknown) {
  for (let i = 0; i < 200 && p.focused() === dashboard; i++) await Promise.resolve();
  assert.notEqual(p.focused(), dashboard, "the dialog took the keyboard");
}

/** A plain overlay dialog (another extension's `ctx.ui.custom` with overlay: true): Enter or Esc closes it. */
const overlayDialog = (ui: any, text: string) => ui.custom((_tui: any, _theme: any, _keys: any, done: (value: string) => void) => ({
  invalidate() {},
  render: () => [`[ ${text} ]`],
  handleInput: (data: string) => done(data === "\r" ? "ok" : "esc"),
}), { overlay: true, overlayOptions: { width: 40, anchor: "top-left" } });

describe("the handoff and mixed stacks (rv-20)", () => {
  it("#1: an Esc meant for the dashboard, arriving after a question took the keyboard but before its first frame, does not cancel it; once it is drawn Esc acts on it", async () => {
    const p = pi();
    const { closed, dashboard, place } = await atPlace(p);
    const asked = askUserQuestionTool.execute("call-2", { question: "Ship v1 or v2?", options: [{ label: "v1" }, { label: "v2" }] } as any, undefined, undefined, { hasUI: true, mode: "tui", ui: p.ui });
    await handoff(p, dashboard);
    // The screen still shows the dashboard: this Esc is the user's reaction to it.
    p.tui.handleTerminalInput(ESC);
    p.tui.handleTerminalInput("x");
    assert.equal(await Promise.race([asked, wait(30).then(() => "pending")]), "pending", "not cancelled");
    // The first frame without the dashboard: the question is visible now, and the next Esc is for it.
    assert.match(p.screen(), /Ship v1 or v2\?/);
    p.tui.handleTerminalInput(ESC);
    assert.match((await asked as any).content[0].text, /cancelled/i);
    await settle();
    assert.equal(p.focused(), dashboard);
    assert.equal(p.screen(), place);
    p.key(ESC, ESC);
    await closed;
  });

  it("#3: an overlay opening and closing over an inline dialog keeps the dashboard aside; the keyboard goes back to the dialog", async () => {
    const p = pi();
    const { closed, dashboard, place } = await atPlace(p);
    const asked = askInPane(p.ui, { id: "q-7", question: "Merge now?", options: [{ label: "yes" }] });
    await settle();
    p.screen();
    const over = overlayDialog(p.ui, "another extension");
    await settle();
    assert.match(p.screen(), /another extension/);
    p.key("\r");
    assert.equal(await over, "ok");
    await settle();
    const screen = p.screen();
    assert.doesNotMatch(screen, /├─ Children/, "not drawn over the question still pending");
    assert.match(screen, /Merge now\?/);
    assert.notEqual(p.focused(), dashboard, "the question has the keyboard again");
    p.key("\r");
    assert.equal(await asked, "yes");
    await settle();
    p.screen();
    await settle();
    assert.equal(p.focused(), dashboard);
    assert.equal(p.screen(), place);
    p.key(ESC, ESC);
    await closed;
  });

  it("#3: an inline dialog opening over an overlay that closes first: once both are done the dashboard takes the keyboard back", async () => {
    const p = pi();
    const { closed, dashboard, place } = await atPlace(p);
    const over = overlayDialog(p.ui, "another extension");
    await settle();
    p.screen();
    const asked = askInPane(p.ui, { id: "q-8", question: "Tag it?", options: [{ label: "yes" }] });
    await settle();
    p.screen();
    // The overlay closes under the question (its own timeout, say): the question keeps the keyboard.
    (p.tui as any).overlayStack.find((entry: any) => entry.component !== dashboard).component.handleInput("\r");
    assert.equal(await over, "ok");
    await settle();
    assert.doesNotMatch(p.screen(), /├─ Children/);
    p.key("\r");
    assert.equal(await asked, "yes");
    await settle();
    // A frame with the editor focused again: the dashboard reclaims the keyboard and draws where it was.
    p.screen();
    await settle();
    assert.equal(p.focused(), dashboard);
    assert.equal(p.screen(), place);
    p.key(ESC, ESC);
    await closed;
  });
});

describe("the dashboard steps aside for a dialog that takes the keyboard (wo-2)", () => {
  it("the lead's ask_user_question: the question is visible and answered, the dashboard comes back where it was", async () => {
    await stepsAside(
      (ui) => askUserQuestionTool.execute("call-1", { question: "Ship v1 or v2?", options: [{ label: "v1" }, { label: "v2" }] } as any, undefined, undefined, { hasUI: true, mode: "tui", ui }),
      /QUESTION FOR YOU[^]*Ship v1 or v2\?/,
      [DOWN, "\r"],
      (result) => assert.match(result.content[0].text, /User selected: 2\. v2/, "answered, not cancelled"),
    );
  });

  it("a review decision dialog (review?)", async () => {
    await stepsAside(
      (ui) => askReview({ hasUI: true, ui } as any, { title: "api · order 3 @abc1234", lines: ["Done: odds endpoint"] }),
      /◆ REVIEW\? · api · order 3 @abc1234/,
      ["s"],
      (choice) => assert.equal(choice.action, "skip"),
      REVIEW_BATCH_WINDOW_MS + 50,
    );
  });

  it("a launch approval", async () => {
    await stepsAside(
      (ui) => approvePane({ hasUI: true, ui } as any, undefined, "Launch db", ["Profile: repo"], "Goal: migrate"),
      /◆ APPROVE · Launch db[^]*Goal: migrate/,
      ["\r"],
      (task) => assert.equal(task, "Goal: migrate", "approved"),
      BATCH_WINDOW_MS + 30,
    );
  });

  it("a U-8 user question in this pane", async () => {
    await stepsAside(
      (ui) => askInPane(ui, { id: "q-3", question: "Deploy to nonprod now?", options: [{ label: "yes" }, { label: "no" }] }),
      /QUESTION 3[^]*Deploy to nonprod now\?/,
      ["\r"],
      (answer) => assert.equal(answer, "yes"),
    );
  });

  it("Esc on a dialog acts on that dialog; a dashboard closed meanwhile stays closed and takes no focus back", async () => {
    // Esc on the visible question cancels it (what the user sees), and the dashboard comes back.
    const p = pi();
    const { closed, dashboard, place } = await atPlace(p);
    const asked = askInPane(p.ui, { id: "q-4", question: "Which port?", options: [{ label: "8080" }] });
    await settle();
    p.key(ESC);
    assert.equal(await asked, undefined, "the visible question took the Esc");
    await settle();
    assert.equal(p.focused(), dashboard);
    assert.equal(p.screen(), place);
    p.key(ESC, ESC);
    await closed;

    // Two dialogs at once: the dashboard stays aside until both are done.
    const q = pi();
    const second = await atPlace(q);
    const one = askReview({ hasUI: true, ui: q.ui } as any, { title: "api", lines: ["x"] });
    const two = approvePane({ hasUI: true, ui: q.ui } as any, undefined, "Launch db", [], "task");
    await wait(REVIEW_BATCH_WINDOW_MS + 50);
    await settle();
    assert.doesNotMatch(q.screen(), /├─ Children/);
    q.key("\r");
    await settle();
    assert.doesNotMatch(q.screen(), /├─ Children/, "the second dialog is up: still aside");
    q.key("s");
    await Promise.all([one, two]);
    await settle();
    assert.equal(q.focused(), second.dashboard);
    q.key(ESC, ESC);
    await second.closed;

    // A dialog that outlives the dashboard: when it closes, focus goes to the editor, not to a dashboard that's gone.
    const r = pi();
    const third = await atPlace(r);
    const late = askInPane(r.ui, { id: "q-5", question: "Late?", options: [{ label: "ok" }] });
    await settle();
    // The overlay is dismissed under the dialog (as a session switch would): it never comes back.
    (third.dashboard as any).done(undefined);
    await third.closed;
    r.key("\r");
    assert.equal(await late, "ok");
    await settle();
    assert.equal(r.focused().render(WIDTH)[0], "> editor");
    assert.doesNotMatch(r.screen(), /├─ Children/);
  });
});

describe("DX-10: the / filter line is inside the dashboard", () => {
  it("it gets the keys and the hardware cursor while the dashboard keeps the keyboard: no step-aside; a dialog over it still steps aside", async () => {
    const p = pi();
    const closed = openDashboard(p.ui);
    await settle();
    const dashboard = p.focused();
    assert.ok(dashboard instanceof FlockDashboard);
    p.key("/", "w", "e");
    assert.equal(p.focused(), dashboard, "the dashboard still has the keyboard");
    assert.equal((dashboard as any).focused, true);
    const screen = p.screen();
    assert.match(screen, /\[Children \/we\]/);
    assert.match(screen, /│ \/we +│.*\n.*╰ type to filter · Enter keep · Esc clear/, "drawn, not stepped aside");
    assert.ok((dashboard as any).render(WIDTH).some((line: string) => line.includes(CURSOR_MARKER)), "the line has the cursor");
    // A dialog arriving while it is open: the dashboard and its line step aside, then come back as they were.
    const asked = askInPane(p.ui, { id: "q-6", question: "Now?", options: [{ label: "yes" }] });
    await settle();
    assert.notEqual(p.focused(), dashboard);
    assert.doesNotMatch(p.screen(), /type to filter/);
    p.key("\r");
    assert.equal(await asked, "yes");
    await settle();
    assert.equal(p.focused(), dashboard);
    assert.equal(p.screen(), screen);
    // Enter keeps it; Esc clears it; Esc closes.
    p.key("\r");
    assert.match(p.screen(), /\[Children \/we\][^]*› ⌂ Home[^]*● web/);
    p.key(ESC);
    assert.doesNotMatch(p.screen(), /\/we/);
    p.key(ESC);
    assert.equal(await closed, undefined);
  });
});
