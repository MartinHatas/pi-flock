import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Who should answer a child's question: the orchestrator itself, or the user via the orchestrator. */
export type QuestionAudience = "orchestrator" | "user";

/** `ask_question` payload in `.ask.d/`. v2 adds `id` (`q-N`), `re` (the open order), `audience` and optional choices; v1 has only name/agent/question. */
export type QueuedQuestion = {
  v?: 2;
  id?: string;
  re?: string;
  audience?: QuestionAudience;
  name: string;
  agent: string;
  question: string;
  /** Choices for the answer (max 6); the user may still type their own. */
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
};

/** Protocol v2 message kinds sent from the orchestrator to a child's inbox. */
export const MESSAGE_KINDS = ["order", "answer", "info", "cancel"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** One inbox line. v1 lines (`{text}`) parse as an order without id. */
export type InboxMessage = { v?: 2; id?: string; kind: MessageKind; re?: string; text: string };

/** Child → parent payloads in `.reports/`: an ack, a terminal report, or a v1 report (no `v`). */
export type OrderAck = { v: 2; re: string; state: "accepted" };

export const REPORT_STATUSES = ["done", "blocked", "partial", "cancelled", "failed", "unknown"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
/** Fields the child extracts from its report prose (P-7). Absent values ("none", "n/a") are undefined. */
export type ReportFields = {
  status: ReportStatus;
  contractChanges?: string;
  branch?: string;
  commit?: string;
  openQuestions?: string;
};

export type OrderReport = {
  v?: 2;
  re?: string;
  state?: "report";
  status?: "cancelled" | "unknown-order";
  report: string;
  aborted: boolean;
  /** Structured fields of the terminal report; missing from v1 children and cancel/unknown-order closes. */
  fields?: ReportFields;
};
/** Display-only notice that the human took over a child during an open order (P-10). Not terminal. */
export type OrderTakeover = { v: 2; re: string; state: "takeover"; report: string };
export type ReportPayload = OrderAck | OrderReport | OrderTakeover;

/** Parse one inbox line; null for blank, malformed, or text-less lines. */
export function parseInboxLine(line: string): InboxMessage | null {
  if (!line.trim()) return null;
  let raw: any;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw?.text !== "string") return null;
  const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  if (raw.v !== 2) return raw.text.trim() ? { kind: "order", text: raw.text } : null;
  const kind: MessageKind = MESSAGE_KINDS.includes(raw.kind) ? raw.kind : "order";
  const id = str(raw.id);
  const re = str(raw.re);
  if (kind === "cancel" ? !re : !raw.text.trim()) return null;
  return { v: 2, ...(id ? { id } : {}), kind, ...(re ? { re } : {}), text: raw.text };
}

/** Messages from raw inbox JSONL; a malformed line is skipped, not the whole batch. */
export function parseInbox(raw: string): InboxMessage[] {
  return raw.split("\n").map(parseInboxLine).filter((message): message is InboxMessage => !!message);
}

/** One-line summary of report fields, e.g. `done · contract changes · branch x@abc1234`. */
export function formatReportChip(fields: ReportFields): string {
  const ref = fields.branch
    ? `branch ${fields.branch}${fields.commit ? `@${fields.commit.slice(0, 7)}` : ""}`
    : fields.commit ? `commit ${fields.commit.slice(0, 7)}` : "";
  return [fields.status, fields.contractChanges ? "contract changes" : "", ref, fields.openQuestions ? "open questions" : ""]
    .filter(Boolean)
    .join(" · ");
}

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

export function queueReport(sessionFile: string, payload: ReportPayload): void {
  enqueue(`${sessionFile}.reports`, payload);
}

export function isOrderAck(payload: ReportPayload): payload is OrderAck {
  return (payload as OrderAck).state === "accepted";
}

export function isTakeover(payload: ReportPayload): payload is OrderTakeover {
  return (payload as OrderTakeover).state === "takeover";
}

export function deliverReports(sessionFile: string, deliver: (payload: ReportPayload) => void): void {
  for (const file of queuedFiles(`${sessionFile}.reports`)) {
    const payload = JSON.parse(readFileSync(file, "utf8"));
    const ack = payload?.v === 2 && payload.state === "accepted" && typeof payload.re === "string";
    if (!ack && typeof payload?.report !== "string") continue;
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
