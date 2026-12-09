import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, type ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";

/** Recap config (`~/.pi/agent/recap.local.json`), the transcript a recap summarises and the recap's display text. */

export const DEFAULT_DELAY_SECONDS = 60;
export const MAX_DELAY_SECONDS = 86_400;
const INPUT_LIMIT = 12_000;
const OUTPUT_LIMIT = 400;

export type RecapConfig = {
  model?: string;
  idleDelaySeconds?: number;
};

export function parseDelaySeconds(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= MAX_DELAY_SECONDS ? seconds : undefined;
}

export function loadRecapConfig(path = join(getAgentDir(), "recap.local.json")): RecapConfig {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read or parse ${path}.`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Recap config must be a JSON object.");
  }
  const { model, idleDelaySeconds } = data as Record<string, unknown>;
  if (model !== undefined && model !== null) {
    if (typeof model !== "string" || !/^[^/\s]+\/\S+$/.test(model) || /[\u0000-\u001f\u007f-\u009f]/.test(model)) {
      throw new Error("Recap model must be provider/model-id or null for the session model.");
    }
  }
  if (idleDelaySeconds !== undefined && (typeof idleDelaySeconds !== "number" || parseDelaySeconds(String(idleDelaySeconds)) === undefined)) {
    throw new Error(`Recap idleDelaySeconds must be a whole number from 1 to ${MAX_DELAY_SECONDS}.`);
  }
  return {
    model: typeof model === "string" ? model : undefined,
    idleDelaySeconds: typeof idleDelaySeconds === "number" ? idleDelaySeconds : undefined,
  };
}

const childEvents = new Map([
  ["subagent_report", "Child-reported progress"],
  ["subagent_question", "Child question"],
  ["subagent_result", "Child exit result"],
  ["subagent_review", "Reviewer verdict"],
]);

/** User and assistant text, summaries, child reports and questions and the pinned goal; no tools, thinking or images. */
export function buildTranscript(entries: ProjectedSessionEntry[], goal?: unknown): string {
  const sections: string[] = [];
  if (goal && typeof goal === "object" && "objective" in goal && typeof goal.objective === "string") {
    sections.push(`Pinned goal: ${JSON.stringify(goal).slice(0, 2000)}`);
  }
  for (const { sourceEntry, messages } of entries) {
    if (sourceEntry.type === "compaction" || sourceEntry.type === "branch_summary") {
      sections.push(`Earlier context: ${sourceEntry.summary}`);
      continue;
    }
    if (sourceEntry.type === "custom_message") {
      const label = childEvents.get(sourceEntry.customType);
      if (label) {
        const content = sourceEntry.content;
        const text = typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
        if (text.trim()) sections.push(`${label}: ${text.trim().slice(0, 2000)}`);
      }
      continue;
    }
    for (const message of messages) {
      if (message.role !== "user" && message.role !== "assistant") continue;
      if (message.role === "assistant" && ["error", "aborted"].includes(message.stopReason)) continue;
      const text = typeof message.content === "string"
        ? message.content
        : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      if (text.trim()) sections.push(`${message.role}: ${text.trim()}`);
    }
  }
  const characters = Array.from(sections.join("\n\n"));
  if (characters.length <= INPUT_LIMIT) return characters.join("");
  const marker = "\n\n[Middle of conversation omitted]\n\n";
  const goalLength = INPUT_LIMIT / 4;
  return characters.slice(0, goalLength).join("") + marker
    + characters.slice(-(INPUT_LIMIT - goalLength - marker.length)).join("");
}

/** One plain line of at most 400 characters, cut at a word boundary; no terminal sequences. */
export function formatRecap(text: string): string {
  const withoutOsc = text.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, "");
  const plain = stripVTControlCharacters(withoutOsc).replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
  const characters = Array.from(plain);
  if (characters.length <= OUTPUT_LIMIT) return plain;
  const prefix = characters.slice(0, OUTPUT_LIMIT - 1).join("");
  const boundary = prefix.lastIndexOf(" ");
  return `${(boundary > 0 ? prefix.slice(0, boundary) : prefix).trimEnd()}…`;
}
