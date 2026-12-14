// MA-1: the web view-model of the session's Lead segment (miniapp/web/model.ts): the fetched conversation merged with
// the snapshot's last 3 (new replies, a gap to refetch), bubbles grouped with their time stamps and source tags, the
// segment's badge and place, and the compose box's steer / new turn label.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationItem } from "../miniapp/shared/snapshot.ts";
import type { ConversationArtifact } from "../miniapp/shared/snapshot.ts";
import type { Pending } from "../miniapp/web/model.ts";
import { composeView, conversationNext, fullReplyView, conversationPage, conversationRecent, conversationView, mergeConversation, openingSegment, outboxView, sessionSegments, unseenReplies, type ConversationState } from "../miniapp/web/model.ts";

const T = new Date(2026, 11, 14, 9, 30).getTime();
const MIN = 60_000;
const lead = (at: number, text = `reply at ${at}`): ConversationItem => ({ at, role: "lead", text });
const me = (at: number, source: ConversationItem["source"] = "tui", text = `ask at ${at}`): ConversationItem => ({ at, role: "user", source, text });

describe("MA-1 web: the Lead segment", () => {
  it("merge: the snapshot's recent appended once, sorted; `added` counts new lead replies; a gap asks for a refetch", () => {
    const known = [me(T), lead(T + MIN)];
    const same = mergeConversation(known, [me(T), lead(T + MIN)]);
    assert.deepEqual([same.items.length, same.added, same.gap], [2, 0, false]);
    const next = mergeConversation(known, [lead(T + MIN), me(T + 2 * MIN, "miniapp"), lead(T + 3 * MIN)]);
    assert.deepEqual(next.items.map((item) => item.at), [T, T + MIN, T + 2 * MIN, T + 3 * MIN]);
    assert.deepEqual([next.added, next.gap], [1, false]);
    // Three newer than all we have, none known: turns in between may be missing.
    const gap = mergeConversation(known, [me(T + 10 * MIN), lead(T + 11 * MIN), me(T + 12 * MIN)]);
    assert.equal(gap.gap, true);
    assert.equal(mergeConversation([], [me(T), lead(T + MIN), me(T + 2 * MIN)]).gap, false, "nothing fetched yet: no gap");
    assert.equal(mergeConversation(known, undefined).items.length, 2);
  });

  it("bubbles: the lead left, me right with a source tag; one group per sender within 5 min; a stamp after 10 min or a new day", () => {
    const items = [me(T, "tui"), me(T + MIN, "tui"), lead(T + 2 * MIN), lead(T + 9 * MIN), me(T + 9 * MIN + 1, "telegram"), me(T + 30 * MIN, "telegram"), lead(T + 24 * 60 * MIN)];
    const view = conversationView(items, T + 24 * 60 * MIN);
    assert.deepEqual(view.map((group) => [group.side, group.tag ?? "", group.bubbles.length, group.stamp ?? ""]), [
      ["right", "TUI", 2, "Yesterday 09:30"],
      ["left", "", 1, ""],
      ["left", "", 1, ""],
      ["right", "Telegram", 1, ""],
      ["right", "Telegram", 1, "Yesterday 10:00"],
      ["left", "", 1, "09:30"],
    ]);
    assert.equal(new Set(view.map((group) => group.key)).size, view.length, "keys unique");
    assert.equal(view[0].bubbles[0].blocks[0].t, "p", "markdown subset");
    assert.equal(conversationView([me(T, "miniapp")], T)[0].tag, "App");
    assert.equal(conversationView([me(T, "miniapp")], new Date(2026, 11, 20, 9, 0).getTime())[0].stamp, "14 Dec 09:30");
  });

  it("badge: lead replies newer than what was seen; the segment comes first once there is a conversation", () => {
    const recent = [me(T), lead(T + MIN), lead(T + 2 * MIN)];
    assert.equal(unseenReplies(new Set(), recent, T + MIN).size, 1);
    assert.equal(unseenReplies(new Set(), recent, T + 2 * MIN).size, 0);
    assert.equal(unseenReplies(new Set(), undefined, 0).size, 0);
    assert.deepEqual(sessionSegments(recent), ["lead", "children", "goal", "feed"]);
    assert.deepEqual(sessionSegments([]), ["children", "goal", "feed", "lead"]);
    assert.deepEqual(sessionSegments(undefined), ["children", "goal", "feed", "lead"]);
  });

  it("compose: steers a busy lead, starts a turn for an idle one", () => {
    assert.deepEqual([composeView({ kind: "steer" }, "", { busy: true, online: true, network: true }).label, composeView({ kind: "steer" }, "", { busy: false, online: true, network: true }).label], ["Steer", "Start a turn"]);
  });

  const page = (items: ConversationItem[], truncated = false): ConversationArtifact => ({ kind: "conversation", items, ...(truncated ? { truncated: true } : {}) });

  it("rv-45 4: a gap is paged back until the histories meet, across 2 pages; a failed page is asked again from its cursor", () => {
    // What we had: up to T + 10 min.
    let state: ConversationState = conversationPage(undefined, page([me(T), lead(T + 10 * MIN)], false));
    // Back after an hour: three new ones, none known: a gap from T + 10 min.
    state = conversationRecent(state, [me(T + 100 * MIN, "telegram"), lead(T + 101 * MIN), me(T + 102 * MIN)]).state!;
    assert.deepEqual(conversationNext(state), { before: undefined }, "the latest page first");
    // The latest page stops short of what we had (its item cap): the cursor moves back, the gap stays.
    const latest = Array.from({ length: 20 }, (_, i) => (i % 2 ? lead(T + (60 + i * 2) * MIN) : me(T + (60 + i * 2) * MIN)));
    state = conversationPage(state, page(latest, true), undefined);
    assert.deepEqual(conversationNext(state), { before: T + 60 * MIN });
    // That page failed (no state change): Try again asks the same cursor.
    assert.deepEqual(conversationNext(state), { before: T + 60 * MIN }, "Try again resumes from the cursor");
    // The next page reaches what we had: the hole is filled, the gap closed.
    const middle = Array.from({ length: 20 }, (_, i) => lead(T + (10 + i * 2.5) * MIN));
    state = conversationPage(state, page(middle, true), T + 60 * MIN);
    assert.equal(conversationNext(state), undefined);
    assert.equal(state.items.length, 2 + 3 + 20 + 20 - 1, "each once");
    assert.equal(state.more, false, "Load earlier still means before the first: nothing before T");
  });

  it("rv-45 5: the artifact's text replaces a cut snapshot preview, and a preview never shortens it again", () => {
    const long = "word ".repeat(600).trim();
    let state = conversationPage(undefined, page([me(T)]));
    state = conversationRecent(state, [me(T), { ...lead(T + MIN, `${long.slice(0, 1499)}…`), cut: true }]).state!;
    assert.equal(state.items[1].cut, true, "a cut preview says so (Show full reply)");
    state = conversationPage(state, page([me(T), lead(T + MIN, long)]), T + MIN + 1);
    assert.equal(state.items[1].text, long);
    assert.equal(state.items[1].cut, undefined);
    state = conversationRecent(state, [{ ...lead(T + MIN, `${long.slice(0, 1499)}…`), cut: true }]).state!;
    assert.equal(state.items[1].text, long, "the preview doesn't replace the whole text");
    assert.equal(mergeConversation([lead(T, long)], [{ ...lead(T, "short…"), cut: true }]).items[0].text, long);
  });

  it("full-reply: Show full reply says how its fetch went: loading until its page is downloaded (rv-52), else why it failed", () => {
    const pending = (status: Pending["status"], message?: string): Pending => ({ id: "a", key: "k", said: "conversation", status, at: T, ...(message ? { message } : {}) });
    assert.deepEqual(fullReplyView(undefined, undefined), { label: "Show full reply", loading: false });
    // rv-52: done is Pi's part; the page is still downloading (its entry goes once that settles).
    for (const status of ["sending", "queued", "picked", "building", "done"] as const) assert.deepEqual(fullReplyView(pending(status), undefined), { label: "Loading…", loading: true }, status);
    // Pi never took it (its action poll was down while the relay restarted): the relay expired it after 2 min.
    assert.deepEqual(fullReplyView(pending("expired"), undefined), { label: "Try again", loading: false, failed: "Pi didn't answer in time." });
    assert.deepEqual(fullReplyView(pending("rejected", "this Pi can't show its conversation"), undefined), { label: "Try again", loading: false, failed: "this Pi can't show its conversation" });
    assert.equal(fullReplyView(pending("failed"), undefined).label, "Try again", "a lost POST: Try again sends the same id (actions.ts askAgain)");
    // Built, but the download failed (released already): the store's error.
    assert.deepEqual(fullReplyView(undefined, "Couldn't download it (HTTP 429)."), { label: "Try again", loading: false, failed: "Couldn't download it (HTTP 429)." });
  });

  it("rv-45 6: unseen replies are counted by id across updates: a message of mine pushing one out of the window keeps 2", () => {
    let unseen = unseenReplies(new Set(), [me(T), lead(T + MIN), lead(T + 2 * MIN)], T);
    assert.equal(unseen.size, 2);
    unseen = unseenReplies(unseen, [lead(T + 2 * MIN), me(T + 3 * MIN), me(T + 4 * MIN)], T);
    assert.equal(unseen.size, 2, "still 2");
    unseen = unseenReplies(unseen, [me(T + 4 * MIN), lead(T + 5 * MIN), me(T + 6 * MIN)], T);
    assert.equal(unseen.size, 3);
  });

  it("optimistic: my message shows at once as sending, then the real one replaces it; a failed send shows its error", () => {
    const sent = [{ id: "a1", text: "ship it", status: "queued" as const }];
    assert.deepEqual(outboxView(sent, []).map((bubble) => [bubble.key, bubble.state, bubble.text]), [["out:a1", "sending", "ship it"]]);
    assert.deepEqual(outboxView([{ ...sent[0], status: "done" as const }], []).map((bubble) => bubble.state), ["sent"]);
    assert.deepEqual(outboxView([{ ...sent[0], status: "done" as const }], [me(T, "miniapp", " ship  it ")]), [], "the real one replaced it");
    assert.deepEqual(outboxView(sent, [me(T, "tui", "ship it")]).length, 1, "only the app's own message replaces it");
    assert.deepEqual(outboxView([{ ...sent[0], status: "rejected" as const, message: "this session no longer publishes to Telegram" }], []).map((bubble) => [bubble.state, bubble.note]), [["error", "this session no longer publishes to Telegram"]]);
    assert.equal(outboxView([{ ...sent[0], status: "failed" as const }], [])[0].state, "error");
  });

  it("opening a session: Children when it has something waiting on you, else Lead", () => {
    assert.equal(openingSegment({ needsYou: [{ kind: "lead", text: "Which DB?" }] }), "children");
    assert.equal(openingSegment({ needsYou: [] }), "lead");
  });
});
