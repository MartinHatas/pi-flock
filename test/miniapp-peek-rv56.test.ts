// rv-56 (MA-11 review): a door secret split by the activity tail's cut leaves nothing; whole terminal sequences go with
// their payloads (OSC 52/0/2/8, DCS, SOS, PM, APC; 7-bit and 8-bit); a Peek captures only on a tap, never on a redraw,
// and an expired capture stays shown, marked; the redactor stays linear on a long line.
import "./hermetic-env.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createSubagentActivityRecorder, readSubagentActivityFile } from "../pi-extension/subagents/activity.ts";
import { snapshotActivity } from "../pi-extension/subagents/miniapp-snapshot.ts";
import { paneArtifact } from "../pi-extension/subagents/miniapp-pane.ts";
import { redactForRelay, stripTerminal } from "../pi-extension/telegram/snapshot-redact.ts";
import { ArtifactStore } from "../miniapp/web/artifacts.ts";
import { peekView } from "../miniapp/web/model.ts";

const NOW = 1_800_000_000_000;
const DOOR = "doorsecretvalue-abcdefghij";

describe("rv-56 1: the activity line never carries part of a door secret", () => {
  it("the recorder's tail cut falls inside the secret: the snapshot redacts the longer tail before it cuts", () => {
    const dir = mkdtempSync(join(tmpdir(), "rv56-"));
    try {
      const file = join(dir, "a.json");
      const recorder = createSubagentActivityRecorder({ runningChildId: "c", activityFile: file, now: () => NOW });
      // 119 characters of tail: the suffix's 110 and the secret's last 9.
      const text = `exporting the key ${DOOR} ${"z".repeat(109)}`;
      recorder.sessionStart();
      recorder.messageUpdate({ role: "assistant", content: [{ type: "text", text }] });
      recorder.agentEndWaiting();
      const read = readSubagentActivityFile(file, "c");
      assert.ok(read.ok);
      assert.ok(read.activity.lastText!.includes(DOOR.slice(-9)), "the panel's tail is cut inside the secret (the setup)");
      const line = snapshotActivity({ ...read.activity, phase: "active", activeSince: NOW }, [DOOR])!.line!;
      assert.ok(line.length <= 200, String(line.length));
      for (let n = 4; n <= DOOR.length; n++) assert.ok(!line.includes(DOOR.slice(-n)), `${DOOR.slice(-n)} in ${line}`);
      assert.match(line, /‹redacted›/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an activity file without the longer tail (an older child): the cut's leading partial word goes", () => {
    const tail = `…${DOOR.slice(-9)} ${"z".repeat(109)}`;
    const line = snapshotActivity({ version: 1, runningChildId: "c", updatedAt: NOW, sequence: 1, latestEvent: "message_update", phase: "active", agentActive: true, turnActive: true, providerActive: false, toolActive: false, lastText: tail, activeSince: NOW } as any, [DOOR])!.line!;
    assert.ok(!line.includes(DOOR.slice(-9)) && !line.includes("hij"), line);
    assert.match(line, /^…z+$/);
  });
});

const PAYLOADS: Array<[string, string]> = [
  ["OSC 52 clipboard, BEL", "\x1b]52;c;CLIPPAYLOAD\x07"],
  ["OSC 52 clipboard, ST", "\x1b]52;c;CLIPPAYLOAD\x1b\\"],
  ["OSC 52 clipboard, 8-bit", "\x9d52;c;CLIPPAYLOAD\x9c"],
  ["OSC 0 title", "\x1b]0;TITLEPAYLOAD\x07"],
  ["OSC 2 title, 8-bit", "\x9d2;TITLEPAYLOAD\x07"],
  ["OSC 8 hyperlink", "\x1b]8;;https://LINKPAYLOAD.example/x\x1b\\click\x1b]8;;\x1b\\"],
  ["OSC 8 hyperlink, 8-bit", "\x9d8;;https://LINKPAYLOAD.example/x\x9cclick\x9d8;;\x9c"],
  ["DCS", "\x1bPq#DCSPAYLOAD\x1b\\"],
  ["DCS, 8-bit", "\x90q#DCSPAYLOAD\x9c"],
  ["APC", "\x1b_APCPAYLOAD\x1b\\"],
  ["APC, 8-bit", "\x9fAPCPAYLOAD\x9c"],
  ["PM", "\x1b^PMPAYLOAD\x1b\\"],
  ["PM, 8-bit", "\x9ePMPAYLOAD\x9c"],
  ["SOS", "\x1bXSOSPAYLOAD\x1b\\"],
  ["SOS, 8-bit", "\x98SOSPAYLOAD\x9c"],
  ["unterminated OSC", "\x1b]0;TITLEPAYLOAD"],
];
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

describe("rv-56 2: terminal sequences go whole, their payloads with them", () => {
  for (const [name, sequence] of PAYLOADS) {
    it(name, () => {
      const text = `before ${sequence} \x1b[1;31mafter\x1b[0m \x9b2Jdone`;
      const plain = stripTerminal(text);
      assert.ok(!/PAYLOAD/.test(plain) && !CONTROL.test(plain), JSON.stringify(plain));
      assert.match(plain, /^before .*after done$/);
      if (name.startsWith("OSC 8")) assert.match(plain, /click/);
      const pane = paneArtifact("api", `line one\n${text}\nline three`, NOW, []);
      const joined = pane.lines.join("\n");
      assert.ok(!/PAYLOAD/.test(joined) && !CONTROL.test(joined), JSON.stringify(joined));
      assert.equal(pane.lines.length, 3, JSON.stringify(pane.lines));
      const activity = snapshotActivity({ version: 1, runningChildId: "c", updatedAt: NOW, sequence: 1, latestEvent: "message_update", phase: "active", agentActive: true, turnActive: true, providerActive: false, toolActive: false, lastText: text.replace(/\n/g, " "), activeSince: NOW } as any)!;
      assert.ok(!/PAYLOAD/.test(activity.line!) && !CONTROL.test(activity.line!), JSON.stringify(activity.line));
    });
  }

  it("tabs and newlines stay", () => {
    assert.equal(stripTerminal("a\tb\nc\x07\x00d"), "a\tb\ncd");
  });
});

describe("rv-56 3: Peek captures only on a tap", () => {
  const pane = { kind: "pane" as const, child: "api", at: NOW, lines: ["$ npm test"] };

  it("a redraw starts no capture; Open, Refresh or Try again (ask / retry) allow one, once", () => {
    const store = new ArtifactStore({ now: () => NOW });
    assert.equal(store.take("k", "pane"), false, "a redraw alone");
    store.ask("k");
    assert.equal(store.take("k", "pane"), true);
    assert.equal(store.take("k", "pane"), false, "once per tap");
    store.retry("k");
    assert.equal(store.take("k", "pane"), true, "Try again");
    store.drop("k");
    assert.equal(store.take("k", "pane"), true, "Refresh");
    assert.equal(store.take("t", "timeline"), true, "other artifacts fetch on view as before");
  });

  it("the cache expires while the view is open: the old capture stays, marked, and nothing is fetched", async () => {
    let clock = NOW;
    const store = new ArtifactStore({ now: () => clock });
    store.ask("k");
    assert.equal(store.take("k", "pane"), true);
    assert.equal(await store.download("k", "pane", async () => pane), "ok");
    assert.deepEqual(store.get("k", "pane"), pane);
    clock += 61_000;
    assert.equal(store.get("k", "pane"), undefined, "expired from the cache");
    assert.deepEqual(store.expired("k"), pane);
    assert.equal(store.take("k", "pane"), false, "a redraw after expiry fetches nothing");
    const view = peekView(undefined, undefined, clock, store.expired("k") as typeof pane);
    assert.deepEqual(view, { state: "expired", lines: ["$ npm test"], captured: "captured 1 min ago", truncated: false, banner: "May contain sensitive output: redacted, not stored.", note: "expired: tap Refresh" });
    store.drop("k");
    assert.equal(store.expired("k"), undefined, "Refresh: the old capture goes");
  });

  it("the relay lost a capture it was asked for (404): asked again once, as the same tap", async () => {
    const store = new ArtifactStore({ now: () => NOW });
    store.ask("k");
    assert.equal(store.take("k", "pane"), true);
    assert.equal(await store.download("k", "pane", async () => "gone"), "refetch");
    assert.equal(store.take("k", "pane"), true);
    assert.equal(await store.download("k", "pane", async () => "gone"), "failed");
    assert.equal(store.take("k", "pane"), false);
  });
});

describe("rv-56 4: the redactor is linear", () => {
  const shapes: Record<string, string> = {
    letters: "a".repeat(200_000),
    mixed: "aB3".repeat(66_667),
    base64ish: "Ab1+".repeat(50_000),
    tokenWords: "token".repeat(40_000),
    schemeish: "a://".repeat(50_000),
    flags: "--token ".repeat(25_000),
    keyEq: "KEY =  ".repeat(28_572),
    paths: "~/a".repeat(66_667),
  };
  for (const [name, line] of Object.entries(shapes)) {
    it(`a 200 KB line (${name}) in < 200 ms`, () => {
      const body = JSON.stringify({ x: line });
      redactForRelay(body.slice(0, 1000)); // warm
      const start = performance.now();
      redactForRelay(body, [DOOR]);
      const ms = performance.now() - start;
      assert.ok(ms < 200, `${ms.toFixed(0)} ms`);
    });
  }
});
