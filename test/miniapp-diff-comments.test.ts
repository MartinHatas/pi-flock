// MA-2: diff comments → one order to the child. The shared body (miniapp/shared/diff-order.ts: its format, the 4000 cap,
// the quoting, and Pi reading it back) and the web view-model (miniapp/web/comments.ts: line numbers from the hunk
// headers, drafts kept 24 h, clearing only on `done`, the older-commit warning, the confirm, the bottom button).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ACTION_TEXT_MAX, type DiffFile } from "../miniapp/shared/snapshot.ts";
import { DIFF_ORDER_TOO_LONG, diffOrderBody, diffOrderMeta, leadFallback, type DiffComment } from "../miniapp/shared/diff-order.ts";
import { decodeDrafts, diffConfirmText, draftsAfterSend, draftsKey, encodeDrafts, numberLines, olderCommit, quoteContext, removeDraft, upsertDraft } from "../miniapp/web/comments.ts";
import { bottomButtons, composeView } from "../miniapp/web/model.ts";

const SHA = "4f2a9c1e88d0b1a2c3d4e5f60718293a4b5c6d7e";
const T = Date.UTC(2026, 11, 15, 9, 0);
const FILE: DiffFile = {
  file: "src/odds.ts",
  hunks: [
    { header: "@@ -10,4 +10,5 @@ export function odds()", lines: [{ t: " ", s: "a" }, { t: "-", s: "old b" }, { t: "+", s: "new b" }, { t: "+", s: "new c" }, { t: " ", s: "d" }, { t: " ", s: "e" }] },
    { header: "@@ -40 +41,2 @@", lines: [{ t: "-", s: "gone" }, { t: "+", s: "x" }, { t: "+", s: "y" }] },
    { header: "@@ -0,0 +1 @@", lines: [{ t: "+", s: "first" }] },
  ],
};
const comment = (over: Partial<DiffComment> = {}): DiffComment => ({ file: "src/odds.ts", line: 11, t: "+", quote: "new b", note: "throw on NaN odds", ...over });

describe("MA-2 diff comments", () => {
  it("line numbers from the hunk headers: new-file numbers for + and context, old-file ones for −, across hunks", () => {
    const lines = numberLines(FILE.hunks);
    assert.deepEqual(lines.map((line) => [line.t, line.line, line.anchor]), [
      [" ", 10, "n10"], ["-", 11, "o11"], ["+", 11, "n11"], ["+", 12, "n12"], [" ", 13, "n13"], [" ", 14, "n14"],
      ["-", 40, "o40"], ["+", 41, "n41"], ["+", 42, "n42"],
      ["+", 1, "n1"],
    ]);
    assert.deepEqual(lines.map((line) => line.hunk), [0, 0, 0, 0, 0, 0, 1, 1, 1, 2]);
    assert.deepEqual(new Set(lines.slice(0, 9).map((line) => line.anchor)).size, 9, "anchors unique in a file");
    // ±2 lines of context, within its hunk.
    assert.deepEqual(quoteContext(lines, "n12").map((line) => line.anchor), ["o11", "n11", "n12", "n13", "n14"]);
    assert.deepEqual(quoteContext(lines, "o40").map((line) => line.anchor), ["o40", "n41", "n42"]);
  });

  it("drafts: add, edit, delete; kept per session, child and commit; persisted 24 h, then gone", () => {
    const key = draftsKey("lead-1", "api", SHA);
    assert.match(key, /^dc_[A-Za-z0-9_-]{1,60}$/, "a CloudStorage key");
    assert.notEqual(key, draftsKey("lead-1", "api", `${SHA.slice(0, -1)}0`));
    let set = upsertDraft(undefined, { ...comment(), anchor: "n11" }, T);
    set = upsertDraft(set, { ...comment({ line: 40, t: "-", quote: "gone", note: "why removed?" }), anchor: "o40" }, T + 1);
    set = upsertDraft(set, { ...comment({ note: "throw on NaN or Infinity" }), anchor: "n11" }, T + 2);
    assert.deepEqual(set.comments.map((item) => [item.anchor, item.note]), [["n11", "throw on NaN or Infinity"], ["o40", "why removed?"]], "an edit keeps its place");
    const raw = encodeDrafts(set)!;
    assert.deepEqual(decodeDrafts(raw, T + 23 * 3_600_000)?.comments.length, 2);
    assert.equal(decodeDrafts(raw, T + 2 + 24 * 3_600_000), undefined, "expired after 24 h");
    assert.equal(decodeDrafts("not json", T), undefined);
    set = removeDraft(set, "src/odds.ts", "n11", T + 3)!;
    assert.deepEqual(set.comments.map((item) => item.anchor), ["o40"]);
    assert.equal(removeDraft(set, "src/odds.ts", "o40", T + 4), undefined, "the last one: none left");
    // Over CloudStorage's 4096 characters: not persisted (kept in memory, with a warning).
    const big = upsertDraft(undefined, { ...comment({ note: "x".repeat(4_100) }), anchor: "n11" }, T);
    assert.equal(encodeDrafts(big), undefined);
  });

  it("the order body: Goal, numbered comments with file:line, kind and quote, Acceptance; over 4000 refused, never split", () => {
    const body = diffOrderBody({ branch: "feat/TG-7", commit: SHA, comments: [comment(), comment({ line: 40, t: "-", quote: "gone", note: "why removed?\nit was used" }), comment({ line: 13, t: " ", quote: "d", note: "rename" })] });
    assert.ok("text" in body);
    assert.equal(body.text, [
      "## Goal",
      `Address review comments on feat/TG-7@${SHA} (from the Mini App).`,
      "## Comments",
      "1. `src/odds.ts:11` (+)",
      "   > new b",
      "   throw on NaN odds",
      "2. `src/odds.ts:40` (-)",
      "   > gone",
      "   why removed?",
      "   it was used",
      "3. `src/odds.ts:13` (ctx)",
      "   > d",
      "   rename",
      "## Acceptance",
      `Fix each comment or reply why not; tests green; report strict feat/TG-7@${SHA}.`,
    ].join("\n"));
    const many = Array.from({ length: 40 }, (_, i) => comment({ line: i + 1, note: "n".repeat(90) }));
    assert.deepEqual(diffOrderBody({ branch: "feat/TG-7", commit: SHA, comments: many }), { error: DIFF_ORDER_TOO_LONG });
    assert.equal(DIFF_ORDER_TOO_LONG, "too long: send fewer comments or shorten them");
    // The lead fallback counts against the same limit.
    assert.match(leadFallback("api", "## Goal"), /^Ask api's replacement or handle:\n\n## Goal$/);
    assert.ok(body.text.length <= ACTION_TEXT_MAX);
  });

  it("Pi reads it back: from diff, N comments, the commit; anything else isn't one", () => {
    const body = diffOrderBody({ branch: "feat/TG-7", commit: SHA, comments: [comment(), comment({ line: 12 })] });
    assert.deepEqual(diffOrderMeta((body as { text: string }).text), { from: "diff", comments: 2, commit: SHA });
    assert.equal(diffOrderMeta("## Goal\nFix the odds"), undefined);
    assert.deepEqual(diffOrderMeta(leadFallback("api", (body as { text: string }).text)), { from: "diff", comments: 2, commit: SHA });
  });

  it("drafts clear only when the order is done; already, rejected or an error keep them", () => {
    const set = upsertDraft(undefined, { ...comment(), anchor: "n11" }, T);
    assert.equal(draftsAfterSend(set, "done"), undefined);
    for (const status of ["already", "rejected", "error", "expired", "failed", "unknown", "queued", "picked", "sending"] as const) assert.equal(draftsAfterSend(set, status), set, status);
  });

  it("an older commit warns (still sendable); the confirm names the child, the short commit, N and the first two", () => {
    assert.equal(olderCommit(SHA, "def5678aa"), `comments are on an older commit (${SHA.slice(0, 7)}); the child is at def5678`);
    assert.equal(olderCommit(SHA, SHA.slice(0, 7)), undefined);
    assert.equal(olderCommit(SHA, undefined), undefined);
    const text = diffConfirmText({ child: "api", commit: SHA, comments: [comment(), comment({ line: 40, note: "why removed?" }), comment({ line: 2, note: "third" })], toLead: false });
    assert.match(text, /^Send 3 comments to api as one order\?/);
    assert.match(text, new RegExp(`api · ${SHA.slice(0, 7)}`));
    assert.match(text, /src\/odds\.ts:11 · throw on NaN odds/);
    assert.match(text, /src\/odds\.ts:40 · why removed\?/);
    assert.ok(!text.includes("third"));
    assert.match(text, /and 1 more/);
    assert.ok(diffConfirmText({ child: "api", commit: SHA, comments: [comment({ file: `${"deep/".repeat(60)}x.ts` })], toLead: false }).length <= 256, "Telegram's confirm limit");
    assert.match(diffConfirmText({ child: "api", commit: SHA, comments: [comment()], toLead: true }), /^Send 1 comment to the lead \(api isn't running\)\?/);
  });

  it("the diff's MainButton sends the drafts; the report link moves to the SecondaryButton", () => {
    const route = { view: "diff" as const, id: "s", child: "api", commit: SHA };
    assert.deepEqual(bottomButtons(route, { reportAt: T, comments: 2 }), { main: { text: "Send 2 comments", act: "send-comments" }, secondary: { text: "Open report", act: "open-report" } });
    assert.deepEqual(bottomButtons(route, { reportAt: T, comments: 1, gate: { ref: "review-1" } }).main, { text: "Send 1 comment", act: "send-comments" });
    assert.deepEqual(bottomButtons(route, { reportAt: T }), { main: { text: "Open report", act: "open-report" } });
  });

  it("offline: a comment still saves (sending is what needs Pi)", () => {
    const view = composeView({ kind: "comment", file: "src/odds.ts", anchor: "n11", line: 11, editing: false }, "throw on NaN", { online: false, network: false });
    assert.deepEqual([view.canSend, view.label, view.title], [true, "Save comment", "Comment · odds.ts:11"]);
    assert.equal(composeView({ kind: "comment", file: "src/odds.ts", anchor: "n11", line: 11, editing: true }, "", { online: true, network: true }).canSend, false);
  });
});
