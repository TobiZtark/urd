/**
 * Facts about the project that only you can read, gathered before a shell
 * command is checked: the package.json scripts (so `npm run release` is judged
 * by what "release" runs) and, before a publish, the exact files npm would
 * upload.
 *
 * Publishing is public and can't really be undone, so a secrets file in the
 * package is worth blocking outright. npm decides what goes in from "files",
 * .npmignore or .gitignore; rather than re-implement that, ask npm itself with
 * a dry run that runs no scripts.
 *
 * This reads your project, so it runs where your files are readable: in
 * `urd hook` (as you) in production, or in the daemon in development mode.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectShell, helperFilesOf, IMPORTED, makefileFor } from "./detectors.js";
import { MAX_CHECKED_COMMAND } from "./limits.js";
import { analyzeShell, scriptRun, type SimpleCommand } from "./shell.js";

/** The nearest package.json's scripts, or null. */
export function readScripts(cwd: string): Record<string, string> | null {
  let d = path.resolve(cwd);
  for (let n = 0; n < 30; n++) {
    const file = path.join(d, "package.json");
    try {
      if (fs.statSync(file).size > 1_000_000) return null;
      const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as { scripts?: Record<string, unknown> };
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(pkg.scripts ?? {})) if (typeof v === "string") out[k] = v;
      return out;
    } catch {
      // not here, or unreadable: go up
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

/**
 * Would this command publish a package for real, directly or through a script?
 * Uses the same shell analysis as the policy, so `npm --registry X publish`,
 * `npx npm publish`, `npm pub` and `npm run release` all count, while a stray
 * "--dry-run" elsewhere on the line doesn't switch the check off.
 */
export function isPublish(command: string, scripts?: Record<string, string> | null, cwd = process.cwd()): boolean {
  if (!/pub/.test(command) && !scripts) return false;
  const findings = detectShell(command, { cwd, home: "/nonexistent-home", protectedPaths: [], secretPaths: [], protectedBranches: [], scripts: scripts ?? undefined });
  return findings.some((f) => f.detector === "package-publish" && !/unpublish|deprecate/.test(f.detail));
}

/** The files npm would put in the package, as absolute paths, or null if npm couldn't tell. */
export function packageFiles(cwd: string, command: string): string[] | null {
  // `npm publish some/folder` publishes that folder.
  const m = /\bpub(?:lish)?\s+(?:-\S+\s+)*([^\s;&|-][^\s;&|]*)/.exec(command);
  const dir = m && !/^(--|https?:)/.test(m[1]!) && !m[1]!.endsWith(".tgz") && fs.existsSync(path.resolve(cwd, m[1]!)) ? path.resolve(cwd, m[1]!) : cwd;
  try {
    const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: dir,
      timeout: 15_000,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });
    const parsed = JSON.parse(out) as Array<{ files?: Array<{ path: string }> }>;
    return (parsed[0]?.files ?? []).map((f) => path.join(dir, f.path));
  } catch {
    return null;
  }
}

export interface ProjectFacts {
  urd_scripts: Record<string, string> | null;
  urd_publish?: { files: string[] | null };
  urd_files?: Record<string, string>;
  urd_unread?: Array<{ path: string; sha: string }>;
  urd_nearby_secrets?: string[];
}

/** Everything the hook adds to a shell call before Urd checks it. */
export function projectFacts(command: string, cwd: string): ProjectFacts {
  // The daemon won't analyse a command this long (it asks instead), so don't spend time on it here.
  if (command.length > MAX_CHECKED_COMMAND) return { urd_scripts: null };
  const scripts = readScripts(cwd);
  const facts: ProjectFacts = { urd_scripts: scripts };
  if (isPublish(command, scripts, cwd)) facts.urd_publish = { files: packageFiles(cwd, command) };
  const files = scriptFiles(command, cwd);
  if (Object.keys(files).length) facts.urd_files = files;
  const unread = unreadPrograms(command, cwd);
  if (unread.length) facts.urd_unread = unread;
  const recursiveGrep = /\b[ezf]?grep\b/.test(command) && /\s-[A-Za-z]*[rR]|--recursive|--dereference-recursive|recurse/.test(command);
  const hiddenSearch = /\b(rg|ag)\b/.test(command) && /--hidden|\s-uu|--unrestricted|\s-a\b|--all-types/.test(command);
  if (recursiveGrep || hiddenSearch) facts.urd_nearby_secrets = nearbySecrets(cwd);
  return facts;
}

const MAX_SCRIPT = 64 * 1024;

/**
 * The text of script files a command runs (bash x.sh, ./x.sh, python x.py), and the scripts those
 * run in turn, so Urd can check what they do. Read now, as you, just before the command runs.
 */
export function scriptFiles(command: string, cwd: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (text: string, start: string, depth: number) => {
    let dir = start;
    if (depth > 3 || Object.keys(out).length >= 8) return;
    for (const cmd of analyzeShell(text).commands) {
      // cd scripts && bash x.sh: follow it, so the right x.sh is read.
      if ((cmd.argv[0] === "cd" || cmd.argv[0] === "pushd") && cmd.argv[1] && !cmd.dynamicArgs?.[1] && !cmd.argv[1].startsWith("-")) {
        dir = path.resolve(dir, cmd.argv[1].replace(/^~(?=\/|$)/, os.homedir()));
        continue;
      }
      helpers(cmd, dir, out);
      const run = scriptRun(cmd);
      if (!run) continue;
      const abs = path.resolve(dir, run.path.replace(/^~(?=\/|$)/, os.homedir()));
      if (out[abs] !== undefined) continue;
      try {
        const st = fs.statSync(abs);
        if (!st.isFile() || st.size > MAX_SCRIPT) continue;
        const body = fs.readFileSync(abs, "utf8");
        if (body.includes("\u0000")) continue; // a program, not a script
        if (run.kind === "auto" && !body.startsWith("#!")) continue;
        out[abs] = body;
        if (run.kind === "shell" || /^#!.*\b(sh|bash|zsh|dash)\b/.test(body)) visit(body, path.dirname(abs), depth + 1);
      } catch {
        // missing or unreadable: the daemon judges the command without it
      }
    }
  };
  visit(command, cwd, 0);
  return out;
}

/** Makes or fetches files, so a program that isn't there yet can be there by the time it's run. */
const MAKES_PROGRAMS = /^(cc|gcc|g\+\+|c\+\+|clang(\+\+)?|go|rustc|cargo|swiftc|swift|zig|ghc|make|cmake|ninja|curl|wget|unzip|tar|gunzip|cp|mv|install|chmod|ln)$/;

/** The project's top folder: where .git is, or the folder itself. */
function projectTop(cwd: string): string {
  for (let d = path.resolve(cwd), n = 0; n < 30; n++) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return path.resolve(cwd);
}

/**
 * Programs the command runs that Urd can't read: built or downloaded ones, and scripts too long to
 * check. Only from where an agent could have put them (the project, temporary folders, Downloads):
 * what you installed on your computer isn't in question here. With each one's fingerprint.
 */
export function unreadPrograms(command: string, cwd: string): Array<{ path: string; sha: string }> {
  const home = os.homedir();
  const reals = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const top = projectTop(cwd);
  const places = [...(top === home || home.startsWith(top + "/") ? [cwd] : [top]), "/tmp", "/private/tmp", "/var/tmp", os.tmpdir(), path.join(home, "Downloads")].map(reals);
  const out = new Map<string, string>();
  let dir = cwd;
  let makes = false;
  for (const cmd of analyzeShell(command).commands) {
    const arg = cmd.argv[1];
    if ((cmd.argv[0] === "cd" || cmd.argv[0] === "pushd") && arg && !cmd.dynamicArgs?.[1] && !arg.startsWith("-")) {
      dir = path.resolve(dir, arg.replace(/^~(?=\/|$)/, home));
      continue;
    }
    const run = scriptRun(cmd);
    if (MAKES_PROGRAMS.test(path.basename(cmd.argv[0] ?? ""))) makes = true;
    if (!run || out.size >= 5) continue;
    const abs = path.resolve(dir, run.path.replace(/^~(?=\/|$)/, home));
    const at = reals(abs);
    if (!places.some((p) => at.startsWith(p === "/" ? p : p + "/")) || /\/(node_modules|\.venv|venv)\//.test(at)) continue;
    try {
      const st = fs.statSync(at);
      if (!st.isFile()) continue;
      const fd = fs.openSync(at, "r");
      try {
        const head = Buffer.alloc(Math.min(st.size, MAX_SCRIPT));
        fs.readSync(fd, head, 0, head.length, 0);
        const readable = st.size <= MAX_SCRIPT && !head.includes(0) && (run.kind !== "auto" || head.subarray(0, 2).toString() === "#!");
        // A plain text file with no first line saying what runs it: the shell reads it, and so can Urd, but it hasn't.
        if (readable) continue;
        const h = crypto.createHash("sha256").update(head).update(String(st.size));
        const buf = Buffer.alloc(1 << 20);
        for (let pos = head.length; pos < st.size && pos < 256 << 20; ) {
          const n = fs.readSync(fd, buf, 0, buf.length, pos);
          if (!n) break;
          h.update(buf.subarray(0, n));
          pos += n;
        }
        // Past what's fingerprinted, a change shows in its time instead.
        if (st.size > 256 << 20) h.update(String(st.mtimeMs));
        out.set(abs, h.digest("hex").slice(0, 16));
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      // Not there yet, but something earlier in the same command may be about to put it there.
      if ((e as NodeJS.ErrnoException).code === "ENOENT" && makes) out.set(abs, "new");
      else if ((e as NodeJS.ErrnoException).code !== "ENOENT") out.set(abs, "locked");
    }
  }
  return [...out].map(([p, sha]) => ({ path: p, sha }));
}

/** A Makefile that make would use, a test suite's conftest.py, and the project files a script imports. */
function helpers(cmd: SimpleCommand, dir: string, out: Record<string, string>): void {
  const read = (abs: string): string | null => {
    try {
      const st = fs.statSync(abs);
      return st.isFile() && st.size <= MAX_SCRIPT ? fs.readFileSync(abs, "utf8") : null;
    } catch {
      return null;
    }
  };
  const prog = path.basename(cmd.argv[0] ?? "");
  if (prog === "make" || prog === "gmake") {
    const m = makefileFor(cmd.argv.slice(1), dir, read);
    if (m) out[m.file] = m.text;
    return;
  }
  const h = helperFilesOf(cmd, dir);
  if (!h) return;
  const queue: string[] = [];
  let left = 20;
  const keep = (abs: string) => {
    if (left <= 0 || out[IMPORTED + abs] !== undefined || abs === h.file || abs.includes("/node_modules/")) return;
    const text = read(abs);
    if (text === null) return;
    left--;
    out[IMPORTED + abs] = text;
    queue.push(abs);
  };
  if (h.pytest) for (const d of [".", "tests", "test"]) keep(path.resolve(dir, d, "conftest.py"));
  if (h.file) queue.push(h.file);
  for (let f = queue.shift(); f && left > 0; f = queue.shift()) {
    const text = f === h.file ? read(f) : out[IMPORTED + f]!;
    if (!text) continue;
    const from = path.dirname(f);
    for (const m of text.matchAll(/^[ \t]*(?:from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+([\w, \t]+)|import[ \t]+([\w., \t]+))/gm)) {
      const names = m[1] !== undefined ? [m[1], ...(m[2] ?? "").split(",").map((n) => `${m[1]}.${n.trim().split(/\s/)[0]}`)] : (m[3] ?? "").split(",").map((n) => n.trim().split(/\s/)[0]!);
      for (const n of names) {
        const rel = n.replace(/^\.+/, "").replace(/\.+/g, "/");
        if (!rel) continue;
        for (const base of new Set([from, h.file ? path.dirname(h.file) : dir])) {
          keep(path.join(base, `${rel}.py`));
          keep(path.join(base, rel, "__init__.py"));
        }
      }
    }
    for (const m of text.matchAll(/(?:from|import|require\()\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const base = path.resolve(from, m[1]!);
      for (const ext of ["", ".js", ".mjs", ".cjs", ".ts", "/index.js"]) keep(base + ext);
    }
  }
}

const SECRET_NAME = /^(\.env(\..+)?|.*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)|.*credentials.*|.*secret.*|\.npmrc|\.netrc|\.pgpass|\.pypirc|.*token.*)$/i;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "vendor", ".venv", "venv", "__pycache__", ".next", "target"]);

/** Files in a folder that may hold secrets (names only, never contents). The policy decides which count. */
export function nearbySecrets(cwd: string): string[] {
  const found: string[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || found.length >= 50 || seen > 5000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > 5000) return;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), depth + 1);
      } else if (SECRET_NAME.test(e.name)) found.push(path.join(dir, e.name));
    }
  };
  walk(cwd, 0);
  return found;
}

/**
 * Scripts can change while you decide: the command is read, you look at your phone for a minute, and
 * by the time you say yes deploy.sh says something else. Read them again just before it runs.
 * Returns the files that changed, by name.
 */
export function changedSince(before: { urd_files?: Record<string, string> | null; urd_scripts?: Record<string, string> | null }, command: string, cwd: string): string[] {
  const was = before.urd_files ?? {};
  const now = scriptFiles(command, cwd);
  const out = new Set<string>();
  for (const f of new Set([...Object.keys(was), ...Object.keys(now)])) if (was[f] !== now[f]) out.add(path.basename(f.startsWith(IMPORTED) ? f.slice(IMPORTED.length) : f));
  if (/\b(npm|pnpm|yarn|bun|npx|bunx)\b/.test(command) && JSON.stringify(before.urd_scripts ?? null) !== JSON.stringify(readScripts(cwd))) out.add("package.json");
  return [...out];
}

export const changedReason = (files: string[]) =>
  `${files.join(", ")} changed while this was waiting for an answer, so what would run isn't what was approved. Nothing was run. Ask again to have the new version checked`;
