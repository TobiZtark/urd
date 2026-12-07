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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectShell } from "./detectors.js";
import { MAX_CHECKED_COMMAND } from "./limits.js";
import { analyzeShell, scriptRun } from "./shell.js";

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
  const visit = (text: string, dir: string, depth: number) => {
    if (depth > 3 || Object.keys(out).length >= 8) return;
    for (const cmd of analyzeShell(text).commands) {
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
