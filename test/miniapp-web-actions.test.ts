// TG-7 rv-43 2/3: the app's action client (miniapp/web/actions.ts) against the real relay: a POST whose response is
// lost is retried with the same id and body (the relay sees one action); a result that came during a disconnect is
// reconciled when the stream is back, and an id the relay no longer has reads "outcome unknown".
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay } from "../miniapp/relay/server.ts";
import { ActionClient } from "../miniapp/web/actions.ts";
import { fullReplyView, pendingView } from "../miniapp/web/model.ts";
import { BOT_ID, initData, publicKey, snapshot, USER } from "./miniapp-fixtures.ts";

const SECRET = "relay-secret-for-the-app-client-test";

describe("the app's action client (rv-43)", () => {
  let relay: ReturnType<typeof createRelay>;
  let base: string;
  let ids: number;
  const headers = () => ({ "x-telegram-init-data": initData({ authDate: Math.floor(Date.now() / 1000) }) });
  const pi = (path: string, init: RequestInit = {}) => fetch(`${base}/api/v1/pi/sessions/lead-1${path}`, { ...init, headers: { authorization: `Bearer ${SECRET}` } });
  const client = (fetchImpl: typeof globalThis.fetch = globalThis.fetch) =>
    new ActionClient({ base, headers, fetch: fetchImpl, uuid: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`, onChange: () => {} });

  beforeEach(async () => {
    ids = 0;
    relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, webDir: tmpdir(), log: () => {} });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
    assert.equal((await pi("", { method: "PUT", body: JSON.stringify({ ...snapshot("lead-1"), updatedAt: Date.now() }) })).status, 204);
  });
  afterEach(() => relay.close());

  it("2: the relay took the POST but the phone lost the answer: Retry sends the same id and body, and the relay has one action", async () => {
    let lose = true;
    const flaky = (async (url: string | URL | Request, init?: RequestInit) => {
      const response = await fetch(url, init);
      if (lose) {
        lose = false;
        throw new TypeError("network connection was lost");
      }
      return response;
    }) as typeof globalThis.fetch;
    const app = client(flaky);
    await app.send("lead-1:steer", "lead-1", { kind: "steer", text: "pause api" }, "“pause api”");
    const lost = app.tracked.get("lead-1:steer")!;
    assert.equal(lost.status, "failed");
    assert.equal(pendingView(lost).retry, true);
    assert.match(pendingView(lost).text, /may not have gone/);
    await app.retry("lead-1:steer");
    const again = app.tracked.get("lead-1:steer")!;
    assert.equal(again.id, lost.id, "the same id");
    assert.deepEqual(again.body, { kind: "steer", text: "pause api" });
    assert.equal(again.status, "queued");
    const { actions } = await (await pi("/actions?wait=0")).json();
    assert.deepEqual(actions.map((a: any) => [a.id, a.text]), [[lost.id, "pause api"]], "one action");
  });

  it("3: a result posted while the stream was down is reconciled on reconnect; an id the relay lost reads outcome unknown", async () => {
    const app = client();
    await app.send("lead-1:web/q-2", "lead-1", { kind: "answer", ref: "web/q-2", choice: 1 }, "v2");
    await app.send("lead-1:steer", "lead-1", { kind: "steer", text: "hi" }, "“hi”");
    const [answer, steer] = (await (await pi("/actions?wait=0")).json()).actions;
    // Pi finished during the disconnect: the app heard no event.
    assert.equal((await pi(`/actions/${answer.id}/result`, { method: "POST", body: JSON.stringify({ status: "done", message: "✓ v2" }) })).status, 204);
    assert.equal(app.tracked.get("lead-1:web/q-2")!.status, "queued");
    // The relay restarted (or dropped it): it no longer has the steer.
    const stale = app.tracked.get("lead-1:steer")!;
    app.tracked.set("lead-1:steer", { ...stale, id: "00000000-0000-4000-8000-00000000dead" });
    await app.reconcile();
    assert.deepEqual([app.tracked.get("lead-1:web/q-2")!.status, app.tracked.get("lead-1:web/q-2")!.message], ["done", "✓ v2"]);
    const unknown = app.tracked.get("lead-1:steer")!;
    assert.equal(unknown.status, "unknown");
    assert.deepEqual([pendingView(unknown).settled, pendingView(unknown).retry], [true, false], "never re-sent: it may have run");
    assert.match(pendingView(unknown).text, /Outcome unknown/);
    void steer;
  });

  it("rv-44 5: a fetch whose final event was missed while `building` is reconciled", async () => {
    const app = client();
    await app.send("fetch:x", "lead-1", { kind: "fetch", what: "timeline", child: "api" }, "timeline");
    const [action] = (await (await pi("/actions?wait=0")).json()).actions;
    await pi(`/actions/${action.id}/result`, { method: "POST", body: JSON.stringify({ status: "building" }) });
    app.apply({ sessionId: "lead-1", id: action.id, status: "building" });
    // The final event is lost (a disconnect); the result is on the relay.
    await pi(`/actions/${action.id}/result`, { method: "POST", body: JSON.stringify({ status: "done", message: "00000000-0000-4000-8000-0000000000aa" }) });
    assert.equal(app.tracked.get("fetch:x")!.status, "building");
    await app.reconcile();
    assert.deepEqual([app.tracked.get("fetch:x")!.status, app.tracked.get("fetch:x")!.message], ["done", "00000000-0000-4000-8000-0000000000aa"]);
  });

  it("events apply by id; a settled one never goes back", async () => {
    const app = client();
    await app.send("k", "lead-1", { kind: "stop" }, "stop");
    const { id } = app.tracked.get("k")!;
    app.apply({ sessionId: "lead-1", id, status: "done", message: "🛑 Stopped" });
    app.apply({ sessionId: "lead-1", id, status: "picked" });
    assert.deepEqual([app.tracked.get("k")!.status, app.tracked.get("k")!.message], ["done", "🛑 Stopped"]);
  });
  describe("rv-52: an artifact fetch asked again by a tap", () => {
    const FETCH = { kind: "fetch", what: "conversation", eventAt: 1_797_000_000_001 } as const;
    /** A client that counts its action POSTs; `lose`: the first POST's answer never arrives (the relay got it). */
    const counted = (lose = false) => {
      const posts: string[] = [];
      const app = client((async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") posts.push(JSON.parse(String(init.body)).id);
        const response = await fetch(url, init);
        if (lose && init?.method === "POST") {
          lose = false;
          throw new TypeError("network connection was lost");
        }
        return response;
      }) as typeof globalThis.fetch);
      return { app, posts };
    };

    it("Pi is done and the artifact is still downloading (slow): a second tap sends nothing, the button stays Loading…, and the old download never clears a newer entry", async () => {
      const { app, posts } = counted();
      await app.send("fetch:full", "lead-1", FETCH, "conversation");
      const [action] = (await (await pi("/actions?wait=0")).json()).actions;
      await pi(`/actions/${action.id}/result`, { method: "POST", body: JSON.stringify({ status: "done", message: "artifact-1" }) });
      app.apply({ sessionId: "lead-1", id: action.id, status: "done", message: "artifact-1" });
      // The download it started hasn't settled yet: the key is still that fetch's.
      const first = app.tracked.get("fetch:full")!;
      assert.deepEqual(fullReplyView(first, undefined), { label: "Loading…", loading: true });
      assert.equal(await app.askAgain("fetch:full"), "busy");
      assert.equal(app.tracked.get("fetch:full"), first, "kept, not dropped");
      assert.deepEqual(posts, [first.id], "no second action");
      // Its download settles after something else took the key: only its own entry goes.
      await app.send("fetch:full", "lead-1", FETCH, "conversation");
      const newer = app.tracked.get("fetch:full")!;
      app.release("fetch:full", first.id);
      assert.equal(app.tracked.get("fetch:full"), newer, "the newer entry stays");
      app.release("fetch:full", newer.id);
      assert.equal(app.tracked.has("fetch:full"), false);
    });

    it("its POST's answer was lost: the tap sends the same id again (the relay keeps one action), and a done one comes back with its artifact", async () => {
      const { app, posts } = counted(true);
      await app.send("fetch:full", "lead-1", FETCH, "conversation");
      const lost = app.tracked.get("fetch:full")!;
      assert.equal(lost.status, "failed");
      assert.deepEqual(fullReplyView(lost, undefined).loading, false, "Try again shows");
      // Pi took it and built it meanwhile.
      const [action] = (await (await pi("/actions?wait=0")).json()).actions;
      assert.equal(action.id, lost.id);
      await pi(`/actions/${action.id}/result`, { method: "POST", body: JSON.stringify({ status: "done", message: "artifact-1" }) });
      assert.equal(await app.askAgain("fetch:full"), "retried");
      assert.deepEqual(posts, [lost.id, lost.id], "the original id, twice");
      const again = app.tracked.get("fetch:full")!;
      assert.deepEqual([again.id, again.status, again.message], [lost.id, "done", "artifact-1"], "its artifact id, to download");
      assert.deepEqual((await (await pi("/actions?wait=0")).json()).actions, [], "nothing queued twice");
    });

    it("a settled one that didn't work (expired, rejected, error, unknown) is let go: the tap asks afresh", async () => {
      const { app } = counted();
      await app.send("fetch:full", "lead-1", FETCH, "conversation");
      const { id } = app.tracked.get("fetch:full")!;
      app.apply({ sessionId: "lead-1", id, status: "expired" });
      assert.equal(await app.askAgain("fetch:full"), "free");
      assert.equal(app.tracked.has("fetch:full"), false);
      assert.equal(await app.askAgain("nothing-here"), "free");
    });
  });
});
