// TG-7 M3: artifacts on the relay: Pi PUTs one (bearer, ≤ 1 MB, JSON), the app GETs it (initData); in memory, 10 min,
// at most 20 MB in all (oldest out first). Also the `fetch` action's validation and its `building` progress.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay } from "../miniapp/relay/server.ts";
import { ARTIFACT_TTL_MS } from "../miniapp/shared/snapshot.ts";
import { BOT_ID, initData, publicKey, snapshot, T0, USER } from "./miniapp-fixtures.ts";
import { until } from "./helpers.ts";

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
    // Over 1 MB: 413 (rv-44: on the declared length, before the body is read).
    assert.match((await raw(`PUT /api/v1/pi/sessions/lead-1/artifacts/${id(1)} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nContent-Length: 1000001\r\n\r\n`)).head, /^HTTP\/1\.1 413/);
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

  it("rv-44 4: a PUT that comes after its session was deleted (a quit) is refused, so nothing comes back", async () => {
    await fetch(`${base}/api/v1/pi/sessions/lead-1`, { method: "DELETE", headers: { authorization: `Bearer ${SECRET}` } });
    assert.equal((await put(id(1), json(10))).status, 404);
    assert.equal((await get(id(1))).status, 404);
  });

  /** A raw HTTP exchange: what the relay answers, and how long it took, on a socket we control. */
  const raw = (request: string, resetOk = false, hold = 5_000) => new Promise<{ head: string; ms: number; closed: boolean }>((resolve, reject) => {
    const { port } = relay.server.address() as AddressInfo;
    const started = Date.now();
    const socket = connect(port, "127.0.0.1", () => socket.write(request));
    let data = "";
    let closed = false;
    const answer = { head: "", ms: 0, closed };
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n\r\n") && !answer.head) resolve(Object.assign(answer, { head: data.split("\r\n")[0], ms: Date.now() - started }));
    });
    // Seen by the caller after the answer, too (the answer object is the one it holds).
    socket.on("close", () => (closed = answer.closed = true));
    // The relay resets a connection it stopped reading: a client still writing may get the reset before (or instead
    // of) the answer, as with any server that closes on an unread body. `reset` says so.
    socket.on("error", (error) => {
      closed = answer.closed = true;
      if (!answer.head && (error as NodeJS.ErrnoException).code && ["ECONNRESET", "EPIPE"].includes((error as NodeJS.ErrnoException).code!) && resetOk) resolve(Object.assign(answer, { head: "reset", ms: Date.now() - started }));
      else if (!answer.head) reject(error);
    });
    setTimeout(() => (socket.destroy(), reject(new Error(`no answer: ${data.slice(0, 80)}`))), hold);
  });

  it("rv-44 7: a declared 5 MB body is refused at once, unread; a chunked one stops at the limit and the connection closes", async () => {
    const declared = await raw(`PUT /api/v1/pi/sessions/lead-1/artifacts/${id(1)} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nContent-Length: 5000000\r\n\r\n{"a":`);
    assert.match(declared.head, /^HTTP\/1\.1 413/);
    assert.ok(declared.ms < 2_000, `answered in ${declared.ms} ms without the body`);
    const chunk = "x".repeat(64 * 1024);
    const chunked = await raw(`PUT /api/v1/pi/sessions/lead-1/artifacts/${id(2)} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n` + `${(chunk.length).toString(16)}\r\n${chunk}\r\n`.repeat(20), true);
    assert.match(chunked.head, /^(HTTP\/1\.1 413|reset)/, "a 413, or the reset that cuts the upload off");
    await until(() => chunked.closed, "the relay closed it instead of reading on", 3_000);
    // Unauthenticated: 401 before anything is read.
    assert.match((await raw(`PUT /api/v1/pi/sessions/lead-1/artifacts/${id(3)} HTTP/1.1\r\nHost: x\r\nContent-Length: 5000000\r\n\r\n`)).head, /^HTTP\/1\.1 401/);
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
