/** Protocol nudges (P-9): one reminder per stalled question or idle open order. */

export type ReminderConfig = { questionMs: number; orderMs: number };

const DEFAULT_QUESTION_REMIND_MS = 10 * 60_000;
const DEFAULT_ORDER_REMIND_MS = 15 * 60_000;

function envMs(value: string | undefined, fallback: number): number {
  const ms = Number(value);
  return value?.trim() && Number.isFinite(ms) && ms > 0 ? ms : fallback;
}

export function loadReminderConfig(env: NodeJS.ProcessEnv = process.env): ReminderConfig {
  return {
    questionMs: envMs(env.PI_FLOCK_QUESTION_REMIND_MS, DEFAULT_QUESTION_REMIND_MS),
    orderMs: envMs(env.PI_FLOCK_ORDER_REMIND_MS, DEFAULT_ORDER_REMIND_MS),
  };
}

/** Since when each condition (keyed by condition + id) has held, and whether it was reminded. */
export type ReminderClocks = Map<string, { since: number; fired: boolean }>;

/**
 * Reminder lines due for one child. A condition fires once after its threshold;
 * once it stops holding its clock is dropped, so the next occurrence re-arms.
 * `order` is the child's latest accepted, unreported order.
 */
export function dueReminders(...args: Parameters<typeof dueReminderItems>): string[] {
  return dueReminderItems(...args).map(({ line }) => line);
}

/** Like `dueReminders`, plus the `q-N` a question reminder is about. `pending`: a question not yet in the lead's session. */
export function dueReminderItems(
  clocks: ReminderClocks,
  child: { name: string; phase?: string; order?: string; questions?: Array<{ id: string; re?: string; inPane?: boolean; pending?: boolean }> },
  now: number,
  config: ReminderConfig,
): Array<{ line: string; question?: string }> {
  const { name, phase, order, questions = [] } = child;
  const active = new Map<string, { after: number; question?: string; line: (waitedMs: number) => string }>();
  // v2 children: one reminder per unanswered `q-N`; v1 children: one per order.
  if (phase === "question" && questions.length) {
    for (const { id, re, inPane, pending } of questions) {
      // A2-26: not in the lead's session yet (the lead is busy): its clock starts once it is.
      if (pending) continue;
      const ids = `${id}${re ? ` (re ${re})` : ""}`;
      active.set(`question:${id}`, {
        after: config.questionMs,
        question: id,
        // The lead's model already has the question: the line says so (A2-26).
        line: (waited) => inPane
          ? `Reminder: "${name}" has waited ${Math.floor(waited / 60_000)}m for an answer to ${ids}.`
          : `Reminder: "${name}" still waits for your answer to ${ids}, delivered to you ${Math.floor(waited / 60_000)}m ago. Reply with subagent_message({ name: "${name}", kind: "answer", re: "${id}", message: "…" }).`,
      });
    }
  } else if (phase === "question") {
    active.set(`question:${order ?? ""}`, {
      after: config.questionMs,
      line: (waited) => `Reminder: "${name}" has waited ${Math.floor(waited / 60_000)}m for an answer${order ? ` (re ${order})` : ""}.`,
    });
  }
  // A child waiting on a question is covered by the question reminder; an unknown phase is not idle.
  if (order && phase && phase !== "working" && phase !== "question") {
    active.set(`order:${order}`, {
      after: config.orderMs,
      line: () => `Reminder: "${name}" is idle with order ${order} open and no report. Check its pane or send a follow-up.`,
    });
  }
  for (const key of clocks.keys()) if (!active.has(key)) clocks.delete(key);
  const due: Array<{ line: string; question?: string }> = [];
  for (const [key, { after, question, line }] of active) {
    let clock = clocks.get(key);
    if (!clock) clocks.set(key, (clock = { since: now, fired: false }));
    if (!clock.fired && now - clock.since >= after) {
      clock.fired = true;
      due.push({ line: line(now - clock.since), ...(question ? { question } : {}) });
    }
  }
  return due;
}

/** True while a reminded condition still holds (widget `⏰`). */
export function hasActiveReminder(clocks: ReminderClocks | undefined): boolean {
  return !!clocks && [...clocks.values()].some((clock) => clock.fired);
}
