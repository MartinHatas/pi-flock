// MA-1: the web view-model of the session's Lead segment (miniapp/web/model.ts): the fetched conversation merged with
// the snapshot's last 3 (new replies, a gap to refetch), bubbles grouped with their time stamps and source tags, the
// segment's badge and place, and the compose box's steer / new turn label.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationItem } from "../miniapp/shared/snapshot.ts";
import { composeView, conversationView, leadUnread, mergeConversation, sessionSegments } from "../miniapp/web/model.ts";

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
    assert.equal(leadUnread(recent, T + MIN), 1);
    assert.equal(leadUnread(recent, T + 2 * MIN), 0);
    assert.equal(leadUnread(undefined, 0), 0);
    assert.deepEqual(sessionSegments(recent), ["lead", "children", "goal", "feed"]);
    assert.deepEqual(sessionSegments([]), ["children", "goal", "feed", "lead"]);
    assert.deepEqual(sessionSegments(undefined), ["children", "goal", "feed", "lead"]);
  });

  it("compose: steers a busy lead, starts a turn for an idle one", () => {
    assert.deepEqual([composeView({ kind: "steer" }, "", { busy: true, online: true, network: true }).label, composeView({ kind: "steer" }, "", { busy: false, online: true, network: true }).label], ["Steer", "Start a turn"]);
  });
});
