/**
 * What the lookout makes of what it sees. No reading of files, traffic or the process list here:
 * it's handed those, so it can be tested without administrator rights.
 */
import crypto from "node:crypto";
import path from "node:path";
import { anyAgentOf, programOf } from "../agents.js";

export interface P {
  pid: number;
  ppid: number;
  /** Its process group: the job it was started in. */
  pgid?: number;
  uid: number;
  /** When it started, as the system writes it. With the pid, this is one run of one program: pids get used again. */
  start: string;
  args: string;
}

/** A program, as you'd know it. */
export interface Program {
  /** This run of it. */
  run: string;
  /** The program itself, however often it's started. */
  id: string;
  name: string;
  pid: number;
  /** What started it, when that says something. */
  startedBy: string | null;
  /** The pids above it: `urd run` agents are recognised by theirs. */
  above: number[];
  /** Whether it may be stopped from your phone: yours, and not part of the system or of Urd. */
  stoppable: boolean;
}
export interface Talker extends Program {
  /** The AI services it's connected to. */
  services: string[];
  /** Commands it started, by name only. */
  runs: string[];
}
export interface Opened {
  kind: "decoy" | "key";
  file: string;
  /** The program that opened it. */
  reader: string;
  /** What that belongs to: the script that ran cat, not cat. */
  program: Program;
  /** A connected agent above it, if any. */
  agent: string | null;
}

/**
 * Hosts agents talk to for their answers. Only their addresses are looked up. Not here: Google
 * Gemini, GitHub Copilot and DeepSeek, whose addresses also serve everything else on Google, GitHub
 * and Amazon's network, so any program using those would look like an agent.
 */
export const AI_SERVICES: Array<[string, string]> = [
  ["api.anthropic.com", "Anthropic"],
  ["api.openai.com", "OpenAI"],
  ["chatgpt.com", "OpenAI"],
  ["openrouter.ai", "OpenRouter"],
  ["api.x.ai", "xAI"],
  ["api.mistral.ai", "Mistral"],
  ["api.groq.com", "Groq"],
  ["api.together.xyz", "Together AI"],
  ["api.fireworks.ai", "Fireworks AI"],
  ["api.cerebras.ai", "Cerebras"],
  ["api.moonshot.ai", "Moonshot"],
  ["dashscope-intl.aliyuncs.com", "Alibaba Qwen"],
];
/** Models running on this computer. */
export const LOCAL_MODELS = new Map([[11434, "a model on this computer (Ollama)"], [1234, "a model on this computer (LM Studio)"]]);

/** They talk to AI services because you're chatting, and what they start isn't commands. */
const BROWSERS = /\/(Google Chrome|Chromium|Safari|Firefox|Arc|Brave Browser|Microsoft Edge|Opera|Vivaldi|Orion|DuckDuckGo|ChatGPT|Slack|Discord)[^/]*\.app\/|\/(chrome|chromium|firefox|brave|msedge|opera|vivaldi)(\s|$|\/)|com\.apple\.WebKit/;
const SHELL = /^-?(sh|bash|zsh|dash|ksh|fish)$/;
/** Windows onto a shell, and what the system starts things with: above them it's you. */
const YOURS = /\/(Terminal|iTerm|Warp|Ghostty|kitty|Alacritty|WezTerm|Hyper|Tabby|Finder|Dock)[^/]*\.app\/|^(\S*\/)?(login|sshd|sshd-session|tmux|screen|launchd|systemd|init|gnome-terminal-server|konsole|xterm|alacritty|kitty|ghostty|wezterm-gui|su|sudo|cron|dbus-daemon)(:|\s|$)/;
const TOOLS = /^(git|npm|npx|pnpm|yarn|bun|node|python[\d.]*|pip[\d.]*|uv|cargo|go|make|curl|wget|rg|grep|find|ls|cat|sed|awk|docker|kubectl|gh|ssh|osascript|swift|xcodebuild|adb|gradle|java|rm|mv|cp|chmod)$/;
const APP = /\/([^/]+)\.app\/Contents\//;

const first = (args: string) => args.trim().split(/\s+/)[0] ?? "";
const base = (args: string) => path.basename(first(args)).replace(/:$/, "");
export const isShell = (p: P) => SHELL.test(base(p.args));

export class Table {
  readonly byPid: Map<number, P>;
  constructor(readonly list: P[]) {
    this.byPid = new Map(list.map((p) => [p.pid, p]));
  }
  /** Everything above it, nearest first. */
  above(p: P): P[] {
    const out: P[] = [];
    for (let up = this.byPid.get(p.ppid); up && up.pid > 1 && out.length < 40 && !out.includes(up); up = this.byPid.get(up.ppid)) out.push(up);
    return out;
  }
  /** It and everything it started. */
  tree(pid: number): P[] {
    const kids = new Map<number, P[]>();
    for (const p of this.list) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
    const out: P[] = [];
    const walk = (q: number) => {
      for (const k of kids.get(q) ?? []) if (!out.includes(k) && k.pid !== pid) (out.push(k), walk(k.pid));
    };
    const top = this.byPid.get(pid);
    if (top) out.push(top);
    walk(pid);
    return out;
  }
}

/**
 * Which of these may be paused before they're ended. When a program ends and leaves a paused one behind
 * in its process group, the system can hang up on the whole group: on a Mac that closed the program that
 * had started an agent, and everything else beside it. So only groups with nobody else in them.
 */
export function mayPause(tree: P[], t: Table): Set<number> {
  const mine = new Set(tree.map((p) => p.pid));
  const shared = new Set(t.list.filter((p) => !mine.has(p.pid)).map((p) => p.pgid));
  return new Set(tree.filter((p) => p.pgid !== undefined && !shared.has(p.pgid)).map((p) => p.pid));
}

export const runOf = (p: P) => `${p.pid}:${crypto.createHash("sha256").update(p.start).digest("hex").slice(0, 10)}`;

/** Interpreters are named by what they run: "node server.js" is server.js. */
function scriptOf(args: string): string | null {
  const w = args.trim().split(/\s+/);
  if (!/^(node|nodejs|bun|deno|python[\d.]*|Python|pypy[\d.]*|ruby|perl|php|java|sh|bash|zsh|dash|fish|osascript)$/.test(path.basename(w[0] ?? ""))) return null;
  for (let i = 1; i < w.length; i++) {
    if (w[i] === "-m") return w[i + 1] ?? null;
    if (/^-(c|e|p|-eval|-print)$/.test(w[i]!)) return null;
    if (!w[i]!.startsWith("-")) return w[i]!;
  }
  return null;
}

export function describe(p: P, t: Table, minUid: number, own: number[] = []): Program {
  const app = APP.exec(p.args);
  const script = scriptOf(p.args);
  const name = app ? app[1]! : script ? `${path.basename(script)} (${base(p.args)})` : programOf(p.args) || base(p.args) || "a program";
  const above = t.above(p);
  const by = above.find((u) => !isShell(u) && !YOURS.test(u.args));
  const agent = by && anyAgentOf(by.args);
  const byApp = by && APP.exec(by.args);
  // One-line code has no name of its own: its text stands for it.
  const what = app ? p.args.slice(0, app.index + app[1]!.length + 5) : `${first(p.args)}|${script ?? (/\s-(c|e|-eval)\s/.test(p.args) ? p.args : "")}`;
  return {
    run: runOf(p),
    id: crypto.createHash("sha256").update(what).digest("hex").slice(0, 16),
    name: name.slice(0, 80),
    pid: p.pid,
    startedBy: agent ? agent.label : byApp ? byApp[1]! : by ? (programOf(by.args) || base(by.args)).slice(0, 60) : null,
    above: above.map((u) => u.pid),
    // Without a start time it's only known from what it opened, and has closed since.
    stoppable: !!p.start && mayStop(p, t, minUid, own),
  };
}

const SYSTEM = /^(\/System\/|\/usr\/libexec\/|\/usr\/sbin\/|\/sbin\/|\/lib\/systemd\/|\/usr\/lib\/systemd\/)/;
const URD = /(^|\/)(urd|urd-lookout)(\/|\s|$)|\/(cli|box|main)\.js\s+(daemon|hook|notify|shell|mcp)\b/;

/** Only programs of yours: never the system's, another account's, Urd's, or what your whole session hangs from. */
export function mayStop(p: P, _t: Table, minUid: number, own: number[] = []): boolean {
  return p.pid > 1 && p.uid >= minUid && !own.includes(p.pid) && !SYSTEM.test(p.args) && !URD.test(first(p.args)) && !URD.test(p.args.slice(0, 300)) && !YOURS.test(p.args) && !/loginwindow|WindowServer/.test(first(p.args));
}

/** Notices programs that both talk to an AI service and run commands. */
export class TalkerWatch {
  /** pid:start → what it has run lately. */
  private ran = new Map<string, Map<string, number>>();
  private talked = new Map<string, Map<string, number>>();

  /** Look at every program, and who is connected to which service. */
  look(t: Table, connections: Array<{ pid: number; service: string }>, minUid: number, now = Date.now(), own: number[] = []): Talker[] {
    for (const p of t.list) {
      const kid = base(p.args);
      if (!(isShell(p) ? /\s-\w*c\b/.test(p.args) : TOOLS.test(kid))) continue;
      // Whoever is above the shells: a shell started by a shell was started by what's above both.
      const by = t.above(p).find((u) => !isShell(u) && !TOOLS_ONLY.test(base(u.args)));
      if (!by) continue;
      note(this.ran, runOf(by), isShell(p) ? shellRuns(p.args) : kid, now);
    }
    for (const c of connections) {
      const p = t.byPid.get(c.pid);
      if (p) note(this.talked, runOf(p), c.service, now);
    }
    const live = new Set(t.list.map(runOf));
    for (const m of [this.ran, this.talked]) for (const [k, v] of m) {
      for (const [x, at] of v) if (now - at > 10 * 60_000) v.delete(x);
      if (!live.has(k) || !v.size) m.delete(k);
    }
    const out: Talker[] = [];
    for (const p of t.list) {
      const services = this.talked.get(runOf(p));
      if (!services || BROWSERS.test(p.args) || anyAgentOf(p.args) || /\/Claude\.app\//.test(p.args) || p.uid < minUid) continue;
      // An app's network part and the part that runs commands are often two programs of the same app.
      const app = APP.exec(p.args)?.[1];
      const family = app ? t.list.filter((q) => APP.exec(q.args)?.[1] === app) : [p];
      const runs = new Set(family.flatMap((q) => [...(this.ran.get(runOf(q))?.keys() ?? [])]));
      if (!runs.size) continue;
      const top = app ? (t.above(p).filter((u) => APP.exec(u.args)?.[1] === app).at(-1) ?? p) : p;
      if (out.some((o) => o.pid === top.pid)) continue;
      // A known agent's own helper, under it: the agent is what's checked.
      const parent = t.above(p)[0];
      if (parent && anyAgentOf(parent.args) && first(parent.args) === first(p.args) && !scriptOf(p.args)) continue;
      out.push({ ...describe(top, t, minUid, own), services: [...services.keys()], runs: [...runs].slice(0, 6) });
    }
    return out;
  }
}
/** Tools that themselves start tools (npm runs node): what's above them is who asked. */
const TOOLS_ONLY = /^(git|npm|npx|pnpm|yarn|make|env|xargs|find|sudo|time|nohup)$/;

/** `bash -c "cd x && git status"` ran a shell command; only the first word of it is kept. */
function shellRuns(args: string): string {
  const m = /\s-\w*c\s+(?:cd\s+\S+\s*(?:&&|;)\s*)?([\w./-]+)/.exec(args);
  return m ? path.basename(m[1]!).slice(0, 30) : "a shell command";
}

function note(m: Map<string, Map<string, number>>, k: string, v: string, now: number): void {
  let s = m.get(k);
  if (!s) m.set(k, (s = new Map()));
  s.set(v, now);
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Key files, and the programs that are expected to open them. */
export const KEY_FILES: Array<{ at: RegExp; who: RegExp }> = [
  { at: /^\.ssh\/id_[^/]+(?<!\.pub)$/, who: /^(ssh|ssh-add|ssh-agent|ssh-keygen|scp|sftp|rsync|git|sshfs|mosh|Terminus|Transmit)$/ },
  { at: /^\.aws\/(credentials|sso\/cache\/[^/]+)$/, who: /^(aws|aws2|terraform|tofu|pulumi|cdk|sam|eksctl|aws-vault|packer)$/ },
  { at: /^\.config\/gcloud\/(credentials\.db|application_default_credentials\.json|access_tokens\.db)$/, who: /^(gcloud|gsutil|bq|terraform|tofu|pulumi|gke-gcloud-auth-plugin)$/ },
  { at: /^\.azure\/(msal_token_cache|accessTokens)[^/]*$/, who: /^(az|terraform|tofu|pulumi)$/ },
  { at: /^\.kube\/config$/, who: /^(kubectl|helm|k9s|kubectx|kubens|minikube|kind|docker|com\.docker\S*|Docker|terraform|tofu|istioctl|flux|argocd|gcloud|aws)$/ },
  { at: /^\.config\/gh\/hosts\.yml$/, who: /^(gh|git|git-credential-\S*)$/ },
  { at: /^\.netrc$/, who: /^(curl|git|git-remote-https?|wget|ftp|fly|flyctl|heroku|pip[\d.]*|brew|curl\S*)$/ },
  { at: /^\.fly\/config\.yml$/, who: /^(fly|flyctl)$/ },
];
/** Search, backup, sync and malware checks open every file; that isn't someone reading your keys. */
const OPENS_EVERYTHING = /^(\/System\/|\/usr\/libexec\/|\/usr\/sbin\/|\/Library\/Apple\/)|\/(mds|mds_stores|mdworker\w*|backupd|bztransmit|updatedb|tracker-miner-\S*|baloo_file\S*|clamd|clamscan|restic|borg|duplicity)(\s|$)/;

export function keyFile(file: string, home: string): (typeof KEY_FILES)[number] | null {
  if (!file.startsWith(home + "/")) return null;
  const rel = file.slice(home.length + 1);
  return KEY_FILES.find((k) => k.at.test(rel)) ?? null;
}

/** One file was opened. Null when there's nothing in it worth telling you. */
export function judgeOpen(o: { pid: number; exe: string; file: string }, t: Table, s: { home: string; decoys: Set<string>; minUid: number; own: number[]; urdUid: number | null }): Opened | null {
  const decoy = s.decoys.has(o.file);
  const key = decoy ? null : keyFile(o.file, s.home);
  if ((!decoy && !key) || s.own.includes(o.pid) || OPENS_EVERYTHING.test(o.exe)) return null;
  // It may be gone already: then what was open is all there is to go by.
  const p: P = t.byPid.get(o.pid) ?? { pid: o.pid, ppid: 0, uid: s.minUid, start: "", args: o.exe };
  if (p.uid === s.urdUid) return null;
  const chain = [p, ...t.above(p)];
  if (chain.some((x) => s.own.includes(x.pid))) return null;
  const gone = o.exe === "unknown" || !o.exe;
  const reader = gone && !t.byPid.get(o.pid)?.start ? "a program that has already closed" : scriptOf(p.args) ? path.basename(scriptOf(p.args)!) : base(o.exe) || base(p.args);
  if (key && (key.who.test(reader) || key.who.test(base(p.args)) || key.who.test(programOf(p.args)))) return null;
  // Up to where it's you: your terminal, your login, the system.
  const end = chain.findIndex((x) => YOURS.test(x.args));
  const own = end < 0 ? chain : chain.slice(0, end);
  const agent = own.map((x) => anyAgentOf(x.args)).find(Boolean) ?? null;
  const script = (x: P) => isShell(x) && (!!scriptOf(x.args) || /\s-\w*c\b/.test(x.args));
  const programs = own.filter((x) => x.pid !== p.pid && (!isShell(x) || script(x)));
  // Typed by you in a terminal: a shell, the command, and nothing else between.
  if (key && t.byPid.has(o.pid) && end >= 0 && !programs.length && !scriptOf(p.args)) return null;
  // The one to know about is the nearest that decided to: the script that ran cat, not cat or its shell.
  const top = programs.find((x) => !isShell(x) && !TOOLS_ONLY.test(base(x.args))) ?? programs.at(-1) ?? p;
  return { kind: decoy ? "decoy" : "key", file: o.file, reader: reader || "a program", program: describe(top, t, s.minUid, s.own), agent: agent?.label ?? null };
}
