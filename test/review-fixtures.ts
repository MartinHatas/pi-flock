// Shared fixtures for the review gate tests: a git repo with a branch, a writing child, its done report, and a lead
// with flock's extension loaded whose reviewer launches are recorded, not run. Importing it installs the hooks.
import { createTestDir, createMockExtensionApi, fakeTmux } from "./helpers.ts";
import { afterEach, before, beforeEach } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExtensionEditorComponent, initTheme } from "@earendil-works/pi-coding-agent";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { dropHandoffs, setOrderState } from "../pi-extension/subagents/orders.ts";
import { parseReportFields } from "../pi-extension/subagents/child-report.ts";
import { registerName } from "../pi-extension/subagents/session.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { live, runningSubagents } from "../pi-extension/subagents/state.ts";
import { forgetReviewStores, reviewGate } from "../pi-extension/subagents/review.ts";

before(() => initTheme());
export const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

/** This test's temp dir and fake tmux (tests may swap the tmux). */
export const fixture = { root: "", tmux: undefined as unknown as ReturnType<typeof fakeTmux> };
export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** One more commit on the checkout's current branch; returns its sha. */
export const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
};

/** A repo: `main` at `base`, then branch `pi-intent/x` with two commits (`sha`). */
export function repo(name = "repo") {
  const cwd = join(fixture.root, name);
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q", "-b", "main");
  const base = commit(cwd, "README.md");
  git(cwd, "checkout", "-qb", "pi-intent/x");
  commit(cwd, "a.ts");
  const sha = commit(cwd, "b.ts");
  return { cwd, base, sha };
}

export const registryDir = () => join(fixture.root, "artifacts");
/** A persistent `repo` child working in `cwd`, registered with its worktree base. */
export function child(name: string, cwd: string, base?: string, overrides: Record<string, unknown> = {}): any {
  const sessionFile = join(fixture.root, `${name}.jsonl`);
  registerName(registryDir(), name, { sessionFile, sessionId: null, lastOrder: 1, ...(base ? { base } : {}) });
  const running = {
    id: name, name, agent: "repo", task: "", surface: `%${name.length}`, startTime: 0, interactive: true, persistent: true,
    sessionFile, registryDir: registryDir(), cwd, statusState: createStatusState({ startTimeMs: 0 }), ...overrides,
  };
  setOrderState(running, "wo-1", "accepted", "Goal: ship the odds endpoint\n\nScope: api\n\n## Acceptance\n- npm test green\n- contract test passes\n");
  return running;
}

export const report = (sha: string, status = "done", re = "wo-1") => {
  const text = `Status: ${status}\nChanges: x\nBranch/commit: pi-intent/x@${sha}\nContract changes: GET /odds adds field \`v\``;
  return { v: 2 as const, re, state: "report" as const, report: text, aborted: false, fields: parseReportFields(text) };
};

/** The lead with flock's extension loaded; reviewer launches recorded, not run. */
/** `tools`: the lead's active tools, tracked (`active()`); with `subagent` among them flock mode is on and `/flock review` works. */
export function lead(opts: { ui?: boolean; failUi?: boolean; tools?: string[] } = {}) {
  const pi = createMockExtensionApi();
  let active = opts.tools;
  if (active) {
    pi.api.getActiveTools = () => active;
    pi.api.setActiveTools = (names: string[]) => { active = names; };
    pi.api.appendEntry = () => {};
  }
  (subagentsModule as any).default(pi.api);
  pi.startSession();
  const launches: any[] = [];
  reviewGate.launch = async (spec) => { launches.push(spec); return { name: spec.name, model: "github-copilot/gpt-6.2-sol" }; };
  const always: string[] = [];
  reviewGate.always = () => { always.push("always"); reviewGate.mode = "always"; };
  const dialogs: string[][] = [];
  const keys: string[] = [];
  if (opts.ui) {
    pi.lead.ctx.hasUI = true;
    (pi.lead.ctx.ui as any).custom = (factory: Function) => new Promise((resolve, reject) => {
      if (opts.failUi) return reject(new Error("terminal gone"));
      let closed = false;
      const done = (value: unknown) => { closed = true; resolve(value); };
      const component = factory({ terminal: { rows: 60 }, requestRender() {} }, {}, {}, done);
      if (component instanceof ExtensionEditorComponent) return done(keys.shift());
      dialogs.push(component.render(90).map(strip));
      // A key the test hasn't queued yet: wait for it, until the dialog closes (an abort closes it too).
      const press = () => closed || (keys.length ? component.handleInput(keys.shift()!) : setTimeout(press, 10));
      press();
    });
  }
  const contents = () => pi.sentMessages.map(({ message }) => message.content as string);
  return { ...pi, launches, always, dialogs, keys, contents, active: () => active ?? [] };
}

beforeEach(() => {
  fixture.root = createTestDir("pi-review-");
  fixture.tmux = fakeTmux({ pane: null, script: () => "exit 0" });
  forgetReviewStores();
  dropHandoffs();
});
afterEach(() => {
  reviewGate.mode = "off";
  reviewGate.maxRounds = 1;
  runningSubagents.clear();
  dropHandoffs();
  fixture.tmux.restore();
  rmSync(fixture.root, { recursive: true, force: true });
});

// The live ctx the gate reads is the last lead's; no test leaves one behind for the next file.
afterEach(() => { live.ctx = null; });
