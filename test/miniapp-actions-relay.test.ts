// TG-7 M2: actions through the relay (miniapp/relay): the app POSTs, Pi long-polls and posts the result, the app hears
// it over SSE or polls it. Fresh initData only (≤ 1 h), idempotent ids, 409 offline, 30 per minute, 2 min expiry.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ACTION_EXPIRE_MS, createRelay, ONLINE_MS } from "../miniapp/relay/server.ts";
import { initData, publicKey, snapshot, BOT_ID, T0, USER } from "./miniapp-fixtures.ts";

const SECRET = "relay-secret-for-the-actions-test";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("relay actions (M2)", () => {
  let relay: ReturnType<typeof createRelay>;
  let base: string;
  let clock: number;
  let logs: string[];

  const fresh = (ageSec = 60) => initData({ authDate: Math.floor(clock / 1000) - ageSec });
  const put = (id = "lead-1") => fetch(`${base}/api/v1/pi/sessions/${id}`, { method: "PUT", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(snapshot(id)) });
  const act = (body: object, data = fresh(), id = "lead-1") =>
    fetch(`${base}/api/v1/app/sessions/${id}/actions`, { method: "POST", headers: { "x-telegram-init-data": data, "content-type": "application/json" }, body: JSON.stringify(body) });
  const poll = (wait: number, id = "lead-1", secret = SECRET, signal?: AbortSignal) =>
    fetch(`${base}/api/v1/pi/sessions/${id}/actions?wait=${wait}`, { headers: { authorization: `Bearer ${secret}` }, signal });
  const result = (actionId: string, body: object, id = "lead-1", secret = SECRET) =>
    fetch(`${base}/api/v1/pi/sessions/${id}/actions/${actionId}/result`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const status = (actionId: string, id = "lead-1") => fetch(`${base}/api/v1/app/sessions/${id}/actions/${actionId}`, { headers: { "x-telegram-init-data": fresh() } });

  beforeEach(async () => {
    clock = T0;
    logs = [];
    relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: USER, publicKey, now: () => clock, log: (line) => void logs.push(line), webDir: tmpdir(), sweepMs: 60_000 });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
    assert.equal((await put()).status, 204);
  });
  afterEach(() => relay.close());

  it("queues an action from fresh initData (≤ 1 h): 202 {id, status: queued}; older initData (still fine for reads) is 401", async () => {
    const ok = await act({ id: uuid(1), kind: "steer", text: "look at api" }, fresh(50 * 60));
    assert.equal(ok.status, 202);
    assert.deepEqual(await ok.json(), { id: uuid(1), status: "queued" });
    const old = await act({ id: uuid(2), kind: "steer", text: "x" }, fresh(2 * 3600));
    assert.equal(old.status, 401);
    assert.equal(await old.text(), "");
    assert.equal((await fetch(`${base}/api/v1/app/sessions`, { headers: { "x-telegram-init-data": fresh(2 * 3600) } })).status, 200, "reads keep 24 h");
    assert.equal((await act({ id: uuid(3), kind: "steer", text: "x" }, initData({ user: { id: 7 }, authDate: Math.floor(clock / 1000) }))).status, 401);
  });

  it("validates the body: kind, fields, text ≤ 4000; unknown session 404, offline 409", async () => {
    const bad = [
      { id: "short", kind: "steer", text: "x" }, { id: uuid(1), kind: "dance" }, { id: uuid(1), kind: "steer", text: "   " }, { id: uuid(1), kind: "steer", text: "x".repeat(4001) },
      { id: uuid(1), kind: "answer", ref: "api/q-1" }, { id: uuid(1), kind: "answer", ref: "api/q-1", choice: -1 }, { id: uuid(1), kind: "approve", ref: "launch-1", yes: "yes" },
      { id: uuid(1), kind: "gate", ref: "review-1", decision: "maybe" }, { id: uuid(1), kind: "order", child: "", text: "x" },
    ];
    for (const body of bad) assert.equal((await act(body)).status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal((await act({ id: uuid(1), kind: "steer", text: "x".repeat(4000) })).status, 202);
    assert.equal((await act({ id: uuid(2), kind: "stop" }, fresh(), "nope")).status, 404);
    clock += ONLINE_MS + 1;
    const offline = await act({ id: uuid(3), kind: "stop" });
    assert.equal(offline.status, 409);
    assert.match((await offline.json()).error, /offline/);
  });

  it("is idempotent by id: the same id again answers its status and queues nothing new", async () => {
    const body = { id: uuid(1), kind: "answer", ref: "web/q-2", choice: 1 };
    assert.equal((await act(body)).status, 202);
    const again = await act(body);
    assert.equal(again.status, 202);
    assert.deepEqual(await again.json(), { id: uuid(1), status: "queued" });
    const got = await (await poll(0)).json();
    assert.deepEqual(got.actions, [{ id: uuid(1), kind: "answer", ref: "web/q-2", choice: 1, userId: USER, queuedAt: T0, ageMs: 0 }]);
    assert.deepEqual(await (await act(body)).json(), { id: uuid(1), status: "picked" });
    assert.deepEqual((await (await poll(0)).json()).actions, []);
  });

  it("rate limits 30 actions a minute per user", async () => {
    const codes = [];
    for (let i = 0; i < 31; i++) codes.push((await act({ id: uuid(i + 1), kind: "steer", text: `n${i}` })).status);
    assert.deepEqual(codes, [...Array(30).fill(202), 429]);
    clock += 60_000;
    assert.equal((await act({ id: uuid(99), kind: "stop" })).status, 202);
  });

  it("long-poll: needs the bearer; answers at once when something is queued, holds until one comes, else [] after `wait`", async () => {
    assert.equal((await poll(0, "lead-1", "wrong")).status, 401);
    await act({ id: uuid(1), kind: "stop" });
    assert.deepEqual((await (await poll(5)).json()).actions.map((a: any) => a.id), [uuid(1)]);
    const started = Date.now();
    const held = poll(5);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await act({ id: uuid(2), kind: "order", child: "api", text: "run the tests" });
    const got = await (await held).json();
    assert.deepEqual(got.actions.map((a: any) => [a.id, a.kind, a.child, a.text]), [[uuid(2), "order", "api", "run the tests"]]);
    assert.ok(Date.now() - started < 3_000);
    const empty = Date.now();
    assert.deepEqual((await (await poll(1)).json()).actions, []);
    assert.ok(Date.now() - empty >= 900, "held for `wait`");
  });

  it("a result reaches the app over SSE (`event: action`) and by GET …/actions/:id; unknown ids 404", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/v1/app/events`, { headers: { "x-telegram-init-data": fresh() }, signal: controller.signal });
    const reader = res.body!.getReader();
    let text = "";
    const until = async (pattern: RegExp) => {
      while (!pattern.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await act({ id: uuid(1), kind: "answer", ref: "web/q-2", text: "v2" });
    await poll(0);
    assert.deepEqual(await (await status(uuid(1))).json(), { sessionId: "lead-1", id: uuid(1), status: "picked" });
    assert.equal((await result(uuid(1), { status: "done", message: "✓ answered" }, "lead-1", "wrong")).status, 401);
    assert.equal((await result(uuid(1), { status: "maybe" })).status, 400);
    assert.equal((await result(uuid(1), { status: "done", message: "✓ answered" })).status, 204);
    await until(/event: action\ndata: .*"status":"done"/);
    assert.match(text, /event: action\ndata: \{"sessionId":"lead-1","id":"00000000-0000-4000-8000-000000000001","status":"done","message":"✓ answered"\}\n\n/);
    assert.deepEqual(await (await status(uuid(1))).json(), { sessionId: "lead-1", id: uuid(1), status: "done", message: "✓ answered" });
    assert.equal((await status(uuid(9))).status, 404);
    assert.equal((await result(uuid(9), { status: "done" })).status, 404);
    controller.abort();
  });

  it("an action not taken within 2 min expires (SSE too); a DELETEd session's pending actions expire", async () => {
    await act({ id: uuid(1), kind: "stop" });
    clock += ACTION_EXPIRE_MS + 1;
    // Still online for the test: the session pushed recently.
    await put();
    relay.sweep();
    assert.deepEqual(await (await status(uuid(1))).json(), { sessionId: "lead-1", id: uuid(1), status: "expired", message: "Pi didn't take it within 2 min" });
    assert.deepEqual((await (await poll(0)).json()).actions, []);
    await act({ id: uuid(2), kind: "stop" });
    await fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "DELETE", headers: { authorization: `Bearer ${SECRET}` } });
    assert.equal((await status(uuid(2))).status, 404, "gone with its session");
  });

  it("rv-43 4: an action past its 2 min, not swept yet, is never handed out: it reads expired", async () => {
    await act({ id: uuid(1), kind: "stop" });
    clock += ACTION_EXPIRE_MS + 1;
    await put();
    // No sweep ran: the poll itself must refuse it.
    assert.deepEqual((await (await poll(0)).json()).actions, []);
    assert.deepEqual(await (await status(uuid(1))).json(), { sessionId: "lead-1", id: uuid(1), status: "expired", message: "Pi didn't take it within 2 min" });
    // One taken in time carries how old it is, so Pi can keep the deadline on its own clock.
    await act({ id: uuid(2), kind: "stop" });
    clock += 30_000;
    await put();
    const [taken] = (await (await poll(0)).json()).actions;
    assert.equal(taken.ageMs, 30_000);
  });

  it("rv-43 5: refs Pi emits for children with spaces in their names are accepted and handed out unchanged", async () => {
    assert.equal((await act({ id: uuid(1), kind: "answer", ref: "data team/q-1", choice: 0 })).status, 202);
    assert.equal((await act({ id: uuid(2), kind: "order", child: "data team", text: "go" })).status, 202);
    const actions = (await (await poll(0)).json()).actions;
    assert.deepEqual(actions.map((a: any) => a.ref ?? a.child), ["data team/q-1", "data team"]);
    for (const ref of ["", " ", "a\nb", "x".repeat(161)]) assert.equal((await act({ id: uuid(9), kind: "answer", ref, choice: 0 })).status, 400, JSON.stringify(ref));
  });

  it("logs path templates only, never ids, bodies or texts", async () => {
    await act({ id: uuid(1), kind: "steer", text: "secret plan" });
    await poll(0);
    await result(uuid(1), { status: "done" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const joined = logs.join("\n");
    assert.match(joined, / POST \/api\/v1\/app\/sessions\/:sessionId\/actions 202 /);
    assert.match(joined, / GET \/api\/v1\/pi\/sessions\/:sessionId\/actions 200 /);
    assert.match(joined, / POST \/api\/v1\/pi\/sessions\/:sessionId\/actions\/:actionId\/result 204 /);
    for (const leak of [uuid(1), "secret plan", "lead-1"]) assert.ok(!joined.includes(leak), leak);
  });
});
