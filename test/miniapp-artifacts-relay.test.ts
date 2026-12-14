// TG-7 M3: artifacts on the relay: Pi PUTs one (bearer, ≤ 1 MB, JSON), the app GETs it (initData); in memory, 10 min,
// at most 20 MB in all (oldest out first). Also the `fetch` action's validation and its `building` progress.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay } from "../miniapp/relay/server.ts";
import { ARTIFACT_TTL_MS } from "../miniapp/shared/snapshot.ts";
import { BOT_ID, initData, publicKey, snapshot, T0, USER } from "./miniapp-fixtures.ts";

const SECRET = "relay-secret-for-the-artifacts-test";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("relay artifacts (M3)", () => {
  let relay: ReturnType<typeof createRelay>;
  let base: string;
  let clock: number;
  let logs: string[];
  const fresh = () => initData({ authDate: Math.floor(clock / 1000) - 60 });
  const put = (artifact: string, body: string, secret = SECRET, type = "application/json") =>
    fetch(`${base}/api/v1/pi/sessions/lead-1/artifacts/${artifact}`, { method: "PUT", headers: { authorization: `Bearer ${secret}`, "content-type": type }, body });
  const get = (artifact: string, data = fresh()) => fetch(`${base}/api/v1/app/sessions/lead-1/artifacts/${artifact}`, { headers: { "x-telegram-init-data": data } });
  const json = (size: number) => JSON.stringify({ kind: "report", child: "api", at: 1, title: "t", status: "done", sections: [{ heading: "", text: "x".repeat(size) }] });

  beforeEach(async () => {
    clock = T0;
    logs = [];
    relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => clock, log: (line) => void logs.push(line), webDir: tmpdir(), sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
    await fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(snapshot("lead-1")) });
  });
  afterEach(() => relay.close());

  it("Pi PUTs with its bearer, the app GETs with initData; anything else is 401 with no detail", async () => {
    const body = json(10);
    assert.equal((await put(id(1), body, "wrong")).status, 401);
    assert.equal((await put(id(1), body)).status, 204);
    const res = await get(id(1));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /application\/json/);
    assert.equal(await res.text(), body);
    for (const data of ["", initData({ user: { id: 7 }, authDate: Math.floor(clock / 1000) })]) {
      const denied = await get(id(1), data);
      assert.equal(denied.status, 401);
      assert.equal(await denied.text(), "");
    }
    assert.equal((await get(id(1), initData({ authDate: Math.floor(clock / 1000) - 3 * 3600 }))).status, 200, "reads keep 24 h");
  });

  it("only JSON, at most 1 MB; bad ids and unknown artifacts are 404", async () => {
    assert.equal((await put(id(1), "not json")).status, 400);
    assert.equal((await put(id(1), json(10), SECRET, "text/plain")).status, 415);
    assert.equal((await put(id(1), json(1_000_001))).status, 413);
    assert.equal((await put("short", json(10))).status, 404);
    assert.equal((await get(id(9))).status, 404);
  });

  it("kept 10 min: a 404 after that (the app fetches it again)", async () => {
    await put(id(1), json(10));
    clock += ARTIFACT_TTL_MS - 1;
    assert.equal((await get(id(1))).status, 200);
    clock += 2;
    assert.equal((await get(id(1))).status, 404, "expired at once, sweep or not");
    relay.sweep();
    assert.equal((await get(id(1))).status, 404);
  });

  it("at most 20 MB in all: the oldest go first", async () => {
    for (let n = 1; n <= 21; n++) {
      clock += 1;
      assert.equal((await put(id(n), json(990_000))).status, 204);
    }
    assert.equal((await get(id(1))).status, 404, "evicted");
    assert.equal((await get(id(2))).status, 200);
    assert.equal((await get(id(21))).status, 200);
  });

  it("a session's artifacts go with it", async () => {
    await put(id(1), json(10));
    await fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "DELETE", headers: { authorization: `Bearer ${SECRET}` } });
    assert.equal((await get(id(1))).status, 404);
  });

  it("the fetch action: validated by what; Pi may say `building` before its result; logs carry templates only", async () => {
    const act = (body: object) => fetch(`${base}/api/v1/app/sessions/lead-1/actions`, { method: "POST", headers: { "x-telegram-init-data": fresh() }, body: JSON.stringify(body) });
    for (const bad of [{ what: "diff", child: "api" }, { what: "diff", child: "api", commit: "HEAD~1" }, { what: "report", child: "api" }, { what: "log", child: "api" }, { what: "timeline", child: "" }]) {
      assert.equal((await act({ id: id(9), kind: "fetch", ...bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await act({ id: id(1), kind: "fetch", what: "diff", child: "api", commit: "4f2a9c1e88" })).status, 202);
    assert.equal((await act({ id: id(2), kind: "fetch", what: "report", child: "api", eventAt: T0 - 5 })).status, 202);
    assert.equal((await act({ id: id(3), kind: "fetch", what: "timeline", child: "data team" })).status, 202);
    const { actions } = await (await fetch(`${base}/api/v1/pi/sessions/lead-1/actions?wait=0`, { headers: { authorization: `Bearer ${SECRET}` } })).json();
    assert.deepEqual(actions.map((a: any) => [a.what, a.commit, a.eventAt]), [["diff", "4f2a9c1e88", undefined], ["report", undefined, T0 - 5], ["timeline", undefined, undefined]]);
    const result = (body: object) => fetch(`${base}/api/v1/pi/sessions/lead-1/actions/${id(1)}/result`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body) });
    assert.equal((await result({ status: "building" })).status, 204);
    const status = async () => (await (await fetch(`${base}/api/v1/app/sessions/lead-1/actions/${id(1)}`, { headers: { "x-telegram-init-data": fresh() } })).json()).status;
    assert.equal(await status(), "building");
    assert.equal((await result({ status: "done", message: id(7) })).status, 204);
    assert.equal(await status(), "done");
    assert.equal((await result({ status: "building" })).status, 204, "after its result: ignored");
    assert.equal(await status(), "done");
    await put(id(7), json(10));
    await get(id(7));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const joined = logs.join("\n");
    assert.match(joined, / PUT \/api\/v1\/pi\/sessions\/:sessionId\/artifacts\/:artifactId 204 /);
    assert.match(joined, / GET \/api\/v1\/app\/sessions\/:sessionId\/artifacts\/:artifactId 200 /);
    assert.ok(!joined.includes(id(7)));
  });
});
