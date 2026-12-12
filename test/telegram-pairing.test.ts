// TG-1: pairing (pi-extension/telegram/pairing.ts), the allowlist and `/fl telegram pair|revoke|status` (command.ts), against a local fake Bot API.
import "./helpers.ts";
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { clearPairing, isAllowed, newPairCode, PAIR_CODE_TTL_MS, readPairing, savePairing, waitForPair } from "../pi-extension/telegram/pairing.ts";
import { pairingDone, runTelegram, stopPairing, TELEGRAM_SUBCOMMANDS } from "../pi-extension/telegram/command.ts";
import { FAKE_TOKEN, fakeBotApi, groupMessage, privateMessage, type FakeBotApi } from "./telegram-fake.ts";

const mode = (path: string) => statSync(path).mode & 0o777;
/** Waits until `check` holds (or fails after 5 s). */
async function until(check: () => boolean) {
  for (const started = Date.now(); !check(); await new Promise((resolve) => setTimeout(resolve, 10))) {
    if (Date.now() - started > 5_000) assert.fail("timed out waiting");
  }
}
/** A BotClient stub: `getUpdates` runs `updates(params)`, everything else returns true; records every call. */
const stubClient = (updates: (params: any) => unknown[]) => {
  const calls: Array<{ method: string; params: any }> = [];
  return { calls, call: async (method: string, params: any = {}) => { calls.push({ method, params }); return (method === "getUpdates" ? updates(params) : true) as any; } };
};

describe("Telegram pairing (TG-1)", () => {
  let api: FakeBotApi;
  let dir: string;
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg-")), "telegram");
  });
  afterEach(async () => {
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  const client = () => createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN });

  it("pair codes: crypto random, 8 chars, 10 min", () => {
    const code = newPairCode(1_000);
    assert.match(code.code, /^[a-z2-9]{8}$/);
    assert.equal(code.expiresAt, 1_000 + PAIR_CODE_TTL_MS);
    assert.equal(PAIR_CODE_TTL_MS, 10 * 60_000);
    assert.notEqual(newPairCode().code, newPairCode().code);
  });

  it("the right code in a private chat pairs: wrong codes and group chats are ignored, everything read is confirmed", async () => {
    const code = newPairCode();
    api.push(privateMessage("/pair wrongcode", { id: 66, username: "eve" }));
    api.push(groupMessage(`/pair ${code.code}`, { id: 67, username: "mallory" }));
    api.push(privateMessage(`/pair ${code.code.toUpperCase()}`, { id: 68, username: "case" }));
    api.push(privateMessage("hello"));
    api.push(privateMessage(`/pair ${code.code}`));
    const result = await waitForPair(client(), code, { dir });
    assert.equal(result.status, "paired");
    const saved = readPairing(dir)!;
    assert.equal(saved.userId, 42);
    assert.equal(saved.chatId, 42);
    assert.equal(saved.username, "hat");
    assert.ok(Date.parse(saved.pairedAt) > 0);
    assert.deepEqual(result.status === "paired" && result.pairing, saved);
    assert.equal(mode(join(dir, "pairing.json")), 0o600);
    assert.equal(mode(dir), 0o700);
    // Every update it read is confirmed, the matching one included, so TG-2's poller never sees them.
    assert.equal(api.confirmedOffset(), 1005);
    const reply = api.requests.filter((req) => req.method === "sendMessage");
    assert.deepEqual(reply.map((req) => req.params), [{ chat_id: 42, text: "paired with pi-flock ✓" }]);
    assert.ok(api.requests.filter((req) => req.method === "getUpdates").every((req) => req.params.allowed_updates?.join() === "message"));
  });

  it("/pair@<bot> <code> is the same command", async () => {
    const code = newPairCode();
    api.push(privateMessage(`/pair@flock27_bot ${code.code}`));
    assert.equal((await waitForPair(client(), code, { dir })).status, "paired");
  });

  it("a code is single-use", async () => {
    const code = newPairCode();
    api.push(privateMessage(`/pair ${code.code}`));
    assert.equal((await waitForPair(client(), code, { dir })).status, "paired");
    clearPairing(dir);
    api.push(privateMessage(`/pair ${code.code}`, { id: 66, username: "eve" }));
    assert.equal((await waitForPair(client(), code, { dir })).status, "used");
    assert.equal(readPairing(dir), undefined);
  });

  it("an expired code pairs nobody, even with its message waiting", async () => {
    const code = { ...newPairCode(), expiresAt: Date.now() - 1 };
    api.push(privateMessage(`/pair ${code.code}`));
    assert.equal((await waitForPair(client(), code, { dir })).status, "expired");
    assert.equal(readPairing(dir), undefined);
    assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 0);
  });

  it("only wrong codes until it expires: nobody paired", async () => {
    const code = { ...newPairCode(), expiresAt: Date.now() + 300 };
    api.push(privateMessage("/pair nope1234"));
    api.push(groupMessage(`/pair ${code.code}`));
    assert.equal((await waitForPair(client(), code, { dir })).status, "expired");
    assert.equal(readPairing(dir), undefined);
    assert.equal(existsSync(join(dir, "pairing.json")), false);
  });

  it("stops when aborted", async () => {
    const abort = new AbortController();
    const waiting = waitForPair(client(), newPairCode(), { dir, signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    assert.equal((await waiting).status, "aborted");
  });

  it("rv-25: a cancel that lands with the matching batch writes no pairing", async () => {
    const code = newPairCode();
    const abort = new AbortController();
    const client = stubClient(() => { abort.abort(); return [{ update_id: 9, ...privateMessage(`/pair ${code.code}`) }]; });
    assert.equal((await waitForPair(client, code, { dir, signal: abort.signal })).status, "aborted");
    assert.equal(readPairing(dir), undefined);
    assert.deepEqual(client.calls.map((call) => call.method), ["getUpdates"], "no confirmation or reply after the cancel");
  });

  it("rv-25: a batch read as the code expires is still confirmed", async () => {
    const code = { ...newPairCode(), expiresAt: Date.now() + 60_000 };
    const client = stubClient((params) => {
      if (params.timeout === 0) return [];
      code.expiresAt = Date.now() - 1;
      return [{ update_id: 9, ...privateMessage("/pair wrong123") }];
    });
    assert.equal((await waitForPair(client, code, { dir })).status, "expired");
    assert.deepEqual(client.calls.map((call) => [call.method, call.params.offset, call.params.timeout]), [["getUpdates", undefined, 25], ["getUpdates", 10, 0]]);
  });

  it("rv-25: a cancel stops the offset confirmation too", async () => {
    api.slowConfirm(2_000);
    const code = newPairCode();
    const abort = new AbortController();
    api.push(privateMessage(`/pair ${code.code}`));
    const waiting = waitForPair(client(), code, { dir, signal: abort.signal });
    await until(() => api.requests.some((req) => req.method === "getUpdates" && req.params.timeout === 0));
    const started = Date.now();
    abort.abort();
    assert.equal((await waiting).status, "aborted");
    assert.ok(Date.now() - started < 1_000, "did not sit out the slow confirmation");
    assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 0);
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
  });
});

describe("/fl telegram pair | revoke | status (TG-1)", () => {
  let api: FakeBotApi;
  let dir: string;
  let notes: Array<{ text: string; level: string }>;
  const ui = { notify: (text: string, level = "info") => void notes.push({ text, level }) };
  const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
  const deps = () => ({ baseUrl: api.baseUrl, dir, token: keychain });
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg-")), "telegram");
    notes = [];
  });
  afterEach(async () => {
    stopPairing();
    await pairingDone();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  after(() => stopPairing());
  const said = () => notes.map((note) => note.text).join("\n");

  it("subcommands", () => {
    assert.deepEqual(TELEGRAM_SUBCOMMANDS.map((sub) => sub.name), ["status", "pair", "revoke"]);
  });

  it("status: base URL host, token source, bot username, paired yes/no; never the token", async () => {
    await runTelegram("status", ui, deps());
    assert.match(said(), new RegExp(`base URL +127\\.0\\.0\\.1:\\d+`));
    assert.match(said(), /token +keychain/);
    assert.match(said(), /bot +@flock27_bot/);
    assert.match(said(), /paired +no/);
    savePairing(dir, { userId: 42, chatId: 42, username: "hat", pairedAt: "2026-12-11T00:00:00.000Z" });
    notes = [];
    await runTelegram("", ui, deps());
    assert.match(said(), /paired +yes · user 42 \(@hat\)/, "no argument is status");
    assert.ok(!said().includes(FAKE_TOKEN));
    assert.deepEqual(api.requests.map((req) => req.method), ["getMe", "getMe"], "status only calls getMe");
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

  it("pair: shows the code with the bot's username, pairs on /pair <code>, says so in the TUI", async () => {
    await runTelegram("pair", ui, deps());
    const shown = said().match(/send \/pair ([a-z2-9]{8}) to @flock27_bot/);
    assert.ok(shown, said());
    api.push(privateMessage(`/pair ${shown![1]}`));
    await pairingDone();
    assert.equal(readPairing(dir)?.userId, 42);
    assert.match(notes.at(-1)!.text, /Paired with Telegram user 42 \(@hat\)/);
    assert.ok(!said().includes(FAKE_TOKEN));
  });

  it("pair without a token: says how to store it", async () => {
    await runTelegram("pair", ui, { ...deps(), token: async () => ({ source: "none" as const, help: "store it with security add-generic-password" }) });
    assert.match(said(), /No Telegram bot token.*security add-generic-password/s);
    assert.equal(api.requests.length, 0);
  });

  it("a second pair replaces the first code", async () => {
    await runTelegram("pair", ui, deps());
    const first = said().match(/\/pair ([a-z2-9]{8})/)![1];
    await runTelegram("pair", ui, deps());
    const second = notes.at(-1)!.text.match(/\/pair ([a-z2-9]{8})/)![1];
    assert.notEqual(first, second);
    api.push(privateMessage(`/pair ${first}`));
    api.push(privateMessage(`/pair ${second}`, { id: 7, username: "second" }));
    await pairingDone();
    assert.equal(readPairing(dir)?.userId, 7);
  });

  it("rv-25: a second pair waits for the first to stop: never two getUpdates at once, no stale notice", async () => {
    api.slowConfirm(400);
    await runTelegram("pair", ui, deps());
    const first = said().match(/\/pair ([a-z2-9]{8})/)![1];
    api.push(privateMessage(`/pair ${first}`));
    await until(() => api.requests.some((req) => req.method === "getUpdates" && req.params.timeout === 0));
    await runTelegram("pair", ui, deps());
    const second = notes.at(-1)!.text.match(/\/pair ([a-z2-9]{8})/)![1];
    assert.notEqual(first, second);
    api.slowConfirm(0);
    api.push(privateMessage(`/pair ${second}`, { id: 7, username: "second" }));
    await pairingDone();
    assert.equal(api.maxPolls(), 1);
    assert.equal(readPairing(dir)?.userId, 7);
    assert.deepEqual(notes.filter((note) => note.text.startsWith("Paired with")).map((note) => note.text.match(/user \d+/)![0]), ["user 7"]);
  });

  it("rv-25: revoke during the offset confirmation: no pairing, no success notice", async () => {
    api.slowConfirm(400);
    await runTelegram("pair", ui, deps());
    api.push(privateMessage(`/pair ${said().match(/\/pair ([a-z2-9]{8})/)![1]}`));
    await until(() => api.requests.some((req) => req.method === "getUpdates" && req.params.timeout === 0));
    await runTelegram("revoke", ui, deps());
    await pairingDone();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(readPairing(dir), undefined);
    assert.ok(!said().includes("Paired with"), said());
    assert.equal(api.requests.filter((req) => req.method === "sendMessage").length, 0);
  });

  it("rv-25: pair, then pair at once again: the first never polls after the second starts", async () => {
    const first = runTelegram("pair", ui, deps());
    const second = runTelegram("pair", ui, deps());
    await Promise.all([first, second]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(api.maxPolls(), 1);
    assert.equal(notes.filter((note) => /send \/pair/.test(note.text)).length, 1, "only the live attempt shows a code");
  });

  it("revoke: deletes the pairing and confirms; stops a running pair", async () => {
    await runTelegram("revoke", ui, deps());
    assert.match(said(), /not paired/i);
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-11T00:00:00.000Z" });
    await runTelegram("pair", ui, deps());
    notes = [];
    await runTelegram("revoke", ui, deps());
    assert.equal(readPairing(dir), undefined);
    assert.match(said(), /Telegram pairing revoked: user 42/);
    await pairingDone();
  });

  it("an unknown subcommand lists the ones there are", async () => {
    await runTelegram("frobnicate", ui, deps());
    assert.match(said(), /\/fl telegram status\|pair\|revoke/);
    assert.equal(api.requests.length, 0);
  });
});
