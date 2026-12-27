/**
 * Copies of the record.
 *
 * Once a day the daemon copies the record into backups/ in its own folder, checks the copy (every
 * entry's fingerprint, the chain, the signatures), and keeps the last 7 good copies. If the record
 * is damaged (a disk error, a bad shutdown), `sudo urd restore-record` brings back the newest good copy.
 *
 * The copies sit on the same disk, owned by Urd's user like the record itself: they protect against
 * a damaged record, not a lost disk. Copy backups/ somewhere else if you want that too.
 */
import fs from "node:fs";
import path from "node:path";
import { Ledger, type VerifyResult } from "../ledger.js";

export const KEEP = 7;
const DAY_MS = 24 * 3_600_000;

export interface BackupInfo {
  file: string;
  name: string;
  at: string;
  entries: number;
  head: string;
  ok: boolean;
  problem?: string;
}

export const backupDir = (dataDir: string) => path.join(dataDir, "backups");
const indexFile = (dataDir: string) => path.join(backupDir(dataDir), "backups.json");

export function listBackups(dataDir: string): BackupInfo[] {
  try {
    const v = JSON.parse(fs.readFileSync(indexFile(dataDir), "utf8")) as unknown;
    if (!Array.isArray(v)) return [];
    return (v as BackupInfo[])
      .filter((b) => b && typeof b.name === "string" && /^record-[0-9TZ-]+\.db$/.test(b.name))
      .map((b) => ({ ...b, file: path.join(backupDir(dataDir), b.name) }))
      .filter((b) => fs.existsSync(b.file));
  } catch {
    return [];
  }
}

/** Check a copy of the record without changing it: it's opened from a scratch copy. */
export function checkCopy(file: string, keyDir: string, scratchDir: string): VerifyResult {
  const scratch = path.join(scratchDir, `check-${process.pid}-${Date.now()}.db`);
  fs.copyFileSync(file, scratch);
  const keys = publicOnly(keyDir, scratchDir);
  try {
    const l = new Ledger(scratch, { keyDir: keys });
    try {
      return l.verify();
    } finally {
      l.close();
    }
  } finally {
    for (const f of [scratch, `${scratch}-wal`, `${scratch}-shm`]) fs.rmSync(f, { force: true });
    fs.rmSync(keys, { recursive: true, force: true });
  }
}

/** A folder with the public record keys only, so checking a copy can never create or use a private key. */
function publicOnly(keyDir: string, scratchDir: string): string {
  const d = path.join(scratchDir, `keys-${process.pid}`);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  for (const f of ["signing-key.pub.pem", "signing-keys-retired.json"]) {
    const src = path.join(keyDir, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(d, f));
  }
  // No private key here: Ledger falls back to checking with the public key.
  fs.writeFileSync(path.join(d, "signing-key.pem"), "not a key\n", { mode: 0o600 });
  return d;
}

/** Copy the record now, check the copy, keep the newest good ones. */
export function backupRecord(ledger: Ledger, dataDir: string, keyDir: string, now = new Date()): BackupInfo {
  const dir = backupDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  clearUnfinished(dir, now.getTime());
  const name = `record-${now.toISOString().replace(/[:.]/g, "-")}.db`;
  const file = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.tmp`);
  ledger.backupTo(tmp);
  const v = checkCopy(tmp, keyDir, dir);
  const info: BackupInfo = { file, name, at: now.toISOString(), entries: v.count, head: v.head, ok: v.ok, ...(v.ok ? {} : { problem: v.problems[0] ?? "the copy didn't check out" }) };
  if (!v.ok) {
    // A copy of a damaged record isn't worth keeping in place of good ones.
    fs.rmSync(tmp, { force: true });
    return info;
  }
  fs.renameSync(tmp, file);
  const all = [...listBackups(dataDir), info].sort((a, b) => a.at.localeCompare(b.at));
  const keep = all.slice(-KEEP);
  for (const b of all.slice(0, -KEEP)) fs.rmSync(b.file, { force: true });
  const idx = indexFile(dataDir);
  fs.writeFileSync(`${idx}.tmp`, JSON.stringify(keep.map(({ file: _f, ...rest }) => rest), null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(`${idx}.tmp`, idx);
  return info;
}

/** Remove what a copy that was cut short (Urd stopped partway) left behind. */
function clearUnfinished(dir: string, now: number): void {
  for (const f of fs.readdirSync(dir)) {
    if (!/^(\.record-.*\.tmp(-journal)?|check-\d+-\d+\.db(-wal|-shm)?|keys-\d+)$/.test(f)) continue;
    const full = path.join(dir, f);
    try {
      if (now - fs.statSync(full).mtimeMs > 3_600_000) fs.rmSync(full, { recursive: true, force: true });
    } catch {
      // gone already
    }
  }
}

/** A copy is due when the newest good one is a day old, or there is none. */
export function backupDue(dataDir: string, now = Date.now()): boolean {
  const last = listBackups(dataDir).at(-1);
  return !last || now - Date.parse(last.at) >= DAY_MS;
}

/** Left by `urd restore-record` for the daemon to note in the record and tell you about. */
export const restoredMark = (dataDir: string) => path.join(dataDir, "restored.json");
export interface RestoredNote {
  at: string;
  from: string;
  entries: number;
  setAside: string | null;
  setAsideEntries: number | null;
}
