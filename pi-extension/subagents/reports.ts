import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type QueuedQuestion = { name: string; agent: string; question: string };

let sequence = 0;

/** Atomically add one JSON payload to a queue dir; files sort in write order. */
function enqueue(dir: string, payload: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${Date.now()}-${String(sequence++).padStart(12, "0")}-${randomUUID()}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify(payload), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

function queuedFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((file) => file.endsWith(".json")).sort().map((file) => join(dir, file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function queueReport(sessionFile: string, payload: { report: string; aborted: boolean }): void {
  enqueue(`${sessionFile}.reports`, payload);
}

export function deliverReports(sessionFile: string, deliver: (payload: { report: string; aborted: boolean }) => void): void {
  for (const file of queuedFiles(`${sessionFile}.reports`)) {
    const payload = JSON.parse(readFileSync(file, "utf8"));
    if (typeof payload.report !== "string") continue;
    deliver(payload);
    unlinkSync(file);
  }
}

export function queueQuestion(sessionFile: string, payload: QueuedQuestion): void {
  enqueue(`${sessionFile}.ask.d`, payload);
}

/**
 * Deliver queued `ask_question` payloads in order, plus a legacy single
 * `${sessionFile}.ask` file from children launched by an older parent build.
 * Malformed or question-less files are dropped so they never block the queue.
 */
export function deliverQuestions(sessionFile: string, deliver: (payload: QueuedQuestion) => void): void {
  for (const file of [`${sessionFile}.ask`, ...queuedFiles(`${sessionFile}.ask.d`)]) {
    let payload: any;
    try {
      payload = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
    }
    try {
      unlinkSync(file);
    } catch {}
    if (typeof payload?.question === "string" && payload.question) deliver(payload);
  }
}
