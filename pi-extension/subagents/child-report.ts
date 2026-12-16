/** Reading a finished child turn: its report text and fields, errors, and whether the session may exit. */
import { oneLine } from "./display.ts";
import { REPORT_STATUSES, type ReportFields, type ReportStatus } from "./reports.ts";

/**
 * Number of child subagents this session itself still has in flight.
 *
 * When this extension is loaded inside a subagent that can spawn its own
 * children (e.g. a worker delegating to scout/researcher), `index.ts` runs in
 * the same process and publishes a live count through a shared process-global
 * symbol. A subagent that spawns children and then writes a "waiting for
 * results" message would otherwise auto-exit the instant that turn ends —
 * killing the session before its children report back. Reading this count lets
 * `agent_end` keep the session open until every child has finished and its
 * result has been delivered.
 *
 * Returns 0 when the spawning tools aren't loaded (scout/researcher, or a
 * standalone session), so those agents auto-exit exactly as before.
 */
export function runningChildrenCount(): number {
  const fn = (globalThis as any)[Symbol.for("pi-subagents/running-children-count")];
  if (typeof fn !== "function") return 0;
  try {
    const n = fn();
    return typeof n === "number" && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function shouldAutoExitOnAgentEnd(messages: any[] | undefined): boolean {
  // Manual input should not strand an auto-exit subagent. If the latest agent
  // turn completed normally, close the session. Escape/abort still leaves it
  // open for inspection or another prompt.
  //
  // stopReason: "error" (e.g. exhausted retries on a provider overload) also
  // returns true — we want to shut down so the parent is woken up — but we
  // pair this with findLatestAssistantError() so the parent learns it was an
  // error, not a clean completion.
  if (messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.role === "assistant") {
        return msg.stopReason !== "aborted";
      }
    }
  }

  return true;
}

export interface SubagentErrorInfo {
  errorMessage: string;
  stopReason: "error";
  /** Errored assistant messages in a row at the end of the run (Pi's retries): 1 for a single error. */
  attempts: number;
}

/**
 * If the last assistant message in the turn ended with `stopReason: "error"`
 * (typically auto-retry exhausted on an overload / rate limit / server error),
 * return its error info so the parent orchestrator can surface a clear
 * failure instead of silently treating the run as completed.
 *
 * Returns `null` when the latest assistant turn completed normally or was
 * aborted by the user (handled separately by shouldAutoExitOnAgentEnd).
 */
export function findLatestAssistantError(
  messages: any[] | undefined,
): SubagentErrorInfo | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    if (msg.stopReason !== "error") return null;
    const raw = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
    let attempts = 1;
    for (let j = i - 1; j >= 0; j--) {
      if (messages[j]?.role !== "assistant") continue;
      if (messages[j].stopReason !== "error") break;
      attempts++;
    }
    return {
      errorMessage: raw || "Subagent agent loop ended with stopReason=error (no errorMessage field).",
      stopReason: "error",
      attempts,
    };
  }
  return null;
}

/** A failed turn's report text when the model wrote none: `model error: <first line>`, `(N attempts)` after retries. */
export function modelErrorText({ errorMessage, attempts }: SubagentErrorInfo): string {
  return `model error: ${oneLine(errorMessage.split("\n")[0])}${attempts > 1 ? ` (${attempts} attempts)` : ""}`;
}

/** Text of the latest assistant message in an agent_end `messages` array. */
export function lastAssistantText(messages: any[] | undefined): string {
  if (!messages) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    const content = msg.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
      return content
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("\n")
        .trim();
    }
    return "";
  }
  return "";
}

/**
 * rv-46: a work order's lines as its structure sees them: a line inside a ``` or ~~~ fence, or quoted (`>`), is blank, so
 * quoted text (a reviewer's note, code) can never start a section or be the Goal.
 */
export function structuralLines(text: string): string[] {
  let fence: string | undefined;
  return text.split(/\r?\n/).map((line) => {
    const mark = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (!fence || mark.startsWith(fence))) {
      fence = fence ? undefined : mark;
      return "";
    }
    return fence || /^[ \t]*>/.test(line) ? "" : line;
  });
}

/** Read the scoped objective from a work order, not the parent's overall goal. */
export function workOrderGoal(text: string): string {
  const match = structuralLines(text).join("\n").match(/^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?Goal(?::(?:\*\*)?|\*\*:)[ \t]*([^\r\n]+)/im);
  return (match?.[1] ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(0, 240);
}

/** A work-order section heading (`Goal:`, `## Scope`, `**Out of scope**:` …): a `#` heading or the name followed by a colon. RQ-1: Failure semantics is optional. */
const ORDER_SECTION = /^[ \t]*(#{1,6}[ \t]+)?(?:\*\*)?(goal|context|contract|failure semantics|scope|out of scope|acceptance)\b(?:\*\*)?[ \t]*(:)?(?:\*\*)?[ \t]*(.*)$/i;
const orderSection = (line: string) => {
  const match = ORDER_SECTION.exec(line);
  return match && (match[1] || match[3]) ? { name: match[2].toLowerCase(), rest: match[4] } : undefined;
};

/**
 * A work order's section `name` (`goal`, `acceptance`, …): the heading line's remainder and the lines up to the next
 * section (`anyHeading`: or any `#` heading, such as `## Findings`), at most `max` characters. Trimmed only after the
 * cut, so a heading right after an empty section still ends it (rv-41).
 */
export function workOrderSection(text: string, name: string, max = 1500, anyHeading = false): string {
  const lines = text.split(/\r?\n/);
  // rv-46: sections start only outside fences and quotes; their bodies keep both.
  const structure = structuralLines(text);
  const start = structure.findIndex((line) => orderSection(line)?.name === name);
  if (start < 0) return "";
  const body = [orderSection(structure[start])!.rest];
  for (const [i, line] of lines.entries()) {
    if (i <= start) continue;
    if (orderSection(structure[i]) || (anyHeading && /^[ \t]*#{1,6}[ \t]/.test(structure[i]))) break;
    body.push(line);
  }
  return body.join("\n").trim().slice(0, max);
}

/** The work order's Acceptance section, at most 1500 characters. */
export const workOrderAcceptance = (text: string): string => workOrderSection(text, "acceptance");

/** The `repo` profile's report labels by key, with their names as written. */
export const REPORT_LABELS = {
  status: "Status", changes: "Changes", "contract changes": "Contract changes", verification: "Verification", invariants: "Invariants",
  "branch/commit": "Branch/commit", "open questions": "Open questions",
} as const;
export type ReportLabel = keyof typeof REPORT_LABELS;
// A label line: indent, list or quote markers (`- `, `* `, `> `), bold or italics, the label, a colon and its value.
const REPORT_LABEL = /^([ \t]*)((?:[-+>][ \t]*|\*[ \t]+)*)[*_]*(status|changes|contract changes|verification|invariants|branch\s*\/\s*commit|open questions)[*_]*[ \t]*:[ \t*_]*(.*)$/i;
/** One report line as scanReport sees it: the label it starts (`rest`: its value on that line), else the `#` heading it is, outside a fence. */
export type ReportLine = { label?: { key: ReportLabel; rest: string }; heading?: string };

/**
 * rv-65: the one reading of a report's structure, for the lead's fields (parseReportFields), the Mini App's sections
 * (miniapp-artifacts.ts) and the timeline's highlights, so they never disagree. Labels count anywhere, fences included
 * (a report written inside a fence); `Invariants:` only at the report's own level, the first label's indent and
 * bullet, so a `- Invariants:` bullet nested in another field (an older report's contract) stays that field's text.
 * A heading is a `#` line outside a fence.
 */
export function scanReport(text: string): ReportLine[] {
  let fenced = false;
  let level: string | undefined;
  return text.split(/\r?\n/).map((line) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return {};
    }
    const match = REPORT_LABEL.exec(line);
    if (match) {
      const at = `${match[1].replace(/\t/g, "  ").length}${match[2].trim() ? "-" : ""}`;
      level ??= at;
      const key = match[3].toLowerCase().replace(/\s*\/\s*/, "/").replace(/\s+/g, " ") as ReportLabel;
      if (key !== "invariants" || at === level) return { label: { key, rest: match[4] } };
    }
    const heading = fenced ? undefined : /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
    return heading ? { heading } : {};
  });
}

/** The label section each report line is in (undefined before the first label): the timeline's highlights. */
export function reportLineLabels(text: string): Array<ReportLabel | undefined> {
  let section: ReportLabel | undefined;
  return scanReport(text).map(({ label }) => (section = label?.key ?? section));
}

const NONE_VALUES = new Set(["none", "n/a", "na"]);
// First words of a branch/commit value that are not a branch (`uncommitted`, `HEAD, …`).
const NOT_BRANCH = new Set(["uncommitted", "unchanged", "head", "none"]);

/** Value without markdown wrapping; undefined for empty, "none" or "n/a". */
function fieldValue(raw: string | undefined): string | undefined {
  const value = (raw ?? "").trim().replace(/^[*_]+|[*_]+$/g, "").trim();
  const bare = value.replace(/^[`"']+|[`"'.]+$/g, "").toLowerCase();
  // "none. If you want…" or "n/a (read-only)" still mean none.
  const lead = bare.match(/^(none|n\/a|na)(?=$|[\s.,;:(—-])/)?.[1];
  return value && !NONE_VALUES.has(bare) && !lead ? value : undefined;
}

/**
 * Split a `Branch/commit:` value. The strict `<branch>@<sha>` form the profiles ask for wins
 * (`feature/x@abc1234`). Older children write free text like `feature/x @ abc1234` or
 * `abc1234 on main (uncommitted)`; for those the branch is taken by position: the first word
 * when it looks like a ref (has a `/` or is followed by `,`, `@` or the end), else the word
 * before `@`, else the word after `on`/`branch`. The commit is the sha after `head`, else the first sha.
 */
function parseRef(value: string | undefined): Pick<ReportFields, "branch" | "commit"> {
  const text = (value ?? "").replace(/[`*]/g, "");
  const strict = text.trim().match(/^(\S+)@([0-9a-f]{7,40})\b/i);
  if (strict) return { branch: strict[1], commit: strict[2] };
  const isSha = (token: string) => /^(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/i.test(token);
  const tokens = text.split(/[\s,;@()]+/).map((token) => token.replace(/[:.]+$/, "")).filter(Boolean);
  const head = tokens.findIndex((token, i) => token.toLowerCase() === "head" && isSha(tokens[i + 1] ?? ""));
  const commit = head >= 0 ? tokens[head + 1] : tokens.find(isSha);
  const branch = [
    text.match(/^\s*([\w.-]*\/[\w./-]*|[\w./-]+(?=\s*(?:[,;@]|$)))/)?.[1],
    text.match(/([\w./-]+)\s*@/)?.[1],
    text.match(/\b(?:on|branch)\s+(?:branch\s+)?([\w./-]+)/i)?.[1],
  ].map((candidate) => candidate?.replace(/[.]+$/, ""))
    .find((candidate) => candidate && !isSha(candidate) && !NOT_BRANCH.has(candidate.toLowerCase()));
  return { ...(branch ? { branch } : {}), ...(commit ? { commit } : {}) };
}

/**
 * Structured fields from a report in the `repo` format (`Status:`, `Contract changes:`,
 * `Branch/commit:`, `Open questions:`, `Invariants:`), structured by scanReport. Tolerates bold labels, bullets and
 * quotes; a value continues on following lines until the next known label, a code fence, a heading, or a blank line
 * after content (`Invariants:`: blank lines and fences kept, up to the next label or heading). The first occurrence of a
 * label wins.
 */
export function parseReportFields(report: string): ReportFields {
  const values = new Map<ReportLabel, string[]>();
  let current: string[] | undefined;
  let key: ReportLabel | undefined;
  const scanned = scanReport(report);
  for (const [i, line] of report.split(/\r?\n/).entries()) {
    const { label, heading } = scanned[i];
    if (label) {
      key = label.key;
      current = values.has(key) ? undefined : [label.rest];
      if (current) values.set(key, current);
    } else if (key === "invariants") {
      // rv-65: its claims may be bullets apart; it runs to the next label or heading.
      if (heading) current = undefined;
      else current?.push(line);
    } else if (/^\s*(```|#)/.test(line) || (!line.trim() && current?.some((part) => part.trim()))) {
      current = undefined;
    } else {
      current?.push(line);
    }
  }
  const get = (name: ReportLabel) => fieldValue(values.get(name)?.join("\n"));
  const word = (values.get("status")?.[0] ?? "").match(/^[a-z-]+/i)?.[0]?.toLowerCase();
  const status: ReportStatus = (REPORT_STATUSES as readonly string[]).includes(word ?? "") ? word as ReportStatus : "unknown";
  const contractChanges = get("contract changes");
  const openQuestions = get("open questions");
  const verification = get("verification");
  // RQ-1: kept even when it is only "n/a": the reviewer flags an invariant that applies.
  const invariants = values.get("invariants")?.join("\n").trim().replace(/^[*_]+|[*_]+$/g, "").trim();
  return {
    status,
    ...(contractChanges ? { contractChanges } : {}),
    ...(verification ? { verification } : {}),
    ...(invariants ? { invariants } : {}),
    ...parseRef(get("branch/commit")),
    ...(openQuestions ? { openQuestions } : {}),
  };
}

/** RX-1: a report in one line: the first line of its Open questions, else its first line besides the Status line; bullets and bold dropped. */
export function reportGist(report: string): string | undefined {
  const questions = parseReportFields(report).openQuestions;
  const lines = (questions ?? report).split(/\r?\n/).map((line) => line.replace(/\*\*/g, "").replace(/^\s*(?:[-*+>]|#+|\d+\.)\s*/, "").trim());
  return lines.find((line) => line && !line.startsWith("```") && (questions || !/^status\s*:/i.test(line)));
}

/** True when a report's first `Status:` line says done (markdown emphasis and list bullets tolerated). */
export function reportSaysDone(report: string): boolean {
  return parseReportFields(report).status === "done";
}
