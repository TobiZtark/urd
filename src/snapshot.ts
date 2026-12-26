import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { matchesAny, userHome } from "./paths.js";

/**
 * Snapshots of files before an agent changes them.
 *
 * Snapshots are taken by a process running as the user (the `urd hook`
 * command, or the daemon in development mode), because only the user can read
 * all their files and write them back. They live in ~/.urd/snapshots, which the
 * policy protects from agents. Each snapshot's manifest is fingerprinted and
 * the fingerprint is written to Urd's signed record, so `urd undo` can tell if
 * a snapshot was altered before restoring it.
 *
 * Files are copied with copy-on-write clones where the disk supports them
 * (APFS on macOS, Btrfs and XFS on Linux): near-instant, and they take no extra
 * space until the original changes. A file that hasn't changed since the project's
 * last snapshot is stored once and shared, whatever the disk.
 *
 * Secrets files are left out: a copy in ~/.urd would be one more place to steal them from.
 */

export interface SnapshotSettings {
  exclude: string[];
  maxBytes: number;
  maxFiles: number;
  keepDays: number;
  /** Give up on a folder snapshot that takes longer than this. */
  timeBudgetMs: number;
  /** All snapshots together may take this much; the oldest go first. */
  maxTotalBytes: number;
  /** Secrets files, by the policy's patterns: never copied. Unset with snapshots.keepSecrets. */
  leaveOut?: SecretPatterns;
}

export interface SecretPatterns {
  secrets: string[];
  notSecrets: string[];
}

/** The settings from an older daemon may lack this. */
const isSecretFile = (abs: string, p: SecretPatterns | undefined): boolean => {
  if (!p) return false;
  const home = userHome();
  return matchesAny(abs, p.secrets, home) && !matchesAny(abs, p.notSecrets, home);
};

export const DEFAULT_SNAPSHOT_SETTINGS: SnapshotSettings = {
  exclude: ["node_modules", ".venv", "venv", "__pycache__", ".cache", ".next", ".turbo", "target", ".gradle", ".DS_Store"],
  maxBytes: 2 * 1024 * 1024 * 1024,
  maxFiles: 100_000,
  keepDays: 14,
  timeBudgetMs: 15_000,
  maxTotalBytes: 10 * 1024 * 1024 * 1024,
};

/** What the daemon asks the snapshotting process to save. */
export interface SnapshotRequest {
  /** One-time token proving the request came from the daemon. */
  token: string;
  /** The record entry this snapshot belongs to. */
  for: number;
  kind: "file" | "folder";
  /** The file about to change, or the folder the command runs in. */
  target: string;
  /** What's about to be deleted without asking you: if the copy can't bring all of it back, it doesn't count as a copy. */
  mustHave?: { targets: string[]; clean: boolean };
  settings: SnapshotSettings;
}

export interface ManifestEntry {
  path: string;
  type: "file" | "symlink";
  size?: number;
  mode?: number;
  sha256?: string;
  link?: string;
}

export interface Manifest {
  version: 1;
  id: string;
  for: number;
  kind: "file" | "folder";
  root: string;
  created: string;
  entries: ManifestEntry[];
  /** Paths that did not exist when the snapshot was taken (a new file about to be written). */
  absent: string[];
  /** The real place of root when the snapshot was taken, with any links resolved. */
  realRoot?: string;
  /** Secrets files that were there and weren't copied. */
  leftOut?: string[];
  /** The patterns they were left out by, so undo doesn't mistake one for a new file. */
  leaveOut?: SecretPatterns;
}

/** What goes into the record. */
export interface SnapshotRecord {
  for: number;
  id: string | null;
  kind: "file" | "folder";
  root: string;
  /** For file snapshots: the file's name inside root. */
  file?: string;
  files: number;
  bytes: number;
  manifestHash: string | null;
  skipped?: string;
  /** How many secrets files weren't copied. */
  leftOut?: number;
  /** Skipped because of what this one command would delete. The next copy of the folder may be fine. */
  wouldLose?: boolean;
  /** How long it took. */
  ms?: number;
  /** Space this snapshot added, when files are shared with the one before. */
  added?: number;
}

export function snapshotDir(): string {
  return process.env.URD_SNAPSHOTS ?? path.join(userHome(), ".urd", "snapshots");
}

const CLONE = fs.constants.COPYFILE_FICLONE;

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Is every folder between root and this file a real folder? If one is a link, putting the file
 * back would write wherever the link points: outside the project, over someone's ~/.ssh.
 */
function throughLink(root: string, rel: string): boolean {
  if (path.isAbsolute(rel) || rel.split("/").includes("..")) return true;
  let d = root;
  for (const part of path.dirname(rel).split("/")) {
    if (part === "." || part === "") continue;
    d = path.join(d, part);
    try {
      if (!fs.lstatSync(d).isDirectory()) return true;
    } catch {
      return false; // not there: it will be made
    }
  }
  return false;
}

function sha256File(file: string): string {
  // In pieces, so a large file doesn't have to fit in memory.
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

export function sha256(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** The folder to snapshot for a command run in `cwd`: its git repository, or the folder itself. */
export function projectRoot(cwd: string): string {
  let d = path.resolve(cwd);
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return path.resolve(cwd);
}

function tooBroad(root: string): string | null {
  const r = path.resolve(root);
  const home = path.resolve(userHome());
  if (r === "/" || r === home || r === path.dirname(home)) return `won't snapshot ${r}: too broad`;
  return null;
}

class Abort extends Error {}
/** The folder can be copied; it's this delete the copy couldn't undo. */
class WouldLose extends Error {}

function newId(forSeq: number): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${forSeq}-${crypto.randomBytes(3).toString("hex")}`;
}

/** Take the snapshot a request asks for. Never throws: failures come back as `skipped`. */
export function takeSnapshot(req: SnapshotRequest): SnapshotRecord {
  const base = { for: req.for, kind: req.kind };
  const started = Date.now();
  try {
    const full = diskFull();
    if (full) throw new Error(full);
    const rec = req.kind === "file" ? fileSnapshot(req) : folderSnapshot(req);
    tidyLater(req.settings);
    return { ...rec, ms: Date.now() - started };
  } catch (e) {
    return { ...base, id: null, root: req.target, files: 0, bytes: 0, manifestHash: null, skipped: (e as Error).message, ...(e instanceof WouldLose ? { wouldLose: true } : {}) };
  }
}

function writeManifest(dir: string, manifest: Manifest): string {
  const text = JSON.stringify(manifest);
  fs.writeFileSync(path.join(dir, "manifest.json"), text, { mode: 0o600 });
  return sha256(text);
}

/** Under 1 GB free, a snapshot could be what fills the disk. */
function diskFull(): string | null {
  try {
    let d = snapshotDir();
    while (!fs.existsSync(d)) d = path.dirname(d);
    const s = fs.statfsSync(d);
    const free = s.bavail * s.bsize;
    return free < 1024 * 1024 * 1024 ? `the disk is nearly full (${Math.round(free / 1048576)} MB free)` : null;
  } catch {
    return null;
  }
}

const TIDY_EVERY_MS = 10 * 60_000;

/**
 * Remove old snapshots in a process of its own. An agent is waiting on the hook that called this,
 * and deleting hundreds of thousands of files can take minutes on a slow disk: long enough for
 * Claude Code to give up on the hook and block everything.
 */
function tidyLater(s: SnapshotSettings): void {
  try {
    const mark = path.join(snapshotDir(), "..", "tidied");
    let last = 0;
    try {
      last = fs.statSync(mark).mtimeMs;
    } catch {
      // never
    }
    if (Date.now() - last < TIDY_EVERY_MS) return;
    fs.writeFileSync(mark, "", { mode: 0o600 });
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
    const child = spawn(process.execPath, ["--no-warnings", cli, "tidy-snapshots", String(s.keepDays), String(s.maxTotalBytes ?? DEFAULT_SNAPSHOT_SETTINGS.maxTotalBytes)], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // the next snapshot tries again
  }
}

/** What the tidying process does. */
export function tidySnapshots(keepDays: number, maxTotalBytes: number): number {
  const names = fs.existsSync(snapshotDir()) ? fs.readdirSync(snapshotDir()).sort() : [];
  return prune(keepDays) + trimTo(maxTotalBytes, names[names.length - 1] ?? null);
}

/** Beside each snapshot: the space it holds that no newer one shares. */
const sizeFile = (dir: string) => path.join(dir, "size");
function heldBytes(dir: string): number {
  try {
    return Number(fs.readFileSync(sizeFile(dir), "utf8")) || 0;
  } catch {
    // Taken before 0.28. Its files' sizes say little about the space it uses: on a Mac the copies
    // take none until the originals change. It isn't counted, and goes when it's keepDays old.
    return 0;
  }
}

/**
 * Remove the oldest snapshots until they fit in `max`. The one just taken always stays, and the last
 * day's stay until they pass three times that: an agent may have worked all night, and you need to be
 * able to undo what it did in the morning.
 */
export function trimTo(max: number, keep: string | null, now = Date.now()): number {
  const base = snapshotDir();
  const names = fs.readdirSync(base).sort(); // they start with the time they were taken
  const held = new Map(names.map((n) => [n, heldBytes(path.join(base, n))]));
  let total = [...held.values()].reduce((a, b) => a + b, 0);
  let removed = 0;
  const dayAgo = new Date(now - 86_400_000).toISOString().replace(/[:.]/g, "-");
  for (let i = 0; i < names.length && total > max; i++) {
    const name = names[i]!;
    // One that holds nothing frees nothing: leave it, and what it can undo.
    if (name === keep || !held.get(name)) continue;
    if (name > dayAgo && total <= max * 3) break;
    total -= removeSnapshot(name);
    removed++;
  }
  return removed;
}

/** Remove one. Files a newer snapshot shares stay with it, and so does their size. Returns the space freed. */
function removeSnapshot(name: string): number {
  const dir = path.join(snapshotDir(), name);
  const held = heldBytes(dir);
  let passedOn = 0;
  if (held === 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    return 0;
  }
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as Manifest;
    for (const e of m.entries) {
      if (e.type !== "file") continue;
      try {
        const st = fs.lstatSync(path.join(dir, "data", e.path));
        if (st.nlink > 1) passedOn += st.size;
      } catch {
        // gone already
      }
    }
    passedOn = Math.min(passedOn, held);
    if (passedOn) {
      const next = fs.readdirSync(snapshotDir()).sort().find((n) => n > name && rootOf(n) === m.root);
      if (next) fs.writeFileSync(sizeFile(path.join(snapshotDir(), next)), String(heldBytes(path.join(snapshotDir(), next)) + passedOn), { mode: 0o600 });
      else passedOn = 0;
    }
  } catch {
    passedOn = 0;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return held - passedOn;
}

const rootFile = (dir: string) => path.join(dir, "root");
function rootOf(name: string): string | null {
  try {
    return fs.readFileSync(rootFile(path.join(snapshotDir(), name)), "utf8");
  } catch {
    return null;
  }
}

/** The project's last folder snapshot, by file: what's unchanged since is shared, not copied again. */
function previousFiles(root: string): { data: string; files: Map<string, ManifestEntry> } | null {
  let names: string[];
  try {
    names = fs.readdirSync(snapshotDir()).sort().reverse();
  } catch {
    return null;
  }
  const last = names.slice(0, 500).find((n) => rootOf(n) === root);
  if (!last) return null;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(snapshotDir(), last, "manifest.json"), "utf8")) as Manifest;
    return { data: path.join(snapshotDir(), last, "data"), files: new Map(m.entries.filter((e) => e.type === "file" && e.sha256).map((e) => [e.path, e])) };
  } catch {
    return null;
  }
}

function fileSnapshot(req: SnapshotRequest): SnapshotRecord {
  const file = path.resolve(req.target);
  if (isSecretFile(file, req.settings.leaveOut)) throw new Error("secrets files aren't copied");
  const root = path.dirname(file);
  const name = path.basename(file);
  const id = newId(req.for);
  const dir = path.join(snapshotDir(), id);
  fs.mkdirSync(path.join(dir, "data"), { recursive: true, mode: 0o700 });
  const manifest: Manifest = { version: 1, id, for: req.for, kind: "file", root, realRoot: realOrNull(root) ?? undefined, created: new Date().toISOString(), entries: [], absent: [] };
  let bytes = 0;
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(file);
  } catch {
    st = null;
  }
  if (!st) {
    manifest.absent.push(name);
  } else if (st.isFile()) {
    if (st.size > 200 * 1024 * 1024) throw new Error("file is over 200 MB, not saved");
    fs.copyFileSync(file, path.join(dir, "data", name), CLONE);
    manifest.entries.push({ path: name, type: "file", size: st.size, mode: st.mode & 0o7777, sha256: sha256File(path.join(dir, "data", name)) });
    bytes = st.size;
  } else if (st.isSymbolicLink()) {
    manifest.entries.push({ path: name, type: "symlink", link: fs.readlinkSync(file) });
  } else {
    throw new Error("not a regular file");
  }
  const manifestHash = writeManifest(dir, manifest);
  return { for: req.for, id, kind: "file", root, file: name, files: manifest.entries.length, bytes, manifestHash };
}

/** Where a path really is, links resolved. For one that doesn't exist, its nearest folder that does. */
function realPlace(p: string): string {
  let d = p;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(d), ...rest);
    } catch {
      const up = path.dirname(d);
      if (up === d) return p;
      rest.unshift(path.basename(d));
      d = up;
    }
  }
}

/** Why this copy couldn't undo the delete, or null. */
function missing(must: NonNullable<SnapshotRequest["mustHave"]>, root: string, cwd: string, leftOut: string[], unread: string[]): string | null {
  const real = realPlace(root);
  const inside = (p: string, d: string) => p === d || p.startsWith(d + "/");
  const lost = [...leftOut.map((f) => [f, "secrets files aren't copied"]), ...unread.map((f) => [f, "it couldn't be read"])] as Array<[string, string]>;
  if (must.clean) {
    // Git decides what it cleans. Another folder set in its configuration would be cleaned instead of this one.
    let top = "";
    try {
      top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return "git couldn't say which folder it would clean";
    }
    if (!top || realPlace(top) !== real) return `git would clean another folder, not this one${top ? `: ${top}` : ""}`;
    if (lost.length) return `it could delete ${lost[0]![0]}: ${lost[0]![1]}`;
  }
  for (const t of must.targets) {
    const plain = t.replace(/\/$/, "");
    // Only the last part can be a pattern, so what's above it is a real folder.
    const pattern = /[*?[{]/.test(path.basename(plain));
    const parent = realPlace(path.dirname(plain));
    const place = pattern ? parent : path.join(parent, path.basename(plain));
    // Named as something in the temporary folder, and really there. Not a path in the project that leads there.
    if (/^(\/private)?\/tmp\//.test(place) && /^(\/private)?\/tmp\//.test(plain) && !inside(plain, root) && !inside(plain, real)) continue;
    if (!inside(place, real)) return `it's outside the project: ${path.relative(root, plain)} leads to ${parent}`;
    if (t.endsWith("/")) {
      try {
        if (fs.lstatSync(plain).isSymbolicLink()) return `it's a link to another folder: ${path.relative(root, plain)}`;
      } catch {
        // nothing there
      }
    }
    const hit = lost.find(([f]) => inside(path.join(real, f), place));
    if (hit) return `it would delete ${hit[0]}, and ${hit[1]}`;
  }
  return null;
}

function folderSnapshot(req: SnapshotRequest): SnapshotRecord {
  const root = projectRoot(req.target);
  const broad = tooBroad(root);
  if (broad) throw new Error(broad);
  const id = newId(req.for);
  const dir = path.join(snapshotDir(), id);
  const data = path.join(dir, "data");
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const manifest: Manifest = { version: 1, id, for: req.for, kind: "folder", root, realRoot: realOrNull(root) ?? undefined, created: new Date().toISOString(), entries: [], absent: [] };
  const exclude = new Set(req.settings.exclude);
  const started = Date.now();
  let bytes = 0;
  let added = 0;
  const leftOut: string[] = [];
  const unread: string[] = [];
  const before = previousFiles(root);

  const walk = (rel: string) => {
    const abs = path.join(root, rel);
    let names: string[];
    try {
      names = fs.readdirSync(abs);
    } catch {
      unread.push(rel || ".");
      return; // unreadable folder: skip
    }
    for (const name of names) {
      if (exclude.has(name)) continue;
      const relPath = rel ? path.join(rel, name) : name;
      const src = path.join(root, relPath);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(src);
      } catch {
        continue;
      }
      if (Date.now() - started > req.settings.timeBudgetMs) throw new Abort("folder snapshot took too long");
      if (st.isDirectory()) {
        fs.mkdirSync(path.join(data, relPath), { recursive: true });
        walk(relPath);
      } else if (isSecretFile(src, req.settings.leaveOut)) {
        leftOut.push(relPath);
      } else if (st.isFile()) {
        bytes += st.size;
        if (bytes > req.settings.maxBytes) throw new Abort(`folder is over ${Math.round(req.settings.maxBytes / 1048576)} MB`);
        if (manifest.entries.length >= req.settings.maxFiles) throw new Abort(`folder has over ${req.settings.maxFiles} files`);
        // Unchanged since the last snapshot (by its contents, read now): share that copy. If someone
        // altered the copy, its fingerprint won't match when it's restored, and undo refuses it.
        const old = before?.files.get(relPath);
        if (old && old.size === st.size && st.size > 0) {
          try {
            const now = sha256File(src);
            if (now === old.sha256) {
              fs.linkSync(path.join(before!.data, relPath), path.join(data, relPath));
              manifest.entries.push({ path: relPath, type: "file", size: st.size, mode: st.mode & 0o7777, sha256: now });
              continue;
            }
          } catch {
            // can't be shared: copy it
          }
        }
        try {
          fs.copyFileSync(src, path.join(data, relPath), CLONE);
        } catch {
          unread.push(relPath);
          continue; // unreadable file: skip it
        }
        added += st.size;
        // The fingerprint is of the saved copy, and the manifest's own fingerprint is in Urd's signed
        // record: a copy changed later, even to the same size, is noticed.
        const saved = path.join(data, relPath);
        manifest.entries.push({ path: relPath, type: "file", size: fs.statSync(saved).size, mode: st.mode & 0o7777, sha256: sha256File(saved) });
      } else if (st.isSymbolicLink()) {
        manifest.entries.push({ path: relPath, type: "symlink", link: fs.readlinkSync(src) });
      }
    }
  };

  try {
    walk("");
    const why = req.mustHave ? missing(req.mustHave, root, req.target, leftOut, unread) : null;
    if (why) throw new WouldLose(why);
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  if (leftOut.length) manifest.leftOut = leftOut;
  if (req.settings.leaveOut) manifest.leaveOut = req.settings.leaveOut;
  fs.writeFileSync(sizeFile(dir), String(added), { mode: 0o600 });
  fs.writeFileSync(rootFile(dir), root, { mode: 0o600 });
  const manifestHash = writeManifest(dir, manifest);
  return { for: req.for, id, kind: "folder", root, files: manifest.entries.length, bytes, manifestHash, added, ...(leftOut.length ? { leftOut: leftOut.length } : {}) };
}

export function loadManifest(id: string): { manifest: Manifest; hash: string; dataDir: string } {
  if (!/^[\w.-]+$/.test(id)) throw new Error(`invalid snapshot id: ${id}`);
  const dir = path.join(snapshotDir(), id);
  const text = fs.readFileSync(path.join(dir, "manifest.json"), "utf8");
  return { manifest: JSON.parse(text) as Manifest, hash: sha256(text), dataDir: path.join(dir, "data") };
}

/** Remove snapshots older than `keepDays`. */
export function prune(keepDays: number): number {
  const dir = snapshotDir();
  if (!fs.existsSync(dir)) return 0;
  const cutoff = Date.now() - keepDays * 86_400_000;
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff) {
        removeSnapshot(name);
        removed++;
      }
    } catch {
      // ignore
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Restoring
// ---------------------------------------------------------------------------

export interface RestorePlan {
  root: string;
  restore: string[];
  recreate: string[];
  remove: string[];
  /** Files that appeared after the snapshot. Left alone unless `exact`. */
  newer: string[];
  unchanged: number;
  /** Snapshot copies that no longer match their manifest. */
  damaged: string[];
  /** Files whose folder is now a link leading elsewhere: never touched. */
  linked: string[];
  /** Saved without a fingerprint (by Urd before 0.27), so a changed copy can't be noticed. */
  unchecked: string[];
  /** Secrets files, which weren't copied: undo can't bring them back, and never removes them. */
  leftOut: string[];
}

function sameContent(a: string, b: string, expectedSize?: number): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (sa.size !== sb.size) return false;
    if (expectedSize !== undefined && sa.size !== expectedSize) return false;
    return sha256File(a) === sha256File(b);
  } catch {
    return false;
  }
}

export function planRestore(manifest: Manifest, dataDir: string, exclude: string[] = DEFAULT_SNAPSHOT_SETTINGS.exclude): RestorePlan {
  const plan: RestorePlan = { root: manifest.root, restore: [], recreate: [], remove: [], newer: [], unchanged: 0, damaged: [], linked: [], unchecked: [], leftOut: manifest.leftOut ?? [] };
  const known = new Set<string>();
  // The project folder itself was replaced by a link, or moved behind one.
  const rootMoved = manifest.realRoot !== undefined && (realOrNull(manifest.root) ?? manifest.realRoot) !== manifest.realRoot;
  for (const e of manifest.entries) {
    known.add(e.path);
    if (rootMoved || throughLink(manifest.root, e.path)) {
      plan.linked.push(e.path);
      continue;
    }
    const current = path.join(manifest.root, e.path);
    const saved = path.join(dataDir, e.path);
    if (e.type === "file") {
      let savedStat: fs.Stats | null = null;
      try {
        savedStat = fs.statSync(saved);
      } catch {
        savedStat = null;
      }
      if (!savedStat || savedStat.size !== e.size || (e.sha256 && sha256File(saved) !== e.sha256)) {
        plan.damaged.push(e.path);
        continue;
      }
      if (!e.sha256) plan.unchecked.push(e.path);
      if (!fs.existsSync(current)) plan.recreate.push(e.path);
      else if (sameContent(current, saved, e.size)) plan.unchanged++;
      else plan.restore.push(e.path);
    } else {
      let link: string | null = null;
      try {
        link = fs.readlinkSync(current);
      } catch {
        link = null;
      }
      if (link === null) plan.recreate.push(e.path);
      else if (link === e.link) plan.unchanged++;
      else plan.restore.push(e.path);
    }
  }
  for (const a of manifest.absent) {
    if (rootMoved || throughLink(manifest.root, a)) {
      plan.linked.push(a);
      continue;
    }
    if (fs.existsSync(path.join(manifest.root, a))) plan.remove.push(a);
  }
  if (manifest.kind === "folder") {
    const skip = new Set(exclude);
    const walk = (rel: string) => {
      let names: string[];
      try {
        names = fs.readdirSync(path.join(manifest.root, rel));
      } catch {
        return;
      }
      for (const name of names) {
        if (skip.has(name)) continue;
        const relPath = rel ? path.join(rel, name) : name;
        let st: fs.Stats;
        try {
          st = fs.lstatSync(path.join(manifest.root, relPath));
        } catch {
          continue;
        }
        if (st.isDirectory()) walk(relPath);
        else if (!known.has(relPath) && !isSecretFile(path.join(manifest.root, relPath), manifest.leaveOut)) plan.newer.push(relPath);
      }
    };
    walk("");
  }
  return plan;
}

export function linkedReason(plan: RestorePlan): string {
  return `a folder in the project is now a link leading somewhere else (${plan.linked.slice(0, 3).join(", ")}${plan.linked.length > 3 ? ` and ${plan.linked.length - 3} more` : ""}), and undoing would write there. Nothing was restored; remove the link and try again`;
}

/** Leave some files as they are now (another agent changed them since). */
export function without(plan: RestorePlan, keep: Set<string>): RestorePlan {
  const f = (l: string[]) => l.filter((x) => !keep.has(x));
  return { ...plan, restore: f(plan.restore), recreate: f(plan.recreate), remove: f(plan.remove), newer: f(plan.newer) };
}

/** The paths a restore will touch, for taking a backup before undoing. */
export function touchedPaths(plan: RestorePlan, exact: boolean): string[] {
  return [...plan.restore, ...plan.recreate, ...plan.remove, ...(exact ? plan.newer : [])];
}

export function executeRestore(manifest: Manifest, dataDir: string, plan: RestorePlan, exact: boolean): void {
  if (plan.damaged.length > 0) throw new Error(`the snapshot is damaged (${plan.damaged.length} files don't match), so nothing was restored`);
  if (plan.linked.length > 0) throw new Error(linkedReason(plan));
  const byPath = new Map(manifest.entries.map((e) => [e.path, e]));
  for (const rel of [...plan.restore, ...plan.recreate]) {
    const e = byPath.get(rel)!;
    const dest = path.join(manifest.root, rel);
    // Looked at again right before writing: something may have changed since the plan.
    if (throughLink(manifest.root, rel)) throw new Error(`${path.dirname(rel)} became a link to somewhere else, so the undo stopped there`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (e.type === "symlink") {
      fs.rmSync(dest, { force: true });
      fs.symlinkSync(e.link!, dest);
      continue;
    }
    // If something else (a folder, a link) now sits there, move it aside rather than lose it.
    try {
      const st = fs.lstatSync(dest);
      if (!st.isFile()) fs.renameSync(dest, `${dest}.urd-moved-${Date.now()}`);
    } catch {
      // nothing there
    }
    const tmp = `${dest}.urd-restore-${process.pid}`;
    fs.copyFileSync(path.join(dataDir, rel), tmp, CLONE);
    if (e.sha256 && sha256File(tmp) !== e.sha256) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`the saved copy of ${rel} was changed after it was taken, so the undo stopped there`);
    }
    if (e.mode !== undefined) fs.chmodSync(tmp, e.mode);
    fs.renameSync(tmp, dest);
  }
  for (const rel of [...plan.remove, ...(exact ? plan.newer : [])]) {
    if (throughLink(manifest.root, rel)) throw new Error(`${path.dirname(rel)} became a link to somewhere else, so the undo stopped there`);
    fs.rmSync(path.join(manifest.root, rel), { force: true });
  }
}

/** Snapshot a set of paths under one root before an undo, so the undo can be undone. */
export function backupPaths(root: string, rels: string[], forSeq: number): SnapshotRecord {
  const id = newId(forSeq);
  const dir = path.join(snapshotDir(), id);
  const data = path.join(dir, "data");
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const manifest: Manifest = { version: 1, id, for: forSeq, kind: "file", root, created: new Date().toISOString(), entries: [], absent: [] };
  let bytes = 0;
  for (const rel of rels) {
    const src = path.join(root, rel);
    let st: fs.Stats | null;
    try {
      st = fs.lstatSync(src);
    } catch {
      st = null;
    }
    if (!st) {
      manifest.absent.push(rel);
    } else if (st.isFile()) {
      fs.mkdirSync(path.dirname(path.join(data, rel)), { recursive: true });
      fs.copyFileSync(src, path.join(data, rel), CLONE);
      manifest.entries.push({ path: rel, type: "file", size: st.size, mode: st.mode & 0o7777, sha256: sha256File(src) });
      bytes += st.size;
    } else if (st.isSymbolicLink()) {
      manifest.entries.push({ path: rel, type: "symlink", link: fs.readlinkSync(src) });
    }
  }
  const manifestHash = writeManifest(dir, manifest);
  return { for: forSeq, id, kind: "file", root, files: manifest.entries.length, bytes, manifestHash };
}
