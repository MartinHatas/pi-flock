// MA-2: diff comments → one order to the child. The shared body (miniapp/shared/diff-order.ts: its format, the 4000 cap,
// the quoting, and Pi reading it back) and the web view-model (miniapp/web/comments.ts: line numbers from the hunk
// headers, drafts kept 24 h, clearing only on `done`, the older-commit warning, the confirm, the bottom button).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ACTION_TEXT_MAX, type DiffFile } from "../miniapp/shared/snapshot.ts";
import { DIFF_ORDER_TOO_LONG, diffOrderBody, diffOrderMeta, leadFallback, type DiffComment } from "../miniapp/shared/diff-order.ts";
import { decodeDrafts, diffConfirmText, DraftStore, draftsAfterSend, draftsKey, encodeDrafts, numberLines, olderCommit, quoteContext, removeDraft, upsertDraft, type DraftComment } from "../miniapp/web/comments.ts";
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

  it("the order body: the child's Goal (short sha), numbered comments with file:line, kind, quote and note all quoted, Acceptance; over 4000 refused", () => {
    const body = diffOrderBody({ branch: "feat/TG-7", commit: SHA, comments: [comment(), comment({ line: 40, t: "-", quote: "gone", note: "why removed?\nit was used" }), comment({ line: 13, t: " ", quote: "d", note: "rename" })] });
    assert.ok("text" in body);
    assert.equal(body.text, [
      `Goal: Address review comments on ${SHA.slice(0, 7)} (from the Mini App).`,
      "## Context",
      `Review comments on the diff of ${SHA}; quoted lines and notes are the reviewer's, as written.`,
      "1. `src/odds.ts:11` (+)",
      "   > new b",
      "   Note:",
      "   > throw on NaN odds",
      "2. `src/odds.ts:40` (-)",
      "   > gone",
      "   Note:",
      "   > why removed?",
      "   > it was used",
      "3. `src/odds.ts:13` (ctx)",
      "   > d",
      "   Note:",
      "   > rename",
      "## Acceptance",
      `Fix each comment or reply why not; tests green; report strict <branch>@<sha> of the commit with your fixes (not the reviewed ${SHA.slice(0, 7)}).`,
    ].join("\n"));
    const many = Array.from({ length: 40 }, (_, i) => comment({ line: i + 1, note: "n".repeat(90) }));
    assert.deepEqual(diffOrderBody({ branch: "feat/TG-7", commit: SHA, comments: many }), { error: DIFF_ORDER_TOO_LONG });
    assert.equal(DIFF_ORDER_TOO_LONG, "too long: send fewer comments or shorten them");
    assert.match(leadFallback("api", "Goal: x"), /^Ask api's replacement or handle:\n\nGoal: x$/);
    assert.ok(body.text.length <= ACTION_TEXT_MAX);
  });

  it("Pi reads it back: from diff, N comments, the commit; a note that looks like a comment doesn't count; anything else isn't one", () => {
    const body = diffOrderBody({ branch: "feat/TG-7", commit: SHA, comments: [comment(), comment({ line: 12, note: "1. `x.ts:9` (+)" })] });
    assert.deepEqual(diffOrderMeta((body as { text: string }).text), { from: "diff", comments: 2, commit: SHA });
    assert.equal(diffOrderMeta("## Goal\nFix the odds"), undefined);
    assert.deepEqual(diffOrderMeta(leadFallback("api", (body as { text: string }).text)), { from: "diff", comments: 2, commit: SHA });
  });

  it("rv-46 2: a done send clears only the comments it carried, as they were; edits and new ones made meanwhile stay", () => {
    let set = upsertDraft(undefined, { ...comment(), anchor: "n11" }, T);
    set = upsertDraft(set, { ...comment({ line: 40, t: "-", note: "why?" }), anchor: "o40" }, T);
    const sent: DraftComment[] = set.comments.map((item) => ({ ...item }));
    // While it is on its way: one edited, one added.
    let now = upsertDraft(set, { ...comment({ note: "throw on NaN and Infinity" }), anchor: "n11" }, T + 1);
    now = upsertDraft(now, { ...comment({ line: 13, t: " ", note: "rename" }), anchor: "n13" }, T + 2);
    assert.deepEqual(draftsAfterSend(now, sent, "done")!.comments.map((item) => [item.anchor, item.note]), [["n11", "throw on NaN and Infinity"], ["n13", "rename"]]);
    assert.equal(draftsAfterSend(set, sent, "done"), undefined, "all of them sent: none left");
    for (const status of ["already", "rejected", "error", "expired", "failed", "unknown", "queued", "picked", "sending"] as const) assert.equal(draftsAfterSend(now, sent, status), now, status);
  });

  it("an older commit warns (still sendable); the confirm names the child, the short commit, N and the first two", () => {
    assert.equal(olderCommit(SHA, "def5678aa", 1), `comments are on an older commit (${SHA.slice(0, 7)}); the child is at def5678`);
    assert.equal(olderCommit(SHA, "def5678aa", 0), undefined, "lead note: only once there is a draft");
    assert.equal(olderCommit(SHA, SHA.slice(0, 7), 2), undefined);
    assert.equal(olderCommit(SHA, undefined, 2), undefined);
    assert.match(diffConfirmText({ child: "api", commit: SHA, comments: [comment()], toLead: false, older: "def5678" }), /⚠️ older commit: api is at def5678/, "and when sending");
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
    // rv-46 2: no second send while one is on its way.
    assert.deepEqual(bottomButtons(route, { reportAt: T, comments: 2, sending: true }).main, { text: "Sending 2 comments…", act: "sending" });
  });

  it("offline: a comment still saves (sending is what needs Pi)", () => {
    const view = composeView({ kind: "comment", file: "src/odds.ts", anchor: "n11", line: 11, editing: false }, "throw on NaN", { online: false, network: false });
    assert.deepEqual([view.canSend, view.label, view.title], [true, "Save comment", "Comment · odds.ts:11"]);
    assert.equal(composeView({ kind: "comment", file: "src/odds.ts", anchor: "n11", line: 11, editing: true }, "", { online: true, network: true }).canSend, false);
  });

  /** CloudStorage as Telegram has it (callbacks), failing on demand; localStorage as a Map. */
  function storages(fail: { set?: boolean; remove?: boolean } = {}) {
    const cloud = new Map<string, string>();
    const local = new Map<string, string>();
    return {
      cloud, local,
      cloudApi: {
        getItem: (key: string, cb: (error: unknown, value?: string) => void) => cb(null, cloud.get(key) ?? ""),
        setItem: (key: string, value: string, cb?: (error: unknown, ok?: boolean) => void) => (fail.set ? cb?.("STORAGE_QUOTA_EXCEEDED") : (cloud.set(key, value), cb?.(null, true))),
        removeItem: (key: string, cb?: (error: unknown, ok?: boolean) => void) => (fail.remove ? cb?.("CLOUD_STORAGE_ERROR") : (cloud.delete(key), cb?.(null, true))),
      },
      localApi: { getItem: (key: string) => local.get(key) ?? null, setItem: (key: string, value: string) => void local.set(key, value), removeItem: (key: string) => void local.delete(key) },
    };
  }
  const KEY = draftsKey("lead-1", "api", SHA);

  it("rv-46 5: a failed CloudStorage write keeps the local copy and says so; reopened, the local copy is there; a failed clear says so too", () => {
    const io = storages({ set: true, remove: true });
    let now = T;
    const store = new DraftStore({ cloud: io.cloudApi, local: io.localApi, now: () => now, changed: () => {} });
    store.set(KEY, upsertDraft(undefined, { ...comment(), anchor: "n11" }, T));
    assert.ok(io.local.has(KEY), "kept locally");
    assert.match(store.note(KEY) ?? "", /Couldn't save to Telegram \(STORAGE_QUOTA_EXCEEDED\): kept on this device only/);
    const reopened = new DraftStore({ cloud: io.cloudApi, local: io.localApi, now: () => now, changed: () => {} });
    reopened.load(KEY);
    assert.equal(reopened.get(KEY)?.comments.length, 1);
    reopened.set(KEY, undefined);
    assert.equal(decodeDrafts(io.local.get(KEY), now), undefined, "cleared on this device (a marker of when)");
    assert.match(reopened.note(KEY) ?? "", /Couldn't clear on Telegram/);
    // The newer copy wins on load (a stale CloudStorage copy doesn't bring sent drafts back).
    const both = storages();
    both.cloud.set(KEY, encodeDrafts(upsertDraft(undefined, { ...comment({ note: "old" }), anchor: "n11" }, T))!);
    both.local.set(KEY, encodeDrafts(upsertDraft(undefined, { ...comment({ note: "new" }), anchor: "n11" }, T + 5))!);
    const fresh = new DraftStore({ cloud: both.cloudApi, local: both.localApi, now: () => now, changed: () => {} });
    fresh.load(KEY);
    assert.equal(fresh.get(KEY)?.comments[0].note, "new");
    // A clear Telegram failed to make: the device remembers it, so the stale CloudStorage copy doesn't come back.
    const stale = storages({ remove: true });
    const first = new DraftStore({ cloud: stale.cloudApi, local: stale.localApi, now: () => now, changed: () => {} });
    first.set(KEY, upsertDraft(undefined, { ...comment(), anchor: "n11" }, T));
    now = T + 10;
    first.set(KEY, undefined);
    assert.ok(stale.cloud.has(KEY), "Telegram still has it");
    const again = new DraftStore({ cloud: stale.cloudApi, local: stale.localApi, now: () => now, changed: () => {} });
    again.load(KEY);
    assert.equal(again.get(KEY), undefined, "sent drafts don't come back");
  });

  it("rv-46 6: expiry holds before showing and before sending, and the expired keys are removed", () => {
    const io = storages();
    let now = T;
    const store = new DraftStore({ cloud: io.cloudApi, local: io.localApi, now: () => now, changed: () => {} });
    store.set(KEY, upsertDraft(undefined, { ...comment(), anchor: "n11" }, T));
    assert.ok(io.cloud.has(KEY) && io.local.has(KEY));
    now = T + 24 * 3_600_000;
    assert.equal(store.get(KEY), undefined, "loaded already, still expired");
    assert.ok(!io.cloud.has(KEY) && !io.local.has(KEY), "its keys removed");
    // An expired copy found on load goes too.
    io.local.set(KEY, encodeDrafts(upsertDraft(undefined, { ...comment(), anchor: "n11" }, T))!);
    const later = new DraftStore({ cloud: io.cloudApi, local: io.localApi, now: () => now, changed: () => {} });
    later.load(KEY);
    assert.equal(later.get(KEY), undefined);
    assert.ok(!io.local.has(KEY));
  });
});
