// Urd's checked shell, and `urd run`, for agents that have no hooks (Codex, Aider, Gemini CLI…).
//
// `urd run codex` starts the agent with Urd's shell first on its PATH (as bash, sh and zsh) and as
// $SHELL. When the agent runs a command through a shell, Urd checks it like any Claude Code
// command before the real shell runs it. This is a seatbelt, not a lock: an agent that calls
// /bin/bash by its full path goes around it. The OS-level protection in the plan closes that gap.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { request, type Endpoint } from "./client.js";
import { projectFacts } from "./publishCheck.js";
import { takeSnapshot, type SnapshotRequest } from "./snapshot.js";
import { agentOf, findUnconnected, listProcesses } from "./agents.js";
import { loadPolicy } from "./policy.js";
import { userHome, userNodeOptions } from "./paths.js";
import { sandboxRules, testSandbox, wrapInSandbox } from "./sandbox.js";

export const SHIM_NAMES = ["bash", "sh", "zsh"] as const;

/** What a shell was asked to do, read the way bash reads its arguments. */
export interface ShellInvocation {
  /** -c: the command string. */
  command?: string;
  /** A script file and its arguments. */
  script?: string[];
  /** Commands come on standard input (no -c and no script, or -s). */
  stdin: boolean;
}

const TAKES_VALUE = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

export function parseShellArgs(args: string[]): ShellInvocation {
  let c = false;
  let s = false;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") { i++; break; }
    if (TAKES_VALUE.has(a)) { i++; continue; }
    if (a.startsWith("--")) continue; // --login, --noprofile, --norc, --posix…
    if (/^[-+][A-Za-z]+$/.test(a)) {
      if (a.startsWith("-") && a.includes("c")) c = true;
      if (a.startsWith("-") && a.includes("s")) s = true;
      // -o and -O can also be the last letter of a group: -eo pipefail
      if (/^[-+][A-Za-z]*[oO]$/.test(a) && a.length > 2) i++;
      continue;
    }
    break;
  }
  const rest = args.slice(i);
  if (c) return { command: rest[0] ?? "", stdin: false };
  if (!s && rest.length) return { script: rest, stdin: false };
  return { stdin: true };
}

/** The real shell called `name`: the first one on PATH that isn't one of Urd's shims. */
export function realShell(name: string, shimDirs: string[] = shimDirsFromEnv()): string {
  const skip = new Set(shimDirs.map((d) => path.resolve(d)));
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || skip.has(path.resolve(dir))) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      // A shim reached through another path (a symlink) still counts as a shim.
      if (skip.has(path.dirname(fs.realpathSync(p)))) continue;
      return p;
    } catch {
      // not here
    }
  }
  for (const p of [`/bin/${name}`, `/usr/bin/${name}`]) if (fs.existsSync(p)) return p;
  return "/bin/sh";
}

function shimDirsFromEnv(): string[] {
  // Always skip Urd's own shim folders, or a shim could end up running itself.
  return [...(process.env.URD_SHIMS ?? "").split(path.delimiter).filter(Boolean), shimDir()];
}

export interface ShellVerdict {
  allowed: boolean;
  reason: string;
}

/** Ask the daemon about one command. Anything that goes wrong is a no: the shell fails closed. */
export async function checkCommand(ep: Endpoint, command: string, cwd: string, env = process.env): Promise<ShellVerdict> {
  const body = {
    agent: env.URD_AGENT || "shell",
    session: env.URD_SESSION || undefined,
    cwd,
    command,
    urd_deadline_ms: 170_000,
    ...projectFacts(command, cwd),
  };
  let r: { status: number; json: unknown };
  try {
    r = await request(ep, "POST", "/hook/shell", JSON.stringify(body), 175_000);
  } catch (e) {
    return { allowed: false, reason: `Urd could not check this command (${(e as Error).message}). Is the Urd daemon running? Check with: urd doctor` };
  }
  const j = (r.json ?? {}) as { decision?: string; reason?: string; error?: string; urd?: { snapshot?: SnapshotRequest } };
  if (r.status !== 200) return { allowed: false, reason: `Urd could not check this command (${j.error ?? `it answered ${r.status}`})` };
  if (j.decision !== "allow") return { allowed: false, reason: j.reason || "Blocked by Urd" };
  if (j.urd?.snapshot) {
    // Save the files before the command runs. A failed snapshot is recorded but never blocks.
    const record = takeSnapshot(j.urd.snapshot);
    await request(ep, "POST", "/snapshot", JSON.stringify({ token: j.urd.snapshot.token, record }), 5000).catch(() => {});
  }
  return { allowed: true, reason: j.reason ?? "" };
}

function blocked(reason: string): void {
  process.stderr.write(`Urd blocked this command: ${reason}\n`);
}

/** Run the real shell with the same arguments, and end this process the way it ended. */
function runReal(real: string, args: string[], env: NodeJS.ProcessEnv): number {
  const r = spawnSync(real, args, { stdio: "inherit", env, argv0: path.basename(real) });
  if (r.error) {
    process.stderr.write(`Urd's shell couldn't start ${real}: ${r.error.message}\n`);
    return 127;
  }
  if (r.signal) {
    process.kill(process.pid, r.signal);
    return 128;
  }
  return r.status ?? 1;
}

/** `urd shell [--as bash] [shell arguments…]`: what the shims run. */
export async function shellMain(argv: string[], ep: Endpoint): Promise<number> {
  let name = "bash";
  if (argv[0] === "--as" && argv[1]) {
    name = argv[1];
    argv = argv.slice(2);
  }
  const real = realShell(name);
  const inv = parseShellArgs(argv);
  const cwd = process.cwd();
  const depth = Number(process.env.URD_SHELL_DEPTH ?? 0) || 0;
  const childEnv: NodeJS.ProcessEnv = { ...process.env, URD_SHELL_DEPTH: String(depth + 1) };
  delete childEnv.URD_SHELL_LAST;

  // A person typing in a terminal isn't an agent: no checks.
  if (inv.stdin && process.stdin.isTTY) return runReal(real, argv, childEnv);

  if (inv.command !== undefined || inv.script) {
    const command = inv.command !== undefined ? inv.command : `${name} ${inv.script!.map(quote).join(" ")}`;
    // Every command is checked, even one that looks like a repeat: anything in the environment
    // can be set by the agent, so it can't be trusted to say "already checked".
    const v = await checkCommand(ep, command, cwd);
    if (!v.allowed) {
      blocked(v.reason);
      return 126;
    }
    return runReal(real, argv, childEnv);
  }
  return stdinLoop(real, argv, ep, cwd, childEnv);
}

function quote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Is this text a whole command yet (no open quotes, loops or here-documents)? */
export function isComplete(real: string, text: string): boolean {
  if (!text.trim()) return true;
  const r = spawnSync(real, ["-n"], { input: text, encoding: "utf8", timeout: 5000 });
  if (r.status === 0) return true;
  // Unfinished input says "unexpected end of file"; a real mistake is complete (the shell reports it).
  return !/unexpected end of file|unexpected EOF|end of file|unmatched|Unterminated|parse error near `\\n'/i.test(r.stderr ?? "");
}

/**
 * Commands piped into the shell, as some agents keep one shell open and write to it. Each whole
 * command is checked before it reaches the real shell; a blocked one never does.
 */
async function stdinLoop(real: string, argv: string[], ep: Endpoint, cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const child = spawn(real, argv, { stdio: ["pipe", "inherit", "inherit"], env });
  child.stdin.on("error", () => {});
  let buffer = "";
  let queue = Promise.resolve();
  const send = (text: string) => {
    queue = queue.then(async () => {
      if (!text.trim() || /^\s*#/.test(text)) {
        child.stdin.write(text);
        return;
      }
      const v = await checkCommand(ep, text.replace(/\n$/, ""), cwd);
      if (v.allowed) child.stdin.write(text);
      else blocked(v.reason);
    });
  };
  process.stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl: number;
    let from = 0;
    while ((nl = buffer.indexOf("\n", from)) >= 0) {
      const candidate = buffer.slice(0, nl + 1);
      if (isComplete(real, candidate)) {
        send(candidate);
        buffer = buffer.slice(nl + 1);
        from = 0;
      } else from = nl + 1;
    }
  });
  process.stdin.on("end", () => {
    if (buffer) send(buffer.endsWith("\n") ? buffer : buffer + "\n");
    buffer = "";
    void queue.then(() => child.stdin.end());
  });
  return new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      resolve(code ?? 1);
    });
  });
}

// --- urd run ----------------------------------------------------------------------------

/**
 * Node and Python programs often run commands through /bin/sh by its full path (exec, execSync,
 * subprocess with shell=True, os.system), which a PATH shim never sees. These small preloads send
 * those through Urd's shell too.
 */
const NODE_PRELOAD = `// Urd: send this program's shell commands through Urd's checked shell.
import cp from "node:child_process";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const dir = process.env.URD_SHIMS;
if (dir) {
  const shim = (s) => {
    if (typeof s !== "string") return path.join(dir, "sh");
    const base = path.basename(s);
    return ["bash", "sh", "zsh"].includes(base) && path.dirname(s) !== dir ? path.join(dir, base) : s;
  };
  const withShell = (o, always) => {
    const opts = o && typeof o === "object" ? { ...o } : {};
    if (always || opts.shell === true || typeof opts.shell === "string") opts.shell = shim(opts.shell);
    return opts;
  };
  const { exec, execSync, spawn, spawnSync, execFile, execFileSync } = cp;
  cp.exec = function (cmd, o, cb) {
    if (typeof o === "function") return exec.call(cp, cmd, withShell(undefined, true), o);
    return exec.call(cp, cmd, withShell(o, true), cb);
  };
  cp.execSync = (cmd, o) => execSync.call(cp, cmd, withShell(o, true));
  const argsAndOpts = (f) => function (cmd, a, o, ...rest) {
    if (Array.isArray(a)) return f.call(cp, cmd, a, o && o.shell ? withShell(o) : o, ...rest);
    return f.call(cp, cmd, a && a.shell ? withShell(a) : a, o, ...rest);
  };
  cp.spawn = argsAndOpts(spawn);
  cp.spawnSync = argsAndOpts(spawnSync);
  cp.execFile = argsAndOpts(execFile);
  cp.execFileSync = argsAndOpts(execFileSync);
  syncBuiltinESMExports();
}
`;

const PYTHON_PRELOAD = `# Urd: send this program's shell commands through Urd's checked shell.
import os as _os
_dir = _os.environ.get("URD_SHIMS")
if _dir:
    import subprocess as _sp
    _sh = _os.path.join(_dir, "sh")
    _init = _sp.Popen.__init__
    def _urd_init(self, args, *a, **kw):
        if kw.get("shell") and not kw.get("executable"):
            kw["executable"] = _sh
        return _init(self, args, *a, **kw)
    _sp.Popen.__init__ = _urd_init
    def _urd_system(cmd):
        return _sp.call(cmd, shell=True) << 8
    _os.system = _urd_system
`;

/** Write the shims: bash, sh and zsh, each running `urdCommand shell --as NAME`, plus the preloads. */
export function writeShims(dir: string, urdCommand: string): void {
  fs.mkdirSync(path.join(dir, "python"), { recursive: true, mode: 0o755 });
  const put = (p: string, body: string, mode: number) => {
    if (!fs.existsSync(p) || fs.readFileSync(p, "utf8") !== body) fs.writeFileSync(p, body, { mode });
    fs.chmodSync(p, mode);
  };
  for (const n of SHIM_NAMES) put(path.join(dir, n), `#!/bin/sh\nexec ${urdCommand} shell --as ${n} "$@"\n`, 0o755);
  put(path.join(dir, "node-preload.mjs"), NODE_PRELOAD, 0o644);
  put(path.join(dir, "python", "sitecustomize.py"), PYTHON_PRELOAD, 0o644);
}

/**
 * The folder of shims. An install puts root-owned ones next to Urd; otherwise they're written to
 * a folder of your own for this user.
 */
export function shimDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url)); // …/dist/src
  const installed = path.resolve(here, "..", "..", "shims");
  if (SHIM_NAMES.every((n) => fs.existsSync(path.join(installed, n)))) return installed;
  const dir = path.join(os.tmpdir(), `urd-shims-${process.getuid?.() ?? "user"}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeShims(dir, `"${process.execPath}" --no-warnings "${path.join(here, "cli.js")}"`);
  return dir;
}

/** Is this program an Electron app? It has an app.asar next to it, or lives inside a macOS .app bundle with Electron. */
export function isElectronApp(program: string): boolean {
  let file = program;
  if (!file.includes("/")) {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      const p = path.join(dir, program);
      if (dir && fs.existsSync(p)) { file = p; break; }
    }
  }
  try {
    file = fs.realpathSync(file);
  } catch {
    return /\.app\/Contents\/MacOS\//.test(file);
  }
  // Anything inside a macOS app bundle, including launchers such as Contents/Resources/app/bin/code.
  if (/\.app\/Contents\//.test(file) || /\.app\/Contents\//.test(program)) return true;
  const dir = path.dirname(file);
  const candidates = [
    path.join(dir, "resources", "app.asar"), // Linux, Windows
    path.join(dir, "..", "Resources", "app.asar"), // macOS bundle
    path.join(dir, "..", "Frameworks", "Electron Framework.framework"),
    path.join(dir, "..", "resources", "app.asar"), // a launcher script in bin/ next to resources/
  ];
  return candidates.some((c) => fs.existsSync(c));
}

/** `urd run --test-sandbox`: show what the sandbox stops on this computer. */
function testSandboxMain(): number {
  const r = testSandbox(sandboxRules(loadPolicy(), userHome()), path.join(os.tmpdir(), `urd-sandbox-test-${process.pid}`), path.join(os.tmpdir(), `urd-sandbox-${process.getuid?.() ?? "user"}`));
  if (r.how === "none") {
    console.log(`No sandbox here: ${r.note ?? "unsupported system"}.`);
    return 1;
  }
  console.log(`Sandbox: ${r.how === "macos-sandbox" ? "macOS sandbox" : "bubblewrap"}`);
  console.log(`  read a secrets file:    ${r.read ? "ALLOWED (not protected)" : "blocked"}`);
  console.log(`  change a secrets file:  ${r.write ? "ALLOWED (not protected)" : "blocked"}`);
  console.log(`  delete a secrets file:  ${r.remove ? "ALLOWED (not protected)" : "blocked"}`);
  return r.read || r.write || r.remove ? 1 : 0;
}

export function runUsage(): string {
  return "Usage: urd run [--name NAME] [--no-sandbox | --sandbox] [--] AGENT [ARGS…]\n       urd run --test-sandbox     (shows what the sandbox stops here)\n  e.g. urd run codex\n       urd run --name antigravity -- /Applications/Antigravity.app/Contents/MacOS/Electron";
}

/** `urd run`: start an agent with Urd's checked shell. */
export async function runMain(argv: string[], ep: Endpoint): Promise<number> {
  let name: string | undefined;
  let sandbox: boolean | undefined;
  while (argv.length) {
    if (argv[0] === "--name" && argv[1]) { name = argv[1]; argv = argv.slice(2); continue; }
    if (argv[0] === "--no-sandbox") { sandbox = false; argv = argv.slice(1); continue; }
    if (argv[0] === "--sandbox") { sandbox = true; argv = argv.slice(1); continue; }
    if (argv[0] === "--test-sandbox") return testSandboxMain();
    if (argv[0] === "--") { argv = argv.slice(1); break; }
    // Passed on to the agent's shells through the environment.
    if (argv[0] === "--socket" && argv[1]) { process.env.URD_SOCKET = argv[1]; ep = { ...ep, socket: argv[1] }; argv = argv.slice(2); continue; }
    if (argv[0] === "--port" && argv[1]) { process.env.URD_PORT = argv[1]; ep = { ...ep, port: Number(argv[1]) }; argv = argv.slice(2); continue; }
    break;
  }
  if (!argv.length) {
    console.error(runUsage());
    return 2;
  }
  const agent = (name ?? path.basename(argv[0]!)).toLowerCase().replace(/\.(app|exe)$/, "");
  // Desktop apps run one copy at a time: starting another hands over to the open window, which
  // isn't behind Urd, and quits. So an app that's already running has to be quit first.
  const already = findUnconnected(listProcesses(), new Set()).filter((u) => u.agent === agent || (agentOf(argv.join(" "))?.id === u.agent));
  if (already.length && isElectronApp(argv[0]!)) {
    const label = already[0]!.label;
    console.error(`${label} is already running (pid ${already.map((u) => u.pid).join(", ")}), and Urd isn't checking it. Starting it again would only hand over to that window. Quit ${label} completely first (⌘Q, or File > Quit), then run this again.`);
    return 1;
  }
  const dir = shimDir();
  const session = `run-${crypto.randomUUID()}`;
  const cwd = process.cwd();
  try {
    const r = await request(ep, "POST", "/run/start", JSON.stringify({ pid: process.pid, agent, session, cwd }), 5000);
    if (r.status !== 200) throw new Error((r.json as { error?: string }).error ?? `it answered ${r.status}`);
  } catch (e) {
    console.error(`Urd isn't answering (${(e as Error).message}), so ${agent} would have every command blocked. Check with: urd doctor`);
    return 1;
  }
  const userShell = path.basename(process.env.SHELL ?? "bash");
  // Electron apps (Antigravity, Windsurf, Cursor…) reject NODE_OPTIONS and log an error for each
  // process, so they get the PATH and $SHELL shims only. Their terminals use $SHELL.
  const electron = isElectronApp(argv[0]!);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
    SHELL: path.join(dir, (SHIM_NAMES as readonly string[]).includes(userShell) ? userShell : "bash"),
    URD_SHIMS: dir,
    ...(electron ? {} : { NODE_OPTIONS: `${userNodeOptions() ? userNodeOptions() + " " : ""}--import ${JSON.stringify(pathToFileURL(path.join(dir, "node-preload.mjs")).href)}` }),
    PYTHONPATH: `${path.join(dir, "python")}${process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ""}`,
    URD_AGENT: agent,
    URD_SESSION: session,
  };
  delete env.URD_NODE_OPTIONS;
  delete env.URD_SHELL_LAST;
  delete env.URD_SHELL_DEPTH;
  // The operating system's sandbox: the agent's own code can't read or change secrets files either.
  // Off by default for desktop apps, whose own sandbox may not start inside another one.
  let run = argv;
  if (sandbox ?? !electron) {
    const w = wrapInSandbox(argv, sandboxRules(loadPolicy(), userHome()), cwd, path.join(os.tmpdir(), `urd-sandbox-${process.getuid?.() ?? "user"}`));
    run = w.argv;
    if (w.how !== "none") process.stderr.write(`Urd: ${agent} runs in a sandbox, so it can't read or change secrets files (.env, ~/.ssh and the rest of your policy's list) or Urd's own files. If it needs one, start it with: urd run --no-sandbox ${argv.join(" ")}\n`);
    else if (w.note) process.stderr.write(`Urd: ${w.note}.\n`);
  }
  process.stderr.write(`Urd: ${agent} is running with Urd's checked shell. Its commands are checked and recorded.\n`);
  const startedAt = Date.now();
  const child = spawn(run[0]!, run.slice(1), { stdio: "inherit", env });
  // Check in regularly, so Urd still knows this agent is behind its shell after Urd restarts.
  const beat = setInterval(() => {
    void request(ep, "POST", "/run/start", JSON.stringify({ pid: process.pid, agent, session, cwd, again: true }), 5000).catch(() => {});
  }, 20_000);
  beat.unref();
  // Ctrl-C reaches the agent directly (same terminal); this process only waits for it.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  const code = await new Promise<number>((resolve) => {
    child.on("error", (e) => {
      console.error(`Couldn't start ${argv[0]}: ${e.message}`);
      resolve(127);
    });
    child.on("exit", (c, sig) => resolve(c ?? (sig ? 128 : 1)));
  });
  clearInterval(beat);
  if (electron && code === 0 && Date.now() - startedAt < 10_000) {
    process.stderr.write(`Urd: ${agent} exited after a few seconds. If a window is still open, it probably handed over to a copy that was already running, which Urd isn't checking. Quit it completely and run this again.\n`);
  }
  process.off("SIGINT", ignore);
  await request(ep, "POST", "/run/end", JSON.stringify({ pid: process.pid }), 3000).catch(() => {});
  return code;
}
