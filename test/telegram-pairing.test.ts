// TG-1/TG-2: pairing (pi-extension/telegram/pairing.ts), the allowlist and `/fl telegram pair|revoke|status` (command.ts),
// pairing through the shared poller (TG-2), against a local fake Bot API.
import "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { clearPairing, clearPendingPair, consumePendingPair, hashCode, isAllowed, pairOnCode, newPairCode, PAIR_CODE_TTL_MS, readPairing, readPendingPair, savePairing, TELEGRAM_DIR, writePendingPair } from "../pi-extension/telegram/pairing.ts";
import { pairingDone, runTelegram, startTelegram, stopPairing, TELEGRAM_SUBCOMMANDS } from "../pi-extension/telegram/command.ts";
import { currentPoller, PACKAGE_VERSION, Poller, POLLER_PROTO, readLock, stopPoller } from "../pi-extension/telegram/poller.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, groupMessage, privateMessage, until, type FakeBotApi } from "./telegram-fake.ts";

const mode = (path: string) => statSync(path).mode & 0o777;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Telegram pairing (TG-1)", () => {
  let dir: string;
  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg-")), "telegram");
  });
  afterEach(() => {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("TG-2: the telegram dir is ~/.pi/flock/telegram, beside Pi's agent dir; in tests the hermetic one", () => {
    assert.equal(TELEGRAM_DIR, join(dirname(process.env.PI_CODING_AGENT_DIR!), "flock", "telegram"));
    assert.ok(!TELEGRAM_DIR.startsWith(join(homedir(), ".pi")), TELEGRAM_DIR);
  });

  it("pair codes: crypto random, 8 chars, 10 min", () => {
    const code = newPairCode(1_000);
    assert.match(code.code, /^[a-z2-9]{8}$/);
    assert.equal(code.expiresAt, 1_000 + PAIR_CODE_TTL_MS);
    assert.equal(PAIR_CODE_TTL_MS, 10 * 60_000);
    assert.notEqual(newPairCode().code, newPairCode().code);
  });

  it("TG-2: pair-pending.json holds the code's sha256 and expiry, never the code; 0600; cleared only for its own hash", () => {
    const code = newPairCode();
    writePendingPair(dir, code);
    const raw = readFileSync(join(dir, "pair-pending.json"), "utf8");
    assert.ok(!raw.includes(code.code));
    assert.deepEqual(readPendingPair(dir), { codeHash: createHash("sha256").update(code.code).digest("hex"), expiresAt: code.expiresAt });
    assert.equal(mode(join(dir, "pair-pending.json")), 0o600);
    assert.equal(mode(dir), 0o700);
    assert.equal(clearPendingPair(dir, "not-its-hash"), false);
    assert.ok(readPendingPair(dir));
    assert.equal(clearPendingPair(dir, readPendingPair(dir)!.codeHash), true);
    assert.equal(readPendingPair(dir), undefined);
  });

  it("rv-26: consumePendingPair succeeds only once, and only for its own pending pair", () => {
    const pending = writePendingPair(dir, newPairCode());
    assert.equal(consumePendingPair(dir, "another-hash"), false);
    assert.deepEqual(readPendingPair(dir), pending, "a different pending pair stays");
    assert.equal(consumePendingPair(dir, pending.codeHash), true);
    assert.equal(readPendingPair(dir), undefined);
    assert.equal(consumePendingPair(dir, pending.codeHash), false);
  });

  it("rv-26: pairOnCode pairs only when it consumed the pending pair; a revoke or a newer pair in between rolls back", () => {
    const user = { id: 42, username: "hat" };
    const chat = { id: 42 };
    // A revoke (pending gone) between the save and the consume: no pairing.
    let pending = writePendingPair(dir, newPairCode());
    assert.equal(pairOnCode(dir, pending, user, chat, () => clearPendingPair(dir)), undefined);
    assert.equal(readPairing(dir), undefined);
    // A newer pair in between: the earlier pairing comes back, the newer pending pair stays.
    savePairing(dir, { userId: 1, chatId: 1, pairedAt: "2026-12-11T00:00:00.000Z" });
    pending = writePendingPair(dir, newPairCode());
    const newer = newPairCode();
    assert.equal(pairOnCode(dir, pending, user, chat, () => writePendingPair(dir, newer)), undefined);
    assert.equal(readPairing(dir)!.userId, 1);
    assert.equal(readPendingPair(dir)!.codeHash, hashCode(newer.code));
    // Nothing in between: paired, pending consumed.
    assert.equal(pairOnCode(dir, readPendingPair(dir)!, user, chat)?.userId, 42);
    assert.equal(readPairing(dir)!.username, "hat");
    assert.equal(readPendingPair(dir), undefined);
  });

  it("save, read and clear: a second save keeps 0600, clear says whether there was one", () => {
    assert.equal(clearPairing(dir), false);
    savePairing(dir, { userId: 1, chatId: 1, pairedAt: new Date().toISOString() });
    savePairing(dir, { userId: 2, chatId: 2, pairedAt: new Date().toISOString() });
    assert.equal(readPairing(dir)!.userId, 2);
    assert.equal(mode(join(dir, "pairing.json")), 0o600);
    assert.equal(clearPairing(dir), true);
    assert.equal(readPairing(dir), undefined);
  });
});

describe("isAllowed (TG-1, for TG-2's poller)", () => {
  const pairing = { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" };
  it("only the paired user in the paired private chat", () => {
    assert.equal(isAllowed({ update_id: 1, ...privateMessage("hi") }, pairing), true);
    assert.equal(isAllowed({ update_id: 1, ...privateMessage("hi", { id: 43, username: "x" }) }, pairing), false, "other user");
    assert.equal(isAllowed({ update_id: 1, ...privateMessage("hi", { id: 42, username: "hat" }, 99) }, pairing), false, "other chat");
    assert.equal(isAllowed({ update_id: 1, ...groupMessage("hi") }, { ...pairing, chatId: -100123 }), false, "group chat");
    assert.equal(isAllowed({ update_id: 1, ...privateMessage("hi") }, undefined), false, "not paired");
    assert.equal(isAllowed({ update_id: 1 }, pairing), false, "no message");
    const callback = (fromId: number, chatType = "private") => ({ update_id: 1, callback_query: { id: "c", from: { id: fromId }, message: { chat: { id: 42, type: chatType } } } });
    assert.equal(isAllowed(callback(42), pairing), true, "button press");
    assert.equal(isAllowed(callback(43), pairing), false);
    assert.equal(isAllowed(callback(42, "group"), pairing), false);
    assert.equal(isAllowed({ update_id: 1, edited_message: privateMessage("hi").message }, pairing), true);
    const reaction = (userId: number) => ({ update_id: 1, message_reaction: { chat: { id: 42, type: "private" }, user: { id: userId }, message_id: 3 } });
    assert.equal(isAllowed(reaction(42), pairing), true, "TG-2: a reaction");
    assert.equal(isAllowed(reaction(43), pairing), false);
  });
});

describe("/fl telegram pair | revoke | status (TG-1, TG-2: pairing on the shared poller)", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: Array<{ text: string; level: string }>;
  let others: Poller[];
  const ui = { notify: (text: string, level = "info") => void notes.push({ text, level }) };
  const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
  const deps = (extra: object = {}) => ({ baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-1", timing: FAST, watchMs: 20, ...extra });
  const sent = () => api.requests.filter((req) => req.method === "sendMessage");
  const codeIn = (text: string) => text.match(/send \/pair ([a-z2-9]{8}) to @flock27_bot/)?.[1];
  const lastCode = () => codeIn(notes.filter((note) => codeIn(note.text)).at(-1)?.text ?? "")!;
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg-")), "telegram");
    notes = [];
    others = [];
  });
  afterEach(async () => {
    stopPairing();
    await pairingDone();
    await stopPoller();
    await Promise.all(others.map((other) => other.stop()));
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  const said = () => notes.map((note) => note.text).join("\n");

  it("subcommands", () => {
    assert.deepEqual(TELEGRAM_SUBCOMMANDS.map((sub) => sub.name), ["status", "pair", "revoke", "on", "off", "setup", "notify", "relay-secret"]);
  });

  it("status: base URL host, token source, bot username, paired yes/no, poller none; never the token", async () => {
    await runTelegram("status", ui, deps());
    assert.match(said(), new RegExp(`base URL +127\\.0\\.0\\.1:\\d+`));
    assert.match(said(), /token +keychain/);
    assert.match(said(), /bot +@flock27_bot/);
    assert.match(said(), /paired +no/);
    assert.match(said(), /poller +none/);
    savePairing(dir, { userId: 42, chatId: 42, username: "hat", pairedAt: "2026-12-11T00:00:00.000Z" });
    notes = [];
    await runTelegram("", ui, deps());
    assert.match(said(), /paired +yes · user 42 \(@hat\)/, "no argument is status");
    assert.ok(!said().includes(FAKE_TOKEN));
    assert.deepEqual(api.requests.map((req) => req.method), ["getMe", "getMe"], "status only calls getMe, and starts no poller");
  });

  it("TG-2 status: the poller is this session, or another session (pid), with the last poll", async () => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
    const other = new Poller({ client: createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }), sessionId: "other-session", dir, timing: FAST }).start();
    others.push(other);
    await until(() => other.isOwner && api.requests.some((req) => req.method === "getUpdates"));
    await sleep(200);
    await runTelegram("status", ui, deps());
    assert.match(said(), new RegExp(`poller +session other-session \\(pid ${process.pid}\\) · proto ${POLLER_PROTO} · v${PACKAGE_VERSION.replace(/\./g, "\\.")} · last poll \\d+ s ago`));
    assert.doesNotMatch(said(), /differs/);
    await other.stop();
    // TG-2c: an older code version polling is called out.
    const older = new Poller({ client: createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }), sessionId: "kiwi", dir, timing: FAST, proto: POLLER_PROTO - 1 }).start();
    others.push(older);
    await until(() => older.isOwner && readLock(dir)?.sessionId === "kiwi");
    notes = [];
    await runTelegram("status", ui, deps());
    assert.match(said(), new RegExp(`proto ${POLLER_PROTO - 1} · v[^\\n]*\\n +⚠ differs from this session's \\(proto ${POLLER_PROTO} · v${PACKAGE_VERSION.replace(/\./g, "\\.")}\\): it is older; /reload it`));
    await older.stop();
    await startTelegram(deps(), ui);
    await until(() => currentPoller()?.isOwner === true);
    await sleep(200);
    notes = [];
    await runTelegram("status", ui, deps());
    assert.match(said(), /poller +this session · proto \d+ · v[\d.]+ · last poll \d+ s ago/);
  });

  it("TG-2 startTelegram: a poller only when paired (or a pair is pending), never in a child pane", async () => {
    await startTelegram(deps(), ui);
    assert.equal(currentPoller(), undefined);
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
    process.env.PI_SUBAGENT_SESSION = "/tmp/child.jsonl";
    try {
      await startTelegram(deps(), ui);
      assert.equal(currentPoller(), undefined);
    } finally {
      delete process.env.PI_SUBAGENT_SESSION;
    }
    await startTelegram(deps(), ui);
    assert.ok(currentPoller()?.running);
    await startTelegram({ ...deps(), token: async () => ({ source: "none" as const, help: "x" }) }, ui);
  });

  it("status without a token: says how to store it, calls nothing", async () => {
    await runTelegram("status", ui, { ...deps(), token: async () => ({ source: "none" as const, help: "store it with security add-generic-password" }) });
    assert.match(said(), /token +none/);
    assert.match(said(), /security add-generic-password/);
    assert.equal(api.requests.length, 0);
  });

  it("status with a failing getMe shows the error, redacted", async () => {
    api.on("getMe", () => ({ ok: false, error_code: 401, description: `Unauthorized ${FAKE_TOKEN}` }));
    await runTelegram("status", ui, deps());
    assert.match(said(), /bot +✗ Telegram getMe: 401 Unauthorized/);
    assert.ok(!said().includes(FAKE_TOKEN));
  });

  it("pair: the code with the bot's username; the poller pairs on /pair <code> in a private chat and replies; the TUI says so", async () => {
    await runTelegram("pair", ui, deps());
    const code = lastCode();
    assert.ok(code, said());
    assert.ok(readPendingPair(dir));
    api.push(privateMessage("/pair wrongcod", { id: 66, username: "eve" }));
    api.push(groupMessage(`/pair ${code}`, { id: 67, username: "mallory" }));
    api.push(privateMessage(`/pair ${code.toUpperCase()}`, { id: 68, username: "case" }));
    api.push(privateMessage(`/pair@flock27_bot ${code}`));
    await pairingDone();
    const pairing = readPairing(dir)!;
    assert.deepEqual([pairing.userId, pairing.chatId, pairing.username], [42, 42, "hat"]);
    assert.equal(mode(join(dir, "pairing.json")), 0o600);
    assert.equal(readPendingPair(dir), undefined);
    assert.match(notes.at(-1)!.text, /Paired with Telegram user 42 \(@hat\)/);
    await until(() => sent().length > 0);
    assert.deepEqual(sent().map((req) => req.params), [{ chat_id: 42, text: "paired with pi-flock ✓" }]);
    assert.ok(!said().includes(FAKE_TOKEN));
    // The /pair messages are consumed, never routed.
    assert.equal(existsSync(join(dir, "inbox", "_unrouted.jsonl")), false);
  });

  it("a code is single-use", async () => {
    await runTelegram("pair", ui, deps());
    const code = lastCode();
    api.push(privateMessage(`/pair ${code}`));
    await pairingDone();
    api.push(privateMessage(`/pair ${code}`, { id: 66, username: "eve" }));
    await until(() => api.requests.filter((req) => req.method === "getUpdates" && req.params.offset === 1002).length > 0, 3_000, "the poller read past it");
    assert.equal(readPairing(dir)!.userId, 42);
    // TG-9: replies go behind the poll, in order; any reply to the second /pair would follow the first within ms.
    await until(() => sent().length >= 1, 3_000, "the paired reply");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(sent().length, 1);
  });

  it("pair does not poll itself while another session's poller runs: that poller pairs", async () => {
    const other = new Poller({ client: createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }), sessionId: "other", dir, timing: FAST });
    others.push(other);
    // A pending pair from an earlier attempt keeps the other poller wanted until ours is written.
    writePendingPair(dir, newPairCode());
    other.start();
    await until(() => other.isOwner);
    await runTelegram("pair", ui, deps());
    api.push(privateMessage(`/pair ${lastCode()}`));
    await pairingDone();
    assert.equal(readPairing(dir)!.userId, 42);
    assert.equal(other.isOwner, true);
    assert.equal(currentPoller()?.isOwner, false);
    assert.equal(api.maxPolls(), 1);
  });

  it("an expired code: the TUI says so, the pending pair is gone, the code no longer pairs", async () => {
    await runTelegram("pair", ui, deps({ codeTtlMs: 300 }));
    const code = lastCode();
    await pairingDone();
    assert.match(notes.at(-1)!.text, /expired/);
    assert.equal(readPendingPair(dir), undefined);
    api.push(privateMessage(`/pair ${code}`));
    await sleep(300);
    assert.equal(readPairing(dir), undefined);
    assert.equal(sent().length, 0);
  });

  it("pair without a token: says how to store it", async () => {
    await runTelegram("pair", ui, { ...deps(), token: async () => ({ source: "none" as const, help: "store it with security add-generic-password" }) });
    assert.match(said(), /No Telegram bot token.*security add-generic-password/s);
    assert.equal(api.requests.length, 0);
  });

  it("a second pair replaces the first code: the first no longer pairs, one success notice", async () => {
    await runTelegram("pair", ui, deps());
    const first = lastCode();
    await runTelegram("pair", ui, deps());
    const second = lastCode();
    assert.notEqual(first, second);
    api.push(privateMessage(`/pair ${first}`));
    api.push(privateMessage(`/pair ${second}`, { id: 7, username: "second" }));
    await pairingDone();
    assert.equal(readPairing(dir)?.userId, 7);
    assert.deepEqual(notes.filter((note) => note.text.startsWith("Paired with")).map((note) => note.text.match(/user \d+/)![0]), ["user 7"]);
    assert.equal(api.maxPolls(), 1);
  });

  it("pair, then pair at once again: one code shown, one poller", async () => {
    await Promise.all([runTelegram("pair", ui, deps()), runTelegram("pair", ui, deps())]);
    await sleep(300);
    assert.equal(api.maxPolls(), 1);
    assert.equal(notes.filter((note) => codeIn(note.text)).length, 1, "only the live attempt shows a code");
  });

  it("revoke while a pair is pending: the code no longer pairs, no notice", async () => {
    await runTelegram("pair", ui, deps());
    const code = lastCode();
    await runTelegram("revoke", ui, deps());
    await pairingDone();
    assert.equal(readPendingPair(dir), undefined);
    api.push(privateMessage(`/pair ${code}`));
    await sleep(300);
    assert.equal(readPairing(dir), undefined);
    assert.ok(!said().includes("Paired with"), said());
    assert.equal(sent().length, 0);
  });

  it("revoke while the poller replies to the match: no pairing left, no success notice", async () => {
    api.on("sendMessage", async (params) => { await sleep(300); return { ok: true, result: { message_id: 5, chat: { id: params.chat_id } } }; });
    await runTelegram("pair", ui, deps());
    api.push(privateMessage(`/pair ${lastCode()}`));
    await until(() => sent().length > 0);
    await runTelegram("revoke", ui, deps());
    await pairingDone();
    await sleep(400);
    assert.equal(readPairing(dir), undefined);
    // It may have said "Paired" before the revoke (the pairing was written); never after it.
    const revoked = notes.findIndex((note) => note.text.startsWith("Telegram pairing revoked"));
    assert.ok(revoked >= 0, said());
    assert.ok(!notes.slice(revoked).some((note) => note.text.startsWith("Paired with")), said());
  });

  it("revoke: deletes the pairing and confirms; stops the poller", async () => {
    await runTelegram("revoke", ui, deps());
    assert.match(said(), /not paired/i);
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
    await startTelegram(deps(), ui);
    await until(() => currentPoller()?.isOwner === true);
    notes = [];
    await runTelegram("revoke", ui, deps());
    assert.equal(readPairing(dir), undefined);
    assert.match(said(), /Telegram pairing revoked: user 42/);
    assert.equal(currentPoller(), undefined);
    assert.equal(readLock(dir)!.released, true);
  });

  it("an unknown subcommand lists the ones there are", async () => {
    await runTelegram("frobnicate", ui, deps());
    assert.match(said(), /\/fl telegram status\|pair\|revoke\|on\|off/);
    assert.equal(api.requests.length, 0);
  });
});
