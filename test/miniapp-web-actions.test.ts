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
import { pendingView } from "../miniapp/web/model.ts";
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
});
