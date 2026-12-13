// DT-1: the dashboard's per-child timeline (timeline.ts) and its scrollable detail pane (flock-dashboard.ts).
import { createTestDir, settle } from "./helpers.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { buildTimeline, clock, timelineGit, timelineLines, type TimelineSource } from "../pi-extension/subagents/timeline.ts";
import { FlockDashboard, type DashboardView } from "../pi-extension/subagents/flock-dashboard.ts";
import { ACCENT, PALETTE } from "../pi-extension/subagents/palette.ts";
import { parseReportFields } from "../pi-extension/subagents/child-report.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const T0 = Date.parse("2026-12-10T07:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const ms = (minutes: number) => T0 + minutes * 60_000;

// Every git range read in flight. A read outlives the test that started it unless awaited, and `timelineGit.version`
// and `changed` are module-wide: a late read from an earlier test must not count as this test's.
const reads = new Set<Promise<string>>();
const gitRun = timelineGit.run;
timelineGit.run = (cwd, args) => {
  const read = gitRun(cwd, args);
  reads.add(read);
  read.then(() => reads.delete(read), () => reads.delete(read));
  return read;
};
/** Waits for every git read started so far, then for the cache write and repaint chained on it. */
async function gitIdle() {
  while (reads.size) await Promise.allSettled([...reads]);
  await settle();
}
afterEach(gitIdle);

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", ...args], { encoding: "utf8" }).trim();
/** A checkout with the reviewed commit and a fix commit after it. */
function checkout() {
  const cwd = join(createTestDir("timeline-"), "api");
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q", "-b", "main");
  const commit = (file: string, subject: string) => {
    writeFileSync(join(cwd, file), `${subject}\n`);
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", subject);
    return git(cwd, "rev-parse", "HEAD");
  };
  commit("README.md", "start");
  const reviewed = commit("odds.ts", "odds v2 endpoint");
  const fixed = commit("cache.ts", "invalidate the odds cache");
  return { cwd, reviewed, fixed };
}

const LONG = "The v2 endpoint returns prices as strings so clients keep full precision; every field the v1 endpoint had is still there and the old route stays until the clients move over.";

/** The lead session's records for child `api`: two orders, a question, two reports, two reviews, an info and (closed) a close note. */
function records(reviewed: string, fixed: string, closed = false): unknown[] {
  const reportOne = `Status: done\nChanges:\n- ${LONG}\nContract changes: GET /v2/odds returns price as a string\nBranch/commit: feat/odds@${reviewed}\nOpen questions: Should v1 be deprecated now?`;
  const reportTwo = `Status: done\nChanges: cache invalidated on price change\nBranch/commit: feat/odds@${fixed}\nOpen questions: none`;
  const trailer = "Review rv-1 started (review-api); wait for its verdict before merging.";
  return [
    { type: "custom", customType: "flock-review", data: { mode: "ask", v: 2 }, timestamp: at(0) },
    { type: "message", timestamp: at(1), message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "subagent", arguments: { name: "api", task: "## Goal\nAdd the odds v2 endpoint.\nKeep v1 working.\n\n## Acceptance\n- npm test green\n- contract test passes" } }] } },
    { type: "message", timestamp: at(1), message: { role: "toolResult", toolCallId: "c1", toolName: "subagent", details: { name: "api", messageId: "wo-1" } } },
    { type: "custom_message", customType: "subagent_question", timestamp: at(2), content: "", details: { name: "api", id: "q-1", re: "wo-1", question: "Strings or decimals for price?" } },
    { type: "message", timestamp: at(3), message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "subagent_message", arguments: { name: "api", kind: "answer", re: "q-1", message: "Strings, like the contract says." } }] } },
    { type: "message", timestamp: at(3), message: { role: "toolResult", toolCallId: "c2", toolName: "subagent_message", details: { name: "api", messageId: "m-1", kind: "answer", re: "q-1" } } },
    { type: "custom_message", customType: "subagent_report", timestamp: at(10), content: `Sub-agent "api" reports on wo-1 [done]:\n\n${reportOne}\n\n${trailer}`, details: { name: "api", re: "wo-1", fields: parseReportFields(reportOne), review: trailer } },
    { type: "custom_message", customType: "subagent_review", timestamp: at(15), content: "Review rv-1 of api wo-1: BLOCK\n\n(lead copy)", details: { review: { id: "rv-1", child: "api" } } },
    { type: "message", timestamp: at(16), message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "subagent_message", arguments: { name: "api", message: "## Goal\nFix the rv-1 findings.\n\n## Acceptance\n- the P0 is fixed" } }] } },
    { type: "message", timestamp: at(16), message: { role: "toolResult", toolCallId: "c3", toolName: "subagent_message", details: { name: "api", messageId: "wo-2", kind: "order" } } },
    { type: "custom_message", customType: "subagent_report", timestamp: at(30), content: `Sub-agent "api" reports on wo-2 (follow-up typed in its pane) [done]:\n\n${reportTwo}`, details: { name: "api", re: "wo-2", followUp: true, fields: parseReportFields(reportTwo) } },
    { type: "custom_message", customType: "flock_review", timestamp: at(31), content: "", details: { id: "rv-2", child: "api", re: "wo-2", sha: fixed, reviewer: "review-api-2" } },
    { type: "message", timestamp: at(40), message: { role: "assistant", content: [{ type: "toolCall", id: "c4", name: "subagent_message", arguments: { name: "api", kind: "info", message: "Hold until the API freeze lifts on Monday." } }] } },
    { type: "message", timestamp: at(40), message: { role: "toolResult", toolCallId: "c4", toolName: "subagent_message", details: { name: "api", messageId: "m-2", kind: "info" } } },
    // Another child's records never show.
    { type: "custom_message", customType: "subagent_report", timestamp: at(41), content: "Sub-agent \"web\" reports:\n\nStatus: done", details: { name: "web" } },
    ...(closed ? [{ type: "custom_message", customType: "subagent_result", timestamp: at(60), content: "Sub-agent \"api\" closed by the user\n\nLeft behind: worktree /r/api/.worktrees/api-1 on branch pi-intent/api-1 (not merged into main · clean).", details: { name: "api", elapsed: 3540, closed: true } }] : []),
  ];
}

function source(closed = false): TimelineSource & { repo: ReturnType<typeof checkout> } {
  const repo = checkout();
  const { reviewed, fixed } = repo;
  return {
    repo,
    name: "api",
    entries: records(reviewed, fixed, closed),
    orders: new Map([["wo-1", { state: "reported" as const, goal: "Add the odds v2 endpoint.", acceptance: "- npm test green" }], ["wo-2", { state: "reported" as const }]]),
    reviews: [
      { id: "rv-1", child: "api", re: "wo-1", sha: reviewed, base: "", round: 1, state: "done", reviewer: "review-api", model: "openai/o5:high", verdict: "BLOCK", p0: 1, p1: 1, p2: 0, at: ms(11), doneAt: ms(15), text: "## Review\n- Finding: P0, the cache is never invalidated, cache.ts:12\n- Finding: P1, no test for the string price\n- Merge verdict: BLOCK" },
      // Recorded before reviews kept the reviewer's output, and with no verdict message in the lead session.
      { id: "rv-2", child: "api", re: "wo-2", sha: fixed, base: "", round: 2, state: "done", reviewer: "review-api-2", verdict: "OK", p0: 0, p1: 0, p2: 0, at: ms(32), doneAt: ms(35) },
    ],
    decisions: [
      { child: "api", sha: reviewed, review: "rv-1" },
      { child: "api", sha: fixed, re: "wo-2", skipped: "user", at: ms(30) },
    ],
    cwd: repo.cwd,
    sourceCwd: "/r/api",
    model: "github-copilot/claude-opus-5.5",
    ...(closed ? {} : { startTime: ms(1), merged: false }),
  };
}

/** Rendered timeline as plain text, after the fixes range was read. */
async function rendered(src: TimelineSource, width = 100) {
  const timeline = buildTimeline(src);
  timelineLines(timeline, width, undefined, ms(70));
  await gitIdle();
  return { timeline, ...timelineLines(timeline, width, undefined, ms(70)) };
}

describe("timeline (timeline.ts)", () => {
  it("a live child: orders oldest first, full report text, reviews with findings, a fixes range, gate decisions, a question and answer, a parked info", async () => {
    const src = source();
    const { timeline, lines, anchors } = await rendered(src);
    const text = lines.map(strip).join("\n");
    assert.deepEqual(timeline.orders.map((order) => order.id), ["wo-1", "wo-2"]);
    assert.deepEqual(timeline.header, { opened: ms(1), commit: src.repo.fixed, branch: "feat/odds", cwd: src.repo.cwd, model: "github-copilot/claude-opus-5.5", since: ms(1), closed: undefined, worktree: "unmerged" });
    // Order 1: its Goal's first line in the title, the full Goal and Acceptance under it.
    assert.match(text, /━━ order 1 · Add the odds v2 endpoint\.\n {3}sent by the lead, at spawn · \S+ · reported\n {3}Goal\n {5}Add the odds v2 endpoint\.\n {5}Keep v1 working\.\n {3}Acceptance\n {5}- npm test green\n {5}- contract test passes/);
    assert.match(text, new RegExp(`\\? ${clock(ms(2), ms(70))} question 1 for the lead\\n {4}Strings or decimals for price\\?\\n {4}↳ ${clock(ms(3), ms(70))} the lead answered\\n {6}Strings, like the contract says\\.`));
    // The full report, wrapped, never cut; the gate's trailer shows as the gate entry instead.
    assert.ok(text.replace(/\n +/g, " ").includes(LONG), "the whole long line");
    assert.ok(lines.every((line) => visibleWidth(line) <= 100));
    assert.doesNotMatch(text, /wait for its verdict before merging/);
    assert.match(text, new RegExp(`✓ ${clock(ms(10), ms(70))} report done · contract changes · open questions · feat/odds@${src.repo.reviewed.slice(0, 7)}`));
    const contract = lines.find((line) => line.includes("Contract changes: GET /v2/odds"))!;
    assert.ok(contract.includes(PALETTE.reported.ansi), "contract changes highlighted");
    assert.ok(lines.find((line) => line.includes("Open questions: Should v1"))!.includes(PALETTE.question.ansi), "open questions highlighted");
    // rv-1: round, verdict chip, counts, reviewer, duration and the reviewer's full findings.
    assert.match(text, /◆ \S+ rv-1 round 1 ✗ BLOCK 1·P0 1·P1 · P0 1 · P1 1 · review-api · openai\/o5:high · 4m\n {4}## Review\n {4}- Finding: P0, the cache is never invalidated, cache\.ts:12\n {4}- Finding: P1, no test/);
    assert.equal(strip(lines[anchors.get("rv-1")!]).trim().startsWith("◆"), true, "rv-1's anchor is its first line");
    assert.match(text, /◇ \S+ gate · held for you \(gate ask\) · you chose rv-1/);
    // Order 2: the fix report names the review it follows and the commits since the reviewed sha.
    assert.match(text, new RegExp(`report done · feat/odds@${src.repo.fixed.slice(0, 7)} · follow-up typed in its pane\\n {4}↻ fixes rv-1 · ${src.repo.reviewed.slice(0, 7)}\\.\\.${src.repo.fixed.slice(0, 7)}\\n {6}${src.repo.fixed.slice(0, 7)} invalidate the odds cache\\n {7}cache\\.ts \\| 1 \\+\\n {7}1 file changed, 1 insertion\\(\\+\\)`));
    assert.match(text, /◇ \S+ gate · held for you · you skipped the review/);
    assert.match(text, /◇ \S+ gate · you started rv-2 by hand \(review-api-2\)/);
    assert.match(text, /◆ \S+ rv-2 round 2 ✓ OK · P0 0 · P1 0 · review-api-2 · model not recorded · 3m\n {4}verdict \(not recorded\)/);
    assert.match(text, /◌ \S+ parked by lead:\n {4}Hold until the API freeze lifts on Monday\./);
    assert.ok(text.indexOf("━━ order 2") < text.indexOf("parked by lead"), "an info without an order goes to the order sent last before it");
    assert.doesNotMatch(text, /web/);
  });

  it("a closed child gets the same timeline, with its close note, closed time, runtime and the worktree state from its close note", async () => {
    const src = source(true);
    const { timeline, lines } = await rendered(src);
    const text = lines.map(strip).join("\n");
    assert.deepEqual({ closed: timeline.header.closed, ran: timeline.header.ran, worktree: timeline.header.worktree }, { closed: ms(60), ran: 3_540_000, worktree: "unmerged into main" });
    assert.match(text, /rv-1 round 1 ✗ BLOCK/);
    assert.match(text, /↻ fixes rv-1/);
    assert.match(text, /○ \S+ closed\n {4}Sub-agent "api" closed by the user\n\n {4}Left behind: worktree/);
    // Its checkout pruned: the range says so, without running git.
    const runs: string[][] = [];
    const run = timelineGit.run;
    timelineGit.run = async (_cwd, args) => (runs.push(args), "");
    try {
      const gone = timelineLines(buildTimeline({ ...src, checkoutRemoved: true }), 100).lines.map(strip).join("\n");
      assert.match(gone, /↻ fixes rv-1 · \w{7}\.\.\w{7}\n {6}\(checkout removed\)/);
      assert.deepEqual(runs, []);
    } finally {
      timelineGit.run = run;
    }
  });

  it("a held report follows its gate decision and review; a question in its pane", () => {
    const sha = "a".repeat(40);
    const text = `Status: done\nBranch/commit: x@${sha}`;
    const timeline = buildTimeline({
      name: "api",
      entries: [
        { type: "custom", customType: "flock-review", data: { mode: "always", v: 2 }, timestamp: at(0) },
        { type: "custom_message", customType: "subagent_user_question", timestamp: at(1), details: { name: "api", id: "q-2", re: "wo-4", state: "asked-user", question: "Drop the v1 route?" } },
        { type: "custom_message", customType: "subagent_user_question", timestamp: at(2), details: { name: "api", id: "q-2", state: "user-answered", status: "answered" } },
        // Held for the gate: the lead got it after the review started.
        { type: "custom_message", customType: "subagent_report", timestamp: at(9), content: `Sub-agent "api" reports on wo-4:\n\n${text}`, details: { name: "api", re: "wo-4", fields: parseReportFields(text) } },
      ],
      orders: new Map([["wo-4", { state: "reported" as const, goal: "Fix rv-3." }]]),
      reviews: [{ id: "rv-4", child: "api", re: "wo-4", sha, base: "", round: 4, state: "running", reviewer: "review-api-4", at: ms(5) }],
      decisions: [{ child: "api", sha, review: "rv-4" }],
    });
    const text4 = timelineLines(timeline, 120, () => [], ms(10)).lines.map(strip).join("\n");
    assert.match(text4, /\? \S+ question 2 for YOU\n {4}Drop the v1 route\?\n {4}↳ \S+ you in its pane answered\n {6}\(answered in its pane\)/);
    assert.match(text4, /report done · x@aaaaaaa\n[^]*\n {2}◇ \S+ gate · review gate always started rv-4\n\n {2}◆ \S+ rv-4 round 4 ◉ reviewing rv-4 · review-api-4 · model not recorded · running since \S+$/);
  });

  it("a report past the round cap: the gate entry shows the recorded cap pass-over (rounds/max), not a constant", () => {
    const sha = "b".repeat(40);
    const text = `Status: done\nBranch/commit: x@${sha}`;
    const trailer = "Review cap reached (2/2 rounds): merge on green tests; /flock review api to review anyway.";
    const timeline = buildTimeline({
      name: "api",
      entries: [{ type: "custom_message", customType: "subagent_report", timestamp: at(9), content: `Sub-agent "api" reports on wo-3:\n\n${text}\n\n${trailer}`, details: { name: "api", re: "wo-3", fields: parseReportFields(text), review: trailer } }],
      orders: new Map([["wo-3", { state: "reported" as const, goal: "Fix rv-2." }]]),
      decisions: [
        { child: "api", sha, re: "wo-3", capped: { rounds: 2, max: 2 }, at: ms(9) },
        // `unlimited` comes back from JSON as null.
        { child: "api", sha: "c".repeat(40), re: "wo-3", capped: { rounds: 5, max: null as unknown as number }, at: ms(10) },
      ],
    });
    const lines = timelineLines(timeline, 120, () => [], ms(20)).lines.map(strip).join("\n");
    assert.match(lines, /report done · x@bbbbbbb\n {4}Status: done\n {4}Branch\/commit: x@b+\n {2}◇ \S+ gate · – review cap \(2\/2\): passed on unreviewed, merge on green tests\n {2}◇ \S+ gate · – review cap \(5\/unlimited\)/);
    assert.doesNotMatch(lines, /Review cap reached/, "the trailer shows as the gate entry");
  });

  it("rv-12 P1: a gate decision shared by two orders on one commit shows under each, matched by its report's envelope", () => {
    const sha = "d".repeat(40);
    const text = `Status: done\nBranch/commit: x@${sha}`;
    const report = (re: string, envelope: string, minutes: number) => ({ type: "custom_message", customType: "subagent_report", timestamp: at(minutes), content: `Sub-agent "api" reports on ${re}:\n\n${text}`, details: { name: "api", re, envelope, fields: parseReportFields(text) } });
    const timeline = buildTimeline({
      name: "api",
      entries: [report("wo-1", "e1.json", 5), report("wo-2", "e2.json", 8)],
      orders: new Map([["wo-1", { state: "reported" as const }], ["wo-2", { state: "reported" as const }]]),
      reviews: [{ id: "rv-1", child: "api", re: "wo-1", sha, base: "", round: 1, state: "done", verdict: "OK", p0: 0, p1: 0, at: ms(6), doneAt: ms(7), text: "Merge verdict: OK" }],
      // The second report reuses the first one's decision, without its order.
      decisions: [{ child: "api", sha, review: "rv-1", re: "wo-1", envelope: "api/e1.json" }, { child: "api", sha, review: "rv-1", envelope: "api/e2.json" }],
    });
    const blocks = timeline.orders.map((order) => [order.id, order.events.filter((event) => event.kind === "gate").length]);
    assert.deepEqual(blocks, [["wo-1", 1], ["wo-2", 1]]);
  });

  it("rv-12 P1: a single-line Goal longer than the title row shows in full under it", () => {
    const goal = "Rename every odds route to the v2 naming scheme and keep redirects from the old paths for one release.";
    const timeline = buildTimeline({ name: "api", entries: [], orders: new Map([["wo-1", { state: "accepted" as const, goal }]]) });
    const text = timelineLines(timeline, 50).lines.map(strip).join("\n");
    assert.match(text, /━━ order 1 · Rename every odds route to the v2 na…\n {3}accepted\n {3}Goal\n/);
    assert.ok(text.replace(/\n +/g, " ").includes(goal), text);
    // One that fits stays only in the title.
    assert.doesNotMatch(timelineLines(buildTimeline({ name: "api", entries: [], orders: new Map([["wo-1", { state: "accepted" as const, goal: "Short." }]]) }), 50).lines.map(strip).join("\n"), /Goal/);
  });

  it("legacy records: an order without Goal, a report whose text the registry never kept, an order sent from the dashboard with its full text", () => {
    const timeline = buildTimeline({
      name: "api",
      entries: [{ type: "custom_message", customType: "flock_user_message", timestamp: at(5), details: { name: "api", kind: "order", id: "wo-3", text: "## Goal", full: "## Goal\nRename the odds route.\n\n## Acceptance\n- old route redirects" } }],
      orders: new Map([["wo-2", { state: "reported" as const }]]),
      registry: { sessionFile: "/s", sessionId: null, lastReport: { re: "wo-2", status: "done", chip: "done · branch b@abc1234" } },
    });
    const text = timelineLines(timeline, 80, undefined, ms(30)).lines.map(strip).join("\n");
    assert.match(text, /━━ order 2\n {3}reported\n {3}Goal \(not recorded\)\n\n {2}✓ report done · branch b@abc1234\n {4}report text \(not recorded\)/);
    assert.match(text, /━━ order 3 · Rename the odds route\.\n {3}sent by you · \S+\n {3}Acceptance\n {5}- old route redirects/);
  });
});

describe("RB-2: a report's `↻ fixes` from its order's saved link", () => {
  const fixesOf = (src: TimelineSource, re: string) => buildTimeline(src).orders.find((order) => order.id === re)!.events.find((event) => event.kind === "report")! as { fixes?: { review: string } };
  it("an order saved as fixing nothing gets no `↻ fixes`, even as the first report after a review", () => {
    const src = source();
    src.orders = new Map([...src.orders!, ["wo-2", { state: "reported" as const, fixes: null }]]);
    assert.equal(fixesOf(src, "wo-2").fixes, undefined);
  });
  it("an order saved as fixing rv-1 gets `↻ fixes rv-1`; one without the key (older) keeps the send-time rule", () => {
    const src = source();
    src.orders = new Map([...src.orders!, ["wo-2", { state: "reported" as const, fixes: "rv-1" }]]);
    assert.equal(fixesOf(src, "wo-2").fixes?.review, "rv-1");
    assert.equal(fixesOf(source(), "wo-2").fixes?.review, "rv-1");
  });
});

describe("detail pane (flock-dashboard.ts)", () => {
  const PGDN = "\x1b[6~";
  const PGUP = "\x1b[5~";
  const SHIFT_DOWN = "\x1b[1;2B";
  const HOME = "\x1b[H";
  const END = "\x1b[F";
  const DOWN = "\x1b[B";
  const ESC = "\x1b";

  /** A dashboard on two children with `src`'s timeline for api; counts timeline builds and git runs. */
  function dashboard(src: TimelineSource, rows = 30) {
    const child = (name: string, extra: object = {}) => ({ name, glyph: "●", identity: `◆5 ${name}`, status: "reported", cwd: `/r/${name}`, agent: "repo", queued: [], questions: [], reminded: false, ...extra });
    const builds: string[] = [];
    const runs: string[][] = [];
    const run = timelineGit.run;
    timelineGit.run = (cwd, args) => (runs.push(args), run(cwd, args));
    const view: DashboardView = {
      title: "🦆 ● flock", flockOn: true, autoSpawn: false, stamp: "leaf-1",
      children: [
        child("api", { reviews: [{ id: "rv-1", line: "rv-1 r1 ✗ BLOCK", findings: [] }, { id: "rv-2", line: "rv-2 r2 ✓ OK", findings: [] }] }),
        child("web"),
      ],
      timeline: (name) => (builds.push(name), name === "api" ? buildTimeline(src) : undefined),
      // The fixture's day: entry times read `HH:MM` whatever today is.
      now: () => ms(70),
    };
    const renders: number[] = [];
    const picks: unknown[] = [];
    const dash = new FlockDashboard({ terminal: { rows }, requestRender: () => renders.push(1) }, () => view, (pick) => picks.push(pick), "api");
    return { dash, view, builds, runs, renders, picks, restore: () => { timelineGit.run = run; } };
  }
  const screen = (dash: FlockDashboard, width = 120) => dash.render(width).map(strip);
  const position = (lines: string[]) => lines.at(-1)!.match(/(\d+)–(\d+)(?: of |\/)(\d+)/)!.slice(1).map(Number);

  it("PgUp/PgDn, Shift+↑↓ and Home/End scroll the timeline with a position indicator; another child starts at the top, and keeps its own", async () => {
    const t = dashboard(source());
    try {
      let lines = screen(t.dash);
      assert.match(lines.at(-1)!, /^╰ ↑↓ select · Enter details · f focus pane · PgUp\/Dn ⇧↑↓ Home\/End scroll 1–\d+ of \d+ · Tab tabs · Esc close ─+╯$/);
      const [, page, total] = position(lines);
      assert.ok(total > page, "taller than the pane");
      assert.match(lines.join("\n"), /Timeline · oldest first/);
      t.dash.handleInput(PGDN);
      assert.deepEqual(position(screen(t.dash)).slice(0, 1), [page + 1]);
      t.dash.handleInput(SHIFT_DOWN);
      assert.deepEqual(position(screen(t.dash)).slice(0, 1), [page + 2]);
      t.dash.handleInput(PGUP);
      assert.deepEqual(position(screen(t.dash)).slice(0, 1), [2]);
      t.dash.handleInput(END);
      lines = screen(t.dash);
      assert.equal(position(lines)[1], total, "at the bottom");
      assert.match(lines.join("\n"), /parked by lead/);
      t.dash.handleInput(HOME);
      assert.deepEqual(position(screen(t.dash)).slice(0, 1), [1]);
      // Scrolled, then another child: its details start at the top.
      t.dash.handleInput(END);
      t.dash.handleInput(DOWN); // rv-1, nested under api: same child, scroll kept
      assert.equal(position(screen(t.dash))[1], total);
      for (const key of [DOWN, DOWN]) t.dash.handleInput(key); // rv-2, then web
      lines = screen(t.dash);
      assert.match(lines.join("\n"), /› ● ◆5 web/);
      assert.doesNotMatch(lines.at(-1)!, /scroll \d/, "web fits: no position");
      t.dash.handleInput("k"); // back to api's rv-2 line: j/k move like ↑↓; api's details where they were (DT-2)
      assert.equal(position(screen(t.dash))[1], total);
    } finally {
      t.restore();
    }
  });

  it("Enter on a finished review line scrolls the timeline to that review and moves into the details", async () => {
    const t = dashboard(source());
    try {
      screen(t.dash);
      t.dash.handleInput(DOWN);
      t.dash.handleInput(DOWN); // rv-2
      let lines = screen(t.dash);
      assert.match(lines.at(-1)!, /^╰ ↑↓ select · Enter details · f focus pane/, lines.join("\n"));
      t.dash.handleInput("\r");
      lines = screen(t.dash);
      assert.ok(position(lines)[0] > 1, "scrolled");
      assert.ok(lines.some((line) => /│ +◆ \S+ rv-2 round 2 ✓ OK/.test(line)), "rv-2 in view");
      assert.match(lines.at(-1)!, /^╰ ↑↓ scroll · PgUp\/Dn page/, "in the details");
      // Enter in the details jumps to the selected review line's entry again (DT-2).
      t.dash.handleInput(HOME);
      assert.equal(position(screen(t.dash))[0], 1);
      t.dash.handleInput("\r");
      assert.ok(screen(t.dash).some((line) => /│ +◆ \S+ rv-2 round 2 ✓ OK/.test(line)), "rv-2 in view again");
      // rv-1 sits higher up: its entry is the first line of the details.
      t.dash.handleInput(ESC);
      t.dash.handleInput("\x1b[A");
      t.dash.handleInput("\r");
      lines = screen(t.dash);
      const body = lines.findIndex((line) => line.includes("├")) + 1;
      assert.match(lines[body], /│ +◆ \S+ rv-1 round 1 ✗ BLOCK/, "rv-1 at the top of the details");
    } finally {
      t.restore();
    }
  });

  it("DT-2: Enter/→ move into the details, ↑↓ j k scroll there, ← and Esc go back keeping the position, a second Esc closes; f from both", async () => {
    const t = dashboard(source());
    const LEFT = "\x1b[D";
    const RIGHT = "\x1b[C";
    const UP = "\x1b[A";
    try {
      let raw = t.dash.render(120);
      let lines = raw.map(strip);
      // List focus: its title in the accent, the details' dimmed; the edge names Enter and f.
      const rule = raw.find((line) => strip(line).startsWith("├─ Children"))!;
      assert.ok(rule.includes(`${ACCENT}─ \x1b[1mChildren`) && rule.includes(`${PALETTE.ready.ansi}─ Details`), JSON.stringify(rule));
      assert.match(lines.at(-1)!, /^╰ ↑↓ select · Enter details · f focus pane · PgUp\/Dn ⇧↑↓ Home\/End scroll 1–\d+ of \d+ · Tab tabs · Esc close ─+╯$/);
      assert.ok(lines.some((line) => /│ f focus /.test(line)) && lines.some((line) => /│ .*Esc close +│/.test(line)), "the key bar: f, Esc close");
      t.dash.handleInput("\r");
      raw = t.dash.render(120);
      lines = raw.map(strip);
      const focused = raw.find((line) => strip(line).startsWith("├─ Children"))!;
      assert.ok(focused.includes(`${PALETTE.ready.ansi}─ Children`) && focused.includes(`${ACCENT}─ \x1b[1mDetails`), "details focused");
      assert.match(lines.at(-1)!, /^╰ ↑↓ scroll · PgUp\/Dn page · Home\/End · ← back · f focus pane · 1–\d+ of \d+ ─+╯$/);
      assert.ok(lines.some((line) => /│ .*Esc back +│/.test(line)), "the key bar: Esc back");
      // ↑↓ j k scroll a line; the selection stays on api.
      for (const key of [DOWN, DOWN, "j"]) t.dash.handleInput(key);
      assert.equal(position(screen(t.dash))[0], 4);
      t.dash.handleInput("k");
      t.dash.handleInput(UP);
      assert.equal(position(screen(t.dash))[0], 2);
      t.dash.handleInput(PGDN);
      t.dash.handleInput(PGDN);
      const kept = position(screen(t.dash))[0];
      assert.match(screen(t.dash).join("\n"), /› ● ◆5 api/);
      // ← back: ↓ selects again, the position kept; → back in, Esc back out.
      t.dash.handleInput(LEFT);
      assert.match(screen(t.dash).at(-1)!, /^╰ ↑↓ select /);
      assert.equal(position(screen(t.dash))[0], kept);
      t.dash.handleInput(RIGHT);
      assert.match(screen(t.dash).at(-1)!, /^╰ ↑↓ scroll /);
      t.dash.handleInput("f");
      assert.deepEqual(t.picks, [{ action: "focus", name: "api" }], "f from the details");
      t.dash.handleInput(ESC);
      assert.equal(position(screen(t.dash))[0], kept);
      assert.equal(t.picks.length, 1, "the first Esc only leaves the details");
      // web and back: api's details where they were.
      t.dash.handleInput(DOWN);
      t.dash.handleInput(DOWN);
      t.dash.handleInput(DOWN);
      assert.match(screen(t.dash).join("\n"), /› ● ◆5 web/);
      // One ↑: web's list has no review rows of api; a second ↑ would reach ⌂ Home (DX-8).
      t.dash.handleInput(UP);
      assert.equal(position(screen(t.dash))[0], kept);
      t.dash.handleInput("f");
      assert.deepEqual(t.picks.at(-1), { action: "focus", name: "api" }, "f from the list");
      // Other letter keys act from the details too.
      t.dash.handleInput(RIGHT);
      t.dash.handleInput("p");
      assert.deepEqual(t.picks.at(-1), { action: "peek", name: "api" });
      t.dash.handleInput(ESC);
      t.dash.handleInput(ESC);
      assert.equal(t.picks.at(-1), undefined, "the second Esc closes");
    } finally {
      t.restore();
    }
  });

  it("DT-2: Enter on a running reviewer line focuses its pane, from the list and the details; → on it only moves into the details", async () => {
    const t = dashboard(source());
    try {
      (t.view.children[0].reviews![1] as any).running = "review-api";
      screen(t.dash);
      t.dash.handleInput(DOWN);
      t.dash.handleInput(DOWN); // rv-2, running
      assert.match(screen(t.dash).at(-1)!, /^╰ ↑↓ select · Enter reviewer pane · f focus pane/);
      t.dash.handleInput("\r");
      assert.deepEqual(t.picks, [{ action: "focus", name: "review-api" }]);
      t.dash.handleInput("\x1b[C");
      assert.match(screen(t.dash).at(-1)!, /^╰ ↑↓ scroll /);
      t.dash.handleInput("\r");
      assert.deepEqual(t.picks.at(-1), { action: "focus", name: "review-api" });
      t.dash.handleInput("f");
      assert.deepEqual(t.picks.at(-1), { action: "focus", name: "api" }, "f: the child's own pane");
    } finally {
      t.restore();
    }
  });

  it("DT-2: under 70 columns Enter goes straight into the details and ← returns to the collapsed selector", async () => {
    const t = dashboard(source(), 30);
    try {
      let raw = t.dash.render(60);
      assert.ok(raw.every((line) => visibleWidth(line) === 60));
      assert.match(strip(raw.at(-1)!), /^╰ ↑↓ 1\/2 · 1–\d+\/\d+ · Enter details · f focus pane ─+╯$/);
      assert.match(strip(raw.find((line) => strip(line).startsWith("├─ Children"))!), /^├─ Children ── Details ─+┤$/);
      t.dash.handleInput("\r");
      raw = t.dash.render(60);
      assert.match(strip(raw.at(-1)!), /^╰ 1–\d+\/\d+ · ↑↓ PgUp\/Dn Home\/End · ← back · f focus pane ─+╯$/);
      t.dash.handleInput(DOWN);
      assert.equal(position(screen(t.dash, 60))[0], 2, "↓ scrolls");
      t.dash.handleInput("\x1b[D");
      t.dash.handleInput(DOWN);
      assert.match(screen(t.dash, 60).at(-1)!, /^╰ ↑↓ 2\/2 · /, "↓ selects again");
    } finally {
      t.restore();
    }
  });

  it("builds the timeline once per selection or change and runs git once per range, never per frame", async () => {
    const t = dashboard(source());
    try {
      for (let i = 0; i < 20; i++) screen(t.dash);
      await gitIdle();
      assert.ok(t.renders.length > 0, "the range read repaints the dashboard");
      for (let i = 0; i < 20; i++) screen(t.dash);
      assert.deepEqual(t.builds, ["api"]);
      assert.deepEqual(t.runs.map((args) => args[0]), ["log", "diff"]);
      assert.match(screen(t.dash).join("\n") + (t.dash.handleInput(END), screen(t.dash).join("\n")), /invalidate the odds cache/);
      // The lead session gained an entry: built again, its range still cached.
      t.view.stamp = "leaf-2";
      screen(t.dash);
      assert.deepEqual(t.builds, ["api", "api"]);
      assert.equal(t.runs.length, 2);
    } finally {
      t.restore();
    }
  });

  it("under 70 columns the list collapses and the timeline wraps at the detail width", async () => {
    const t = dashboard(source(), 60);
    try {
      const raw = t.dash.render(60);
      const lines = raw.map(strip);
      assert.ok(raw.every((line) => visibleWidth(line) <= 60));
      assert.ok(!lines.some((line) => line.includes("┬")), "no list column");
      assert.match(lines.at(-1)!, /^╰ ↑↓ 1\/2 · 1–\d+\/\d+ · Enter details · f focus pane ─+╯$/, "the position stays readable");
      t.dash.handleInput(END);
      const all: string[] = [];
      for (let i = 0; i < 40; i++) {
        all.push(...screen(t.dash, 60));
        t.dash.handleInput(PGUP);
      }
      const joined = all.join("\n").replace(/│\n│ +/g, " ");
      assert.ok(joined.replace(/\s+/g, " ").includes(LONG), "the long report line, wrapped whole");
    } finally {
      t.restore();
    }
  });

  it("rv-12 P1: under 70 columns ↑↓ skip the hidden review rows and f acts on the shown child", () => {
    const t = dashboard(source(), 60);
    try {
      t.dash.render(60);
      t.dash.handleInput(DOWN);
      assert.match(screen(t.dash, 60).at(-1)!, /↑↓ 2\/2/, "↓ goes to web, not api's rv-1");
      t.dash.handleInput("\x1b[A");
      assert.match(screen(t.dash, 60).at(-1)!, /↑↓ 1\/2/);
      t.dash.handleInput("f");
      assert.deepEqual(t.picks, [{ action: "focus", name: "api" }], "f focuses the child, not a review");
      // A review line picked wide is not acted on once the list is hidden: Enter goes into the details, no jump.
      t.dash.render(120);
      t.dash.handleInput(DOWN);
      assert.match(screen(t.dash, 60).at(-1)!, /^╰ ↑↓ 1\/2 · 1–\d+\/\d+ · Enter details · f focus pane ─+╯$/);
      t.dash.handleInput("\r");
      assert.match(screen(t.dash, 60).at(-1)!, /^╰ 1–\d+\/\d+ · ↑↓ PgUp\/Dn Home\/End · ← back · f focus pane ─+╯$/, "no jump: the top");
      t.dash.handleInput("f");
      assert.deepEqual(t.picks.at(-1), { action: "focus", name: "api" });
    } finally {
      t.restore();
    }
  });

  it("rv-12 P1: the header's live fields (merge state, branch) follow the live child each frame; the cached history isn't rebuilt", () => {
    const t = dashboard(source());
    try {
      const api = t.view.children[0] as any;
      Object.assign(api, { merged: false, branch: "feat/odds" });
      assert.match(screen(t.dash).join("\n"), /worktree unmerged/);
      api.merged = true;
      assert.match(screen(t.dash).join("\n"), /worktree merged/);
      api.branch = "feat/odds-2";
      const text = screen(t.dash).join("\n");
      assert.match(text, /branch +feat\/odds-2 /, "the live branch; the reported sha is another branch's");
      assert.deepEqual(t.builds, ["api"], "built once");
    } finally {
      t.restore();
    }
  });
});
