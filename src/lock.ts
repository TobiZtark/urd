/**
 * `sudo urd lock`: secrets files that nothing can delete or change until you unlock them.
 *
 * Urd's checks only see what goes through a hook or its shell. A lock is kept by the operating
 * system instead, so it holds against every program, including agents Urd isn't connected to:
 * macOS's system-immutable flag (chflags schg) or Linux's immutable attribute (chattr +i). Only
 * root can set or clear them, so an agent running as you can't undo a lock.
 *
 * A lock doesn't stop a file being read. Your own apps can still read it; to change it, unlock it.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { matchesAny } from "./paths.js";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "vendor", ".venv", "venv", "__pycache__", ".next", "target"]);

export interface Locker {
  lock(file: string): void;
  unlock(file: string): void;
  isLocked(file: string): boolean;
}

/** The operating system's immutable flag. */
export const osLocker: Locker =
  process.platform === "darwin"
    ? {
        lock: (f) => void execFileSync("chflags", ["schg", f]),
        unlock: (f) => void execFileSync("chflags", ["noschg", f]),
        isLocked: (f) => /\bschg\b/.test(execFileSync("stat", ["-f", "%Sf", f], { encoding: "utf8" })),
      }
    : {
        lock: (f) => void execFileSync("chattr", ["+i", f]),
        unlock: (f) => void execFileSync("chattr", ["-i", f]),
        isLocked: (f) => /^\S*i\S*\s/.test(execFileSync("lsattr", ["-d", f], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })),
      };

/** Secrets files in a folder (or the file itself), as the policy defines them. */
export function secretsIn(target: string, secretGlobs: string[], notSecret: string[], home: string): string[] {
  const out: string[] = [];
  const abs = path.resolve(target);
  const consider = (f: string) => {
    if (matchesAny(f, secretGlobs, home) && !matchesAny(f, notSecret, home)) out.push(f);
  };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return out;
  }
  if (st.isFile()) {
    consider(abs);
    return out;
  }
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || seen > 20_000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > 20_000) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(p, depth + 1);
      } else if (e.isFile()) consider(p); // never through a symlink: lock the real file by its own path
    }
  };
  walk(abs, 0);
  return out.sort();
}

export interface LockList {
  files: Array<{ path: string; locked: string }>;
}

export function readLocks(file: string): LockList {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as LockList;
    return Array.isArray(parsed.files) ? parsed : { files: [] };
  } catch {
    return { files: [] };
  }
}

export function writeLocks(file: string, list: LockList): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list, null, 2) + "\n", { mode: 0o644 });
}

/** Lock files and remember them. Returns what was locked now and what was already locked. */
export function lockFiles(files: string[], listFile: string, locker: Locker = osLocker): { locked: string[]; already: string[]; failed: Array<{ path: string; error: string }> } {
  const list = readLocks(listFile);
  const r = { locked: [] as string[], already: [] as string[], failed: [] as Array<{ path: string; error: string }> };
  for (const f of files) {
    try {
      if (locker.isLocked(f)) r.already.push(f);
      else {
        locker.lock(f);
        r.locked.push(f);
      }
      if (!list.files.some((x) => x.path === f)) list.files.push({ path: f, locked: new Date().toISOString() });
    } catch (e) {
      r.failed.push({ path: f, error: (e as Error).message.split("\n")[0]! });
    }
  }
  writeLocks(listFile, list);
  return r;
}

/** Unlock files (all remembered ones under a folder, or one file). */
export function unlockFiles(target: string | "all", listFile: string, locker: Locker = osLocker): { unlocked: string[]; failed: Array<{ path: string; error: string }> } {
  const list = readLocks(listFile);
  const abs = target === "all" ? "" : path.resolve(target);
  const chosen = list.files.filter((x) => target === "all" || x.path === abs || x.path.startsWith(abs.endsWith("/") ? abs : abs + "/"));
  // A file locked some other way (by hand with chflags) can be unlocked by naming it.
  if (target !== "all" && !chosen.length && fs.existsSync(abs) && fs.statSync(abs).isFile()) chosen.push({ path: abs, locked: "" });
  const r = { unlocked: [] as string[], failed: [] as Array<{ path: string; error: string }> };
  for (const x of chosen) {
    try {
      if (fs.existsSync(x.path) && locker.isLocked(x.path)) locker.unlock(x.path);
      r.unlocked.push(x.path);
    } catch (e) {
      r.failed.push({ path: x.path, error: (e as Error).message.split("\n")[0]! });
    }
  }
  writeLocks(listFile, { files: list.files.filter((x) => !r.unlocked.includes(x.path)) });
  return r;
}

/** Remembered locks, and whether each still holds. */
export function lockStatus(listFile: string, locker: Locker = osLocker): Array<{ path: string; locked: string; holds: boolean; missing: boolean }> {
  return readLocks(listFile).files.map((x) => {
    const missing = !fs.existsSync(x.path);
    let holds = false;
    try {
      holds = !missing && locker.isLocked(x.path);
    } catch {
      holds = false;
    }
    return { ...x, holds, missing };
  });
}
