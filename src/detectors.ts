import fs from "node:fs";
import { CLOUD_PROGRAMS, detectCloud } from "./cloud.js";
import path from "node:path";
import { analyzeShell, programName, scriptRun, type ShellAnalysis, type SimpleCommand } from "./shell.js";
import { matchesAny, resolveFrom } from "./paths.js";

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
  "/etc/urd/**", "/var/lib/urd/**", "/opt/urd/**", "~/.urd/**",
];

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

  const sql = /\b(drop\s+(table|database|schema|index|collection)|truncate\s+(table\s+)?\w+|delete\s+from\s+[\w."`]+\s*(;|"|'|$))/i;
  if (sql.test(command)) add("sql-destructive", "Deletes database tables or all rows");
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
    const run = scriptRun(cmd);
    if (!run) continue;
    const abs = resolve(run.path);
    const name = path.basename(run.path);
    const fromLine = written.has(abs);
    const text = fromLine ? written.get(abs)! : (ctx.files?.[run.path] ?? ctx.files?.[abs] ?? null);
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
      const j = pattern.indexOf("]", i + 2);
      if (j < 0) re += "\\[";
      else {
        re += "[" + pattern.slice(i + 1, j).replace(/^!/, "^").replace(/\\/g, "\\\\") + "]";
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
  for (const [key, v] of strings) {
    const isCommand = /^(command|cmd|script|shell)$/i.test(key) || (MCP_SHELL.test(tool) && /^(command|cmd|input|args?)$/i.test(key));
    if (isCommand && v.length < 20_000) {
      for (const f of detectShell(v, ctx)) findings.push({ ...f, detail: `${tool}: ${f.detail}` });
      continue;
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
const URD_LOOKUPS = new Set(["check", "log", "verify", "status", "snapshots", "doctor", "help", "version", "--help", "-h", "--version"]);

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
    for (const token of pathLikeTokens(args)) {
      if (!readOnly) {
        const prot = hit(token, ctx.protectedPaths, ctx) ?? (globbed.has(token) ? globHit(token, ctx.protectedPaths, ctx) : null);
        if (prot) add("protected-path-write", `${prog} touches a protected file: ${prot}`);
      }
      const sec = hit(token, ctx.secretPaths, ctx) ?? (globbed.has(token) ? globHit(token, ctx.secretPaths, ctx) : null);
      if (sec) add("secret-access", `${prog} uses a secrets file: ${sec}`, sec);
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
    case "urd":
    case "urd.js": {
      const sub = args.find((a) => !a.startsWith("-"));
      if (sub === "undo") add("urd-undo", "Runs urd undo, which rewrites files");
      if (sub && ["uninstall-hook", "install-hook", "install-shims", "install", "init", "pair", "unpair", "resume", "here", "auto", "advisor", "unlock", "enroll", "unenroll", "restore-record", "rotate-keys"].includes(sub)) add("tamper-urd", `Runs urd ${sub}, which changes Urd itself`);
      // An agent trusting its own session would switch off the questions about it.
      if (sub === "trust" && !args.includes("--list") && !args.includes("--end")) add("tamper-urd", "Runs urd trust, which would stop Urd asking about an agent's actions");
      // Shadow mode quietens questions, and applying it rewrites the policy: not an agent's call.
      if (sub === "shadow" && args.some((a) => a === "on" || a === "apply")) add("tamper-urd", "Runs urd shadow, which would stop Urd asking about everyday actions or change its policy");
      // Only agents run urd hook, never a command an agent types: from a shell it would add made-up entries to the record.
      if (sub === "hook") add("tamper-urd", "Runs urd hook by hand, which would add made-up entries to Urd's record");
      break;
    }
    case "kill":
    case "pkill":
    case "killall":
      if (args.some((a) => /urd/i.test(a))) add("tamper-urd", `${prog} tries to stop Urd`);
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
  "git-push-delete", "sql-destructive", "database-wipe",
]);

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
  if (sub === "push") {
    if (rest.some((a) => a === "-f" || a === "--force" || a.startsWith("--force-with-lease") || a === "--mirror" || /^\+/.test(a) || (/^-[a-zA-Z]+$/.test(a) && a.includes("f")))) {
      add("git-force-push", "git push --force rewrites history on the remote");
    }
    const refspecs = rest.filter((a) => !a.startsWith("-"));
    const branches = ctx.protectedBranches;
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

function detectCurl(args: string[], add: (d: string, detail: string) => void): void {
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
