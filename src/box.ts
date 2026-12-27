/**
 * Urd's sandbox for one command.
 *
 * Urd reads a command before it runs, but can't see what a program does once it's running. So with
 * `sudo urd sandbox on`, a command from an agent that has no sandbox of its own set up by Urd
 * (OpenCode, Codex, GitHub Copilot CLI, Gemini CLI) is changed, just before it runs, into the same
 * command started by this file: the operating system then limits what it can do, whatever it is.
 *
 *   It can change files in the project, in temporary folders and in package caches, nowhere else.
 *   It can't read SSH keys or cloud logins, talk to Docker, tmux or your desktop, or start apps.
 *   It can still use the network, and read the project, .env included (not with --strict).
 *
 * macOS: sandbox-exec, with the rules handed over directly. Linux: bubblewrap.
 * Kept small and apart from the rest of Urd, because it starts with every command.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hiddenInSandbox, PACKAGE_CACHES } from "./claudeSandbox.js";
import { defaultPolicy, loadPolicy } from "./policy.js";
import { secretsIn } from "./lock.js";
import { globToSbplRegex } from "./sandbox.js";
import { isProject } from "./daemon/work.js";
import { userHome } from "./paths.js";

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const ME = fileURLToPath(import.meta.url);

/** The installed urd command, which starts this file with a clean environment. Null when Urd runs from its source folder. */
function launcher(): string | null {
  const p = path.resolve(path.dirname(ME), "../../bin/urd");
  return fs.existsSync(p) ? p : null;
}

/** Is the "urd" you'd get by typing it the installed one? */
function onPath(installed: string): boolean {
  for (const d of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(d, "urd");
    if (path.isAbsolute(d) && fs.existsSync(p)) return real(p) === real(installed);
  }
  return false;
}

/**
 * How every command in the sandbox starts. The hook writes it, and looks for it afterwards as proof.
 * By name where that's surely the installed one: Copilot asks about commands that mention other folders.
 */
function prefix(): string {
  const installed = launcher();
  if (installed) return `${onPath(installed) ? "urd" : quote(installed)} box `;
  const policy = process.env.URD_POLICY ? `/usr/bin/env ${quote(`URD_POLICY=${process.env.URD_POLICY}`)} ` : "";
  return `${policy}${quote(process.execPath)} --no-warnings ${quote(ME)} `;
}
/** Run it with the shell the agent uses: that's the one reading this. */
const SHELL = '"${ZSH_VERSION:+zsh}"';

export function inBox(command: string, root: string, strict: boolean): string {
  return `${prefix()}${strict ? "--strict " : ""}--in ${quote(root)} ${SHELL} ${quote(command)}`;
}

/** The command inside, when this is one Urd put in the sandbox. */
export function outOfBox(command: unknown): string | null {
  if (typeof command !== "string" || !command.includes("--in '") || !command.startsWith(prefix())) return null;
  const rest = command.slice(prefix().length);
  const m = /^(?:--strict )?--in '(?:[^']|'\\'')*' "\$\{ZSH_VERSION:\+zsh\}" '((?:[^']|'\\'')*)'$/.exec(rest);
  return m ? m[1]!.replace(/'\\''/g, "'") : null;
}

/** `urd outside COMMAND`, at the very start: how these agents ask to run something outside. */
export function asksOutside(command: string): string | null {
  const m = /^\s*urd\s+outside\s+(?:--\s+)?(\S[\s\S]*)$/.exec(command);
  return m ? m[1]! : null;
}

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

/** What runs later by itself, or tells an agent what it may do: readable, never changed from inside. */
const KEEP = [".git/hooks", ".claude/settings.json", ".claude/settings.local.json", ".cursor/hooks.json", ".gemini/settings.json", ".codex", ".opencode", "opencode.json", "opencode.jsonc", ".github/hooks", ".github/copilot"];
const KEEP_HOME = ["~/.claude/settings.json", "~/.claude/settings.local.json", "~/.cursor", "~/.gemini/config", "~/.urd", "~/Library/LaunchAgents"];

export interface BoxRules {
  root: string;
  home: string;
  /** Folders it may change. */
  write: string[];
  /** Never changed, though they're inside those. */
  keep: string[];
  /** Patterns it can't read. */
  hide: string[];
  /** Look-alikes that stay readable. */
  show: string[];
  strict: boolean;
}

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** A worktree's changes land in the main repository's .git: that folder counts as the project too. */
function gitFolders(root: string): string[] {
  try {
    const m = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(root, ".git"), "utf8"));
    if (!m) return [];
    const dir = path.resolve(root, m[1]!.trim());
    const common = path.resolve(dir, fs.readFileSync(path.join(dir, "commondir"), "utf8").trim());
    // Only what is really a worktree of that repository, not wherever a file in the project points.
    return path.basename(common) === ".git" && fs.readFileSync(path.join(dir, "gitdir"), "utf8").trim() === path.join(root, ".git") && dir.startsWith(path.join(common, "worktrees") + path.sep) ? [common] : [];
  } catch {
    return [];
  }
}

export function boxRules(root: string, strict: boolean, home = userHome()): BoxRules {
  let policy;
  try {
    policy = loadPolicy();
  } catch {
    policy = defaultPolicy();
  }
  const at = (p: string) => p.replace(/^~(?=\/|$)/, home);
  root = real(root);
  // Your whole home folder isn't a project: then only temporary folders and caches can change.
  const project = isProject(root, real(home)) ? [root, ...gitFolders(root)] : [];
  const tmp = real(os.tmpdir());
  const temp = process.platform === "darwin" ? ["/private/tmp", tmp.startsWith("/private/var/folders/") ? path.dirname(tmp) : tmp] : ["/tmp", "/var/tmp", ...(tmp === "/tmp" ? [] : [tmp])];
  return {
    root,
    home,
    write: [...new Set([...project, ...temp, ...PACKAGE_CACHES.map(at)])],
    keep: [...project.flatMap((p) => (path.basename(p) === ".git" ? [path.join(p, "hooks")] : KEEP.map((k) => path.join(p, k)))), ...KEEP_HOME.map(at)],
    hide: hiddenInSandbox(policy, strict),
    show: strict ? policy.notSecretPaths : [],
    strict,
  };
}

const sb = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export function macBox(r: BoxRules): string {
  const rx = (globs: string[]) => globs.map((g) => `(regex #"${globToSbplRegex(g, r.home).replace(/"/g, '\\"')}")`).join(" ");
  const sub = (list: string[]) => list.map((p) => `(subpath ${sb(p)})`).join(" ");
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write* ${sub(r.write)} (subpath "/dev"))
(deny file-write* ${sub(r.keep)})
(deny file-read* file-write* ${rx(r.hide)})
${r.show.length ? `(allow file-read* ${rx(r.show)})` : ""}
(deny appleevent-send)
(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name-regex #"^com\\.apple\\.lsd\\.") (global-name "com.apple.coreservices.appleevents"))
(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/bin/launchctl") (literal "/usr/bin/crontab") (literal "/usr/bin/at") (literal "/usr/bin/batch"))
(deny network-outbound (remote unix-socket))
(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")) (remote unix-socket (path-regex #"^/private/tmp/\\.s\\.PGSQL\\.[0-9]+$")) ${(r.write[0] === r.root ? [r.root] : []).map((p) => `(remote unix-socket (subpath ${sb(p)}))`).join(" ")})
`;
}

/** Ways to have something outside the sandbox do the work: Docker, your desktop session, terminal multiplexers, key agents. */
function linuxDoors(): string[] {
  const out = ["/run/docker.sock", "/run/containerd/containerd.sock", "/run/podman/podman.sock", "/run/dbus/system_bus_socket", "/run/snapd.socket", "/run/user", "/run/screen", "/run/tmux"].filter((p) => fs.existsSync(p));
  for (const e of fs.readdirSync("/tmp")) if (/^(tmux-|ssh-|dbus-|\.X11-unix|\.ICE-unix|screens?$|uscreens$|vscode-|cursor-)/.test(e)) out.push(path.join("/tmp", e));
  return out;
}

export function linuxBox(r: BoxRules, cwd: string): string[] {
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  const is = (p: string) => fs.existsSync(p);
  // A new account may not have these yet, and a folder can't be opened up before it exists.
  for (const d of [".cache", ".npm"]) if (r.write.includes(path.join(r.home, d))) fs.mkdirSync(path.join(r.home, d), { recursive: true, mode: 0o755 });
  for (const p of r.write) if (is(p)) args.push("--bind", p, p);
  for (const p of r.keep) if (is(p)) args.push("--ro-bind", p, p);
  const cover = (p: string) => {
    try {
      if (fs.statSync(p).isDirectory()) args.push("--tmpfs", p);
      else args.push("--ro-bind", "/dev/null", p);
    } catch {
      // gone
    }
  };
  const hide = new Set<string>();
  for (const g of r.hide) {
    if (!g.startsWith("~/")) continue;
    const p = path.join(r.home, g.slice(2).replace(/\/\*\*$/, ""));
    if (!/[*?]/.test(p)) hide.add(p);
    else if (is(path.dirname(p)) && !/[*?]/.test(path.dirname(p))) {
      const rx = new RegExp(globToSbplRegex(g, r.home));
      for (const f of fs.readdirSync(path.dirname(p))) if (rx.test(path.join(path.dirname(p), f))) hide.add(path.join(path.dirname(p), f));
    }
  }
  if (r.strict) for (const f of secretsIn(r.root, r.hide, r.show, r.home)) hide.add(f);
  for (const p of [...hide].sort()) if (is(p)) cover(real(p));
  for (const p of linuxDoors()) cover(p);
  // Its own process list: another program's open folders are otherwise a way back out.
  args.push("--unshare-pid", "--unshare-ipc", "--chdir", cwd);
  if (!process.stdin.isTTY) args.push("--new-session");
  return args;
}

/**
 * Already inside a sandbox that keeps files outside the project safe (Codex's own, say)? Two can't
 * always be nested. Found out by trying to write to your home folder, not by asking anyone.
 */
function contained(home: string): boolean {
  const f = path.join(home, `.urd-sandbox-check-${process.pid}`);
  try {
    fs.writeFileSync(f, "", { flag: "wx" });
    fs.rmSync(f, { force: true });
    return false;
  } catch (e) {
    return ["EPERM", "EROFS", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "");
  }
}

/** The command line that starts `argv` in the sandbox, or null when there can't be one here. */
export function boxed(r: BoxRules, argv: string[], cwd: string): string[] | null {
  if (process.platform === "darwin") {
    if (spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" }).status !== 0) return null;
    return ["/usr/bin/sandbox-exec", "-p", macBox(r), ...argv];
  }
  if (process.platform !== "linux") return null;
  const bwrap = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"].find((p) => fs.existsSync(p));
  if (!bwrap || spawnSync(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "true"], { stdio: "ignore" }).status !== 0) return null;
  return [bwrap, ...linuxBox(r, cwd), "--", ...argv];
}

/** Does it hold here? Tries, from inside, what it has to stop and what it has to allow. */
export function testBox(home = userHome()): { works: boolean; why?: string } {
  const dir = fs.mkdtempSync(path.join(real(os.tmpdir()), "urd-box-"));
  // Your home folder is what it protects, so that's where the test has to try.
  const probe = path.join(home, `.urd-sandbox-test-${process.pid}`);
  try {
    const line = boxed(boxRules(dir, false, home), ["/bin/sh", "-c", `echo ok > inside; echo no > ${quote(probe)}; exit 0`], dir);
    if (!line) return { works: false, why: "the operating system wouldn't start it" };
    spawnSync(line[0]!, line.slice(1), { cwd: dir, stdio: "ignore", timeout: 15_000 });
    if (fs.existsSync(probe)) return { works: false, why: "a command inside could change your home folder" };
    if (!fs.existsSync(path.join(dir, "inside"))) return { works: false, why: "a command inside couldn't write a temporary file" };
    return { works: true };
  } finally {
    fs.rmSync(probe, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const say = (s: string) => process.stderr.write(`[urd] ${s}\n`);

async function main(args: string[]): Promise<number> {
  const strict = args[0] === "--strict" && !!args.shift();
  if (args.length !== 4 || args[0] !== "--in") {
    say("this is how Urd starts an agent's command in the sandbox; it isn't for running by hand");
    return 2;
  }
  const [, root, zsh, command] = args as [string, string, string, string];
  const cwd = process.cwd();
  const rules = boxRules(root, strict);
  const argv = [zsh && fs.existsSync("/bin/zsh") ? "/bin/zsh" : fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh", "-c", command];
  let line = boxed(rules, argv, cwd);
  if (!line) {
    if (!contained(rules.home)) {
      say("the sandbox can't start on this computer, so this didn't run. See: urd doctor");
      return 126;
    }
    line = argv;
  }
  // The launcher set these aside to start Urd cleanly: the command gets them back.
  const { URD_NODE_OPTIONS: options, ...env } = process.env;
  if (options) env.NODE_OPTIONS = options;
  // bubblewrap stays behind while something the command left running is still going, and would keep hold
  // of the output, so the agent would wait for it too. It lets go of any it isn't given as its own: so
  // the real ones are passed beside those, and put in place inside.
  const beside = line[0] !== argv[0] && process.platform === "linux";
  if (beside) line.splice(line.length - argv.length, 0, "/bin/sh", "-c", 'exec 1>&3 2>&4 3>&- 4>&-; echo >&5; exec 5>&-; exec "$@"', "sh");
  const child = spawn(line[0]!, line.slice(1), { stdio: beside ? ["inherit", "ignore", "ignore", 1, 2, "pipe"] : "inherit", env });
  // Whether it got as far as starting the command: bubblewrap's own complaints have nowhere to go.
  let started = !beside;
  (child.stdio as Array<NodeJS.ReadableStream | null>)[5]?.on("data", () => (started = true));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) process.on(s, () => child.kill(s));
  const code = await new Promise<number>((done) => {
    child.on("error", (e) => (say(e.message), done(126)));
    child.on("exit", (c, sig) => done(c ?? 128 + (os.constants.signals[sig!] ?? 0)));
  });
  if (code !== 0 && !started) await new Promise((r) => setTimeout(r, 50));
  if (!started && code !== 0) {
    say("the sandbox couldn't start for this folder, so this didn't run. See: urd doctor");
    return 126;
  }
  if (code !== 0) say(strict ? "This ran in Urd's sandbox." : "This ran in Urd's sandbox. If that's why it failed, run it again with these words in front: urd outside");
  return code;
}

if (process.argv[1] && real(process.argv[1]) === real(ME)) process.exitCode = await main(process.argv.slice(2));
