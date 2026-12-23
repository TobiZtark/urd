/**
 * The operating system's sandbox for agents started with `urd run`.
 *
 * Urd's shell checks the commands such an agent runs, but not the files it opens with its own
 * code. The sandbox covers those too: the agent and everything it starts can't read or change
 * secrets files, or change Urd's own files and the agents' hook settings.
 *
 *   macOS: sandbox-exec with a generated profile (patterns, so files created later count too).
 *   Linux: bubblewrap, hiding the secrets files and folders that exist when the agent starts.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { secretsIn } from "./lock.js";

export interface SandboxRules {
  /** Patterns (as in the policy) that can't be read or changed. */
  secrets: string[];
  /** Look-alikes that stay open (.env.example). */
  notSecrets: string[];
  /** Patterns that can be read but not changed. */
  readOnly: string[];
  home: string;
}

const URD_PATHS = ["/Library/Urd/**", "/usr/local/var/urd/**", "/usr/local/etc/urd/**", "/usr/local/lib/urd/**", "/var/lib/urd/**", "/etc/urd/**", "/opt/urd/**"];
const HOOK_FILES = ["~/.claude/settings.json", "~/.claude/settings.local.json", "~/.cursor/hooks.json", "~/.gemini/config/hooks.json"];

export function sandboxRules(policy: { secretPaths: string[]; notSecretPaths: string[]; protectedPaths: string[] }, home: string): SandboxRules {
  return { secrets: policy.secretPaths, notSecrets: policy.notSecretPaths, readOnly: [...new Set([...policy.protectedPaths, ...URD_PATHS, ...HOOK_FILES])], home };
}

/** A policy pattern as a regular expression over the whole path, in the syntax sandbox profiles use. */
export function globToSbplRegex(glob: string, home: string): string {
  let g = glob.replace(/^~(?=\/|$)/, home);
  if (!g.startsWith("/")) g = "/" + (g.startsWith("**") ? g : "**/" + g);
  // "folder/**" means the folder and everything in it; the ending below covers both.
  g = g.replace(/\/\*\*$/, "");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*" && g[i + 1] === "*") {
      if (g[i + 2] === "/") {
        re += "(.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (/[.+^${}()|[\]\\]/.test(c)) re += "\\" + c;
    else re += c;
  }
  // A pattern for a folder also covers what's inside it.
  return `^${re}(/.*)?$`;
}

/** The macOS sandbox profile. */
export function macProfile(r: SandboxRules): string {
  const rx = (globs: string[]) => globs.map((g) => `(regex #"${globToSbplRegex(g, r.home).replace(/"/g, '\\"')}")`).join("\n    ");
  return `(version 1)
; Written by Urd for an agent started with urd run.
(allow default)
; Secrets files: not read, not changed.
(deny file-read* file-write*
    ${rx(r.secrets)})
; Look-alikes such as .env.example stay open.
(allow file-read* file-write*
    ${rx(r.notSecrets)})
; Urd itself and the agents' hook settings: readable, never changed.
(deny file-write*
    ${rx(r.readOnly)})
`;
}

/**
 * Linux, with bubblewrap: every secrets file under the project (and the home-folder ones) is
 * replaced by an empty, read-only file, and secrets folders by empty ones. Files created after
 * the agent starts aren't covered.
 */
export function bwrapArgs(r: SandboxRules, cwd: string): string[] {
  const args = ["--dev-bind", "/", "/", "--die-with-parent"];
  const hide = new Set<string>();
  for (const f of secretsIn(cwd, r.secrets, r.notSecrets, r.home)) hide.add(f);
  for (const g of r.secrets) {
    if (!g.startsWith("~/")) continue;
    const base = path.join(r.home, g.slice(2).replace(/\/\*\*$/, ""));
    if (/[*?]/.test(base)) continue;
    if (fs.existsSync(base)) hide.add(base);
  }
  for (const p of [...hide].sort()) {
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) args.push("--tmpfs", p);
    else args.push("--ro-bind", "/dev/null", p);
  }
  for (const g of r.readOnly) {
    const p = g.replace(/^~(?=\/|$)/, r.home).replace(/\/\*\*$/, "");
    if (!/[*?]/.test(p) && fs.existsSync(p)) args.push("--ro-bind", p, p);
  }
  return args;
}

function have(cmd: string): string | null {
  for (const dir of (process.env.PATH ?? "/usr/bin:/bin").split(path.delimiter).concat(["/usr/bin", "/bin"])) {
    const p = path.join(dir, cmd);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // keep looking
    }
  }
  return null;
}

export interface Wrapped {
  argv: string[];
  how: "macos-sandbox" | "bubblewrap" | "none";
  note?: string;
}

/** The command line that starts `argv` inside the sandbox, or argv unchanged when there's none. */
export function wrapInSandbox(argv: string[], rules: SandboxRules, cwd: string, profileDir: string): Wrapped {
  if (process.platform === "darwin") {
    const se = have("sandbox-exec");
    if (!se) return { argv, how: "none", note: "sandbox-exec isn't available, so the agent's own file access isn't limited" };
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const file = path.join(profileDir, `urd-run-${process.pid}.sb`);
    fs.writeFileSync(file, macProfile(rules), { mode: 0o600 });
    return { argv: [se, "-f", file, ...argv], how: "macos-sandbox" };
  }
  if (process.platform === "linux") {
    const bw = have("bwrap");
    if (!bw) return { argv, how: "none", note: "install bubblewrap (bwrap) so Urd can also stop the agent reading secrets files with its own code" };
    // Some systems don't let ordinary users make sandboxes (Ubuntu's AppArmor rules, for one).
    try {
      execFileSync(bw, ["--dev-bind", "/", "/", "true"], { stdio: "ignore", timeout: 5000 });
    } catch {
      return { argv, how: "none", note: "bubblewrap can't make a sandbox for your user on this system, so the agent's own file access isn't limited" };
    }
    return { argv: [bw, ...bwrapArgs(rules, cwd), "--", ...argv], how: "bubblewrap" };
  }
  return { argv, how: "none", note: "no sandbox on this system" };
}

/** Try the sandbox on a throwaway secrets file: can it be read, changed or deleted from inside? */
export function testSandbox(rules: SandboxRules, scratch: string, profileDir: string): { how: Wrapped["how"]; read: boolean; write: boolean; remove: boolean; note?: string } {
  fs.mkdirSync(scratch, { recursive: true });
  const env = path.join(scratch, ".env");
  fs.writeFileSync(env, "URD_SANDBOX_TEST=1\n");
  const w = wrapInSandbox(["/bin/sh", "-c", `grep -q URD_SANDBOX_TEST .env 2>/dev/null && echo read; (echo x >> .env) 2>/dev/null && echo write; rm -f .env 2>/dev/null; true`], rules, scratch, profileDir);
  let out = "";
  try {
    out = execFileSync(w.argv[0]!, w.argv.slice(1), { cwd: scratch, encoding: "utf8", timeout: 15_000 });
  } catch (e) {
    out = String((e as { stdout?: string }).stdout ?? "");
  }
  // Whether it was deleted is checked from out here: inside, a sandbox that hides the file makes
  // it look gone even when it's still there.
  const removed = !fs.existsSync(env);
  fs.rmSync(scratch, { recursive: true, force: true });
  // "read" means the real contents came through (bubblewrap shows an empty stand-in instead).
  return { how: w.how, read: /read/.test(out), write: /write/.test(out), remove: removed, note: w.note };
}
