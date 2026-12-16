import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Who should answer a child's question: the orchestrator itself, or the user (in the child's pane; via the orchestrator when headless). */
export type QuestionAudience = "orchestrator" | "user";

/** `ask_question` payload in `.ask.d/`: `id` (`q-N`), `re` (the open order), `audience` and optional choices. */
export type QueuedQuestion = {
  v: 2;
  id: string;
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

/** One inbox line (v2 only). */
/** `pane` (TG-5 rv-36): an answer for a question asked in the child's pane (from Telegram): it answers that dialog, or is dropped once the dialog was settled; never a model message. */
/** `pane`: an answer for a question open in the child's own pane; `from`: where it came from when not Telegram (TG-7 M2). */
export type InboxMessage = { v?: 2; id?: string; kind: MessageKind; re?: string; text: string; pane?: true; from?: "miniapp" };

/** Child → parent payloads in `.reports/`: an ack, a terminal report, or a takeover notice. */
export type OrderAck = { v: 2; re: string; state: "accepted" };

export const REPORT_STATUSES = ["done", "blocked", "partial", "cancelled", "failed", "unknown"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
/** Fields the child extracts from its report prose (P-7). Absent values ("none", "n/a") are undefined. */
export type ReportFields = {
  status: ReportStatus;
  contractChanges?: string;
  /** The `Verification:` line: what the child ran (the gate's reviewer task). */
  verification?: string;
  /** RQ-1: the `Invariants:` claims, as written (an `n/a` kept): the gate's reviewer task. */
  invariants?: string;
  branch?: string;
  commit?: string;
  openQuestions?: string;
};

export type OrderReport = {
  v: 2;
  re?: string;
  state: "report";
  status?: "cancelled" | "unknown-order";
  report: string;
  aborted: boolean;
  /** Structured fields of the terminal report; missing from cancel/unknown-order closes. */
  fields?: ReportFields;
  /** A2-25: a report the human's own turn produced after a non-done report on `re`; it replaces that report. */
  followUp?: true;
  /** RX-1: this child's report number, 1, 2, … (queueReport); missing from older children. */
  seq?: number;
};
/** Display-only notice that the human took over a child during an open order (P-10). Not terminal. */
export type OrderTakeover = { v: 2; re: string; state: "takeover"; report: string };
/**
 * Display-only notes about a `user` question the child asks in its own pane (U-8):
 * `asked-user` when the dialog opens, `user-answered` when it closes. Never the answer itself (A2-2):
 * it stays in the child's own transcript.
 */
export type UserQuestionNote =
  | { v: 2; re?: string; state: "asked-user"; id: string; question: string; report: string; options?: string[] }
  | { v: 2; re?: string; state: "user-answered"; id: string; question: string; status: "answered" | "cancelled"; report: string; via?: "lead"; from?: "miniapp" };

/** The note line, from the id, order, question and status only: any other field a child sends is ignored. */
export function userQuestionLine(note: UserQuestionNote): string {
  const what = note.state === "asked-user" ? "asks YOU in its pane" : note.status === "cancelled" ? "cancelled" : "answered";
  return `${what} ${note.id}${note.re ? ` (re ${note.re})` : ""}: ${note.question}`;
}
/**
 * Inbox messages a starting child will not run, for the child and the lead: taken
 * but not deleted by a previous run (`maybe-delivered`: it can't tell whether they
 * reached the model), or left by a pre-upgrade version (`pre-upgrade`: archived).
 */
export type InboxNote = { v: 2; state: "maybe-delivered" | "pre-upgrade"; ids: string[]; report: string };
/**
 * A closed child's terminal message (close note or result card), written by the lead before the close consumes
 * its inbox and orders, or before it is first sent (A2-6), so it outlives a lost send. Only these two types load back.
 */
export type CloseEnvelope = { v: 2; state: "closed"; customType: "subagent_undelivered" | "subagent_result" | "subagent_review"; triggerTurn: boolean; report: string; details: Record<string, unknown>; cleanup?: ClosePlan };
/**
 * What a close does once its message is saved (A2-6): move the inbox `files` (their raw `lines`) to
 * `undelivered`, mark `archives` listed, close `orders`. Every step can run again; a later close skips what it names.
 */
export type ClosePlan = { undelivered?: string; lines: string[]; files: string[]; archives: string[]; orders: string[] };
/** CH-1: a shell call the child's default timeout ended after `seconds`: one Feed event in the lead, nothing for its model. */
export type ShellTimeoutNote = { v: 2; state: "shell-timeout"; seconds: number; report: string };
/** CX-1: why a child's compaction failed, as the Feed says it; Pi's own text stays in the child's pane. `stuck`: past its deadline and not cancelled yet. */
export const COMPACT_FAILURES = ["model error", "timed out", "cancelled", "failed", "stuck"] as const;
export type CompactFailure = (typeof COMPACT_FAILURES)[number];
/** CX-1: the child compacted its context between orders (`before` → about `after` tokens), or failed to (`reason`): one Feed event in the lead. */
export type CompactedNote = { v: 2; state: "compacted"; before: number; after?: number; reason?: CompactFailure; report: string };
export type ReportPayload = OrderAck | OrderReport | OrderTakeover | UserQuestionNote | InboxNote | CloseEnvelope | ShellTimeoutNote | CompactedNote;

/** Parse one inbox line; null for blank, malformed, text-less, or non-v2 lines. */
export function parseInboxLine(line: string): InboxMessage | null {
  if (!line.trim()) return null;
  let raw: any;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw?.v !== 2 || typeof raw.text !== "string") return null;
  const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const kind: MessageKind = MESSAGE_KINDS.includes(raw.kind) ? raw.kind : "order";
  const id = str(raw.id);
  const re = str(raw.re);
  if (kind === "cancel" ? !re : !raw.text.trim()) return null;
  return { v: 2, ...(id ? { id } : {}), kind, ...(re ? { re } : {}), text: raw.text, ...(kind === "answer" && re && raw.pane === true ? { pane: true as const, ...(raw.from === "miniapp" ? { from: "miniapp" as const } : {}) } : {}) };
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

/**
 * A child's repo: its git common dir, shared by every worktree and subfolder of one repo.
 * Outside git, the path with a flock worktree (`<repo>/.worktrees/<intent>`) cut.
 */
function repoOf(cwd: string): string {
  try {
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    return realpathSync(resolve(cwd, common));
  } catch {
    return cwd.replace(/[\\/]\.worktrees[\\/].*$/, "").replace(/[\\/]+$/, "");
  }
}

export type ConsumerCandidate = { name: string; cwd?: string; closed?: boolean };

/** Who may consume a provider's contract change: the session's other children whose cwd exists, outside the provider's repo. */
export function contractConsumers(provider: { name: string; cwd?: string }, children: ConsumerCandidate[]): ConsumerCandidate[] {
  const candidates = children.filter((child) => child.name !== provider.name && child.cwd && existsSync(child.cwd));
  const repo = candidates.length && provider.cwd ? repoOf(provider.cwd) : undefined;
  return candidates.filter((child) => !repo || repoOf(child.cwd!) !== repo);
}

/**
 * A `Contract changes:` value that says nothing crosses the repo: `internal: …` (repo/ops profiles), or from older children
 * `internal only …`, `none outside …`, `no change crosses …`. A marker is a whole word: `InternalOddsV2 …`, `internal_api …`,
 * `internal-events …` or `internal.OddsEvent …` name a contract and do cross (RL-1 rv-9).
 */
export const isInternalContract = (text: string) => /^(internal|none outside|no change crosses)(?![\w/-]|\.\w)/i.test(text.trim());

const MAX_LISTED_CONSUMERS = 5;

/** The lead model's note under a report with contract changes: at most 3 lines, at most 5 candidates named. */
export function contractRelayNote(consumers: ConsumerCandidate[]): string {
  const listed = consumers.slice(0, MAX_LISTED_CONSUMERS).map(({ name, cwd, closed }) => `${name} (${closed ? "closed" : "live"}${cwd ? `, ${cwd}` : ""})`);
  const more = consumers.length - listed.length;
  const list = [...listed, ...(more ? [`+${more} more`] : [])].join(", ");
  return [
    "Contract changes reported: pass them verbatim into each consumer's work order.",
    list ? `Candidate consumers (other repos, this session): ${list}.` : "Candidate consumers: none in this session yet; spawn one per consumer repo.",
    ...(consumers.some((child) => child.closed) ? ["A closed one reopens when you message it with subagent_message."] : []),
  ].join("\n");
}

let sequence = 0;
let lastTs = 0;

/** Atomically add one JSON payload to a queue dir; files sort in write order. Returns the file. */
export function enqueue(dir: string, payload: unknown): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A clock step back must not sort a later write first.
  lastTs = Math.max(Date.now(), lastTs);
  const file = join(dir, `${lastTs}-${String(sequence++).padStart(12, "0")}-${randomUUID()}.json`);
  writeAtomic(file, JSON.stringify(payload));
  return file;
}

/** Write `file` via `${file}.tmp` and a rename, so readers never see it half written; a failed write leaves no temp file. */
export function writeAtomic(file: string, data: string): void {
  try {
    writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch (error) {
    try {
      unlinkSync(`${file}.tmp`);
    } catch {}
    throw error;
  }
}

export function queuedFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((file) => file.endsWith(".json")).sort().map((file) => join(dir, file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function queueReport(sessionFile: string, payload: ReportPayload): void {
  enqueue(`${sessionFile}.reports`, (payload as OrderReport).state === "report" ? { ...payload, seq: nextReportSeq(sessionFile) } : payload);
}

/**
 * RX-1: the number of the latest report the child wrote, counted in `${sessionFile}.report-seq` so it survives a reload or
 * a restart of the child; 0 before its first. The lead reads it to stamp what it sends with the report it answers.
 */
export function readReportSeq(sessionFile: string): number {
  try {
    return Number(readFileSync(`${sessionFile}.report-seq`, "utf8")) || 0;
  } catch {
    return 0;
  }
}

/** The counter goes up before the report is queued, so a lead reading it in between counts the report as written. */
function nextReportSeq(sessionFile: string): number {
  const seq = readReportSeq(sessionFile) + 1;
  try {
    writeAtomic(`${sessionFile}.report-seq`, String(seq));
  } catch {} // The report must still go out; a number used twice only keeps a reply longer (calm).
  return seq;
}

export function isOrderAck(payload: ReportPayload): payload is OrderAck {
  return (payload as OrderAck).state === "accepted";
}

export function isTakeover(payload: ReportPayload): payload is OrderTakeover {
  return (payload as OrderTakeover).state === "takeover";
}

export function isShellTimeout(payload: ReportPayload): payload is ShellTimeoutNote {
  const { state, seconds } = payload as ShellTimeoutNote;
  return state === "shell-timeout" && Number.isInteger(seconds) && seconds > 0;
}

export function isCompacted(payload: ReportPayload): payload is CompactedNote {
  const { state, before } = payload as CompactedNote;
  return state === "compacted" && Number.isFinite(before);
}

export function isInboxNote(payload: ReportPayload): payload is InboxNote {
  const { state } = payload as InboxNote;
  return state === "maybe-delivered" || state === "pre-upgrade";
}

export function isUserQuestionNote(payload: ReportPayload): payload is UserQuestionNote {
  const { state, id } = payload as UserQuestionNote;
  return (state === "asked-user" || state === "user-answered") && typeof id === "string" && !!id;
}

export function isCloseEnvelope(payload: ReportPayload): payload is CloseEnvelope {
  const { state, details, customType } = payload as CloseEnvelope;
  return state === "closed" && (customType === "subagent_undelivered" || customType === "subagent_result" || customType === "subagent_review") && !!details && typeof details === "object";
}

/**
 * Hand each queued report to `deliver`, oldest first. Its file is deleted
 * afterwards unless `deliver` returns false: then the caller deletes it once
 * the payload took effect (see orders.ts handOff).
 */
export function deliverReports(sessionFile: string, deliver: (payload: ReportPayload, file: string) => boolean | unknown): void {
  for (const file of queuedFiles(`${sessionFile}.reports`)) {
    let payload: any;
    try {
      payload = JSON.parse(readFileSync(file, "utf8"));
    } catch {}
    const ack = payload?.state === "accepted" && typeof payload.re === "string";
    if (payload?.v !== 2 || (!ack && typeof payload.report !== "string")) {
      // Keep it for inspection, but out of the queue: re-reading it every tick would stall later reports.
      try { renameSync(file, `${file}.rejected`); } catch {}
      continue;
    }
    if (deliver(payload, file) !== false) unlinkSync(file);
  }
}

export function queueQuestion(sessionFile: string, payload: QueuedQuestion): void {
  enqueue(`${sessionFile}.ask.d`, payload);
}

/**
 * Deliver queued `ask_question` payloads in order. Malformed, non-v2, id-less or
 * question-less files are dropped so they never block the queue. A delivered
 * file is deleted unless `deliver` returns false, as in deliverReports.
 */
export function deliverQuestions(sessionFile: string, deliver: (payload: QueuedQuestion, file: string) => boolean | unknown): void {
  for (const file of queuedFiles(`${sessionFile}.ask.d`)) {
    let payload: any;
    try {
      payload = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
    }
    const valid = payload?.v === 2 && typeof payload.id === "string" && payload.id && typeof payload.question === "string" && payload.question;
    if (valid && deliver(payload, file) === false) continue;
    try {
      unlinkSync(file);
    } catch {}
  }
}
