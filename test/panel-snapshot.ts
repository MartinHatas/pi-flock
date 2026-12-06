// Lead panel scenarios rendered before and after the frame refactor (test/fixtures/flock-panel.snapshot.json).
import { createStatusState, observeStatus } from "../pi-extension/subagents/status.ts";

const NOW = 1_200_000;
export const SNAPSHOT_WIDTHS = [1, 2, 3, 16, 20, 40, 80, 140];

function child(i: number, extra: Record<string, unknown> = {}, active = false) {
  const base = createStatusState({ startTimeMs: NOW - 30_000 * i });
  const statusState = active
    ? observeStatus(base, { snapshot: "present", updatedAt: NOW - 1000, sequence: 1, phase: "active", active: true, activeScope: "tool", activeSince: NOW - 5000, latestEvent: "tool_execution_start", activityLabel: "bash" } as any, NOW - 1000)
    : base;
  return { id: `c${i}`, name: `child-${i}`, task: "", agent: "repo", cwd: `/tmp/repos/r${i}`, intent: i % 2 ? `intent-${i}` : undefined, surface: `%${i}`, startTime: NOW - 30_000 * i, sessionFile: `/nonexistent/sess${i}`, interactive: true, statusState, ...extra };
}

/** Every scenario at every width, raw (ANSI included). */
export function panelSnapshot(render: (agents: any[], width: number, phases: Map<string, string>, panel: any) => string[]): Record<string, string[][]> {
  const savedNow = Date.now;
  const savedMotion = process.env.PI_FLOCK_REDUCED_MOTION;
  delete process.env.PI_FLOCK_REDUCED_MOTION;
  Date.now = () => NOW;
  try {
    const goal = { objective: "Ship odds-api v2 contract across api and web", criteria: ["a", "b", "c"], status: "active" };
    const scenarios: Record<string, [any[], Map<string, string>, any]> = {
      off: [[], new Map(), { flockOn: false, autoApprove: false }],
      empty: [[], new Map(), { flockOn: true, autoApprove: true }],
      goalOnly: [[], new Map(), { flockOn: true, autoApprove: false, goal }],
      mixed: [[
        child(1, { orders: new Map([["wo-7", "accepted"], ["wo-8", "queued"]]), activity: { toolActive: true, lastText: "hidden" } }, true),
        child(2, { questions: new Map([["q-2", { audience: "user", question: "Ship v1 or v2 of the odds endpoint?" }]]), reminders: undefined }),
        child(3, { lastReport: { re: "wo-3", status: "partial", chip: "partial", text: "Status: partial" }, activity: { toolActive: false, lastText: "Rebasing on main now" } }),
        child(4, { merged: true }),
        child(5, { activity: { toolActive: false, lastText: "Reading the README and AGENTS.md before touching anything at all" } }),
      ], new Map([["%2", "question"], ["%3", "review"], ["%4", "done"], ["%5", "working"]]), { flockOn: true, autoApprove: false, goal }],
      many: [Array.from({ length: 14 }, (_, i) => child(i + 1, {}, i % 3 === 0)), new Map([["%2", "failed"], ["%5", "interrupted"]]), { flockOn: true, autoApprove: true }],
    };
    return Object.fromEntries(Object.entries(scenarios).map(([name, [agents, phases, panel]]) => [name, SNAPSHOT_WIDTHS.map((width) => render(agents, width, phases, panel))]));
  } finally {
    Date.now = savedNow;
    if (savedMotion === undefined) delete process.env.PI_FLOCK_REDUCED_MOTION;
    else process.env.PI_FLOCK_REDUCED_MOTION = savedMotion;
  }
}
