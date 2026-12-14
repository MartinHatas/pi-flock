import { parseReportFields } from "./child-report.ts";
import type { FlockEvent } from "./events.ts";
import { reportDiff, type ReportDiff } from "./report-diff.ts";
import type { ReviewRecord } from "./review.ts";
import type { OrderRecord } from "./state.ts";
import type { Artifact, DiffArtifact, DiffFile, ReportArtifact, TimelineArtifact, TimelineItem } from "../../miniapp/shared/snapshot.ts";

/**
 * TG-7 M3: the artifacts a Mini App `fetch` asks for, built on the laptop: a report's diff (report-diff.ts: hardened
 * git, the child's checkout), a report's sections and a child's timeline (the event log, its reviews and order ledger).
 * Each request is checked against Pi's own data first: the child must be known, a diff's commit one of that child's
 * reports (or reviews), a report one of its events. Redaction is the relay door's (redactForRelay), on every string.
 */

export type FetchSpec = { what: "diff" | "report" | "timeline"; child: string; commit?: string; eventAt?: number };
export type ArtifactSource = {
  /** The lead's flock event log, oldest first. */
  events: readonly FlockEvent[];
  /** The child is this session's (running, or in its name registry). */
  known: (child: string) => boolean;
  /** Where its diffs are made: its checkout, else the lead's repo. */
  checkout: (child: string) => string | undefined;
  reviews: (child: string) => readonly ReviewRecord[];
  orders: (child: string) => ReadonlyMap<string, OrderRecord> | undefined;
  diff?: typeof reportDiff;
};
export type Built = { artifact: Artifact } | { error: string };

/** What a diff artifact may hold: about 900 kB of lines (the relay takes 1 MB), each line cut at 2000 characters. */
const DIFF_BUDGET_BYTES = 900_000;
const DIFF_MAX_LINES = 30_000;
const LINE_MAX = 2_000;
const GIT_MAX_BYTES = 1_500_000;

export async function buildArtifact(spec: FetchSpec, src: ArtifactSource, options: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Built> {
  if (!src.known(spec.child)) return { error: `unknown child: ${spec.child}` };
  const mine = src.events.filter((event) => event.child === spec.child);
  if (spec.what === "timeline") return { artifact: timelineArtifact(spec.child, mine, src.reviews(spec.child), src.orders(spec.child)) };
  if (spec.what === "report") {
    const event = mine.find((item) => item.kind === "report" && item.ts === spec.eventAt);
    return event ? { artifact: reportArtifact(spec.child, event) } : { error: "report unknown: it is no longer in the session's event log" };
  }
  // Only a commit of its own reports or reviews, and then Pi's own whole sha, never the app's text.
  const asked = (spec.commit ?? "").toLowerCase();
  const known = [...mine.filter((event) => event.kind === "report" && event.commit).map((event) => event.commit!), ...src.reviews(spec.child).map((record) => record.sha)];
  const commit = asked.length >= 7 && /^[0-9a-f]+$/.test(asked) ? known.find((sha) => sha.toLowerCase().startsWith(asked)) : undefined;
  if (!commit) return { error: `commit unknown: ${asked.slice(0, 7)} isn't one of ${spec.child}'s reports` };
  const cwd = src.checkout(spec.child);
  if (!cwd) return { error: `checkout is gone: ${spec.child} has none on record` };
  const result = await (src.diff ?? reportDiff)(cwd, commit, { maxBytes: options.maxBytes ?? GIT_MAX_BYTES, signal: options.signal });
  if ("error" in result) return { error: /is gone/.test(result.error) ? `checkout is gone: ${result.error}` : /isn't a commit/.test(result.error) ? `commit unknown: ${result.error}` : result.error };
  return { artifact: diffArtifact(spec.child, commit, result) };
}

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
export function parseUnifiedDiff(text: string, { maxLines = DIFF_MAX_LINES, maxBytes = DIFF_BUDGET_BYTES } = {}): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: DiffFile["hunks"][number] | undefined;
  let lines = 0;
  let bytes = 0;
  let full = false;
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
      continue;
    }
    const t = line[0];
    if (!hunk || (t !== "+" && t !== "-" && t !== " ")) continue;
    if (full || lines >= maxLines || bytes >= maxBytes) {
      full = true;
      file.truncated = true;
      continue;
    }
    const s = line.length - 1 > LINE_MAX ? `${line.slice(1, LINE_MAX + 1)}…` : line.slice(1);
    hunk.lines.push({ t, s });
    lines++;
    bytes += s.length + 16;
  }
  return files;
}

function diffArtifact(child: string, commit: string, result: Exclude<ReportDiff, { error: string }>): DiffArtifact {
  const stat = parseNumstat(result.numstat ?? "");
  const base = result.base ?? "";
  if (result.diff === undefined) return { kind: "diff", child, commit, base, stat, files: [], truncated: true, note: "diff too large (stat only)" };
  const files = parseUnifiedDiff(result.diff);
  const truncated = files.some((file) => file.truncated);
  return { kind: "diff", child, commit, base, stat, files, ...(truncated ? { truncated: true, note: "diff too large: the first lines only" } : {}) };
}

/** A report's labels (the `repo` profile's format) and its `#` headings start sections; what comes first has none. */
const LABEL = /^[ \t>*_+-]*(status|changes|contract changes|verification|branch\s*\/\s*commit|open questions)[*_]*[ \t]*:[ \t*_]*(.*)$/i;
const LABEL_NAMES: Record<string, string> = { status: "Status", changes: "Changes", "contract changes": "Contract changes", verification: "Verification", "branch/commit": "Branch/commit", "open questions": "Open questions" };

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
      return { ...base, ...(fixes ? { fixes } : {}) };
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
