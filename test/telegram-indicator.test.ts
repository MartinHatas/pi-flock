// TG-3b: the `telegram` switch next to autospawn/autoclose (panel header, one-line panel, dashboard, Home, Settings), its
// states from this session's topic and the last Telegram call, the Settings toggle, and two small UX fixes.
import "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createBotClient } from "../pi-extension/telegram/client.ts";
import { pairingDone, runTelegram, stopPairing, stopTelegram, telegramIndicator } from "../pi-extension/telegram/command.ts";
import { telegramFailed, telegramOk } from "../pi-extension/telegram/health.ts";
import { savePairing } from "../pi-extension/telegram/pairing.ts";
import { Poller, stopPoller } from "../pi-extension/telegram/poller.ts";
import { forgetToken, getToken } from "../pi-extension/telegram/token.ts";
import type { TopicHost, TopicState } from "../pi-extension/telegram/topic.ts";
import { runFlock } from "../pi-extension/subagents/flock-command.ts";
import { FlockSettings, settingRows } from "../pi-extension/subagents/flock-settings.ts";
import { PALETTE } from "../pi-extension/subagents/palette.ts";
import { panelHeader, renderFlockPanelLines } from "../pi-extension/subagents/panel.ts";
import { switchesLine } from "../pi-extension/subagents/flock-dashboard.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, until, type FakeBotApi } from "./telegram-fake.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const [ESC, DOWN] = ["\x1b", "\x1b[B"];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const base = { flockOn: true, autoSpawn: false, autoClose: true, reviewMode: "ask", reviewRounds: 1 };

/** The dot right before ` telegram`, with its colour. */
const telegramDot = (line: string) => line.match(/(\x1b\[[0-9;]*m)?([●○])(\x1b\[0m)? telegram/);

describe("TG-3b: the telegram switch", () => {
  it("panel header and one-line panel: after autoclose; green on, grey off, the failing colour on error; absent when undefined", () => {
    const one = (telegram?: string) => renderFlockPanelLines([], 140, new Map(), { ...base, telegram } as any)[0];
    assert.equal(strip(one()), "🦆 ● flock · no children · ○ autospawn | ● autoclose | review ask ×1 · /fl", "users without Telegram see no change");
    assert.equal(strip(one("on")), "🦆 ● flock · no children · ○ autospawn | ● autoclose | ● telegram | review ask ×1 · /fl");
    assert.equal(strip(one("off")), "🦆 ● flock · no children · ○ autospawn | ● autoclose | ○ telegram | review ask ×1 · /fl");
    assert.equal(strip(one("error")), "🦆 ● flock · no children · ○ autospawn | ● autoclose | ● telegram | review ask ×1 · /fl");
    assert.equal(telegramDot(one("on"))![1], PALETTE.done.ansi);
    assert.equal(telegramDot(one("off"))![1], PALETTE.ready.ansi);
    assert.equal(telegramDot(one("error"))![1], PALETTE.failed.ansi);
    const header = (telegram?: string) => strip(panelHeader(["active"], 160, 1_000_000, { ...base, telegram } as any));
    assert.match(header("on"), /○ autospawn \| ● autoclose \| ● telegram \| review ask ×1 ╮$/);
    assert.match(header(), /○ autospawn \| ● autoclose \| review ask ×1 ╮$/);
  });

  it("dashboard switches line (top edge and Home) carries it the same way", () => {
    const line = (telegram?: string) => switchesLine({ ...base, telegram } as any);
    assert.match(strip(line("on")), /^○ autospawn \| ● autoclose \| ● telegram \| review ask ×1 · , settings$/);
    assert.match(strip(line("off")), /○ telegram/);
    assert.equal(telegramDot(line("error"))![1], PALETTE.failed.ansi);
    assert.doesNotMatch(strip(line()), /telegram/);
  });

  it("Settings: a telegram row after autoclose only when shown; on, off and on with the last call failed", () => {
    assert.deepEqual(settingRows({ ...base }), ["delegate", "autospawn", "autoclose", "review", "rounds", "recap", "transcript", "emoji"]);
    assert.deepEqual(settingRows({ ...base, telegram: "off" }), ["delegate", "autospawn", "autoclose", "telegram", "review", "rounds", "recap", "transcript", "emoji"]);
    const row = (telegram: string) => strip(new FlockSettings({ requestRender() {} }, () => ({ ...base, telegram }) as any, () => true, () => {}).lines(120)[3]);
    assert.equal(row("on"), "   telegram     ● on");
    assert.equal(row("off"), "   telegram     ○ off");
    assert.equal(row("error"), "   telegram     ● on · last call failed");
  });

  it("Settings toggle runs /fl telegram on|off", async () => {
    for (const [telegram, sent] of [["off", "on"], ["on", "off"], ["error", "off"]]) {
      const calls: string[] = [];
      const s: any = { children: [], ...base, telegram, recap: { on: true, delaySeconds: 120 } };
      const ctx: any = { ui: {
        notify: (text: string) => calls.push(`notify:${text}`),
        custom: (factory: Function) => new Promise((done) => {
          let closed = false;
          const view = factory({ terminal: { rows: 40 }, requestRender() {} }, {}, {}, (pick: unknown) => { closed = true; done(pick); });
          for (const key of [DOWN, DOWN, DOWN, " "]) if (!closed) view.handleInput(key);
          for (let i = 0; i < 3 && !closed; i++) view.handleInput(ESC);
        }),
      } };
      const host: any = {
        state: () => s,
        reviewDialogs: async () => {},
        dashboard: () => ({ name: "🦆 ● flock", title: "no children", ...s, children: [] }),
        telegram: async (_: any, args: string) => { calls.push(`telegram ${args}`); },
      };
      await runFlock("settings", ctx, host);
      assert.deepEqual(calls, [`telegram ${sent}`], telegram);
    }
  });

  it("width sweep 30–200: the header and the one-line panel stay exactly as wide / within the width with the switch in every state", () => {
    for (const telegram of ["on", "off", "error"]) {
      for (let width = 30; width <= 200; width++) {
        const header = panelHeader(["active", "asking"], width, 1_000_000, { ...base, telegram } as any);
        assert.equal(visibleWidth(header), width, `${telegram} ${width}`);
        for (const line of renderFlockPanelLines([], width, new Map(), { ...base, telegram } as any, 40, ["main"])) assert.ok(visibleWidth(line) <= width, `${telegram} ${width}`);
        assert.ok(visibleWidth(switchesLine({ ...base, telegram } as any)) < 80);
      }
    }
  });
});

describe("TG-3b: the indicator's state", () => {
  let api: FakeBotApi;
  let dir: string;
  const notes: string[] = [];
  const ui = { notify: (text: string) => void notes.push(text) };
  const keychain = async () => ({ source: "keychain" as const, token: FAKE_TOKEN });
  function host(): TopicHost {
    const saves: TopicState[] = [];
    return { sessionId: "lead-1", cwd: "/r/api", ticket: () => undefined, card: () => [`card ${Date.now()}`], summary: () => "bye", saved: () => saves.at(-1), save: (state) => void saves.push(state) };
  }
  beforeEach(async () => {
    api = await fakeBotApi();
    dir = join(mkdtempSync(join(tmpdir(), "flock-tg3b-")), "telegram");
    forgetToken();
    delete process.env.PI_FLOCK_TELEGRAM_TOKEN;
    telegramOk("topic");
    telegramOk("poller");
  });
  afterEach(async () => {
    stopPairing();
    await pairingDone();
    await stopTelegram("reload");
    await stopPoller();
    await api.close();
    forgetToken();
    delete process.env.PI_FLOCK_TELEGRAM_TOKEN;
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("hidden without a pairing and a token; off when paired or a token is known; never in a child pane", async () => {
    assert.equal(telegramIndicator(dir), undefined);
    process.env.PI_FLOCK_TELEGRAM_TOKEN = FAKE_TOKEN;
    assert.equal(telegramIndicator(dir), "off");
    delete process.env.PI_FLOCK_TELEGRAM_TOKEN;
    await getToken({ exec: async () => FAKE_TOKEN, env: {} });
    assert.equal(telegramIndicator(dir), "off", "a token found earlier (Keychain), in memory");
    forgetToken();
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-12T00:00:00.000Z" });
    assert.equal(telegramIndicator(dir), "off");
    process.env.PI_SUBAGENT_SESSION = "/tmp/child.jsonl";
    try {
      assert.equal(telegramIndicator(dir), undefined);
    } finally {
      delete process.env.PI_SUBAGENT_SESSION;
    }
  });

  it("on while publishing; error after a failed card edit, on again after the next success; off after off", async () => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-12T00:00:00.000Z" });
    const deps = { baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-1", timing: FAST, topic: host(), cardEveryMs: 100 };
    await runTelegram("on", ui, deps);
    assert.equal(telegramIndicator(dir), "on");
    api.on("editMessageText", () => ({ ok: false, error_code: 502, description: "Bad Gateway" }));
    await until(() => telegramIndicator(dir) === "error", 3_000, "error");
    api.on("editMessageText", () => ({ ok: true, result: true }));
    await until(() => telegramIndicator(dir) === "on", 3_000, "cleared");
    await runTelegram("off", ui, deps);
    assert.equal(telegramIndicator(dir), "off");
  });

  it("a poller failure (network, 409) while publishing is an error too, cleared by the next good poll", async () => {
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-12T00:00:00.000Z" });
    await runTelegram("on", ui, { baseUrl: api.baseUrl, dir, token: keychain, sessionId: "lead-1", timing: FAST, topic: host(), cardEveryMs: 100 });
    let fail = true;
    api.on("getUpdates", async () => (fail ? { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" } : (await sleep(50), { ok: true, result: [] })));
    const poller = new Poller({ client: createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }), sessionId: "lead-1", dir, timing: FAST }).start();
    try {
      await until(() => telegramIndicator(dir) === "error", 3_000, "error");
      fail = false;
      await until(() => telegramIndicator(dir) === "on", 3_000, "cleared");
    } finally {
      await poller.stop();
    }
  });

  it("the health flags: failed then ok per source", () => {
    telegramFailed("topic");
    telegramFailed("poller");
    telegramOk("topic");
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-12T00:00:00.000Z" });
    assert.equal(telegramIndicator(dir), "off", "not publishing: grey whatever failed");
    telegramOk("poller");
  });
});

describe("TG-3b: UX fixes", () => {
  it("a reply that isn't the Bot API names the host and the config key, never the token", async () => {
    const api = await fakeBotApi();
    try {
      api.on("getMe", () => ({ status: 403, text: `<html>Blocked by Cato /bot${FAKE_TOKEN}/getMe</html>` }));
      const error = await createBotClient({ baseUrl: api.baseUrl, token: FAKE_TOKEN }).call("getMe").then(() => assert.fail("no throw"), (e) => e as Error);
      const host = new URL(api.baseUrl).host;
      assert.equal(error.message, `Telegram getMe: ${host} answered HTTP 403 (not a Bot API reply): is flock.telegram.baseUrl set to your proxy? (config.json)`);
      assert.ok(!error.message.includes(FAKE_TOKEN));
    } finally {
      await api.close();
    }
  });

  it("`/fl telegram status.` is status: trailing . , ! and spaces are ignored", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "flock-tg3b-")), "telegram");
    try {
      for (const args of ["status.", " status! ", "status,", "STATUS."]) {
        const said: string[] = [];
        await runTelegram(args, { notify: (text) => void said.push(text) }, { baseUrl: "https://api.example", dir, token: async () => ({ source: "none" as const, help: "store it" }) });
        if (args === "STATUS.") assert.match(said.join("\n"), /Unknown/, "case stays significant");
        else assert.match(said.join("\n"), /token +none/, args);
      }
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("/fl's action word ignores trailing . , ! too", async () => {
    const calls: string[] = [];
    const host: any = { state: () => ({ children: [], flockOn: false, autoSpawn: false }), setFlock: (_: any, on: boolean) => calls.push(`flock ${on}`), telegram: async (_: any, args: string) => { calls.push(`telegram ${args}`); } };
    await runFlock("on.", { ui: { notify: () => {} } } as any, host);
    await runFlock("telegram status.", { ui: { notify: () => {} } } as any, host);
    assert.deepEqual(calls, ["flock true", "telegram status."]);
  });
});
