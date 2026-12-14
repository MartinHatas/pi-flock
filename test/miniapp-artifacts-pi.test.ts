// TG-7 M3: artifacts Pi builds for a `fetch` (pi-extension/subagents/miniapp-artifacts.ts): validated against Pi's own
// data, a diff from a temp git repo with the hardened git kept, a secret in a diff line redacted at the door with the
// line structure kept, a report and a timeline from the event log; and end to end, nothing runs after off or revoke.
import "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRelay } from "../miniapp/relay/server.ts";
import type { DiffArtifact, ReportArtifact, Snapshot, TimelineArtifact } from "../miniapp/shared/snapshot.ts";
import { buildArtifact, parseUnifiedDiff, reportSections, type ArtifactSource } from "../pi-extension/subagents/miniapp-artifacts.ts";
import type { FlockEvent } from "../pi-extension/subagents/events.ts";
import { pairingDone, runTelegram, stopPairing, stopTelegram, type TelegramDeps } from "../pi-extension/telegram/command.ts";
import type { RemoteActions } from "../pi-extension/telegram/consumer.ts";
import { clearPairing, savePairing } from "../pi-extension/telegram/pairing.ts";
import { stopPoller } from "../pi-extension/telegram/poller.ts";
import { redactForRelay } from "../pi-extension/telegram/snapshot-redact.ts";
import type { TopicHost, TopicState } from "../pi-extension/telegram/topic.ts";
import { FAKE } from "./fake-secrets.ts";
import { BOT_ID, initData, publicKey } from "./miniapp-fixtures.ts";
import { FAKE_TOKEN, FAST, fakeBotApi, until, type FakeBotApi } from "./telegram-fake.ts";

const T = 1_797_000_000_000;
const ev = (over: Partial<FlockEvent> & Pick<FlockEvent, "kind" | "text">, ts: number): FlockEvent => ({ v: 1, ts, level: "info", child: "api", ...over });
const REPORT = [
  "Status: done",
  "Changes: the odds v2 contract in `src/odds.ts`, see https://example.com/spec",
  "",
  "## Notes",
  "- **bold** point",
  "- second point",
  "",
  "```ts",
  "const x = 1;",
  "```",
  "Contract changes: none",
  "Verification: npm test (42 passed)",
  "Branch/commit: feat/x@SHA",
  "Open questions: none",
].join("\n");

describe("Mini App artifacts on the Pi side (M3)", () => {
  let repo: string;
  let sha: string;
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const source = (over: Partial<ArtifactSource> = {}): ArtifactSource => ({
    events: [
      ev({ kind: "order", re: "wo-1", text: "api ← you: order 1 · Implement odds v2" }, T),
      ev({ kind: "report", re: "wo-1", text: "api ✓ reported done on order 1 · feat/x@abc1234", detail: REPORT.replace("SHA", sha), commit: sha }, T + 1_000),
      ev({ kind: "review", re: "rv-1", text: "api ◆ review rv-1 on order 1 BLOCK · 1 P0 · by gpt-5" }, T + 2_000),
      ev({ kind: "order", re: "wo-2", text: "api ← lead: order 2 · Fix rv-1's findings" }, T + 3_000),
      ev({ kind: "question", re: "q-1", text: "api ? asks YOU question 1: Ship v1 or v2?" }, T + 3_500),
      ev({ kind: "answer", re: "q-1", text: "api ← you: answer to question 1 · v2" }, T + 3_600),
      ev({ kind: "report", re: "wo-2", text: "api ✓ reported done on order 2", detail: "Status: done\nBranch/commit: feat/x@" + sha, commit: sha }, T + 4_000),
      ev({ kind: "report", child: "web", re: "wo-1", text: "web ✓ reported done on order 1", detail: "Status: done", commit: "0123456789abcdef0123456789abcdef01234567" }, T + 5_000),
      ev({ kind: "close", text: "api ○ closed by you" }, T + 6_000),
    ],
    known: (child) => child === "api" || child === "web",
    checkout: () => repo,
    reviews: () => [{ id: "rv-1", child: "api", sha, base: "main", round: 1, state: "done", verdict: "BLOCK", p0: 1, p1: 0, at: T + 1_500, doneAt: T + 2_000 } as any],
    orders: () => new Map([["wo-1", { state: "done" as const, fixes: null }], ["wo-2", { state: "done" as const, fixes: "rv-1" }]]),
    ...over,
  });

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "flock-m3-git-"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@t");
    git("config", "user.name", "t");
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    git("add", ".");
    git("commit", "-qm", "one");
    git("checkout", "-qb", "feat/x");
    writeFileSync(join(repo, "a.txt"), "one\n2\nthree\nfour\n");
    writeFileSync(join(repo, "config.env"), `OPENAI_API_KEY=${FAKE.openai}\nPORT=8080\n`);
    writeFileSync(join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]));
    git("add", ".");
    git("commit", "-qm", "two");
    sha = git("rev-parse", "HEAD");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("validates against Pi's own data: an unknown child, a commit not in that child's reports, an unknown report are refused", async () => {
    assert.deepEqual(await buildArtifact({ what: "timeline", child: "nobody" }, source()), { error: "unknown child: nobody" });
    assert.deepEqual(await buildArtifact({ what: "diff", child: "api", commit: "0123456789abcdef0123456789abcdef01234567" }, source()), { error: "commit unknown: 0123456 isn't one of api's reports" });
    assert.deepEqual(await buildArtifact({ what: "diff", child: "api", commit: "abc" }, source()), { error: "commit unknown: abc isn't one of api's reports" });
    assert.deepEqual(await buildArtifact({ what: "report", child: "api", eventAt: T + 5_000 }, source()), { error: "report unknown: it is no longer in the session's event log" });
    assert.ok("artifact" in await buildArtifact({ what: "diff", child: "api", commit: sha.slice(0, 7) }, source()), "a short sha of its own report");
  });

  it("a diff from git: stat, files, hunks and lines, binary noted; the hardened git kept (no textconv runs)", async () => {
    const marker = join(repo, "..", `${repo.split("/").pop()}-textconv-ran`);
    writeFileSync(join(repo, ".gitattributes"), "*.txt diff=evil\n");
    git("config", "diff.evil.textconv", `sh -c 'touch ${marker}; cat "$1"' --`);
    const built = await buildArtifact({ what: "diff", child: "api", commit: sha }, source());
    assert.ok("artifact" in built, JSON.stringify(built));
    const diff = built.artifact as DiffArtifact;
    assert.equal(existsSync(marker), false, "a textconv ran");
    assert.deepEqual([diff.kind, diff.child, diff.commit, diff.base], ["diff", "api", sha, "main"]);
    assert.deepEqual(diff.stat, [{ file: "a.txt", added: 2, removed: 1 }, { file: "config.env", added: 2, removed: 0 }, { file: "logo.png", added: 0, removed: 0, binary: true }]);
    assert.deepEqual(diff.files.map((file) => [file.file, file.binary ?? false, file.hunks.length]), [["a.txt", false, 1], ["config.env", false, 1], ["logo.png", true, 0]]);
    assert.deepEqual(diff.files[0].hunks[0].lines, [{ t: " ", s: "one" }, { t: "-", s: "two" }, { t: "+", s: "2" }, { t: " ", s: "three" }, { t: "+", s: "four" }]);
    assert.match(diff.files[0].hunks[0].header, /^@@ -1,3 \+1,4 @@/);
    rmSync(marker, { force: true });
  });

  it("a secret in a diff line is redacted at the door; no line is dropped, the structure stays", async () => {
    const built = await buildArtifact({ what: "diff", child: "api", commit: sha }, source());
    const before = (built as { artifact: DiffArtifact }).artifact;
    const sent = JSON.parse(redactForRelay(JSON.stringify(before))) as DiffArtifact;
    assert.ok(!JSON.stringify(sent).includes(FAKE.openai));
    const lines = sent.files[1].hunks[0].lines;
    assert.deepEqual(lines.map((line) => line.t), ["+", "+"]);
    assert.deepEqual(lines.map((line) => line.s), ["OPENAI_API_KEY=‹redacted›", "PORT=8080"]);
  });

  it("over the cap: the stat only, `truncated` and why; a checkout that is gone, or a failing git, is explained", async () => {
    const capped = await buildArtifact({ what: "diff", child: "api", commit: sha }, source(), { maxBytes: 20 });
    const diff = (capped as { artifact: DiffArtifact }).artifact;
    assert.equal(diff.truncated, true);
    assert.equal(diff.files.length, 0);
    assert.equal(diff.stat.length, 3);
    assert.match(diff.note!, /diff too large \(stat only\)/);
    const gone = await buildArtifact({ what: "diff", child: "api", commit: sha }, source({ checkout: () => join(repo, "nope") }));
    assert.match((gone as { error: string }).error, /^checkout is gone:/);
  });

  it("parses unified diffs: renames, new and deleted files, `\\\\ No newline`, many hunks; caps lines per artifact", () => {
    const text = [
      "diff --git a/old.ts b/new.ts", "similarity index 90%", "rename from old.ts", "rename to new.ts", "index 1..2 100644", "--- a/old.ts", "+++ b/new.ts",
      "@@ -1,2 +1,2 @@ fn()", " a", "-b", "+c", "\\ No newline at end of file", "@@ -10 +10 @@", "-x", "+y",
      "diff --git a/gone.ts b/gone.ts", "deleted file mode 100644", "--- a/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-bye",
    ].join("\n");
    const files = parseUnifiedDiff(text);
    assert.deepEqual(files.map((file) => [file.file, file.hunks.map((hunk) => hunk.header)]), [["new.ts", ["@@ -1,2 +1,2 @@ fn()", "@@ -10 +10 @@"]], ["gone.ts", ["@@ -1 +0,0 @@"]]]);
    assert.deepEqual(files[0].hunks[0].lines, [{ t: " ", s: "a" }, { t: "-", s: "b" }, { t: "+", s: "c" }]);
    const big = ["diff --git a/b.ts b/b.ts", "@@ -1,0 +1,5000 @@", ...Array.from({ length: 5000 }, (_, i) => `+line ${i}`)].join("\n");
    const capped = parseUnifiedDiff(big, { maxLines: 100 });
    assert.equal(capped[0].hunks[0].lines.length, 100);
    assert.equal(capped[0].truncated, true);
  });

  it("a report from the event log: its sections as written, status, branch and commit", async () => {
    const built = await buildArtifact({ what: "report", child: "api", eventAt: T + 1_000 }, source());
    const report = (built as { artifact: ReportArtifact }).artifact;
    assert.deepEqual([report.kind, report.child, report.at, report.status, report.re, report.branch, report.commit], ["report", "api", T + 1_000, "done", "wo-1", "feat/x", sha]);
    assert.equal(report.title, "api ✓ reported done on order 1 · feat/x@abc1234");
    assert.deepEqual(report.sections.map((section) => section.heading), ["Status", "Changes", "Notes", "Contract changes", "Verification", "Branch/commit", "Open questions"]);
    assert.equal(report.sections[2].text, "- **bold** point\n- second point\n\n```ts\nconst x = 1;\n```");
    assert.deepEqual(reportSections("Just text\nmore"), [{ heading: "", text: "Just text\nmore" }]);
  });

  it("a timeline from the event log, the reviews and the order ledger: kinds, verdicts, the fixes chain, commits", async () => {
    const built = await buildArtifact({ what: "timeline", child: "api" }, source());
    const timeline = (built as { artifact: TimelineArtifact }).artifact;
    assert.deepEqual(timeline.items.map((item) => [item.kind, item.id, item.at]), [
      ["order", "wo-1", T], ["report", "wo-1", T + 1_000], ["review", "rv-1", T + 2_000], ["order", "wo-2", T + 3_000],
      ["question", "q-1", T + 3_500], ["answer", "q-1", T + 3_600], ["report", "wo-2", T + 4_000], ["note", undefined, T + 6_000],
    ]);
    assert.deepEqual(timeline.items[2], { at: T + 2_000, kind: "review", id: "rv-1", title: "api ◆ review rv-1 on order 1 BLOCK · 1 P0 · by gpt-5", verdict: "BLOCK", p0: 1, p1: 0, commit: sha });
    assert.equal(timeline.items[3].fixes, "rv-1");
    assert.deepEqual([timeline.items[1].status, timeline.items[1].commit], ["done", sha]);
  });
});

describe("Mini App fetch end to end (M3)", () => {
  const SECRET = "relay-secret-for-the-m3-fetch-test";
  let api: FakeBotApi;
  let relay: ReturnType<typeof createRelay>;
  let url: string;
  let dir: string;
  let built: number;
  const notes: string[] = [];
  const ui = { notify: (text: string) => void notes.push(text) };
  const snapshot = (): Snapshot => ({ v: 1, sessionId: "lead-1", title: "api", cwd: "api", updatedAt: Date.now(), switches: { flock: true, autospawn: false, autoclose: false, review: "ask", telegram: "on" }, children: [], feed: [], unread: 0, needsYou: [] });
  const remote: RemoteActions = { steer() {}, order: () => undefined, answer: () => "unknown", stop: () => "", status: () => "", children: () => "", goal: () => "", detail: () => undefined, diff: async () => ({ error: "none" }) };
  function host(): TopicHost {
    const saves: TopicState[] = [];
    return {
      sessionId: "lead-1", cwd: "/r/api", ticket: () => undefined, card: () => ["card"], summary: () => "bye", saved: () => saves.at(-1), save: (state) => void saves.push(state), snapshot,
      artifact: async (fetchSpec) => (built++, { artifact: { kind: "timeline", child: fetchSpec.child, items: [{ at: 1, kind: "note", title: `token ${FAKE.github}` }] } }),
    };
  }
  const deps = (): TelegramDeps => ({
    baseUrl: api.baseUrl, dir, token: async () => ({ source: "keychain" as const, token: FAKE_TOKEN }), sessionId: "lead-1", timing: FAST, topic: host(), cardEveryMs: 60_000, publish: { gapMs: 10 }, remote, inboxEveryMs: 30,
    miniApp: { url, secret: async () => SECRET, everyMs: 50, keepaliveMs: 60_000, actionsWaitSec: 1 },
  });
  let n = 0;
  const headers = () => ({ "x-telegram-init-data": initData({ authDate: Math.floor(Date.now() / 1000) }) });
  const post = async (body: object) => {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    assert.equal((await fetch(`${url}/api/v1/app/sessions/lead-1/actions`, { method: "POST", headers: headers(), body: JSON.stringify({ id, ...body }) })).status, 202);
    return id;
  };
  const statusOf = async (id: string) => (await (await fetch(`${url}/api/v1/app/sessions/lead-1/actions/${id}`, { headers: headers() })).json());

  beforeEach(async () => {
    api = await fakeBotApi();
    built = 0;
    relay = createRelay({ secretSha256: createHash("sha256").update(SECRET).digest("hex"), botId: BOT_ID, allowedUserId: 42, publicKey, webDir: tmpdir(), log: () => {} });
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
    dir = join(mkdtempSync(join(tmpdir(), "flock-m3-")), "telegram");
    savePairing(dir, { userId: 42, chatId: 42, pairedAt: "2026-12-14T00:00:00.000Z" });
  });
  afterEach(async () => {
    stopPairing();
    await pairingDone();
    await stopTelegram("reload");
    await stopPoller();
    await relay.close();
    await api.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("the app asks, Pi builds, redacts and uploads, and answers done with the artifact's id; nothing runs after off or revoke", async () => {
    const config = deps();
    await runTelegram("on", ui, config);
    const id = await post({ kind: "fetch", what: "timeline", child: "api" });
    let result: any;
    for (const started = Date.now(); Date.now() - started < 8_000; await new Promise((resolve) => setTimeout(resolve, 30))) {
      result = await statusOf(id);
      if (result.status === "done") break;
    }
    assert.equal(result.status, "done");
    const artifact = await fetch(`${url}/api/v1/app/sessions/lead-1/artifacts/${result.message}`, { headers: headers() });
    assert.equal(artifact.status, 200);
    const body = await artifact.text();
    assert.ok(!body.includes(FAKE.github), "redacted at the door");
    assert.deepEqual(JSON.parse(body).items[0].title, "token ‹redacted›");
    assert.equal(built, 1);
    await runTelegram("off", ui, config);
    const afterOff = await post({ kind: "fetch", what: "timeline", child: "api" });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(built, 1);
    assert.equal((await statusOf(afterOff)).status, "queued");
    await runTelegram("on", ui, config);
    await until(() => built === 2, 5_000, "on again: the queued fetch runs");
    clearPairing(dir);
    const afterRevoke = await post({ kind: "fetch", what: "timeline", child: "api" });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(built, 2);
    assert.notEqual((await statusOf(afterRevoke)).status, "done");
  });
});
