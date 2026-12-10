/** JSON files the daemon keeps: written through a temporary file, so a crash never leaves half a file. */
import fs from "node:fs";

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Read a JSON file. Missing gives the fallback quietly; unreadable gives the fallback and
 * reports it, because a damaged settings file shouldn't pass unnoticed.
 */
export function readJson<T>(file: string, fallback: T, onDamaged?: (why: string) => void): T {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    onDamaged?.(`${file} is damaged (${(e as Error).message})`);
    return fallback;
  }
}
