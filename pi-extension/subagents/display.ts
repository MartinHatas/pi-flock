import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Text on one line, control sequences removed, so child and user text can't break a panel, overlay, bell or note. */
export const oneLine = (text: string) => stripVTControlCharacters(text).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim();

/** DX-10: `query` (case-insensitive) is in one of `fields`; no query matches everything. */
export const textMatch = (query: string | undefined, ...fields: Array<string | undefined>) =>
  !query || fields.some((field) => !!field && stripVTControlCharacters(field).toLowerCase().includes(query.toLowerCase()));

/** `prefix` and `text` wrapped to `width`, continuation lines indented under the text. The text's own line breaks stay; each line is cleaned like `oneLine`. */
export function hangingWrap(prefix: string, text: string, width = Infinity): string[] {
  const indent = " ".repeat(visibleWidth(prefix));
  const rows = text.split(/\r?\n/).map(oneLine).filter(Boolean).flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - indent.length)));
  return (rows.length ? rows : [""]).map((row, i) => (i ? indent : prefix) + row);
}

/**
 * Path for human eyes: `~` or `~/…` under `home`, anything else unchanged.
 * Display only: the model, tool params, registry and launch scripts keep absolute paths.
 */
export function displayPath(path: string, home = homedir()): string {
  const base = home.replace(/\/+$/, "");
  if (!base || !isAbsolute(path)) return path;
  if (path === base || path === `${base}/`) return "~";
  // Match on a path boundary so `/Users/me2` never shortens against `/Users/me`.
  return path.startsWith(`${base}/`) ? `~${path.slice(base.length)}` : path;
}

/**
 * Protocol ids for human eyes: `wo-7` → `order 7`, `q-2` → `question 2`; message ids (`m-3`) are dropped.
 * Display only: tool results, envelopes and anything a model reads keep the ids.
 */
export function humanIds(text: string): string {
  return text
    .replace(/\border (?=wo-\d)/g, "")
    .replace(/\bwo-(\d+)\b/g, "order $1")
    .replace(/\bq-(\d+)\b/g, "question $1")
    .replace(/ ?\bm-\d+\b/g, "");
}

/** RN-1: a model in narrow places: the part after the last `/`, thinking kept (`github-copilot/gpt-5:high` → `gpt-5:high`). */
export const shortModel = (model: string) => model.slice(model.lastIndexOf("/") + 1);

/** RN-1: what a review shows for its model: the full or short form, or `model not recorded`. */
export const modelText = (model: string | undefined, short = false) => (model ? (short ? shortModel(model) : model) : "model not recorded");

/** CH-1: whole seconds in the largest unit that divides them: `7200` → `2h`, `90` → `90s`, `600` → `10m`. */
export const wholeDuration = (sec: number) => (sec % 3600 === 0 ? `${sec / 3600}h` : sec % 60 === 0 ? `${sec / 60}m` : `${sec}s`);
