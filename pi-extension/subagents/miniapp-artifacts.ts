import { parseReportFields } from "./child-report.ts";
import type { FlockEvent } from "./events.ts";
import { conversationArtifact } from "./miniapp-conversation.ts";
import { reportDiff, type ReportDiff } from "./report-diff.ts";
import type { ReviewRecord } from "./review.ts";
import type { OrderRecord } from "./state.ts";
import { ARTIFACT_MAX_BYTES, type Artifact, type FetchSpec, type DiffArtifact, type DiffFile, type ReportArtifact, type TimelineArtifact, type TimelineItem } from "../../miniapp/shared/snapshot.ts";
import { REDACTED, redactForRelay, redactThenCut, relayBytes } from "../telegram/snapshot-redact.ts";

/**
 * TG-7 M3: the artifacts a Mini App `fetch` asks for, built on the laptop: a report's diff (report-diff.ts: hardened
 * git, the child's checkout), a report's sections and a child's timeline (the event log, its reviews and order ledger).
 * Each request is checked against Pi's own data first: the child must be known, a diff's commit one of that child's
 * reports (or reviews), a report one of its events. Redaction is the relay door's (redactForRelay), on every string.
 */

export type { FetchSpec };
export type ArtifactSource = {
  /** The lead's flock event log, oldest first. */
  events: readonly FlockEvent[];
  /** The child is this session's (running, or in its name registry). */
  known: (child: string) => boolean;
  /** Where its diffs are made: its checkout, else the lead's repo. */
  checkout: (child: string) => string | undefined;
  reviews: (child: string) => readonly ReviewRecord[];
  orders: (child: string) => ReadonlyMap<string, OrderRecord> | undefined;
  /**
   * rv-44: the reports the review gate holds for the child (not delivered to the lead yet): their resolved sha, order,
   * branch, when held (the report's `eventAt`) and text. A pending review's report and diff come from these.
   */
  held?: (child: string) => ReadonlyArray<{ sha: string; re?: string; branch?: string; at: number; text: string }>;
  diff?: typeof reportDiff;
  /** MA-1: the lead's session branch (its conversation); none: a `conversation` is refused. */
  branch?: () => Parameters<typeof conversationArtifact>[0];
  /** MA-11: Peek: the child's pane, captured now (miniapp-pane.ts panePeek); none: a `pane` is refused. */
  pane?: (child: string, secrets: readonly (string | undefined)[]) => Promise<Built>;
};
export type Built = { artifact: Artifact } | { error: string };

/** What a diff artifact may hold: about 900 kB of lines (the relay takes 1 MB), each line cut at 2000 characters. */
const DIFF_BUDGET_BYTES = 900_000;
/** rv-44: the whole artifact, serialized and redacted as the relay gets it (UTF-8 bytes), stays under this. */
const ARTIFACT_BUDGET_BYTES = ARTIFACT_MAX_BYTES - 50_000;
const DIFF_MAX_LINES = 30_000;
const LINE_MAX = 2_000;
const GIT_MAX_BYTES = 1_500_000;

/**
 * `secrets` (rv-45): the upload's own (the relay secret, the bot token): every kind is redacted with them before any
 * cut, and measured with them as the relay gets it.
 */
export async function buildArtifact(spec: FetchSpec, src: ArtifactSource, options: { maxBytes?: number; signal?: AbortSignal; secrets?: readonly (string | undefined)[] } = {}): Promise<Built> {
  const secrets = options.secrets ?? [];
  if (spec.what === "conversation") return src.branch ? { artifact: conversationArtifact(src.branch(), { ...(spec.eventAt ? { before: spec.eventAt } : {}), secrets }) } : { error: "this Pi can't show its conversation" };
  // MA-11: a running child's pane only (panePeek refuses the rest), on request.
  if (spec.what === "pane") return src.pane ? src.pane(spec.child, secrets) : { error: "this Pi can't show a child's pane" };
  if (!src.known(spec.child)) return { error: `unknown child: ${spec.child}` };
  const mine = src.events.filter((event) => event.child === spec.child);
  const held = src.held?.(spec.child) ?? [];
  if (spec.what === "timeline") return { artifact: fitTimeline(redacted(timelineArtifact(spec.child, mine, src.reviews(spec.child), src.orders(spec.child)), secrets), secrets) };
  if (spec.what === "report") {
    const event = mine.find((item) => item.kind === "report" && item.ts === spec.eventAt);
    if (event) return { artifact: fitReport(redacted(reportArtifact(spec.child, event), secrets), secrets) };
    // rv-44: a report the gate holds, by when it was held; it stays undelivered to the lead.
    const waiting = held.find((item) => item.at === spec.eventAt);
    if (waiting) return { artifact: fitReport(redacted(reportArtifact(spec.child, { v: 1, ts: waiting.at, kind: "report", level: "info", child: spec.child, text: `${spec.child} reported${waiting.re ? ` on ${waiting.re}` : ""} · held for your review decision`, detail: waiting.text, commit: waiting.sha, ...(waiting.re ? { re: waiting.re } : {}) }), secrets), secrets) };
    return { error: "report unknown: it is no longer in the session's event log" };
  }
  // Only a commit of its own reports, reviews or held reports, and then Pi's own sha, never the app's text.
  const asked = (spec.commit ?? "").toLowerCase();
  const known = [...new Set([...mine.filter((event) => event.kind === "report" && event.commit).map((event) => event.commit!.toLowerCase()), ...src.reviews(spec.child).map((record) => record.sha.toLowerCase()), ...held.map((item) => item.sha.toLowerCase())])];
  const matches = asked.length >= 7 && /^[0-9a-f]+$/.test(asked) ? known.filter((sha) => sha.startsWith(asked) || asked.startsWith(sha)) : [];
  // rv-44: a prefix of two different commits is refused (a shorter record of the same commit is the same one).
  const distinct = matches.filter((sha) => !matches.some((other) => other !== sha && other.startsWith(sha)));
  if (distinct.length > 1) return { error: `commit ambiguous: ${asked.slice(0, 7)} matches more than one of ${spec.child}'s commits` };
  const commit = distinct[0];
  if (!commit) return { error: `commit unknown: ${asked.slice(0, 7)} isn't one of ${spec.child}'s reports` };
  const cwd = src.checkout(spec.child);
  if (!cwd) return { error: `checkout is gone: ${spec.child} has none on record` };
  const result = await (src.diff ?? reportDiff)(cwd, commit, { maxBytes: options.maxBytes ?? GIT_MAX_BYTES, signal: options.signal });
  if ("error" in result) return { error: /is gone/.test(result.error) ? `checkout is gone: ${result.error}` : /isn't a commit/.test(result.error) ? `commit unknown: ${result.error}` : result.error };
  return { artifact: diffArtifact(spec.child, commit, result, secrets) };
}

/** rv-45: every string as the door will make it (the upload's secrets by value, credentials), before anything is cut. */
const redacted = <T>(artifact: T, secrets: readonly (string | undefined)[]): T => JSON.parse(redactForRelay(JSON.stringify(artifact), secrets)) as T;

/** rv-45: a report over the budget as sent: its longest section halved (already redacted), until it fits. */
function fitReport(artifact: ReportArtifact, secrets: readonly (string | undefined)[]): ReportArtifact {
  while (relayBytes(artifact, secrets) > ARTIFACT_BUDGET_BYTES) {
    const longest = artifact.sections.reduce((max, section, i, all) => (section.text.length > all[max].text.length ? i : max), 0);
    const section = artifact.sections[longest];
    if (!section || section.text.length < 2) break;
    artifact = { ...artifact, truncated: true, sections: artifact.sections.map((item, i) => (i === longest ? { ...item, text: `${item.text.slice(0, Math.floor(item.text.length / 2)).replace(/[\uD800-\uDBFF]$/, "")}…` } : item)) };
  }
  return artifact;
}

/** rv-45: a timeline over the budget as sent: its oldest items go (a tenth at a time). */
function fitTimeline(artifact: TimelineArtifact, secrets: readonly (string | undefined)[]): TimelineArtifact {
  while (artifact.items.length && relayBytes(artifact, secrets) > ARTIFACT_BUDGET_BYTES) artifact = { ...artifact, truncated: true, items: artifact.items.slice(Math.ceil(artifact.items.length / 10)) };
  return artifact;
}

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
/** A line of a key's region: its JSON key name kept (`"private_key": "‹redacted›`), the rest redacted. */
const keyLineText = (content: string) => {
  const name = /^(\s*"?[\w-]*"?\s*[:=]\s*"?)-----BEGIN/.exec(content)?.[1];
  return `${name ?? ""}${REDACTED}`;
};

/** `git diff --numstat`: added and removed per file; a binary file is `-\t-`. */
export function parseNumstat(text: string): DiffArtifact["stat"] {
  return text.split("\n").filter(Boolean).flatMap((line) => {
    const match = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
    if (!match) return [];
    const binary = match[1] === "-" && match[2] === "-";
    return [{ file: match[3], added: binary ? 0 : Number(match[1]), removed: binary ? 0 : Number(match[2]), ...(binary ? { binary: true } : {}) }];
  });
}

/** `git diff` as files, hunks and lines (`+`, `-`, ` `); headers other than the hunk's are left out. Capped by lines and bytes. */
export function parseUnifiedDiff(text: string, { maxLines = DIFF_MAX_LINES, maxBytes = DIFF_BUDGET_BYTES, secrets = [] as readonly (string | undefined)[] } = {}): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: DiffFile["hunks"][number] | undefined;
  let lines = 0;
  let bytes = 0;
  let full = false;
  /** rv-44: inside a private key (BEGIN … until END, or the hunk's end if the patch was cut): every line redacted. */
  let inKey = false;
  for (const line of text.split("\n")) {
    const head = /^diff --git "?a\/(.*?)"? "?b\/(.*?)"?$/.exec(line);
    if (head) {
      file = { file: head[2], hunks: [] };
      hunk = undefined;
      files.push(file);
      continue;
    }
    if (!file) continue;
    if (/^Binary files .* differ$/.test(line) || line === "GIT binary patch") {
      file.binary = true;
      continue;
    }
    if (line.startsWith("@@")) {
      if (full) {
        file.truncated = true;
        continue;
      }
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      inKey = false;
      continue;
    }
    const t = line[0];
    if (!hunk || (t !== "+" && t !== "-" && t !== " ")) continue;
    if (full || lines >= maxLines || bytes >= maxBytes) {
      full = true;
      file.truncated = true;
      continue;
    }
    const content = line.slice(1);
    // A key's region: from the line that opens it (a PEM header, a JSON "private_key": "-----BEGIN…") to its END line.
    const opens = !inKey && PRIVATE_KEY_BEGIN.test(content) && !PRIVATE_KEY_END.test(content.slice(content.search(PRIVATE_KEY_BEGIN) + 10));
    if (opens) inKey = true;
    const keyLine = inKey;
    if (inKey && !opens && PRIVATE_KEY_END.test(content)) inKey = false;
    // Redacted whole before it is cut, so a cut never leaves half a secret; the door redacts it again.
    // rv-45: the upload's secrets too, by value.
    const s = keyLine ? keyLineText(content) : redactThenCut(content, secrets, LINE_MAX + 1);
    hunk.lines.push({ t, s });
    lines++;
    bytes += Buffer.byteLength(s) + 16;
  }
  return files;
}

function diffArtifact(child: string, commit: string, result: Exclude<ReportDiff, { error: string }>, secrets: readonly (string | undefined)[]): DiffArtifact {
  const stat = parseNumstat(result.numstat ?? "");
  const base = result.base ?? "";
  if (result.diff === undefined) return { kind: "diff", child, commit, base, stat, files: [], truncated: true, note: "diff too large (stat only)" };
  const files = parseUnifiedDiff(result.diff, { secrets });
  const truncated = files.some((file) => file.truncated);
  const artifact: DiffArtifact = { kind: "diff", child, commit, base, stat, files, ...(truncated ? { truncated: true, note: "diff too large: the first lines only" } : {}) };
  // rv-44: measured as the relay gets it (serialized, redacted, UTF-8), not in characters; too big: the stat only.
  if (relayBytes(artifact, secrets) > ARTIFACT_BUDGET_BYTES) return { kind: "diff", child, commit, base, stat, files: [], truncated: true, note: "diff too large (stat only)" };
  return artifact;
}

/** A report's labels (the `repo` profile's format) and its `#` headings start sections; what comes first has none. */
const LABEL = /^[ \t>*_+-]*(status|changes|contract changes|verification|invariants|branch\s*\/\s*commit|open questions)[*_]*[ \t]*:[ \t*_]*(.*)$/i;
const LABEL_NAMES: Record<string, string> = { status: "Status", changes: "Changes", "contract changes": "Contract changes", verification: "Verification", invariants: "Invariants", "branch/commit": "Branch/commit", "open questions": "Open questions" };

export function reportSections(text: string): Array<{ heading: string; text: string }> {
  const sections: Array<{ heading: string; lines: string[] }> = [{ heading: "", lines: [] }];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const label = fenced ? null : LABEL.exec(line);
    const heading = fenced ? null : /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (label) sections.push({ heading: LABEL_NAMES[label[1].toLowerCase().replace(/\s*\/\s*/, "/")] ?? label[1], lines: label[2].trim() ? [label[2].trim()] : [] });
    else if (heading) sections.push({ heading: heading[1], lines: [] });
    else sections.at(-1)!.lines.push(line);
  }
  return sections.map((section) => ({ heading: section.heading, text: section.lines.join("\n").trim() })).filter((section, i) => i > 0 || section.text);
}

function reportArtifact(child: string, event: FlockEvent): ReportArtifact {
  const body = event.detail ?? event.text;
  const fields = parseReportFields(body);
  return {
    kind: "report", child, at: event.ts, title: event.text, status: fields.status, sections: reportSections(body),
    ...(event.re ? { re: event.re } : {}), ...(fields.branch ? { branch: fields.branch } : {}),
    // The event's parsed commit, whole (TG-6b), before the text's.
    ...(event.commit ?? fields.commit ? { commit: event.commit ?? fields.commit } : {}),
  };
}

const TIMELINE_KIND: Partial<Record<FlockEvent["kind"], TimelineItem["kind"]>> = { order: "order", report: "report", review: "review", question: "question", answer: "answer" };

function timelineArtifact(child: string, events: readonly FlockEvent[], reviews: readonly ReviewRecord[], orders: ReadonlyMap<string, OrderRecord> | undefined): TimelineArtifact {
  // A review's events (started, verdict): its last one only.
  const lastReview = new Map(events.filter((event) => event.kind === "review" && event.re).map((event) => [event.re!, event]));
  const items = events.filter((event) => event.kind !== "review" || !event.re || lastReview.get(event.re) === event).map((event): TimelineItem => {
    const kind = TIMELINE_KIND[event.kind] ?? "note";
    const base = { at: event.ts, kind, ...(kind !== "note" && event.re ? { id: event.re } : {}), title: event.text };
    if (kind === "order") {
      const fixes = event.re ? orders?.get(event.re)?.fixes : undefined;
      return { ...base, ...(fixes ? { fixes } : {}), ...(event.meta ? { meta: event.meta } : {}) };
    }
    if (kind === "report") return { ...base, status: parseReportFields(event.detail ?? "").status, ...(event.commit ? { commit: event.commit } : {}) };
    if (kind === "review") {
      const record = reviews.find((review) => review.id === event.re);
      if (!record) return base;
      return { ...base, verdict: record.state === "done" ? record.verdict ?? "unknown" : record.state, p0: record.p0 ?? 0, p1: record.p1 ?? 0, commit: record.sha };
    }
    return base;
  });
  return { kind: "timeline", child, items };
}
