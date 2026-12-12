import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** TG-2: the private files under `~/.pi/flock/telegram`: directories 0700, files 0600. */

/** `dir` and its missing parents, 0700. */
export function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

let temps = 0;
/** Writes `file` (0600) through a unique temp file and a rename, so readers and racing writers never see half of it. */
export function writePrivate(file: string, data: string): void {
  privateDir(dirname(file));
  const temp = `${file}.${process.pid}.${++temps}.tmp`;
  try {
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Appends to `file`, created 0600. */
export function appendPrivate(file: string, data: string): void {
  privateDir(dirname(file));
  appendFileSync(file, data, { mode: 0o600 });
}

/** Parsed JSON, or undefined when the file is missing or not JSON. */
export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}
