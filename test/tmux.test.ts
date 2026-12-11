// tmux.ts: exit sidecar, escaping, column layout and pane chrome.
import { fakeTmux, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellEscape, pollForExit, __pollForExitTest__ } from "../pi-extension/subagents/tmux.ts";

// A2-9: built from parts so the literal never sits in this file (or a terminal showing it).
const DONE_LINE = `__${["SUBAGENT", "DONE", "0__"].join("_")}`;

describe("tmux.ts pollForExit (A2-9)", () => {
  type Files = { exitFile: string; errorFile: string; sessionFile: string; option: string };
  /**
   * Polls a fake pane that shows the done line; `option` holds its `@pi-child-exit`. `launch`: a launch with
   * exit-code and error files (else an older one). `onTick` gets the tick count; polling stops after 20 ticks.
   */
  async function poll(launch: boolean, onTick: (ticks: number, files: Files) => void = () => {}, setup: (files: Files) => void = () => {}) {
    const fake = fakeTmux({ pane: "%0", tmux: "/tmp/fake,1,0", script: () => `here="$(dirname "$0")"\ncase "$1" in capture-pane) cat "$here/screen";; display-message) [ -f "$here/gone" ] && echo " " || echo "%5 $(cat "$here/option" 2>/dev/null)";; esac\nexit 0` });
    writeFileSync(join(fake.dir, "screen"), `review notes\n${DONE_LINE}\n`);
    const files = { exitFile: join(fake.dir, "svc.sh.exit-code"), errorFile: join(fake.dir, "svc.sh.error.json"), sessionFile: join(fake.dir, "svc.jsonl"), option: join(fake.dir, "option") };
    setup(files);
    const stop = new AbortController();
    let ticks = 0;
    try {
      const result = await pollForExit("%5", stop.signal, {
        interval: 10, sessionFile: files.sessionFile, ...(launch ? { exitFile: files.exitFile, errorFile: files.errorFile } : {}),
        onTick: () => { if (++ticks > 20) stop.abort(); onTick(ticks, files); },
      });
      return { result, ticks };
    } finally {
      fake.restore();
    }
  }
  const error = JSON.stringify({ type: "error", errorMessage: "overloaded" });

  it("ignores the done line in the pane and exits on the launch's exit-code file", async () => {
    const { result, ticks } = await poll(true, (n, { exitFile }) => n === 3 && writeFileSync(exitFile, "3\n"));
    assert.deepEqual(result, { reason: "sentinel", exitCode: 3 });
    assert.equal(ticks, 3);
  });

  it("still reads the done line from the pane for a child launched without an exit-code file", async () => {
    const { result, ticks } = await poll(false);
    assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
    assert.equal(ticks, 0);
  });

  it("A2-9 review: a launch ignores a stale session-wide error sidecar and reads its own", async () => {
    const stale = await poll(true, (n, { exitFile }) => n === 2 && writeFileSync(exitFile, "0\n"), ({ sessionFile }) => writeFileSync(`${sessionFile}.exit`, error));
    assert.deepEqual(stale.result, { reason: "sentinel", exitCode: 0 });
    assert.equal(stale.ticks, 2);
    const own = await poll(true, (n, { errorFile }) => n === 2 && writeFileSync(errorFile, error));
    assert.deepEqual(own.result, { reason: "error", exitCode: 1, errorMessage: "overloaded" });
    assert.equal(own.ticks, 2);
  });

  it("A2-9 review: sees the exit in the pane option when the exit-code file never comes", async () => {
    const { result, ticks } = await poll(true, (n, { option }) => n === 2 && writeFileSync(option, "4"));
    assert.deepEqual(result, { reason: "sentinel", exitCode: 4 });
    assert.equal(ticks, 2);
  });

  it("A2-9 review: a pane that is gone is a crash, though display-message succeeds for it", async () => {
    const { result, ticks } = await poll(true, (n, { option }) => n === 2 && writeFileSync(join(option, "..", "gone"), ""));
    assert.deepEqual(result, { reason: "error", exitCode: 1, errorMessage: "tmux pane closed" });
    assert.equal(ticks, 2);
  });
});

describe("tmux.ts interpretExitSidecar", () => {
  const { interpretExitSidecar } = __pollForExitTest__;

  it("no longer decodes ping payloads (ask_question keeps the session open instead)", () => {
    // ask_question writes a `.ask` signal, not a `.exit` ping sidecar, so an
    // unknown `type: "ping"` payload now falls through to a clean done.
    assert.deepEqual(
      interpretExitSidecar({ type: "ping", name: "Worker", message: "need help" }),
      { reason: "done", exitCode: 0 },
    );
  });

  it("decodes done payloads", () => {
    assert.deepEqual(interpretExitSidecar({ type: "done" }), {
      reason: "done",
      exitCode: 0,
    });
  });

  it("decodes error payloads and propagates the message with a non-zero exit code", () => {
    assert.deepEqual(
      interpretExitSidecar({
        type: "error",
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
        stopReason: "error",
      }),
      {
        reason: "error",
        exitCode: 1,
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
      },
    );
  });

  it("falls back to a placeholder when error payload has no errorMessage", () => {
    const result = interpretExitSidecar({ type: "error" });
    assert.equal(result.reason, "error");
    assert.equal(result.exitCode, 1);
    assert.match(result.errorMessage ?? "", /no errorMessage/);
  });

  it("treats unknown payload shapes as done", () => {
    assert.deepEqual(interpretExitSidecar({}), { reason: "done", exitCode: 0 });
    assert.deepEqual(interpretExitSidecar(null), { reason: "done", exitCode: 0 });
  });
});

describe("tmux.ts", () => {
  describe("shellEscape", () => {
    it("wraps in single quotes", () => {
      assert.equal(shellEscape("hello"), "'hello'");
    });

    it("escapes single quotes", () => {
      assert.equal(shellEscape("it's"), "'it'\\''s'");
    });

    it("handles empty string", () => {
      assert.equal(shellEscape(""), "''");
    });

    it("handles special characters", () => {
      const input = 'echo "hello $world" && rm -rf /';
      const escaped = shellEscape(input);
      assert.ok(escaped.startsWith("'"));
      assert.ok(escaped.endsWith("'"));
      // Inside single quotes, everything is literal
      assert.ok(escaped.includes("$world"));
    });
  });
});

describe("tmux column layout", () => {
  it("groups panes into columns and fills each up to two before opening a new one", async () => {
    const { groupPanesIntoColumns, chooseSubagentSplit } = await import("../pi-extension/subagents/tmux.ts");
    const pane = (id: string, left: number, top: number) => ({ id, left, top });

    // Only the orchestrator → new column.
    assert.deepEqual(chooseSubagentSplit(groupPanesIntoColumns([pane("%0", 0, 0)]), 0), { direction: "new-column" });

    // One child in column 1 → stack below it.
    const one = groupPanesIntoColumns([pane("%0", 0, 0), pane("%1", 80, 0)]);
    assert.deepEqual(chooseSubagentSplit(one, 0), { direction: "down", from: "%1" });

    // Column 1 full → new column.
    const two = groupPanesIntoColumns([pane("%0", 0, 0), pane("%2", 80, 25), pane("%1", 80, 0)]);
    assert.deepEqual(two[1].map((p) => p.id), ["%1", "%2"]);
    assert.deepEqual(chooseSubagentSplit(two, 0), { direction: "new-column" });

    // A pane closed in column 1 → refill it before using column 2's slot.
    const gap = groupPanesIntoColumns([pane("%0", 0, 0), pane("%2", 60, 0), pane("%3", 120, 0), pane("%4", 120, 25)]);
    assert.deepEqual(chooseSubagentSplit(gap, 0), { direction: "down", from: "%2" });
  });

  it("places children 1-6 two per column right of the lead", async () => {
    const { groupPanesIntoColumns, chooseSubagentSplit } = await import("../pi-extension/subagents/tmux.ts");
    // Simulate tmux: "down" stacks under the column's top pane, "new-column" opens at the right edge.
    let panes = [{ id: "%0", left: 0, top: 0 }];
    const choices: string[] = [];
    for (let n = 1; n <= 6; n++) {
      const choice = chooseSubagentSplit(groupPanesIntoColumns(panes), 0);
      choices.push(choice.direction === "down" ? `down:${choice.from}` : "new-column");
      const id = `%${n}`;
      if (choice.direction === "down") panes.push({ id, left: panes.find((p) => p.id === choice.from)!.left, top: 20 });
      else panes.push({ id, left: Math.max(...panes.map((p) => p.left)) + 10, top: 0 });
    }
    assert.deepEqual(choices, ["new-column", "down:%1", "new-column", "down:%3", "new-column", "down:%5"]);
    const columns = groupPanesIntoColumns(panes).map((column) => column.map((p) => p.id));
    assert.deepEqual(columns, [["%0"], ["%1", "%2"], ["%3", "%4"], ["%5", "%6"]]);
  });

  it("splits width and height equally (160x40, lead + 5 children)", async () => {
    const { equalSplit } = await import("../pi-extension/subagents/tmux.ts");
    // Columns: lead, 2, 2, 1 → 4 columns with 3 separators; tmux hands leftovers to the last.
    assert.equal(equalSplit(160, 4), 39);
    assert.equal(equalSplit(40, 2), 19);
    assert.equal(equalSplit(40, 1), 40);
    assert.equal(equalSplit(120, 3), 39);
  });

  it("never resizes panes on phase or state changes", async () => {
    const tmux = await import("../pi-extension/subagents/tmux.ts");
    assert.equal((tmux as any).updateSurfaceWeight, undefined);
    assert.equal((tmux as any).flagSurfaceAttention, undefined);
    const fake = fakeTmux({ pane: "%0", tmux: "/tmp/fake,1,0", script: (LOG_ARGS) => `${LOG_ARGS}\ncase "$1" in list-panes) echo "%0 0 0 160 40"; echo "%1 81 0 160 40";; esac` });
    const { log } = fake;
    try {
      // Phase changes are only read, never acted on with a resize.
      tmux.readChildPhases();
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.ok(!existsSync(log) || !readFileSync(log, "utf8").includes("resize-pane"));
      // Close still rebalances (positive control).
      tmux.closeSurface("%2");
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.match(readFileSync(log, "utf8"), /resize-pane -t %0 -x 79/);
    } finally {
      fake.restore();
    }
  });
});

describe("tmux pane chrome", () => {
  it("peek popup needs tmux 3.2 and non-flock panes keep a custom fallback", async () => {
    const { supportsPopup, childBorderFormat } = await import("../pi-extension/subagents/tmux.ts");
    assert.deepEqual(["tmux 3.1c", "tmux 3.2a", "tmux 3.8", "tmux next-3.4", "tmux master", "tmux 2.9"].map(supportsPopup), [false, true, true, true, true, false]);
    assert.ok(childBorderFormat("#{pane_title}").endsWith(",#{pane_title}}}"));
  });

  /**
   * Minimal tmux format evaluator for the constructs our border uses:
   * #{?cond,a,b}, #{==:a,b}, #{||:a,b}, #{name}, `@option` conditions.
   */
  function renderBorder(format: string, vars: Record<string, string>): string {
    let i = 0;
    const value = (name: string) => vars[name] ?? "";
    function parseUntil(stops: string[]): string {
      let out = "";
      let depth = 0;
      while (i < format.length) {
        if (format.startsWith("#{", i)) { out += expr(); continue; }
        const ch = format[i];
        if (ch === "[" && format[i - 1] === "#") depth++;
        if (ch === "]" && depth) depth--;
        if (!depth && stops.includes(ch)) return out;
        out += ch;
        i++;
      }
      return out;
    }
    function expr(): string {
      i += 2;
      if (format[i] === "?") {
        i++;
        const cond = format.startsWith("#{", i) ? expr() : value(parseUntil([","]));
        i++;
        const yes = parseUntil([","]);
        i++;
        const no = parseUntil(["}"]);
        i++;
        return cond && cond !== "0" ? yes : no;
      }
      for (const op of ["==:", "||:"]) {
        if (format.startsWith(op, i)) {
          i += op.length;
          const left = parseUntil([","]);
          i++;
          const right = parseUntil(["}"]);
          i++;
          if (op === "==:") return left === right ? "1" : "0";
          return (left && left !== "0") || (right && right !== "0") ? "1" : "0";
        }
      }
      const name = parseUntil(["}"]);
      i++;
      return value(name);
    }
    return parseUntil([]);
  }
  const plain = (text: string) => text.replace(/#\[[^\]]*\]/g, "");

  it("border format labels phases, buttons, the lead pane and other panes", async () => {
    const { childBorderFormat } = await import("../pi-extension/subagents/tmux.ts");
    const { PALETTE } = await import("../pi-extension/subagents/palette.ts");
    const fallback = '#{pane_index} "#{pane_title}"';
    const format = childBorderFormat(fallback);
    const child = { "@pi-child-label": "◆5 api", "@pi-child-color": "colour81", mouse: "1" };
    const expected: Record<string, string> = {
      working: "◆5 api · ⠹ working",
      question: "● ◆5 api · asking",
      approval: "◆5 api · needs approval",
      reported: "● ◆5 api · reported",
      done: "◆5 api · ✓ READY TO CLOSE",
      failed: "◆5 api · failed",
      ready: "◆5 api · idle",
      interrupted: "◆5 api · interrupted",
    };
    for (const [phase, label] of Object.entries(expected)) {
      const out = renderBorder(format, { ...child, "@pi-child-phase": phase, "@pi-child-spin": phase === "working" ? "⠹" : "" });
      // Zoom sits at the left edge so a long label never pushes it off.
      assert.equal(plain(out).trim(), `[⤢] ${label} [⧉ float] [✕ close]`, phase);
      assert.ok(out.includes(`#[fg=${PALETTE[phase as keyof typeof PALETTE].tmux}]`), phase);
    }
    // A child still running pre-RG-2 code publishes `review`: it reads `reported`, reversed, in the same colour.
    const legacy = renderBorder(format, { ...child, "@pi-child-phase": "review", mouse: "" });
    assert.equal(plain(legacy).trim(), "● ◆5 api · reported");
    assert.ok(legacy.includes(`#[fg=${PALETTE.reported.tmux}]`));
    // A2-22: a done child whose worktree branch isn't merged reads like its card, still green.
    const unmerged = renderBorder(format, { ...child, "@pi-child-phase": "done", "@pi-child-unmerged": "1", mouse: "" });
    assert.equal(plain(unmerged).trim(), "◆5 api · ✓ DONE · NOT MERGED");
    assert.ok(unmerged.includes(`#[fg=${PALETTE.done.tmux}]`));
    // RG-2: a done child under review, BLOCKed, with a failed review or a decision pending is not READY TO CLOSE.
    const { REVIEW_PALETTE } = await import("../pi-extension/subagents/palette.ts");
    const reviewWords: Record<string, string> = { reviewing: "◉ REVIEWING", block: "✗ BLOCK", fixing: "↻ FIXING", decision: "◆ REVIEW?", lead: "◇ LEAD DECIDING", failed: "! REVIEW FAILED", ok: "✓ READY TO CLOSE", skipped: "✓ READY TO CLOSE" };
    for (const [mark, word] of Object.entries(reviewWords)) {
      const out = renderBorder(format, { ...child, "@pi-child-phase": "done", "@pi-child-review": mark, mouse: "" });
      assert.equal(plain(out).trim(), `◆5 api · ${word}`, mark);
    }
    assert.ok(renderBorder(format, { ...child, "@pi-child-phase": "done", "@pi-child-review": "reviewing" }).includes(`#[fg=${REVIEW_PALETTE.reviewing.tmux}]◉ REVIEWING`));
    assert.equal(plain(renderBorder(format, { ...child, "@pi-child-phase": "working", "@pi-child-review": "block", mouse: "" })).trim(), "◆5 api · working", "fixing: its own phase");
    // No spinner yet: no stray space before the word.
    assert.equal(plain(renderBorder(format, { ...child, "@pi-child-phase": "working", mouse: "" })).trim(), "◆5 api · working");
    // Phase-less children are no longer supported: the old attention flag does nothing.
    assert.equal(plain(renderBorder(format, { ...child, "@pi-child-attention": "1", mouse: "" })).trim(), "◆5 api");
    // Toggled buttons, dimmed, same control ranges as tmux's defaults.
    const toggled = renderBorder(format, { ...child, "@pi-child-phase": "ready", window_zoomed_flag: "1", pane_floating_flag: "1" });
    assert.ok(plain(toggled).startsWith("[⤡] ") && plain(toggled).endsWith("[⧉ dock] [✕ close]"));
    assert.ok(toggled.includes("#[fg=colour244]#[range=control|8]") && toggled.includes("#[range=control|7]") && toggled.includes("#[range=control|9]"));

    // Lead pane: labelled, buttons but no close.
    const lead = renderBorder(format, { "@pi-lead": "1", "@pi-lead-name": "pi-flock", mouse: "1", pane_index: "0", pane_title: "host" });
    assert.equal(plain(lead).trim(), "🦆 lead · pi-flock [⤢ zoom] [⧉ float]");
    assert.equal(plain(renderBorder(format, { "@pi-lead": "1", "@pi-lead-name": "x" })).trim(), "🦆 lead · x");
    // UX-1: a lead dialog waiting on the user leads the label with NEEDS YOU in the attention colour.
    const needsYou = renderBorder(format, { "@pi-lead": "1", "@pi-lead-name": "x", "@pi-lead-attention": "1" });
    assert.equal(plain(needsYou).trim(), "● NEEDS YOU  🦆 lead · x");
    assert.ok(needsYou.includes(`#[fg=${PALETTE.question.tmux}]#[reverse] ● NEEDS YOU`));
    // Any other pane keeps the user's format untouched.
    assert.equal(renderBorder(format, { mouse: "1", pane_index: "2", pane_title: "vim" }), '2 "vim"');

    // Balanced braces, so tmux parses the nested conditionals.
    let depth = 0;
    for (const ch of format.replaceAll("#{", "{")) {
      if (ch === "{") depth++;
      if (ch === "}") depth--;
      assert.ok(depth >= 0);
    }
    assert.equal(depth, 0);
  });

  it("QO-2: a pane marked @pi-child-emoji leads its phase label with the state's emoji; unmarked, the plain label", async () => {
    const { childBorderFormat } = await import("../pi-extension/subagents/tmux.ts");
    const format = childBorderFormat("#{pane_title}");
    const child = { "@pi-child-label": "◆5 api", "@pi-child-color": "colour81", mouse: "" };
    const label = (vars: Record<string, string>, emoji: boolean) => plain(renderBorder(format, { ...child, ...vars, ...(emoji ? { "@pi-child-emoji": "1" } : {}) })).trim();
    const phases: Record<string, [string, string]> = {
      working: ["◆5 api · ⠹ working", "◆5 api · ⠹ working"],
      question: ["● ◆5 api · asking", "● ◆5 api · ❓ asking"],
      approval: ["◆5 api · needs approval", "◆5 api · 🛂 needs approval"],
      reported: ["● ◆5 api · reported", "● ◆5 api · 📨 reported"],
      done: ["◆5 api · ✓ READY TO CLOSE", "◆5 api · 🏁 READY TO CLOSE"],
      interrupted: ["◆5 api · interrupted", "◆5 api · 🛑 interrupted"],
      failed: ["◆5 api · failed", "◆5 api · 🍳 failed"],
      ready: ["◆5 api · idle", "◆5 api · 💤 idle"],
    };
    for (const [phase, [off, on]] of Object.entries(phases)) {
      const vars = { "@pi-child-phase": phase, "@pi-child-spin": phase === "working" ? "⠹" : "" };
      assert.equal(label(vars, false), off, phase);
      assert.equal(label(vars, true), on, phase);
    }
    const reviews: Record<string, [string, string]> = { decision: ["◆", "🙋"], lead: ["◇", "👔"], reviewing: ["◉", "🦉"], block: ["✗", "🚫"], fixing: ["↻", "🩹"], failed: ["!", "🙈"] };
    for (const [mark, [off, on]] of Object.entries(reviews)) {
      const vars = { "@pi-child-phase": "done", "@pi-child-review": mark };
      assert.ok(label(vars, false).startsWith(`◆5 api · ${off} `), mark);
      assert.equal(label(vars, true), label(vars, false).replace(` ${off} `, ` ${on} `), mark);
    }
    assert.equal(label({ "@pi-child-phase": "done", "@pi-child-unmerged": "1" }, true), "◆5 api · 🏁 DONE · NOT MERGED");
    assert.equal(label({ "@pi-child-phase": "done", "@pi-child-unmerged": "1" }, false), "◆5 api · ✓ DONE · NOT MERGED");
    // The lead pane and other panes don't change.
    assert.equal(plain(renderBorder(format, { "@pi-lead": "1", "@pi-lead-name": "x", "@pi-child-emoji": "1" })).trim(), "🦆 lead · x");
  });

  it("QO-2: a child marks its pane @pi-child-emoji as its lead's switch says, once per change", async () => {
    const tmux = fakeTmux();
    try {
      const { setChildEmojiMark } = await import("../pi-extension/subagents/tmux.ts");
      setChildEmojiMark("%5", true);
      setChildEmojiMark("%5", true);
      await until(() => tmux.calls().length === 1);
      setChildEmojiMark("%5", false);
      await until(() => tmux.calls().length === 2);
      setChildEmojiMark(undefined, true);
      setChildEmojiMark("bad", true);
      assert.deepEqual(tmux.calls(), ["set-option -p -t %5 @pi-child-emoji 1", "set-option -p -u -t %5 @pi-child-emoji"]);
    } finally {
      tmux.restore();
    }
  });

  it("upgrades every earlier pi-flock border format and leaves custom ones alone", async () => {
    const { childBorderFormat, ourBorderFallback } = await import("../pi-extension/subagents/tmux.ts");
    /** The format without its `fixing` conditional: its head and the brace that closes it. */
    const withoutFixing = (format: string) => {
      const head = "#{?#{==:#{@pi-child-review},fixing},#[fg=colour39]↻ FIXING,";
      const start = format.indexOf(head);
      assert.ok(start >= 0);
      let depth = 1;
      let end = start + head.length;
      for (; depth; end++) depth += format.startsWith("#{", end) ? 1 : format[end] === "}" ? -1 : 0;
      return format.slice(0, start) + format.slice(start + head.length, end - 1) + format.slice(end);
    };
    /** The format without QO-2's emoji conditionals: v0.7.0's (checked against it when QO-2 was written). */
    const withoutEmoji = (format: string) => format.replace(/#\{\?@pi-child-emoji,[^,{}]*,([^,{}]*)\}/g, "$1");
    assert.notEqual(withoutEmoji(childBorderFormat("x")), childBorderFormat("x"));
    const user = '#{?pane_active,#[reverse],}#{pane_index}#[default] "#{pane_title}"#{?#{mouse},#[align=right]#[range=control|9][x]#[norange],}';
    const RG1 = `#{?@pi-child-label,#{?#{mouse},#[fg=colour244]#[range=control|8][#{?#{window_zoomed_flag},⤡,⤢}]#[norange]#[default],}#[fg=#{@pi-child-color}]#{?#{||:#{==:#{@pi-child-phase},question},#{==:#{@pi-child-phase},review}},#[reverse] ● , }#{@pi-child-label}#{?@pi-child-phase, · #{?#{==:#{@pi-child-phase},working},#[fg=colour39]#{?@pi-child-spin,#{@pi-child-spin} ,}working,#{?#{==:#{@pi-child-phase},question},#[fg=colour214]asking,#{?#{==:#{@pi-child-phase},approval},#[fg=colour214]needs approval,#{?#{==:#{@pi-child-phase},review},#[fg=colour170]reported,#{?#{==:#{@pi-child-phase},done},#[fg=colour42]#{?@pi-child-unmerged,✓ DONE · NOT MERGED,✓ READY TO CLOSE},#{?#{==:#{@pi-child-phase},interrupted},#[fg=colour208]interrupted,#{?#{==:#{@pi-child-phase},failed},#[fg=colour203]failed,#{?#{==:#{@pi-child-phase},ready},#[fg=colour244]idle,#{@pi-child-phase}}}}}}}}},} #[default]#{?#{mouse},#[align=right]#[fg=colour244]#[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange] #[range=control|9][✕ close]#[norange]#[default],},#{?@pi-lead,#[bold]#{?@pi-lead-attention,#[fg=colour214]#[reverse] ● NEEDS YOU #[noreverse],} 🦆 lead · #{@pi-lead-name} #[default]#{?#{mouse},#[align=right]#[fg=colour244]#[range=control|8][#{?#{window_zoomed_flag},⤡ unzoom,⤢ zoom}]#[norange] #[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange]#[default],},${user}}}`;
    const earlier = [
      `#{?@pi-child-label,#[fg=#{@pi-child-color}] #{@pi-child-label} #[default],${user}}`,
      `#{?@pi-child-label,#[fg=#{@pi-child-color}]#{?#{==:#{@pi-child-phase},done},#[fg=green] ✓ READY TO CLOSE#[fg=#{@pi-child-color}],}#{?#{?#{@pi-child-phase},#{?#{||:#{==:#{@pi-child-phase},question},#{==:#{@pi-child-phase},review}},1,},#{@pi-child-attention}},#[reverse] ● , }#{@pi-child-label} #[default],${user}}`,
      `#{?@pi-child-label,#[fg=#{@pi-child-color}]#{?#{?#{@pi-child-phase},#{?#{||:#{==:#{@pi-child-phase},question},#{==:#{@pi-child-phase},review}},1,},#{@pi-child-attention}},#[reverse] ● , }#{@pi-child-label}#{?@pi-child-phase, · #{?#{==:#{@pi-child-phase},working},#[fg=colour39]#{?@pi-child-spin,#{@pi-child-spin} ,}working,#{?#{==:#{@pi-child-phase},question},#[fg=colour214]question,#{?#{==:#{@pi-child-phase},review},#[fg=colour170]review,#{?#{==:#{@pi-child-phase},done},#[fg=colour42]✓ READY TO CLOSE,#{?#{==:#{@pi-child-phase},interrupted},#[fg=colour208]interrupted,#{?#{==:#{@pi-child-phase},failed},#[fg=colour203]failed,#{?#{==:#{@pi-child-phase},ready},#[fg=colour244]idle,#{@pi-child-phase}}}}}}}},} #[default]#{?#{mouse},#[align=right]#[fg=colour244]#[range=control|8][#{?#{window_zoomed_flag},⤡ unzoom,⤢ zoom}]#[norange] #[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange] #[range=control|9][✕ close]#[norange]#[default],},#{?@pi-lead,#[bold] 🦆 lead · #{@pi-lead-name} #[default]#{?#{mouse},#[align=right]#[fg=colour244]#[range=control|8][#{?#{window_zoomed_flag},⤡ unzoom,⤢ zoom}]#[norange] #[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange]#[default],},${user}}}`,
      // Before UX-8's palette words (asking, reported, needs approval).
      `#{?@pi-child-label,#{?#{mouse},#[fg=colour244]#[range=control|8][#{?#{window_zoomed_flag},⤡,⤢}]#[norange]#[default],}#[fg=#{@pi-child-color}]#{?#{||:#{==:#{@pi-child-phase},question},#{==:#{@pi-child-phase},review}},#[reverse] ● , }#{@pi-child-label}#{?@pi-child-phase, · #{?#{==:#{@pi-child-phase},working},#[fg=colour39]#{?@pi-child-spin,#{@pi-child-spin} ,}working,#{?#{==:#{@pi-child-phase},question},#[fg=colour214]question,#{?#{==:#{@pi-child-phase},review},#[fg=colour170]review,#{?#{==:#{@pi-child-phase},done},#[fg=colour42]✓ READY TO CLOSE,#{?#{==:#{@pi-child-phase},interrupted},#[fg=colour208]interrupted,#{?#{==:#{@pi-child-phase},failed},#[fg=colour203]failed,#{?#{==:#{@pi-child-phase},ready},#[fg=colour244]idle,#{@pi-child-phase}}}}}}}},} #[default]#{?#{mouse},#[align=right]#[fg=colour244]#[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange] #[range=control|9][✕ close]#[norange]#[default],},#{?@pi-lead,#[bold]#{?@pi-lead-attention,#[fg=colour214]#[reverse] ● NEEDS YOU #[noreverse],} 🦆 lead · #{@pi-lead-name} #[default]#{?#{mouse},#[align=right]#[fg=colour244]#[range=control|8][#{?#{window_zoomed_flag},⤡ unzoom,⤢ zoom}]#[norange] #[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange]#[default],},${user}}}`,
      // RG-1 (the human phase published as `review`), before the lead's NEEDS YOU (UX-1), and before A2-22's `✓ DONE · NOT MERGED`.
      RG1,
      RG1.replace(/#\{\?@pi-lead-attention,[^}]*\}/, ""),
      RG1.replace(/#\{\?@pi-child-unmerged,[^,]*,(✓ READY TO CLOSE)\}/, "$1"),
      withoutEmoji(childBorderFormat(user)).replace(/#\{\?@pi-lead-attention,[^}]*\}/, ""),
      // Before RC-1's `↻ FIXING`.
      withoutFixing(withoutEmoji(childBorderFormat(user))),
      // Before QO-2's emoji.
      withoutEmoji(childBorderFormat(user)),
      childBorderFormat(user),
    ];
    assert.notEqual(earlier.at(-2), earlier.at(-1));
    for (const format of earlier) assert.equal(ourBorderFallback(format), user);
    assert.equal(ourBorderFallback(user), undefined);
    assert.equal(ourBorderFallback("#{?@pi-child-label,mine,#{pane_title}}"), undefined);
  });

});
