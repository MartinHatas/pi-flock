// Push-protection guard: no source line in test/, pi-extension/ or miniapp/ may hold a complete provider-format secret,
// or GitHub push protection blocks the push (it flagged a synthetic Slack token in TG-7). Fixtures build their
// token-shaped values at runtime from parts (test/fake-secrets.ts). The regexes follow the formats GitHub's secret
// scanning matches for these providers.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIRS = ["test", "pi-extension", "miniapp"];
const SKIP = new Set(["node_modules", "dist"]);

export const PROVIDER_SECRETS: Array<[string, RegExp]> = [
  ["Slack token", /\bxox[abposr]-[0-9A-Za-z-]{10,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36}\b/],
  ["GitHub fine-grained token", /\bgithub_pat_[A-Za-z0-9_]{22,}/],
  ["OpenAI key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ["Stripe key", /\b[rsp]k_(?:live|test)_[0-9A-Za-z]{10,}/],
  ["AWS access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["AWS secret access key", /aws_?secret_?access_?key\s*[:=]\s*['"]?[A-Za-z0-9/+]{40}/i],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}/],
  ["Private key block", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ["Telegram bot token", /\b\d{6,}:AA[0-9A-Za-z_-]{30,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (SKIP.has(name)) return [];
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(?:ts|mjs|js|json|ya?ml|md|html|css)$/.test(name) ? [path] : [];
  });
}

describe("push-protection guard", () => {
  it("catches each provider format (built here from parts, never written whole)", () => {
    const samples: Record<string, string> = {
      "Slack token": ["xox", "b-", "1234567890", "-", "a".repeat(24)].join(""),
      "GitHub token": ["gh", "p_", "A1".repeat(18)].join(""),
      "Telegram bot token": ["123456789", ":", "AA", "F".repeat(33)].join(""),
      "Private key block": ["-----BEGIN ", "RSA PRIVATE ", "KEY-----"].join(""),
      "Google API key": ["AI", "za", "B".repeat(35)].join(""),
    };
    for (const [kind, sample] of Object.entries(samples)) assert.ok(PROVIDER_SECRETS.find(([name]) => name === kind)![1].test(sample), kind);
  });

  it("no source line in test/, pi-extension/ or miniapp/ holds a complete provider-format secret", () => {
    const hits: string[] = [];
    for (const file of DIRS.flatMap((dir) => sources(join(ROOT, dir)))) {
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        for (const [kind, pattern] of PROVIDER_SECRETS) if (pattern.test(line)) hits.push(`${relative(ROOT, file)}:${i + 1} ${kind}`);
      });
    }
    assert.deepEqual(hits, [], `build these fixtures from parts (test/fake-secrets.ts):\n${hits.join("\n")}`);
  });
});
