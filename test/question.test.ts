// User questions in the child's own pane (U-8): question-dialog.ts, child-question.ts.
import { setEnv, settle, until, createMockExtensionApi, loadChildExtension, tmuxIdle, fakeTmux } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import * as paletteModule from "../pi-extension/subagents/palette.ts";
import { approvePane } from "../pi-extension/subagents/approval.ts";
import { runningSubagents } from "../pi-extension/subagents/state.ts";
import { deliverPendingReport, sendDueReminders, deliverPendingQuestion, handleSubagentSteer } from "../pi-extension/subagents/orders.ts";
import { renderFlockPanelLines, dashboardView } from "../pi-extension/subagents/panel.ts";
import { flockEvents } from "../pi-extension/subagents/events.ts";
import { setTranscriptMode } from "../pi-extension/subagents/transcript.ts";
import { statusConfig as transcriptConfig } from "../pi-extension/subagents/state.ts";

// These tests check the full boxes: transcript full, also in each session they start. The compact lines: transcript.test.ts.
before(() => {
  transcriptConfig.flockDefaults.transcript = "full";
  setTranscriptMode("full");
});

describe("user questions in the child's own pane (U-8)", () => {
  const runningMap = runningSubagents as Map<string, any>;
  const strip = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  const UP = "\x1b[A";
  const DOWN = "\x1b[B";

  describe("question-dialog.ts", async () => {
    const { QuestionDialog, askInPane } = await import("../pi-extension/subagents/question-dialog.ts");
    const open = (q: any) => {
      const answers: Array<string | undefined> = [];
      const dialog = new QuestionDialog({ requestRender() {}, terminal: { rows: 40 } }, { id: "q-3", ...q }, (answer: string | undefined) => answers.push(answer));
      const type = (text: string) => { for (const ch of text) dialog.handleInput(ch); };
      return { dialog, answers, type, text: (width = 60) => strip(dialog.render(width)).join("\n") };
    };
    const options = [{ label: "v1", description: "keeps old clients" }, { label: "v2" }, { label: "both" }];

    it("renders in the flock frame, amber, every line exactly the width", () => {
      const { dialog, text } = open({ question: "Ship v1 or v2 of the odds endpoint?", options });
      const raw = dialog.render(60);
      assert.ok(raw.every((line: string) => visibleWidth(line) === 60));
      assert.ok(raw[0].startsWith(`${paletteModule.PALETTE.question.ansi}╭`), "amber frame");
      const lines = text().split("\n");
      assert.match(lines[0], /^╭ \? QUESTION 3 FOR YOU ─+╮$/);
      assert.match(lines[1], /^│ Ship v1 or v2 of the odds endpoint\? +│$/);
      assert.match(text(), /│ › 1\. v1 +│\n│      keeps old clients +│\n│   2\. v2 +│\n│   3\. both +│\n│   Other… +│/);
      assert.match(lines.at(-1)!, /^╰ ↑↓ move · Enter pick · Esc cancel ─+╯$/);
    });

    it("text: types an answer and Enter sends it; Esc cancels", () => {
      let d = open({ question: "Which branch?" });
      assert.match(d.text(), /Enter send · Esc cancel/);
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, [], "an empty answer is not sent");
      d.type("main");
      assert.match(d.text(), /main/);
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, ["main"]);
      d = open({ question: "Which branch?" });
      d.dialog.handleInput("\x1b");
      assert.deepEqual(d.answers, [undefined]);
    });

    it("single: Enter picks the option under the cursor; Esc cancels", () => {
      let d = open({ question: "Which?", options });
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(UP);
      assert.match(d.text(), /› 2\. v2/);
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, ["v2"]);
      d = open({ question: "Which?", options });
      d.dialog.handleInput("\x1b");
      assert.deepEqual(d.answers, [undefined]);
    });

    it("Other…: types its own answer; Esc in the editor goes back to the list", () => {
      const d = open({ question: "Which?", options });
      for (let i = 0; i < 9; i++) d.dialog.handleInput(DOWN);
      assert.match(d.text(), /› Other…/, "the cursor stops on the last item");
      d.dialog.handleInput("\r");
      assert.match(d.text(), /Your answer:[\s\S]*Enter save · Esc back/);
      d.type("v3");
      d.dialog.handleInput("\x1b");
      assert.deepEqual(d.answers, []);
      assert.match(d.text(), /› Other…/);
      d.dialog.handleInput("\r");
      d.type("v3");
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, ["v3"]);
    });

    it("multi: checkboxes toggle with Space or Enter; Submit joins picks and Other with `, `", () => {
      const d = open({ question: "Where?", options, multiSelect: true });
      assert.match(d.text(), /› \[ \] 1\. v1[\s\S]*\[ \] Other…[\s\S]*○ Submit[\s\S]*Space toggle/);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(" ");
      d.dialog.handleInput(UP);
      d.dialog.handleInput(UP);
      d.dialog.handleInput("\r");
      assert.match(d.text(), /\[x\] 1\. v1[\s\S]*\[ \] 2\. v2[\s\S]*\[x\] 3\. both/);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(" ");
      d.dialog.handleInput(" ");
      assert.match(d.text(), /\[ \] 2\. v2/, "Space twice unticks");
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput("\r");
      d.type("staging");
      d.dialog.handleInput("\r");
      assert.match(d.text(), /\[x\] Other… — staging[\s\S]*✓ Submit \(3 selected\)/);
      assert.deepEqual(d.answers, [], "Other saves, it doesn't submit");
      d.dialog.handleInput(DOWN);
      d.dialog.handleInput("\r");
      assert.deepEqual(d.answers, ["v1, both, staging"]);
      const empty = open({ question: "Where?", options, multiSelect: true });
      for (let i = 0; i < 9; i++) empty.dialog.handleInput(DOWN);
      empty.dialog.handleInput("\r");
      assert.deepEqual(empty.answers, [], "nothing picked: Submit does nothing");
      empty.dialog.handleInput("\x1b");
      assert.deepEqual(empty.answers, [undefined]);
    });

    it("pages a long question in a short pane: the frame and hint stay, the selected option stays in view (UX2-08)", () => {
      const answers: Array<string | undefined> = [];
      const question = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of the long question.`).join("\n");
      const dialog = new QuestionDialog({ requestRender() {}, terminal: { rows: 16 } }, { id: "q-3", question, options }, (answer: string | undefined) => answers.push(answer));
      const text = () => strip(dialog.render(60));
      // 16 rows: 8 for the dialog (frame included), the rest for the card above and Pi's footer.
      let lines = text();
      assert.equal(lines.length, 8);
      assert.match(lines[0], /^╭ \? QUESTION 3 FOR YOU ─+ 18–23 of 26 ╮$/);
      assert.match(lines.at(-1)!, /^╰ ↑↓ move · Enter pick · PgUp\/Dn scroll · Esc cancel ─+╯$/);
      assert.match(lines.join("\n"), /› 1\. v1 +│\n│      keeps old clients/, "the selected option and its description show");
      dialog.handleInput(DOWN);
      dialog.handleInput(DOWN);
      dialog.handleInput(DOWN);
      lines = text();
      assert.equal(lines.length, 8);
      assert.match(lines.at(-2)!, /› Other…/, "the cursor scrolls the body");
      // PgUp reads the question from the top; an arrow key brings the cursor back.
      for (let i = 0; i < 5; i++) dialog.handleInput("\x1b[5~");
      lines = text();
      assert.match(lines[1], /^│ Line 1 of the long question\. +│$/);
      assert.match(lines[0], /1–6 of 26 ╮$/);
      dialog.handleInput("\x1b[6~");
      assert.match(text()[1], /^│ Line 7 of/);
      dialog.handleInput(UP);
      assert.match(text().join("\n"), /› 3\. both/);
      dialog.handleInput("\r");
      assert.deepEqual(answers, ["both"]);
      // Typing an answer keeps the editor in view.
      const typed = new QuestionDialog({ requestRender() {}, terminal: { rows: 16 } }, { id: "q-4", question }, () => {});
      for (const ch of "main") typed.handleInput(ch);
      lines = strip(typed.render(60));
      assert.equal(lines.length, 8);
      assert.match(lines.join("\n"), /main/);
      assert.match(lines.at(-1)!, /Enter send · PgUp\/Dn scroll · Esc cancel/);
    });

    it("askInPane shows one dialog at a time and closes on abort", async () => {
      const shown: Array<(answer: string | undefined) => void> = [];
      const ui = { custom: (factory: any) => new Promise((resolve) => { factory({ requestRender() {}, terminal: { rows: 40 } }, {}, {}, resolve); shown.push(resolve as any); }) };
      const first = askInPane(ui as any, { id: "q-1", question: "One?" });
      const controller = new AbortController();
      const second = askInPane(ui as any, { id: "q-2", question: "Two?" }, controller.signal);
      await settle();
      assert.equal(shown.length, 1, "the second waits");
      shown[0]("yes");
      assert.equal(await first, "yes");
      await settle();
      assert.equal(shown.length, 2);
      controller.abort();
      assert.equal(await second, undefined);
    });
  });

  describe("ask_question in the child", () => {
    /** A repo child with a UI in fake tmux pane %99; tmux calls land in `log`. */
    async function bootUiChild() {
      const tmux = fakeTmux({ pane: "%99" });
      const { dir, log } = tmux;
      const restoreEnv = setEnv({
        PI_SUBAGENT_SESSION: join(dir, "child.jsonl"),
        PI_SUBAGENT_AUTO_EXIT: undefined,
        PI_SUBAGENT_NAME: "api",
        PI_SUBAGENT_AGENT: "repo",
        PI_SUBAGENT_ORDER: "wo-7",
        PI_SUBAGENT_GOAL: undefined,
        PI_FLOCK_REDUCED_MOTION: "1",
      });
      const widgets = new Map<string, any>();
      const dialogs: Array<{ component: any; resolve: (answer: string | undefined) => void }> = [];
      const ctx = {
        hasUI: true, isIdle: () => true, abort() {}, shutdown() {},
        sessionManager: { getBranch: () => [] },
        ui: {
          setWidget: (key: string, w: any) => widgets.set(key, w), setStatus() {},
          custom: (factory: any) => new Promise((resolve) => {
            dialogs.push({ component: factory({ requestRender() {}, terminal: { rows: 40 } }, {}, {}, resolve), resolve });
          }),
        },
      };
      const { tools, fire: fireAll, api, sentUserMessages } = await loadChildExtension();
      const fire = (event: string, payload: any = {}) => { fireAll(event, payload, ctx); };
      fire("session_start");
      fire("agent_start");
      const theme = { bold: (t: string) => t, fg: (_c: string, t: string) => t, inverse: (t: string) => t };
      const { deliverReports } = await import("../pi-extension/subagents/reports.ts");
      return {
        dir, ctx, dialogs, tools, events: api.events,
        ask: (params: any, context: any = ctx, signal?: AbortSignal) => tools.get("ask_question").execute("q", params, signal, undefined, context),
        card: () => strip(widgets.get("workflow-progress")(null, theme).render(120)).join("\n"),
        phases: () => (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").map((line) => line.match(/@pi-child-phase (\w+)/)?.[1]).filter(Boolean),
        tmuxLog: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
        reports: () => { const out: any[] = []; deliverReports(process.env.PI_SUBAGENT_SESSION!, (p) => out.push(p)); return out; },
        askDir: () => join(dir, "child.jsonl.ask.d"),
        /** What went to the child's model as a user message. */
        sent: () => [...sentUserMessages],
        cleanup: () => {
          // A test that failed with a dialog open would hold the module's one-at-a-time dialog and approval queues.
          for (const { resolve } of dialogs) resolve(undefined);
          fire("session_shutdown");
          restoreEnv();
          tmux.restore();
        },
      };
    }

    it("blocks on a dialog in its own pane, returns the answer, publishes question then the previous phase, and notes both ends for the lead", async () => {
      const child = await bootUiChild();
      try {
        const pending = child.ask({ question: "Ship v1 or v2?", audience: "user", options: [{ label: "v1" }, { label: "v2" }] });
        await settle();
        assert.equal(child.dialogs.length, 1, "dialog open in the pane");
        // The last published phase only: each publish is a sync tmux call with a 2 s timeout, and a starved fake
        // tmux can miss an earlier one (A2-33). What matters is the phase the dialog publishes and the one after.
        assert.equal(child.phases().at(-1), "question");
        assert.match(child.card(), /\? ASKING · order 7/);
        assert.match(child.card(), /↪ answer the question below/);
        // The bell flashes a tmux message from the child pane.
        await tmuxIdle();
        assert.equal(child.tmuxLog().match(/display-message -t %99 api asks you: Ship v1 or v2\?/g)?.length, 1, "rings once");
        assert.deepEqual(child.reports(), [
          { v: 2, re: "wo-7", state: "accepted" },
          // TG-4: the choices' labels go along (for the lead's Telegram topic); never the answer.
          { v: 2, re: "wo-7", state: "asked-user", id: "q-1", question: "Ship v1 or v2?", options: ["v1", "v2"], report: "asks YOU in its pane q-1 (re wo-7): Ship v1 or v2?" },
        ]);
        assert.ok(!existsSync(child.askDir()), "not routed through the lead");
        let settled = false;
        void pending.then(() => { settled = true; });
        await settle();
        assert.equal(settled, false, "the tool blocks until answered");
        child.dialogs[0].component.handleInput("\x1b[B");
        child.dialogs[0].component.handleInput("\r");
        const out = await pending;
        assert.equal(out.content[0].text, "User answered: v2");
        assert.deepEqual(out.details, { id: "q-1", re: "wo-7", audience: "user", question: "Ship v1 or v2?", answer: "v2" });
        assert.equal(child.phases().at(-1), "working", "back to the phase before the dialog");
        assert.doesNotMatch(child.card(), /answer the question below/);
        assert.deepEqual(child.reports(), [{ v: 2, re: "wo-7", state: "user-answered", id: "q-1", question: "Ship v1 or v2?", status: "answered", report: "answered q-1 (re wo-7): Ship v1 or v2?" }]);

        // Esc: the tool says so, and the lead's note records the cancel.
        const cancelled = child.ask({ question: "Free text?", audience: "user" });
        await settle();
        child.dialogs[1].component.handleInput("\x1b");
        assert.equal((await cancelled).content[0].text, "User cancelled the question.");
        assert.deepEqual(child.reports().map(({ state, id, report }) => [state, id, report]), [
          ["asked-user", "q-2", "asks YOU in its pane q-2 (re wo-7): Free text?"],
          ["user-answered", "q-2", "cancelled q-2 (re wo-7): Free text?"],
        ]);
      } finally {
        child.cleanup();
      }
    });

    it("TG-5: an answer from the lead for an open in-pane question (sent from Telegram) closes its dialog and is its answer", async () => {
      const child = await bootUiChild();
      try {
        const pending = child.ask({ question: "Ship v1 or v2?", audience: "user", options: [{ label: "v1" }, { label: "v2" }] });
        await settle();
        assert.equal(child.dialogs.length, 1, "dialog open in the pane");
        const { queueInboxMessage } = await import("../pi-extension/subagents/child-inbox.ts");
        queueInboxMessage(process.env.PI_SUBAGENT_SESSION!, { v: 2, id: "m-9", kind: "answer", re: "q-1", text: "v2 please" });
        // The child's inbox timer is unref'd: keep the loop alive while it runs.
        const alive = setInterval(() => {}, 50);
        const out = await pending.finally(() => clearInterval(alive));
        assert.equal(out.content[0].text, "User answered: v2 please");
        assert.equal(out.details.answer, "v2 please");
        assert.deepEqual(child.reports().map(({ state, status }: any) => [state, status]), [["accepted", undefined], ["asked-user", undefined], ["user-answered", "answered"]]);
      } finally {
        child.cleanup();
      }
    });

    it("rv-36: answered in the pane first, a later pane answer from Telegram is dropped, never the model's", async () => {
      const child = await bootUiChild();
      const alive = setInterval(() => {}, 50);
      try {
        const pending = child.ask({ question: "Ship v1 or v2?", audience: "user", options: [{ label: "v1" }, { label: "v2" }] });
        await settle();
        child.dialogs[0].component.handleInput("\r");
        const out = await pending;
        assert.equal(out.content[0].text, "User answered: v1");
        const { queueInboxMessage, inboxDir } = await import("../pi-extension/subagents/child-inbox.ts");
        queueInboxMessage(process.env.PI_SUBAGENT_SESSION!, { v: 2, id: "m-9", kind: "answer", re: "q-1", text: "v2 from the phone", pane: true });
        const { readdirSync } = await import("node:fs");
        for (const started = Date.now(); readdirSync(inboxDir(process.env.PI_SUBAGENT_SESSION!)).some((name) => name.endsWith(".json")); await new Promise((resolve) => setTimeout(resolve, 20))) {
          if (Date.now() - started > 30_000) assert.fail("never taken");
        }
        await settle();
        assert.deepEqual(child.sent(), [], "not a message for the model");
        const answered = child.reports().find((report: any) => report.state === "user-answered");
        assert.equal(answered?.via, undefined, "the pane won: its note says so (no via)");
      } finally {
        clearInterval(alive);
        child.cleanup();
      }
    });

    it("A2-2: the answer reaches the child's tool result only, never the sidecar for the lead", async () => {
      const child = await bootUiChild();
      try {
        const SECRET = "s3cr3t-XYZ";
        const pending = child.ask({ question: "Token?", audience: "user" });
        await settle();
        for (const ch of SECRET) child.dialogs[0].component.handleInput(ch);
        child.dialogs[0].component.handleInput("\r");
        const out = await pending;
        assert.equal(out.content[0].text, `User answered: ${SECRET}`, "the child model still gets the answer");
        assert.equal(out.details.answer, SECRET);
        const files = readdirSync(child.dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
        assert.ok(files.some((file) => file.includes("child.jsonl.reports")), "the notes were written");
        for (const file of files) assert.ok(!readFileSync(file, "utf8").includes(SECRET), `${file} holds the answer`);
        const notes = child.reports().filter((r) => r.state === "user-answered");
        assert.deepEqual(notes, [{ v: 2, re: "wo-7", state: "user-answered", id: "q-1", question: "Token?", status: "answered", report: "answered q-1 (re wo-7): Token?" }]);
      } finally {
        child.cleanup();
      }
    });

    it("a launch approval of its own (nested spawn) pulses the card, publishes `approval` and rings once (P1-7)", async () => {
      const child = await bootUiChild();
      try {
        const pending = approvePane(child.ctx as any, undefined, "Launch scout", ["Profile: scout"], "Goal: look", false, child.events);
        await until(() => child.dialogs.length > 0, "the approval dialog (opens when the batch window closes)");
        assert.equal(child.dialogs.length, 1, "dialog open in the pane");
        assert.equal(child.phases().at(-1), "approval", "the last published phase (see the question test)");
        assert.match(child.card(), /◆ NEEDS APPROVAL · order 7/);
        assert.match(child.card(), /↪ approve or cancel the launch below/);
        await tmuxIdle();
        assert.equal(child.tmuxLog().match(/display-message -t %99 api needs approval: Launch scout/g)?.length, 1, "rings once");
        // Never the lead's border: that mark is the lead's own dialogs only.
        assert.doesNotMatch(child.tmuxLog(), /@pi-lead-attention/);
        child.dialogs[0].component.handleInput("\r");
        assert.equal(await pending, "Goal: look");
        assert.equal(child.phases().at(-1), "working", "back to the phase before the dialog");
        assert.doesNotMatch(child.card(), /NEEDS APPROVAL/);
      } finally {
        child.cleanup();
      }
    });

    it("orchestrator questions stay routed through the lead, even with a UI", async () => {
      const child = await bootUiChild();
      try {
        const out = await child.ask({ question: "Which port?" });
        assert.match(out.content[0].text, /^Question q-1 sent to the orchestrator\./);
        assert.equal(child.dialogs.length, 0);
        assert.equal(readdirSync(child.askDir()).length, 1);
      } finally {
        child.cleanup();
      }
    });

    it("headless: a user question falls back to the lead (today's steer path)", async () => {
      const child = await bootUiChild();
      try {
        const out = await child.ask({ question: "Ship?", audience: "user" }, { hasUI: false });
        assert.match(out.content[0].text, /^Question q-1 sent to the user \(via the orchestrator; this pane has no UI\)\./);
        assert.equal(child.dialogs.length, 0);
        const { deliverQuestions } = await import("../pi-extension/subagents/reports.ts");
        const asked: any[] = [];
        deliverQuestions(join(child.dir, "child.jsonl"), (q) => asked.push(q));
        assert.deepEqual(asked.map(({ id, audience }) => [id, audience]), [["q-1", "user"]]);
        assert.deepEqual(child.reports().filter((r) => r.state !== "accepted"), [], "no pane notes");
      } finally {
        child.cleanup();
      }
    });
  });

  describe("in the lead", () => {
    const makeChild = (dir: string) => ({
      id: "api", name: "api", agent: "repo", task: "", surface: "%pi-test-u8", startTime: Date.now(), interactive: true, persistent: true,
      sessionFile: join(dir, "api.jsonl"), registryDir: join(dir, "artifacts"),
      statusState: createStatusState({ startTimeMs: 0 }),
    });

    function withLead(run: (env: { dir: string; api: any; lead: any; sentMessages: any[]; renderers: any[]; notes: string[]; tmuxLog: () => string; bells: () => number }) => Promise<void>) {
      return async () => {
        const tmux = fakeTmux({ pane: "%98" });
        const { dir } = tmux;
        const prev = { isTTY: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"), write: process.stdout.write };
        let bells = 0;
        // Count the bell without writing it into the test runner's output.
        Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
        process.stdout.write = ((chunk: any, ...rest: any[]) => (chunk === "\x07" ? (bells++, true) : prev.write.call(process.stdout, chunk, ...rest))) as any;
        const { api, sentMessages, registeredMessageRenderers, fire, lead } = createMockExtensionApi();
        (subagentsModule as any).default(api);
        const notes: string[] = [];
        fire("session_start", {}, { ...lead.ctx, hasUI: true, ui: { setStatus() {}, setWidget() {}, notify: (text: string, level: string) => notes.push(`${level}: ${text}`) } });
        runningMap.clear();
        try {
          await run({ dir, api, lead, sentMessages, renderers: registeredMessageRenderers, notes, tmuxLog: tmux.text, bells: () => bells });
        } finally {
          runningMap.clear();
          process.stdout.write = prev.write;
          if (prev.isTTY) Object.defineProperty(process.stdout, "isTTY", prev.isTTY);
          else delete (process.stdout as any).isTTY;
          tmux.restore();
        }
      };
    }

    it("shows both notes dim without a turn, and the panel row says to answer in the child's pane", withLead(async ({ dir, sentMessages, renderers }) => {
      const { queueReport } = await import("../pi-extension/subagents/reports.ts");
      const child: any = makeChild(dir);
      runningMap.set(child.id, child);
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "asked-user", id: "q-3", question: "Ship v1 or v2?", report: "asks YOU in its pane q-3 (re wo-7): Ship v1 or v2?" });
      deliverPendingReport(child);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.customType, message.content, options]), [
        ["subagent_user_question", 'Sub-agent "api": asks YOU in its pane q-3 (re wo-7): Ship v1 or v2?', { triggerTurn: false }],
      ]);
      const { renderer } = renderers.find((entry: any) => entry.name === "subagent_user_question");
      assert.ok(renderer(sentMessages[0].message, {}, {}).render(100).join("").startsWith(`${paletteModule.PALETTE.ready.ansi}  ↪ Sub-agent "api": asks YOU in its pane question 3`), "dim");

      const phases = new Map([[child.surface, "question"]]);
      const lines = strip(renderFlockPanelLines([child], 120, phases, { flockOn: true, autoSpawn: false }));
      assert.ok(lines.some((line) => /asking · question 3 → YOU │$/.test(line)));
      assert.ok(lines.some((line) => /^│   ↳ asks YOU in its pane: "Ship v1 or v2\?" · \/fl → f to answer there +│$/.test(line)), lines.join("\n"));
      assert.match(lines.at(-1)!, /^╰ \? api needs your answer · \/fl then f ─+╯$/);
      const [row] = dashboardView([child], { flockOn: true, autoSpawn: false }, phases).children;
      assert.deepEqual(row.questions, [{ id: "q-3", re: "wo-7", audience: "user", question: "Ship v1 or v2?", inPane: true }]);

      sentMessages.length = 0;
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "user-answered", id: "q-3", question: "Ship v1 or v2?", status: "answered", report: "answered q-3 (re wo-7): Ship v1 or v2?" });
      deliverPendingReport(child);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.customType, message.content, (({ envelope, ...details }) => details)(message.details), options]), [
        ["subagent_user_question", 'Sub-agent "api": answered q-3 (re wo-7): Ship v1 or v2?', { name: "api", agent: "repo", id: "q-3", state: "user-answered", re: "wo-7", question: "Ship v1 or v2?", status: "answered" }, { triggerTurn: false }],
      ]);
      assert.equal(child.questions.size, 0);
    }));

    it("A2-2: the lead's note never carries an answer, even from a child that still sends one", withLead(async ({ dir, sentMessages, renderers }) => {
      const { queueReport } = await import("../pi-extension/subagents/reports.ts");
      const SECRET = "s3cr3t-XYZ";
      const child: any = makeChild(dir);
      runningMap.set(child.id, child);
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "asked-user", id: "q-3", question: "Token?", report: "asks YOU in its pane q-3 (re wo-7): Token?" });
      // The shape an older child sent: the answer in `answer` and in `report`.
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "user-answered", id: "q-3", question: "Token?", answer: SECRET, report: `answered q-3: ${SECRET}` } as any);
      queueReport(child.sessionFile, { v: 2, state: "asked-user", id: "q-4", question: "Other?", report: "asks YOU in its pane q-4: Other?" });
      queueReport(child.sessionFile, { v: 2, state: "user-answered", id: "q-4", question: "Other?", status: "cancelled", report: "cancelled q-4: Other?" });
      deliverPendingReport(child);
      assert.deepEqual(sentMessages.map(({ message }) => message.content), [
        'Sub-agent "api": asks YOU in its pane q-3 (re wo-7): Token?',
        'Sub-agent "api": answered q-3 (re wo-7): Token?',
        'Sub-agent "api": asks YOU in its pane q-4: Other?',
        'Sub-agent "api": cancelled q-4: Other?',
      ]);
      assert.deepEqual(sentMessages.map(({ message }) => message.details.status), [undefined, "answered", undefined, "cancelled"]);
      assert.ok(!JSON.stringify(sentMessages).includes(SECRET), "no answer in lead messages or details");
      const { renderer } = renderers.find((entry: any) => entry.name === "subagent_user_question");
      assert.ok(sentMessages.every(({ message }) => !renderer(message, {}, {}).render(200).join("").includes(SECRET)));
      const lines = strip(renderFlockPanelLines([child], 120, new Map([[child.surface, "working"]]), { flockOn: true, autoSpawn: false }));
      assert.ok(!lines.join("\n").includes(SECRET));
      assert.ok(!JSON.stringify(dashboardView([child], { flockOn: true, autoSpawn: false }, new Map()).children).includes(SECRET));
    }));

    it("a question still open in the pane gets a feed event and a bell in the lead, never a model steer or a toast", withLead(async ({ api, dir, sentMessages, notes, tmuxLog, bells }) => {
      const { queueReport } = await import("../pi-extension/subagents/reports.ts");
      const MIN = 60_000;
      const config = { questionMs: 10 * MIN, orderMs: 15 * MIN };
      const child: any = makeChild(dir);
      runningMap.set(child.id, child);
      queueReport(child.sessionFile, { v: 2, re: "wo-7", state: "asked-user", id: "q-1", question: "Ship?", report: "asks YOU in its pane q-1 (re wo-7): Ship?" });
      deliverPendingReport(child);
      sentMessages.length = 0;
      const phases = new Map([[child.surface, "question"]]);
      sendDueReminders(api, 0, phases, config);
      sendDueReminders(api, 10 * MIN, phases, config);
      sendDueReminders(api, 30 * MIN, phases, config);
      assert.deepEqual(sentMessages, [], "no steer to the model");
      // DX-5: a feed event, not a toast; the bell (below) and the panel row stay.
      assert.deepEqual(notes, []);
      assert.deepEqual((({ kind, level, child, re, text }) => ({ kind, level, child, re, text }))(flockEvents().at(-1)!),
        { kind: "status", level: "warn", child: "api", re: "q-1", text: '⏰ Reminder: "api" has waited 10m for an answer to question 1 (re order 7). Answer it in its pane: /fl → f.' });
      assert.equal(bells(), 1, "one bell");
      await tmuxIdle();
      assert.match(tmuxLog(), /display-message -t %98 api still waits for your answer in its pane/);
    }));

    it("UX2-06: /reload restores a reconnected child's open in-pane question from the lead's notes", async () => {
      const { writeFileSync } = await import("node:fs");
      const { mostUrgent } = await import("../pi-extension/subagents/flock-dashboard.ts");
      const tmux = fakeTmux({ pane: "%98", tmux: "/tmp/pi-flock-no-socket,0,0" });
      const panes = join(tmux.dir, "panes.txt");
      const state = (name: string) => JSON.stringify({ owner: "lead", id: name, name, agent: "repo", startTime: Date.now(), sessionFile: join(tmux.dir, `${name}.jsonl`), persistent: true, interactive: true });
      writeFileSync(panes, `%5 ${state("web")}\n%6 ${state("api")}\n`);
      tmux.write((LOG_ARGS) => `${LOG_ARGS}\ncase "$*" in *"list-panes -t"*) cat '${panes}';; esac`);
      const note = (name: string, id: string, state: string, extra: object = {}) =>
        ({ type: "custom_message", customType: "subagent_user_question", details: { name, agent: "repo", id, state, question: `${id}?`, ...extra } });
      const branch = [
        note("api", "q-2", "asked-user"),
        note("api", "q-2", "user-answered", { status: "cancelled" }),
        note("api", "q-3", "asked-user", { re: "wo-7", question: "Ship v1 or v2?" }),
        note("web", "q-1", "asked-user"),
        { type: "custom_message", customType: "subagent_result", details: { name: "web", closed: true } },
      ];
      const { api, fire, lead } = createMockExtensionApi();
      (subagentsModule as any).default(api);
      runningMap.clear();
      try {
        fire("session_start", {}, { ...lead.ctx, sessionManager: { ...lead.ctx.sessionManager, getSessionId: () => "lead", getBranch: () => branch } });
        const child = runningMap.get("api");
        assert.ok(child, "api reconnected");
        assert.deepEqual([...(child.questions ?? [])], [["q-3", { re: "wo-7", audience: "user", question: "Ship v1 or v2?", inPane: true }]]);
        assert.equal(runningMap.get("web").questions?.size ?? 0, 0, "a close settles the child's questions");
        const phases = new Map([["%5", "reported"], ["%6", "question"]]);
        const lines = strip(renderFlockPanelLines([...runningMap.values()], 120, phases, { flockOn: true, autoSpawn: false }));
        assert.ok(lines.some((line) => /^│   ↳ asks YOU in its pane: "Ship v1 or v2\?" · \/fl → f to answer there +│$/.test(line)), lines.join("\n"));
        assert.match(lines.at(-1)!, /^╰ \? api needs your answer · \/fl then f ─+╯$/);
        const view = dashboardView([...runningMap.values()], { flockOn: true, autoSpawn: false }, phases);
        assert.equal(mostUrgent(view.children)?.name, "api", "the dashboard opens on the question, not web's report");
      } finally {
        fire("session_shutdown", { reason: "reload" });
        // The reconnected children's watchers drop their ids from the running map once their tmux poll returns: let them, before the next test.
        await tmuxIdle();
        await settle();
        runningMap.clear();
        tmux.restore();
      }
    });

    it("orchestrator questions still steer the lead model, and so does a headless child's user question", withLead(async ({ dir, sentMessages, notes }) => {
      const { queueQuestion } = await import("../pi-extension/subagents/reports.ts");
      const child: any = makeChild(dir);
      runningMap.set(child.id, child);
      queueQuestion(child.sessionFile, { v: 2, id: "q-1", audience: "orchestrator", name: "api", agent: "repo", question: "Which port?" });
      queueQuestion(child.sessionFile, { v: 2, id: "q-2", audience: "user", name: "api", agent: "repo", question: "Ship?" });
      deliverPendingQuestion(child);
      assert.deepEqual(sentMessages.map(({ options }) => options), [{ triggerTurn: true, deliverAs: "steer" }, { triggerTurn: true, deliverAs: "steer" }]);
      assert.match(sentMessages[1].message.content, /ask the user \(ask_user_question\)/);
      assert.deepEqual(notes, ["warning: api asks you: Ship? — /flock then a, or answer in its pane"]);
      assert.ok([...child.questions.values()].every((q: any) => !q.inPane), "routed questions are answered with a");
    }));

    it("A2-26: a busy lead's question reaches the human at once; one answered meanwhile never reaches the model as a question, and reminders wait for delivery", withLead(async ({ api, lead, dir, sentMessages, notes, tmuxLog, bells, renderers }) => {
      const { queueQuestion, queuedFiles } = await import("../pi-extension/subagents/reports.ts");
      const MIN = 60_000;
      const config = { questionMs: 10 * MIN, orderMs: 15 * MIN };
      // Own id: an earlier test's reconnected "api" watcher may still remove its id from the running map.
      const child: any = { ...makeChild(dir), id: "api-a2-26", registryDir: undefined };
      runningMap.set(child.id, child);
      lead.start(); // a long tool call, e.g. a codemode script waiting on launch approvals
      queueQuestion(child.sessionFile, { v: 2, id: "q-1", re: "wo-7", audience: "orchestrator", name: "api", agent: "repo", question: "Which\nport?" });
      queueQuestion(child.sessionFile, { v: 2, id: "q-2", re: "wo-7", audience: "orchestrator", name: "api", agent: "repo", question: "Which host?" });
      deliverPendingQuestion(child);
      deliverPendingQuestion(child); // the next watcher tick: no second toast
      assert.deepEqual(sentMessages, [], "nothing that starts a turn goes to a busy lead");
      // DX-5: no toast and no event of its own; the feed records each question once it reaches the lead. The bells
      // (below), the panel row and the dashboard's open questions stay.
      assert.deepEqual(notes, []);
      assert.equal(flockEvents().some((event) => event.child === "api" && event.kind === "question"), false);
      assert.equal(bells(), 2);
      await tmuxIdle();
      assert.match(tmuxLog(), /display-message -t %98 api asks the lead: Which port\?/);

      const phases = new Map([[child.surface, "question"]]);
      sendDueReminders(api, 0, phases, config);
      sendDueReminders(api, 11 * MIN, phases, config);
      assert.deepEqual(sentMessages, [], "no reminder for a question the lead's model has not got");

      handleSubagentSteer({ name: "api", kind: "answer", re: "q-1", message: "8080" }); // dashboard `a` while the lead is busy
      lead.settle();
      deliverPendingQuestion(child);
      assert.deepEqual(sentMessages.map(({ message, options }) => [message.details.id, !!message.details.settled, options.triggerTurn]), [["q-1", true, false], ["q-2", false, true]]);
      assert.equal(sentMessages[0].message.content, 'Sub-agent "api" asked q-1 (re wo-7), settled before it reached you (answered, or the child moved on); no reply needed:\n\nWhich\nport?');
      assert.equal(queuedFiles(`${child.sessionFile}.ask.d`).length, 0);
      lead.settle();
      deliverPendingQuestion(child);
      assert.equal(sentMessages.length, 2, "never sent again");

      sendDueReminders(api, 12 * MIN, phases, config);
      sendDueReminders(api, 22 * MIN, phases, config);
      assert.deepEqual(sentMessages.slice(2).map(({ message }) => message.content), [
        'Reminder: "api" still waits for your answer to q-2 (re wo-7), delivered to you 10m ago. Reply with subagent_message({ name: "api", kind: "answer", re: "q-2", message: "…" }).',
      ]);

      const { renderer } = renderers.find((entry: any) => entry.name === "subagent_question");
      const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => text };
      const box = strip(renderer(sentMessages[0].message, { expanded: true }, theme).render(120)).join("\n");
      assert.match(box, /api \(repo\) — asked question 1 on order 7 · settled, no reply needed/);
      assert.doesNotMatch(box, /Reply:/);
    }));
  });

  it("the lead-side ask dialog is gone", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    assert.ok(!existsSync(join(root, "pi-extension/subagents/ask-dialog.ts")));
    for (const file of ["pi-extension/subagents/index.ts", "pi-extension/subagents/flock-command.ts", "pi-extension/subagents/flock-dashboard.ts", "README.md", "PROTOCOL.md"]) {
      assert.doesNotMatch(readFileSync(join(root, file), "utf8"), /ask-dialog|askDialog|PI_FLOCK_ASK_DIALOG/, file);
    }
  });
});

describe("the lead's ask_user_question (flock's question dialog)", () => {
  const strip = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  const DOWN = "\x1b[B";
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

  /** The lead's tool and a TUI ctx whose dialogs land in `dialogs`. */
  function leadTool(ctxOverrides: object = {}) {
    const pi = createMockExtensionApi();
    (subagentsModule as any).default(pi.api);
    const tool = pi.registeredTools.find((t) => t.name === "ask_user_question");
    const dialogs: any[] = [];
    const ctx = {
      hasUI: true, mode: "tui",
      ui: { custom: (factory: any) => new Promise((resolve) => dialogs.push(factory({ requestRender() {}, terminal: { rows: 40 } }, {}, {}, resolve))) },
      ...ctxOverrides,
    };
    const ask = (params: object, signal?: AbortSignal) => tool.execute("t1", params, signal, undefined, ctx);
    const keys = async (...inputs: string[]) => {
      await settle();
      for (const input of inputs) for (const ch of input.startsWith("\x1b") ? [input] : input) dialogs.at(-1).handleInput(ch);
    };
    return { tool, ask, keys, dialogs };
  }
  const text = (result: any) => result.content[0].text;

  it("is registered in the lead only, with the standalone extension's parameters", () => {
    const { tool } = leadTool();
    assert.deepEqual(Object.keys(tool.parameters.properties), ["question", "details", "options", "multiSelect"]);
    assert.deepEqual(tool.parameters.required, ["question"]);
    assert.deepEqual(Object.keys(tool.parameters.properties.options.items.properties), ["label", "description", "value"]);
    assert.ok(tool.promptGuidelines.some((g: string) => /one question per tool call/.test(g)));
    assert.ok(tool.promptGuidelines.some((g: string) => /\(Recommended\)/.test(g)));
    assert.ok(tool.promptSnippet);
    const child = createMockExtensionApi();
    const restore = setEnv({ PI_SUBAGENT_SESSION: "/tmp/child.jsonl" });
    try {
      (subagentsModule as any).default(child.api);
    } finally {
      restore();
    }
    assert.equal(child.registeredTools.some((t) => t.name === "ask_user_question"), false);
  });

  it("shows `details` under the question in the flock frame, titled QUESTION FOR YOU", async () => {
    const { ask, dialogs } = leadTool();
    const pending = ask({ question: "Which database?", details: "Both are licensed.", options: [{ label: "Postgres" }] });
    await settle();
    const lines = strip(dialogs[0].render(60));
    assert.match(lines[0], /^╭ \? QUESTION FOR YOU ─+╮$/);
    assert.match(lines.join("\n"), /│ Which database\? +│\n│ +│\n│ Both are licensed\. +│\n│ +│\n│ › 1\. Postgres/);
    dialogs[0].handleInput("\x1b");
    await pending;
  });

  it("single: `User selected: <n>. <label>`, with the value when it differs", async () => {
    let lead = leadTool();
    const options = [{ label: "Postgres (Recommended)", value: "pg", description: "already deployed" }, { label: "MySQL" }];
    let pending = lead.ask({ question: "Which database?", options });
    await lead.keys("\r");
    let result = await pending;
    assert.equal(text(result), "User selected: 1. Postgres (Recommended) (value: pg)");
    assert.deepEqual(result.details.picked, [{ index: 1, label: "Postgres (Recommended)", value: "pg" }]);
    assert.equal(lead.tool.renderResult(result, {}, theme).text, "✓ 1. Postgres (Recommended) (value: pg)");
    lead = leadTool();
    pending = lead.ask({ question: "Which database?", options });
    await lead.keys(DOWN, "\r");
    assert.equal(text(await pending), "User selected: 2. MySQL");
  });

  it("multi: lists the picked options, then a typed one", async () => {
    const { ask, keys } = leadTool();
    const pending = ask({ question: "Where?", multiSelect: true, options: [{ label: "dev", value: "d" }, { label: "", value: "x" }, { label: "prod" }] });
    // Blank labels are dropped: dev, prod, Other…, Submit.
    await keys(" ", DOWN, " ", DOWN, "\r", "staging", "\r", DOWN, "\r");
    assert.equal(text(await pending), "User selected:\n- 1. dev (value: d)\n- 2. prod\nUser answered: staging");
  });

  it("typed: `User answered: <text>` for a free-text question and for Other…", async () => {
    let lead = leadTool();
    let pending = lead.ask({ question: "Which branch?", options: [] });
    await lead.keys("main", "\r");
    let result = await pending;
    assert.equal(text(result), "User answered: main");
    assert.equal(lead.tool.renderResult(result, {}, theme).text, "✓ main");
    lead = leadTool();
    pending = lead.ask({ question: "Which?", options: [{ label: "v1" }] });
    await lead.keys(DOWN, "\r", "v3", "\r");
    assert.equal(text(await pending), "User answered: v3");
  });

  it("cancel: Esc or an aborted call returns `User cancelled the question.`", async () => {
    const lead = leadTool();
    let pending = lead.ask({ question: "Which?" });
    await lead.keys("\x1b");
    const result = await pending;
    assert.equal(text(result), "User cancelled the question.");
    assert.equal(result.details.status, "cancelled");
    assert.equal(lead.tool.renderResult(result, {}, theme).text, "cancelled");
    const controller = new AbortController();
    pending = lead.ask({ question: "Which?" }, controller.signal);
    await settle();
    controller.abort();
    assert.equal(text(await pending), "User cancelled the question.");
  });

  it("without a terminal UI (print, JSON, RPC) fails with a clear error instead of waiting", async () => {
    for (const ctx of [{ hasUI: false, mode: "print" }, { hasUI: true, mode: "rpc" }]) {
      const { ask, dialogs } = leadTool(ctx);
      await assert.rejects(ask({ question: "Which?" }), /needs Pi's interactive terminal UI/);
      assert.equal(dialogs.length, 0);
    }
  });

  it("renders the call as one line `ask_user_question <question>`", () => {
    const { tool } = leadTool();
    assert.equal(tool.renderCall({ question: "Ship v1\nor v2?" }, theme).text, "ask_user_question Ship v1 or v2?");
  });
});
