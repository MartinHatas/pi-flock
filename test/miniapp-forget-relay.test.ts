// MA-19: removing inactive sessions by hand. The relay removes a session only while it is offline (its clock decides,
// at the moment of the request); its actions and artifacts go with it and the app hears `removed`. Clear offline
// removes every offline one and names them. The app removes exactly what the relay removed (or, for a row only the
// device cache shows, this device's copy); a 409, a failure or a timeout keeps the row and its cache entry.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay, ONLINE_MS } from "../miniapp/relay/server.ts";
import { initData, publicKey, snapshot, BOT_ID, T0, USER } from "./miniapp-fixtures.ts";

const SECRET = "relay-secret-for-the-forget-test";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("MA-19: the relay removes offline sessions for the app", () => {
  let relay: ReturnType<typeof createRelay>;
  let base: string;
  let clock: number;
  let logs: string[];

  const fresh = () => initData({ authDate: Math.floor(clock / 1000) - 60 });
  const put = (id: string) => fetch(`${base}/api/v1/pi/sessions/${id}`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(snapshot(id)) });
  /** `null`: no initData header at all. */
  const remove = (id: string, data: string | null = fresh()) => fetch(`${base}/api/v1/app/sessions/${id}`, { method: "DELETE", headers: data === null ? {} : { "x-telegram-init-data": data } });
  const clear = (data: string | null = fresh()) => fetch(`${base}/api/v1/app/sessions/clear-offline`, { method: "POST", headers: data === null ? {} : { "x-telegram-init-data": data } });
  const list = async () => ((await (await fetch(`${base}/api/v1/app/sessions`, { headers: { "x-telegram-init-data": fresh() } })).json()) as Array<{ sessionId: string }>).map((row) => row.sessionId).sort();
  const act = (id: string, n: number) => fetch(`${base}/api/v1/app/sessions/${id}/actions`, { method: "POST", headers: { "x-telegram-init-data": fresh(), "content-type": "application/json" }, body: JSON.stringify({ id: uuid(n), kind: "steer", text: "hi" }) });
  const artifact = (id: string, artifactId: string) => fetch(`${base}/api/v1/pi/sessions/${id}/artifacts/${artifactId}`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "report", text: "x" }) });
  /** The SSE stream's data lines, as they come. */
  async function stream() {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/v1/app/events`, { headers: { "x-telegram-init-data": fresh() }, signal: controller.signal });
    const reader = res.body!.getReader();
    let text = "";
    const events = () => text.split("\n\n").filter((block) => block.includes("data: ")).map((block) => ({ name: /^event: (.+)$/m.exec(block)?.[1] ?? "message", data: JSON.parse(/^data: (.+)$/m.exec(block)![1]) }));
    return {
      events,
      read: async (count: number) => {
        while (events().length < count) text += new TextDecoder().decode((await reader.read()).value);
      },
      close: () => controller.abort(),
    };
  }

  beforeEach(async () => {
    clock = T0;
    logs = [];
    relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => clock, log: (line) => void logs.push(line), webDir: tmpdir(), sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  });
  afterEach(() => relay.close());

  it("DELETE an offline session: 204; its pending actions expire, its artifacts and actions go, `removed` is emitted", async () => {
    assert.equal((await put("lead-1")).status, 204);
    assert.equal((await act("lead-1", 1)).status, 202);
    assert.equal((await artifact("lead-1", "art-0001")).status, 204);
    clock += ONLINE_MS + 1;
    const sse = await stream();
    assert.equal((await remove("lead-1")).status, 204);
    await sse.read(2);
    assert.deepEqual(sse.events(), [
      { name: "action", data: { sessionId: "lead-1", id: uuid(1), status: "expired", message: "the session ended" } },
      { name: "message", data: { sessionId: "lead-1", updatedAt: T0, removed: true } },
    ]);
    sse.close();
    assert.deepEqual(await list(), []);
    const read = (path: string) => fetch(`${base}/api/v1/app/sessions/${path}`, { headers: { "x-telegram-init-data": fresh() } });
    assert.equal((await read("lead-1")).status, 404);
    assert.equal((await read("lead-1/artifacts/art-0001")).status, 404, "its artifacts went with it");
    assert.equal((await read(`lead-1/actions/${uuid(1)}`)).status, 404, "its actions went with it");
    assert.equal((await remove("lead-1")).status, 404, "unknown now");
    // A Pi that comes back simply publishes again.
    assert.equal((await put("lead-1")).status, 204);
    assert.deepEqual(await list(), ["lead-1"]);
  });

  it("online (its last PUT within 90 s, by the relay's clock): 409, nothing removed; exactly 90 s is still online", async () => {
    await put("lead-1");
    assert.equal((await act("lead-1", 1)).status, 202);
    clock += ONLINE_MS;
    const res = await remove("lead-1");
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: "the session is online" });
    assert.deepEqual(await list(), ["lead-1"]);
    const status = await fetch(`${base}/api/v1/app/sessions/lead-1/actions/${uuid(1)}`, { headers: { "x-telegram-init-data": fresh() } });
    assert.equal((await status.json()).status, "queued", "its actions stay");
  });

  it("a session back between the list and the DELETE: the list said offline, the relay says 409 and keeps it", async () => {
    await put("lead-1");
    clock += ONLINE_MS + 1;
    const rows = await (await fetch(`${base}/api/v1/app/sessions`, { headers: { "x-telegram-init-data": fresh() } })).json();
    assert.equal(rows[0].online, false, "the app saw it offline");
    clock += 1_000;
    await put("lead-1");
    assert.equal((await remove("lead-1")).status, 409);
    assert.deepEqual(await list(), ["lead-1"]);
  });

  it("unknown: 404; no, bad or another user's initData: 401 with no detail (nothing removed)", async () => {
    assert.equal((await remove("nope")).status, 404);
    await put("lead-1");
    clock += ONLINE_MS + 1;
    for (const data of [null, "", fresh().replace("AAH", "AAX"), initData({ user: { id: 7 }, authDate: Math.floor(clock / 1000) })]) {
      for (const res of [await remove("lead-1", data), await clear(data)]) {
        assert.equal(res.status, 401);
        assert.equal(await res.text(), "");
      }
    }
    assert.deepEqual(await list(), ["lead-1"]);
  });

  it("clear-offline: 200 {removed} with only the sessions offline at that instant, each with `removed`; the online ones stay", async () => {
    await put("old-1");
    await put("old-2");
    clock += ONLINE_MS + 1;
    await put("live-1");
    const sse = await stream();
    const res = await clear();
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { removed: string[] }).removed.sort(), ["old-1", "old-2"]);
    await sse.read(2);
    assert.deepEqual(sse.events().map((event) => event.data).sort((a, b) => a.sessionId.localeCompare(b.sessionId)), [
      { sessionId: "old-1", updatedAt: T0, removed: true }, { sessionId: "old-2", updatedAt: T0, removed: true },
    ]);
    sse.close();
    assert.deepEqual(await list(), ["live-1"]);
    assert.deepEqual(await (await clear()).json(), { removed: [] }, "none offline: nothing removed");
  });

  it("clear-offline doesn't clash with the :sessionId routes: a session named so is read and removed as itself", async () => {
    await put("clear-offline");
    const read = await fetch(`${base}/api/v1/app/sessions/clear-offline`, { headers: { "x-telegram-init-data": fresh() } });
    assert.equal(read.status, 200);
    assert.equal((await read.json()).sessionId, "clear-offline");
    clock += ONLINE_MS + 1;
    assert.equal((await remove("clear-offline")).status, 204);
  });

  it("rv-67 5: a 405 (after auth) names every method of its route", async () => {
    const call = (method: string, path: string, data: string | null = fresh()) => fetch(`${base}/api/v1/app/${path}`, { method, headers: data === null ? {} : { "x-telegram-init-data": data } });
    for (const [method, path, allow] of [
      ["PUT", "sessions", "GET"], ["DELETE", "sessions", "GET"], ["POST", "events", "GET"],
      ["PUT", "sessions/lead-1", "GET, DELETE"], ["POST", "sessions/lead-1", "GET, DELETE"], ["PATCH", "sessions/lead-1", "GET, DELETE"], ["HEAD", "sessions/lead-1", "GET, DELETE"],
      ["PUT", "sessions/clear-offline", "GET, DELETE, POST"], ["PATCH", "sessions/clear-offline", "GET, DELETE, POST"],
    ] as const) {
      const res = await call(method, path);
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.equal(res.headers.get("allow"), allow, `${method} ${path}`);
      assert.equal((await call(method, path, null)).status, 401, `${method} ${path}: auth first`);
    }
  });

  it("rv-67: removals have their own bucket (10 a minute per user): they never use up the 30 actions a minute, nor do actions block them", async () => {
    await put("lead-1");
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await remove(`gone-${i}`)).status);
    assert.deepEqual(statuses, Array(10).fill(404));
    const refused = await clear();
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get("retry-after"), "10");
    assert.equal((await remove("gone-x")).status, 429);
    const acts: number[] = [];
    for (let i = 0; i < 30; i++) acts.push((await act("lead-1", i + 1)).status);
    assert.deepEqual(acts, Array(30).fill(202), "every action of the minute still goes");
    assert.equal((await act("lead-1", 99)).status, 429, "actions keep their own 30");
    clock += 60_000;
    await put("lead-1");
    for (let i = 0; i < 30; i++) await act("lead-1", 100 + i);
    assert.equal((await clear()).status, 200, "a minute of actions leaves removals alone");
  });

  it("logs the path's template only, never the session id", async () => {
    await put("lead-secret-id");
    clock += ONLINE_MS + 1;
    await remove("lead-secret-id");
    await clear();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const joined = logs.join("\n");
    assert.match(joined, / DELETE \/api\/v1\/app\/sessions\/:sessionId 204 /);
    assert.match(joined, / POST \/api\/v1\/app\/sessions\/clear-offline 200 /);
    assert.ok(!joined.includes("lead-secret-id"));
  });
});
