import { humanIds, modelText, oneLine, shortModel } from "./display.ts";
import { REPORT_BADGES } from "./renderers.ts";
import type { ReportStatus } from "./reports.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { live, ownsSession } from "./state.ts";
import type { OrderMeta, RemoteEntry } from "../../miniapp/shared/snapshot.ts";

/**
 * DX-1: the lead's flock event log. Every message a child sends the lead, and every order, answer, info or cancel the
 * lead or the user sends a child, is one TUI-only `flock_event` entry (never sent to the model) and one entry in an
 * in-memory index, rebuilt from the session branch on session_start and session_tree. The dashboard's Feed and the
 * unread marks read only the index, never the session. DX-3: per child, `flock_seen` entries keep when the user last
 * looked at it. Lead only: a child never writes either.
 */

export type FlockEventKind = "report" | "result" | "review" | "gate" | "question" | "answer" | "order" | "info" | "status" | "undelivered" | "takeover" | "close" | "note" | "error" | "remote";
/** `envelope`: a report's handoff envelope (its file in the child's `.reports/`), so the feed opens that report, not its order's latest. */
/** `commit`: a report's parsed `Branch/commit:` sha, whole (TG-6b: the Telegram diff button's, never read back from `text`). */
/** `meta` (MA-2): an order made of diff comments in the Mini App. */
/** `remote` (MA-6): a `remote` event's audit entry (Telegram or the Mini App); no `child`, so it marks nothing unread. */
export type FlockEvent = { v: 1; ts: number; kind: FlockEventKind; level: "info" | "warn" | "error"; child?: string; re?: string; text: string; detail?: string; envelope?: string; commit?: string; meta?: OrderMeta; remote?: RemoteEntry };
export type FlockEventInput = Omit<FlockEvent, "v" | "ts"> & { ts?: number };

export const EVENT_ENTRY = "flock_event";
export const SEEN_ENTRY = "flock_seen";
/** Saved once in a branch whose flock messages predate the log: when the log started there. */
export const SINCE_ENTRY = "flock_events_since";
/** A chip: one line, at most this many characters. */
export const EVENT_TEXT_MAX = 120;

let events: FlockEvent[] = [];
/** Newest event per child, for the unread marks. */
const newest = new Map<string, number>();
const seen = new Map<string, number>();
/** Set when the branch has flock messages from before the log: the feed notes they are only in the timelines. */
let startedAt: number | undefined;

const isChild = () => !!process.env.PI_SUBAGENT_SESSION;

/** One line, at most EVENT_TEXT_MAX characters (a lone high surrogate is not left at the cut). */
export function chipText(text: string): string {
  const line = oneLine(text);
  return line.length <= EVENT_TEXT_MAX ? line : `${line.slice(0, EVENT_TEXT_MAX - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function index(event: FlockEvent): void {
  // Recorded in time order; one stamped earlier (an explicit `ts`) goes in its place.
  let at = events.length;
  while (at > 0 && events[at - 1].ts > event.ts) at--;
  if (at === events.length) events.push(event);
  else events = [...events.slice(0, at), event, ...events.slice(at)];
  if (event.child) newest.set(event.child, Math.max(newest.get(event.child) ?? 0, event.ts));
}

/** SC-2: `writer` (the session the work that ends here belongs to) is still the current one; a call with none is the current session's. */
const current = (writer: ExtensionAPI | null | undefined, what: string) => writer === undefined || ownsSession(writer, `${what} entry`);

/**
 * Record one event: a `flock_event` entry in the lead's session and the in-memory index; returns it. A child records nothing.
 * `writer` (SC-2): the session the work belongs to, for work that ends after an await; once another session is current
 * the event is dropped, index and Telegram included (the index is that session's now).
 */
export function recordEvent(e: FlockEventInput, writer?: ExtensionAPI | null): FlockEvent | undefined {
  if (isChild() || !current(writer, EVENT_ENTRY)) return;
  const { ts, kind, level, child, re, text, detail, envelope, commit, meta, remote } = e;
  const event: FlockEvent = { v: 1, ts: ts ?? Date.now(), kind, level, ...(child ? { child } : {}), ...(re ? { re } : {}), text: chipText(text), ...(detail?.trim() ? { detail: detail.trim() } : {}), ...(envelope ? { envelope } : {}), ...(commit ? { commit } : {}), ...(meta ? { meta } : {}), ...(remote ? { remote } : {}) };
  try {
    live.pi?.appendEntry(EVENT_ENTRY, event);
  } catch {} // Not saved: still in this session's feed.
  index(event);
  try {
    recorded?.(event);
  } catch {} // A listener's failure is its own.
  return event;
}

/** TG-4: hears each event as it is recorded (index.ts: the session's Telegram topic). */
let recorded: ((event: FlockEvent) => void) | undefined;
export const onEventRecorded = (listener: ((event: FlockEvent) => void) | undefined) => void (recorded = listener);

/** The current branch's events, oldest first. Cached: no session read. */
export function flockEvents(): readonly FlockEvent[] {
  return events;
}

const FLOCK_MESSAGES = new Set(["subagent_report", "subagent_result", "subagent_review", "flock_review", "subagent_question", "subagent_user_question", "subagent_status", "subagent_undelivered", "subagent_takeover", "subagent_inbox_note", "flock_user_message", "flock_ask_lead"]);

/** Rebuild the index and the seen marks from the session branch (session_start, session_tree). */
export function loadEvents(branch: readonly unknown[]): void {
  events = [];
  newest.clear();
  seen.clear();
  startedAt = undefined;
  let messages = false;
  for (const entry of branch as Array<{ type?: string; customType?: string; data?: any }>) {
    if (entry?.type === "custom_message" && FLOCK_MESSAGES.has(entry.customType ?? "")) messages = true;
    if (entry?.type !== "custom") continue;
    const data = entry.data;
    if (entry.customType === EVENT_ENTRY && data?.v === 1 && typeof data.ts === "number" && typeof data.text === "string") index(data);
    else if (entry.customType === SEEN_ENTRY && typeof data?.child === "string" && typeof data.ts === "number") seen.set(data.child, Math.max(seen.get(data.child) ?? 0, data.ts));
    else if (entry.customType === SINCE_ENTRY && typeof data?.since === "number") startedAt = data.since;
  }
  // No backfill: a branch with flock messages but no log yet starts it now, and says so once and for all.
  if (messages && !events.length && startedAt === undefined && !isChild()) {
    startedAt = Date.now();
    try {
      live.pi?.appendEntry(SINCE_ENTRY, { v: 1, since: startedAt });
    } catch {}
  }
}

/** When the log started, if the branch has flock messages from before it (`(events before <date> are in each child's timeline)`). */
export function eventsStartedAt(): number | undefined {
  return startedAt;
}

/** When the user last looked at `child` (DX-3); undefined: never. */
export function lastSeen(child: string): number | undefined {
  return seen.get(child);
}

/** The user has seen `child` up to `ts`: saved in a `flock_seen` entry, so it survives /reload. */
export function markSeen(child: string, ts = Date.now(), writer?: ExtensionAPI | null): void {
  if (isChild() || ts <= (seen.get(child) ?? -Infinity) || !current(writer, SEEN_ENTRY)) return;
  seen.set(child, ts);
  try {
    live.pi?.appendEntry(SEEN_ENTRY, { v: 1, child, ts });
  } catch {}
}

/** rv-58: `child`'s newest event time (what unread compares with its lastSeen). */
export function newestEvent(child: string): number | undefined {
  return newest.get(child);
}

/** `child` has events newer than its lastSeen. */
export function hasUnread(child: string): boolean {
  return (newest.get(child) ?? 0) > (seen.get(child) ?? 0);
}

/** Children with unread events. */
export function unreadChildren(): string[] {
  return [...newest.keys()].filter(hasUnread);
}

/** HL-1: mark every child with unread events seen up to now (or its newest event, if later); returns how many. */
export function markAllSeen(now = Date.now(), writer?: ExtensionAPI | null): number {
  if (!current(writer, SEEN_ENTRY)) return 0;
  const unread = unreadChildren();
  for (const child of unread) markSeen(child, Math.max(now, newest.get(child) ?? 0));
  return unread.length;
}

// ── Messages to the lead → events ──

type Message = { customType: string; content: unknown; details?: any };
const ids = (text: string) => humanIds(text);
const body = (content: string) => content.slice(content.indexOf(":\n\n") + 3);
/** `Sub-agent "api": <rest>` → `<rest>`. */
const unprefixed = (content: string) => content.replace(/^Sub-agent "[^"]*"(?: \([^)]*\))?:\s*/, "");
const short = (sha: string) => sha.slice(0, 7);

/** The event for a message sent to the lead; undefined for one that isn't a flock message. */
export function messageEvent(message: Message): FlockEventInput | undefined {
  const d = message.details ?? {};
  const content = typeof message.content === "string" ? message.content : "";
  const name: string | undefined = typeof d.name === "string" ? d.name : undefined;
  const who = name ?? "child";
  switch (message.customType) {
    case "subagent_report": {
      const status: ReportStatus = d.fields?.status ?? (d.status === "cancelled" ? "cancelled" : "unknown");
      const glyph = (REPORT_BADGES[status] ?? REPORT_BADGES.unknown).glyph;
      const on = d.re ? ` on ${ids(d.re)}` : "";
      const level = status === "failed" ? "error" : status === "blocked" ? "warn" : "info";
      const envelope = typeof d.envelope === "string" ? d.envelope : undefined;
      if (d.late) return { kind: "report", level: "info", child: name, re: d.re, envelope, text: `${who} ${glyph} late report${on}, ignored: already closed`, detail: body(content) };
      const word = d.fields?.status ?? d.status ?? "unknown";
      const ref = d.fields?.branch || d.fields?.commit ? ` · ${d.fields.branch ?? ""}${d.fields.commit ? `@${short(d.fields.commit)}` : ""}` : "";
      const flags = [d.followUp ? "follow-up" : "", d.aborted ? "aborted" : ""].filter(Boolean).join(", ");
      const commit = typeof d.fields?.commit === "string" ? { commit: d.fields.commit } : {};
      return { kind: "report", level, child: name, re: d.re, envelope, text: `${who} ${glyph} reported ${word}${on}${flags ? ` (${flags})` : ""}${ref}`, detail: body(content), ...commit };
    }
    case "subagent_result": {
      if (d.closed) return { kind: "close", level: "info", child: name, text: `${who} ○ ${d.autoClosed ? `auto-closed: ${d.autoClosed}` : typeof d.closedFrom === "string" ? `closed from ${d.closedFrom}` : "closed by you"}`, detail: content };
      const failed = d.error || d.errorMessage || (typeof d.exitCode === "number" && d.exitCode !== 0);
      if (failed) return { kind: "error", level: "error", child: name, text: `${who} ✗ ${oneLine(String(d.errorMessage ?? d.error ?? `exited with code ${d.exitCode}`))}`, detail: content };
      // An auto-exit child's result (watch.ts completionMessage has its task); else a close note (ended while the lead was away).
      if (d.task !== undefined) return { kind: "result", level: "info", child: name, text: `${who} ✓ finished: ${content.split("\n").find((line) => line.trim()) ?? ""}`, detail: content };
      return { kind: "close", level: "info", child: name, text: `${who} ○ ${content.split("\n")[0].replace(/^Sub-agent "[^"]*"\s*/, "") || "closed"}`, detail: content };
    }
    case "subagent_review": {
      const r = d.review ?? {};
      const child = typeof r.child === "string" ? r.child : name;
      // RN-1: the tag's `· by <provider/model>` in its short form.
      const verdict = content.split("\n")[0].replace(/^Review \S+ of \S+\s*/, "").replace(/ · (?:by \S+|model not recorded)$/, "").replace(/^(wo-\d+)/, "on $1");
      const model = typeof r.model === "string" && r.model ? `by ${shortModel(r.model)}` : modelText(undefined);
      const level = r.phase === "failed" ? "error" : r.verdict === "BLOCK" || r.p0 || r.p1 ? "warn" : "info";
      return { kind: "review", level, child, re: r.id, text: `${child ?? who} ◆ review ${r.id ?? ""} ${ids(verdict)} · ${model}`.replace(/\s+/g, " "), detail: content };
    }
    case "flock_review":
      return { kind: "review", level: "info", child: d.child, re: d.id, text: `${d.child ?? who} ◆ you started review ${d.id}${d.re ? ` on ${ids(d.re)}` : ""}${d.sha ? ` @${short(d.sha)}` : ""}${d.reviewer ? ` (${d.reviewer})` : ""}`, detail: content };
    case "subagent_question": {
      if (d.settled) return { kind: "question", level: "info", child: name, re: d.id, text: `${who} ? ${ids(d.id ?? "question")} settled before it reached the lead`, detail: d.question };
      const toUser = d.audience === "user";
      return { kind: "question", level: toUser ? "warn" : "info", child: name, re: d.id, text: `${who} ? asks ${toUser ? "YOU" : "the lead"} ${ids(d.id ?? "")}: ${d.question ?? ""}`, detail: d.question };
    }
    case "subagent_user_question":
      if (d.state === "user-answered") return { kind: "answer", level: "info", child: name, re: d.id, text: `${who} ↳ you ${d.status === "cancelled" ? "cancelled" : "answered"} ${ids(d.id ?? "")}${d.via === "lead" ? (d.from === "miniapp" ? " from the Mini App" : " from Telegram") : ""} in its pane`, detail: d.question };
      return { kind: "question", level: "warn", child: name, re: d.id, text: `${who} ? asks YOU in its pane ${ids(d.id ?? "")}: ${d.question ?? ""}`, detail: d.question };
    case "subagent_status": {
      const lines: string[] = Array.isArray(d.lines) && d.lines.length ? d.lines : content.split("\n").filter(Boolean);
      const more = lines.length > 1 ? ` (+${lines.length - 1} more)` : "";
      return { kind: "status", level: "warn", text: `⏰ ${ids(oneLine(lines[0] ?? ""))}${more}`, detail: content };
    }
    case "subagent_undelivered": {
      const messages = Array.isArray(d.messages) ? d.messages.length : 0;
      const orders = Array.isArray(d.openOrders) ? d.openOrders.length : 0;
      const what = [messages ? `${messages} undelivered message(s)` : "", orders ? `${orders} unreported order(s)` : "", d.error ? "unreadable inbox" : ""].filter(Boolean).join(", ");
      // rv-49: closed from the Mini App says so here too.
      const from = typeof d.closedFrom === "string" ? ` from ${d.closedFrom}` : "";
      return { kind: "undelivered", level: "warn", child: name, text: `${who} ⚠ closed${from} with open work${what ? `: ${what}` : ""}`, detail: content };
    }
    case "subagent_takeover":
      return { kind: "takeover", level: "warn", child: name, re: d.re, text: `${who} ✋ ${ids(unprefixed(content))}`, detail: content };
    case "subagent_inbox_note":
      return { kind: "note", level: "warn", child: name, text: `${who} ⚠ ${ids(unprefixed(content))}`, detail: content };
    case "flock_user_message":
      return sendEvent("you", who, d.kind, d.id, d.re, d.full ?? d.text ?? "", !!d.reopened);
    case "flock_ask_lead":
      return { kind: "note", level: "info", child: name, re: d.re, text: `${who} ✋ you asked the lead for its next step${d.re ? ` on ${ids(d.re)}` : ""}`, detail: content };
  }
}

/** `api ← you: order 4 · <first line>`: an order, answer, info or cancel to a child (a cancel is an order event). */
export function sendEvent(from: "you" | "lead", child: string, kind: string | undefined, id: string | undefined, re: string | undefined, text: string, reopened = false): FlockEventInput {
  const first = oneLine(text.trim().split("\n")[0] ?? "");
  const what = reopened ? `reopened with ${ids(id ?? "an order")}`
    : kind === "answer" ? `answer${re ? ` to ${ids(re)}` : ""}`
    : kind === "info" ? "info"
    : kind === "cancel" ? `cancel ${ids(re ?? "")}`
    : ids(id ?? "order");
  // A reopen is a new order whatever was sent: an answer to a closed child reopens it with one (launch.ts resumeSubagent).
  const eventKind: FlockEventKind = reopened ? "order" : kind === "answer" ? "answer" : kind === "info" ? "info" : "order";
  return { kind: eventKind, level: "info", child, re: kind === "order" || !kind || reopened ? id : re, text: `${child} ← ${from}: ${what}${first ? ` · ${first}` : ""}`, detail: text.trim() };
}

/** Record the event for a message sent to the lead; `extra` overrides fields the message can't tell (a status line's child). */
export function recordMessage(message: Message, extra: Partial<FlockEventInput> = {}, writer?: ExtensionAPI | null): FlockEvent | undefined {
  const event = messageEvent(message);
  // MA-2: a diff-comments order reads as one (its first line is only the body's `## Goal`).
  const meta = extra.meta ? { text: `${event?.text.replace(/ · .*$/, "")} (from diff, ${extra.meta.comments} comment${extra.meta.comments === 1 ? "" : "s"})` } : {};
  return event && recordEvent({ ...event, ...meta, ...extra }, writer);
}

/** The lead's own send, from a tool result: a spawn, an order/answer/info/cancel or reopen, a review decision; a failed send is an error. */
export function toolEvent(tool: string, params: any, details: any): FlockEventInput | undefined {
  const name: string | undefined = details?.name ?? params?.name;
  if (!name) return;
  if (tool === "subagent_review") {
    if (details?.error) return;
    if (details?.skipped) return { kind: "gate", level: "info", child: name, text: `${name} ◇ lead skipped the review: ${details.reason ?? ""}` };
    if (details?.id) return { kind: "gate", level: "info", child: name, re: details.id, text: `${name} ◇ lead started review ${details.id}${details.sha ? ` @${short(details.sha)}` : ""}` };
    return;
  }
  if (tool !== "subagent" && tool !== "subagent_message") return;
  // A launch the user declined is their own answer, not a failure.
  if (details?.error) return details.error === "approval required" ? undefined : { kind: "error", level: "warn", child: name, text: `${name} ✗ ${tool} failed: ${details.error}` };
  if (tool === "subagent" && details?.status === "started") {
    return { ...sendEvent("lead", name, "order", details.messageId, undefined, params?.task ?? ""), text: `${name} ← lead: spawned with ${ids(details.messageId ?? "order")}${params?.task ? ` · ${oneLine(String(params.task).trim().split("\n")[0])}` : ""}` };
  }
  if (details?.status !== "steered" && details?.status !== "started") return;
  const text = tool === "subagent" ? params?.task ?? "" : params?.message ?? "";
  return sendEvent("lead", name, details.kind ?? params?.kind ?? "order", details.messageId, details.re ?? params?.re, String(text), tool === "subagent_message" && details.status === "started");
}
