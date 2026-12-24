// Agents Urd has no hook for. Urd can't check what they do, so the next best thing is to notice
// when one is running and say so plainly, with the way to put it behind Urd: `urd run`.
import { execFile, execFileSync } from "node:child_process";
import path from "node:path";

export interface KnownAgent {
  id: string;
  label: string;
  /** Matches the program's name, after skipping interpreters such as node or python. */
  names?: string[];
  /** Matches anywhere in the full command line (apps and npm packages). */
  pattern?: RegExp;
  /** The agent has hooks Urd can use: connect it this way instead of urd run. */
  hook?: string;
}

/**
 * Agents people run on their own computer. Those with `hook` can be connected; the rest have no hooks Urd can use (or none yet).
 * Claude Code and Cursor are connected through their hooks, so they aren't here.
 */
export const KNOWN_AGENTS: KnownAgent[] = [
  { id: "codex", label: "Codex", hook: "sudo urd install-hook --system", names: ["codex"], pattern: /@openai\/codex\b/ },
  { id: "aider", label: "Aider", names: ["aider"], pattern: /\s-m\s+aider\b/ },
  { id: "gemini", label: "Gemini CLI", hook: "sudo urd install-hook --system", names: ["gemini"], pattern: /@google\/gemini-cli\b/ },
  { id: "antigravity", label: "Antigravity", hook: "urd install-hook --antigravity", names: ["antigravity"], pattern: /Antigravity\.app\/Contents\/MacOS\/[^/\s]+(\s|$)/ },
  { id: "windsurf", label: "Windsurf", names: ["windsurf"], pattern: /Windsurf\.app\/Contents\/MacOS\/[^/\s]+(\s|$)/ },
  { id: "goose", label: "Goose", names: ["goose"] },
  { id: "opencode", label: "OpenCode", hook: "sudo urd install-hook --system", names: ["opencode"], pattern: /\bopencode-ai\b/ },
  { id: "copilot", label: "GitHub Copilot CLI", hook: "sudo urd install-hook --system", pattern: /@github\/copilot\b/ },
  { id: "amp", label: "Amp", pattern: /@sourcegraph\/amp\b/ },
  { id: "qwen", label: "Qwen Code", names: ["qwen"], pattern: /@qwen-code\/qwen-code\b/ },
  { id: "cline", label: "Cline", pattern: /\bcline-core\b|@cline\/cli\b/ },
];

const INTERPRETERS = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "pypy3", "uv", "uvx", "npx", "pipx", "env"]);

/** The program a command line runs: node /x/bin/codex → codex. */
export function programOf(args: string): string {
  const words = args.trim().split(/\s+/);
  let i = 0;
  while (i < words.length) {
    const base = path.basename(words[i]!).replace(/\.(js|mjs|cjs|py|exe)$/, "").toLowerCase();
    const interp = base.replace(/[\d.]+$/, "");
    if (INTERPRETERS.has(interp) || INTERPRETERS.has(base)) {
      i++;
      // Skip the interpreter's own flags (node --no-warnings, python -u). "-m mod" names the program.
      while (i < words.length && words[i]!.startsWith("-")) {
        if (words[i] === "-m" && words[i + 1]) return words[i + 1]!.toLowerCase();
        i++;
      }
      continue;
    }
    return base;
  }
  return "";
}

/** Which known agent a command line is, if any. */
export function agentOf(args: string): KnownAgent | null {
  const prog = programOf(args);
  for (const a of KNOWN_AGENTS) {
    if (a.names?.includes(prog) && !/\.app\/Contents\//.test(args)) return a;
    if (a.pattern?.test(args)) return a;
  }
  return null;
}

export interface Proc {
  pid: number;
  ppid: number;
  args: string;
  uid?: number;
  /** The user the process runs as. */
  user?: string;
}

const PS_ARGS = ["-ww", "-o", "pid=,ppid=,uid=,args="];

function parsePs(out: string): Proc[] {
  const list: Proc[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) list.push({ pid: Number(m[1]), ppid: Number(m[2]), user: m[3] === "0" ? "root" : m[3], args: m[4]! });
  }
  return list;
}

/** Every process on this computer: pid, parent and full command line. For the command line tools. */
export function listProcesses(): Proc[] {
  try {
    return parsePs(execFileSync("ps", ["-A", ...PS_ARGS], { encoding: "utf8", timeout: 5000, maxBuffer: 32 * 1024 * 1024 }));
  } catch {
    return [];
  }
}

/** The same, without blocking: the daemon must keep answering agents while ps runs. */
export function listProcessesAsync(): Promise<Proc[]> {
  return new Promise((resolve) => {
    execFile("ps", ["-A", ...PS_ARGS], { encoding: "utf8", timeout: 5000, maxBuffer: 32 * 1024 * 1024 }, (err, out) => resolve(err ? [] : parsePs(out)));
  });
}

/** One process, or null if it doesn't exist. */
export function processInfo(pid: number): Promise<Proc | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-p", String(pid), ...PS_ARGS], { encoding: "utf8", timeout: 5000 }, (err, out) => resolve(err ? null : (parsePs(out).find((p) => p.pid === pid) ?? null)));
  });
}

export interface Unconnected {
  agent: string;
  label: string;
  pid: number;
  args: string;
}

/**
 * Agents running without Urd. One entry per agent process tree, so an app's helpers or a CLI's
 * child processes don't count twice. `connected` holds the pids of `urd run` processes: anything
 * started under one of them goes through Urd's checked shell.
 */
export function findUnconnected(procs: Proc[], connected: Set<number>): Unconnected[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const self = process.pid;
  const ancestors = function* (p: Proc) {
    let cur = byPid.get(p.ppid);
    for (let n = 0; cur && n < 64; n++) {
      yield cur;
      cur = byPid.get(cur.ppid);
    }
  };
  const found: Unconnected[] = [];
  for (const p of procs) {
    if (p.pid === self) continue;
    const a = agentOf(p.args);
    if (!a) continue;
    let skip = connected.has(p.pid);
    for (const up of ancestors(p)) {
      if (connected.has(up.pid)) { skip = true; break; }
      // A child of the same agent (a helper, a worker) is part of the one already counted.
      if (agentOf(up.args)?.id === a.id) { skip = true; break; }
    }
    if (!skip) found.push({ agent: a.id, label: a.label, pid: p.pid, args: p.args.length > 300 ? p.args.slice(0, 297) + "…" : p.args });
  }
  return found;
}

/** How to start this agent behind Urd. Apps are started from their program file, so they inherit the checked shell. */
export function runHint(u: { agent: string; args: string }): string {
  const known = KNOWN_AGENTS.find((a) => a.id === u.agent);
  if (known?.hook) return known.hook;
  const app = /^(.*?\.app\/Contents\/MacOS\/[^/]+?)(\s+-|$)/.exec(u.args);
  if (app) return `urd run --name ${u.agent} -- "${app[1]}"`;
  return `urd run ${u.agent}`;
}

/** Agents Urd connects through hooks: they're checked, but an agent running as root could undo that. */
const HOOKED_AGENTS: KnownAgent[] = [
  { id: "claude-code", label: "Claude Code", names: ["claude"], pattern: /@anthropic-ai\/claude-code\b/ },
  { id: "cursor", label: "Cursor", names: ["cursor-agent"], pattern: /Cursor\.app\/Contents\/MacOS\/[^/\s]+(\s|$)/ },
];

/** Any agent Urd knows, connected through hooks or not. */
export function anyAgentOf(args: string): KnownAgent | null {
  const prog = programOf(args);
  for (const a of HOOKED_AGENTS) {
    if (a.names?.includes(prog) && !/\.app\/Contents\//.test(args)) return a;
    if (a.pattern?.test(args)) return a;
  }
  return agentOf(args);
}

/**
 * Agents running as root. Root can switch Urd off, change its policy and delete its record, so
 * nothing on this computer can hold such an agent back; the most Urd can do is say so.
 */
export function agentsAsRoot(procs: Proc[]): Unconnected[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const found: Unconnected[] = [];
  for (const p of procs) {
    if (p.user !== "root" || p.pid === process.pid) continue;
    const a = anyAgentOf(p.args);
    if (!a) continue;
    let up = byPid.get(p.ppid);
    let child = false;
    for (let n = 0; up && n < 64; n++, up = byPid.get(up.ppid)) {
      if (up.user === "root" && anyAgentOf(up.args)?.id === a.id) { child = true; break; }
    }
    if (!child) found.push({ agent: a.id, label: a.label, pid: p.pid, args: p.args.length > 300 ? p.args.slice(0, 297) + "…" : p.args });
  }
  return found;
}

/** Plain words for the warning. */
export function unconnectedText(u: { label: string; agent: string; args: string }): string {
  const hook = KNOWN_AGENTS.find((a) => a.id === u.agent)?.hook;
  if (hook) return `${u.label} is running, and Urd isn't checking what it does. Connect it with: ${hook}, then restart it`;
  return `${u.label} is running, and Urd isn't checking what it does. To check it, quit it and start it again with: ${runHint(u)}`;
}
