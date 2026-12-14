// TG-7 rv-40: what a Mini App snapshot may never carry. A table of synthetic credentials and local paths, put in every
// kind of text field; the serialized snapshot (built by Pi, and as the pusher sends it) contains none of them.
import "./helpers.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildSnapshot } from "../pi-extension/subagents/miniapp-snapshot.ts";
import { MiniAppPusher } from "../pi-extension/telegram/miniapp.ts";
import type { Snapshot } from "../miniapp/shared/snapshot.ts";
import { until } from "./telegram-fake.ts";
import { at, flock, NOW, PHASES } from "./quack-fixtures.ts";
import { FAKE } from "./fake-secrets.ts";

/** [text as it may show up, substrings that must not leave Pi]. Synthetic values only. */
const CASES: Array<[string, string[]]> = [
  [`OPENAI_API_KEY=${FAKE.openai}`, [FAKE.openai, "AbCdEf0123456789"]],
  // rv-44: values still redacted beside the call/identifier exemption.
  ["const token = 'abcd1234efgh5678';", ["abcd1234efgh5678"]],
  ["API_KEY=abcdefghijklmnop", ["abcdefghijklmnop"]],
  ["DB_PASSWORD: s3cr3t-Value_9", ["s3cr3t-Value_9"]],
  [`AWS_SECRET_ACCESS_KEY=${FAKE.awsSecret}`, ["wJalrXUtnFEMI", "bPxRfiCYEXAMPLEKEY"]],
  [`AWS_ACCESS_KEY_ID: ${FAKE.awsKeyId}`, [FAKE.awsKeyId]],
  [`key id ${FAKE.awsKeyId2} in the log`, [FAKE.awsKeyId2]],
  [`{"password": "hunter2-correct-horse"}`, ["hunter2-correct-horse"]],
  ["DB_PASSWD='p4ss w0rd!'", ["p4ss"]],
  // rv-41: quoted values with escapes (`\"`, `\'`, `\\`): no part of the value survives, whatever follows an escape.
  ['{"password": "hunt\\"er2-tail-SUFFIXA"}', ["hunt", "er2-tail", "SUFFIXA"]],
  ['{"db_password":"a\\\\\\"b-SUFFIXB-c"}', ["b-SUFFIXB", "SUFFIXB"]],
  ["PASSWORD='it\\'s-SUFFIXC-x'", ["s-SUFFIXC", "SUFFIXC"]],
  ['api_key: "C:\\\\temp\\\\SUFFIXD\\"q-SUFFIXE"', ["temp", "SUFFIXD", "q-SUFFIXE", "SUFFIXE"]],
  ["token = 'x\\\\y\\\\SUFFIXF' then more", ["y\\\\", "SUFFIXF"]],
  [`GITHUB_TOKEN=${FAKE.github}`, [FAKE.github, "16C7e42F292c"]],
  [`pushed with ${FAKE.githubPat}`, [FAKE.githubPat.slice(0, 20), "abcdefghijklmnop"]],
  [`oauth ${FAKE.githubOauth} done`, [FAKE.githubOauth]],
  [`slack ${FAKE.slack}`, [FAKE.slack.slice(0, 17), "AbCdEfGhIjKlMnOp"]],
  [`jwt ${FAKE.jwt}`, ["eyJhbGciOiJIUzI1NiJ9", "dozjgNryP4J3jVmNHl0w5N"]],
  [FAKE.privateKey, ["b3BlbnNzaC1rZXktdjEAAAAABG5vbmU"]],
  [`bot ${FAKE.telegram}`, [FAKE.telegram.split(":")[1], "AAHfake_Bot"]],
  ["Authorization: Bearer abc.def-ghi_jkl", ["abc.def-ghi_jkl"]],
  ["Authorization: Basic dXNlcjpwYXNzd29yZA==", ["dXNlcjpwYXNzd29yZA"]],
  ["db at https://admin:S3cretPass@db.example.com/x", ["S3cretPass", "admin:S3"]],
  ["SESSION_COOKIE=abc123sessval", ["abc123sessval"]],
  [`export STRIPE_PRIVATE=${FAKE.stripe}`, [FAKE.stripe]],
  ["ran with --token letmein88 --password=letmein99", ["letmein88", "letmein99"]],
  ["x-api-key: Zq8vY2abcdefGHIJ1234", ["Zq8vY2abcdefGHIJ1234"]],
  ["opened file:///Users/mahatas/secret-plans/plan.md", ["/Users/mahatas", "mahatas", "secret-plans"]],
  ["read /home/alice/.ssh/id_rsa", ["/home/alice", "alice", ".ssh"]],
  ["wrote /root/.aws/credentials", ["/root/", ".aws"]],
  ["tmp /private/var/folders/xy/k3j2/T/tmp.txt", ["/private/var", "folders/xy", "k3j2"]],
  ["see ~/Documents/taxes.pdf", ["~/Documents", "Documents/"]],
  ["win C:\\Users\\Bob\\secrets.txt", ["C:\\Users", "Bob"]],
  ["error:/Users/mahatas/x/y.ts failed", ["/Users/mahatas", "mahatas"]],
  [`${"x".repeat(280)} ${FAKE.jwt}`, ["eyJhbGciOi"]],
];

const event = (i: number, text: string) => ({ v: 1 as const, ts: NOW - 1_000 + i, kind: "note" as const, level: "info" as const, text });

function built(text: string): string {
  const agents = flock().slice(0, 2).map((agent: any) => ({
    ...agent, activity: { lastText: text }, questions: new Map([["q-1", { audience: "user", question: text }]]),
    lastReport: { re: "wo-1", status: "done", chip: "done", text: `Status: done\nBranch/commit: ${text}` },
  }));
  return JSON.stringify(at(() => buildSnapshot({
    sessionId: "lead-1", title: text, cwd: "/Users/mahatas/workspace/api", now: NOW,
    panel: { flockOn: true, autoSpawn: false, goal: { objective: text, criteria: [text], accepted: [false], status: "active" } as any },
    agents, phases: PHASES, events: [event(0, text)], unread: 0, waiting: [{ kind: "lead", text }],
  })));
}

describe("Mini App snapshot redaction (rv-40)", () => {
  for (const [text, secrets] of CASES) {
    it(`built snapshot: ${text.slice(0, 60).replace(/\n/g, "⏎")}`, () => {
      const json = built(text);
      for (const secret of secrets) assert.ok(!json.includes(secret), `${secret} leaked:\n${json}`);
    });
  }

  it("keeps what isn't a secret: Feed lines, URLs, slash commands, fractions, a commit; code that only names where a secret comes from", () => {
    for (const plain of [
      "api reported done on order 3 · feat/TG-7@4f2a9c1", "see https://example.com/a/b?q=1", "/fl → c to close", "2/5 checks", "commit 4f2a9c1e88d0b1a2c3d4e5f60718293a4b5c6d7e",
      // rv-44: a plain call or an identifier path is no secret.
      "const token = getToken();", "token = process.env.API_TOKEN", "auth: config.token,", "const password = this.vault.read();", "apiKey: opts.apiKey",
    ]) {
      assert.ok(built(plain).includes(JSON.stringify(plain).slice(1, -1)), plain);
    }
  });

  it("the pusher redacts every string of whatever it serializes (a snapshot that skipped the builder)", async () => {
    const sent: string[] = [];
    const fetch = async (_url: string | URL | Request, init?: RequestInit) => (sent.push(String(init?.body ?? "")), new Response(null, { status: 204 }));
    const all = CASES.map(([text]) => text).join(" | ");
    const raw: Snapshot = {
      v: 1, sessionId: "lead-1", title: all, cwd: all, updatedAt: NOW, switches: { flock: true, autospawn: false, autoclose: false, review: all, telegram: all },
      goal: { objective: all, status: "active", checks: [{ text: all, accepted: false }] },
      children: [{ name: all, profile: all, state: "working", label: all, elapsedSec: 1, order: all, branch: all, commit: all, questions: [{ id: all, text: all, toUser: true }], reviews: [{ id: all, verdict: all, p0: 0, p1: 0, model: all }] }],
      feed: [{ at: NOW, child: all, kind: all, text: all }], unread: 0, needsYou: [{ kind: "lead", child: all, text: all }],
    };
    const pusher = new MiniAppPusher({ url: "http://127.0.0.1:9", sessionId: "lead-1", active: () => true, build: () => raw, secret: async () => "relay-secret-value", fetch: fetch as typeof globalThis.fetch });
    pusher.changed();
    await until(() => sent.length === 1, 3_000, "push");
    pusher.stop();
    for (const [, secrets] of CASES) for (const secret of secrets) assert.ok(!sent[0].includes(secret), `${secret} leaked`);
    assert.equal(JSON.parse(sent[0]).sessionId, "lead-1", "the id the relay keys on stays");
  });
});
