/** Child side of the file inbox: the parent appends orders, answers and info; the child drains them. */
import { existsSync, linkSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseInbox, type InboxMessage } from "./reports.ts";

/** Prefix of every orchestrator message the child submits (`[orchestrator order wo-7]`, `[orchestrator answer]`, …). */
export const ORCHESTRATOR_MARKER = "[orchestrator";

/** The text the child's model sees for one inbox message. */
export function formatInboxMessage(message: InboxMessage): string {
  if (message.kind === "answer") return `[orchestrator answer${message.re ? ` re ${message.re}` : ""}]\n${message.text}`;
  if (message.kind === "info") return `[orchestrator info${message.id ? ` ${message.id}` : ""}]\n${message.text}`;
  return `[orchestrator order${message.id ? ` ${message.id}` : ""}]\n${message.text}`;
}

/** True for a submitted work order (`[orchestrator order …]`). */
export function isOrderText(text: string): boolean {
  return text.startsWith("[orchestrator order");
}

let lastTakenTs = 0;
/** `${inbox}.taken.<pid>.<ts>`; ts stays unique and increasing so taken files sort in queue order. */
function takenPath(inbox: string): string {
  lastTakenTs = Math.max(Date.now(), lastTakenTs + 1);
  return `${inbox}.taken.${process.pid}.${lastTakenTs}`;
}

/** Taken files left beside `inbox` (oldest first), e.g. by a child that crashed mid-send. */
export function listTakenFiles(inbox: string): string[] {
  const prefix = `${basename(inbox)}.taken.`;
  let names: string[] = [];
  try {
    names = readdirSync(dirname(inbox)).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
  const ts = (name: string) => Number(name.split(".").pop()) || 0;
  return names.sort((a, b) => ts(a) - ts(b)).map((name) => join(dirname(inbox), name));
}

/**
 * Put the lines of `files` back in front of whatever is queued in `inbox` now,
 * then delete them. The new inbox is hard-linked into place so a concurrent
 * append from the parent is never overwritten; it gets picked up and queued last.
 */
export function requeueInFront(inbox: string, files: string[]): void {
  const sources = [...files];
  let content = sources.map((file) => readFileSync(file, "utf8")).filter(Boolean).map((raw) => raw.endsWith("\n") ? raw : `${raw}\n`).join("");
  const staged = `${takenPath(inbox)}.requeue`;
  for (;;) {
    if (existsSync(inbox)) {
      const taken = takenPath(inbox);
      renameSync(inbox, taken);
      sources.push(taken);
      content += readFileSync(taken, "utf8");
    }
    writeFileSync(staged, content);
    try {
      linkSync(staged, inbox);
      break;
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  for (const file of [staged, ...sources]) {
    try {
      unlinkSync(file);
    } catch {}
  }
}

/**
 * Hand every message queued in `${sessionFile}.inbox` (JSONL, appended by the
 * parent's subagent_message) to `send`. Rename first so a concurrent append
 * lands in a fresh inbox; delete the taken file only after `send` returned, and
 * on a throw put its lines back in front of the inbox for the next tick.
 * Messages `send` returns are not consumed yet: they go back in front of the
 * inbox, so queued orders stay on disk (and count as undelivered on close).
 * Returns the consumed messages.
 */
export function drainInbox(sessionFile: string, send: (messages: InboxMessage[]) => InboxMessage[] | void): InboxMessage[] {
  const inbox = `${sessionFile}.inbox`;
  if (!existsSync(inbox)) return [];
  const taken = takenPath(inbox);
  try {
    renameSync(inbox, taken);
  } catch {
    return [];
  }
  const messages = parseInbox(readFileSync(taken, "utf8"));
  let keep: InboxMessage[] = [];
  try {
    const out = messages.length ? send(messages) : undefined;
    if (Array.isArray(out)) keep = out;
  } catch {
    try {
      requeueInFront(inbox, [taken]);
    } catch {
      // The taken file stays: re-queued on the next start or reported by the parent on close.
    }
    return [];
  }
  try {
    if (keep.length) {
      writeFileSync(taken, keep.map((message) => JSON.stringify(message)).join("\n") + "\n");
      requeueInFront(inbox, [taken]);
    } else {
      unlinkSync(taken);
    }
  } catch {}
  return messages.filter((message) => !keep.includes(message));
}

/** Peek without taking: does the inbox hold anything the child can act on now? */
export function inboxHasWork(sessionFile: string, canStartOrder: boolean): boolean {
  try {
    return parseInbox(readFileSync(`${sessionFile}.inbox`, "utf8")).some((message) => canStartOrder || message.kind !== "order");
  } catch {
    return false;
  }
}
