/**
 * What a yes to "may this leave the sandbox?" covers: the programs you saw, not everything.
 *
 * A program that does one thing (git, adb, xcodebuild) is covered by name. One that runs whatever
 * it's given (python, npx, make) is covered together with what it was given: `npm run deploy`, not
 * npm. A program Urd can't read is covered as it is now: rebuilt or replaced, it's a new one.
 * Where Urd can't tell, the yes covers that exact command.
 */
import crypto from "node:crypto";
import path from "node:path";
import { analyzeShell, programName, scriptRun } from "../shell.js";
import type { ToolCall } from "../types.js";

export interface Programs {
  /** What's remembered. */
  keys: string[];
  /** The same, for you to read. */
  names: string[];
}

/** Only look, move around or print: nothing here needs a yes of its own. What they look at is still checked. */
const PLAIN = new Set(["cd", "ls", "pwd", "cat", "head", "tail", "grep", "egrep", "fgrep", "rg", "wc", "sort", "uniq", "cut", "tr", "echo", "printf", "true", "false", ":", "test", "[", "[[", "sleep", "date", "which", "type", "basename", "dirname", "export", "set", "unset", "wait", "stat", "file", "du", "df", "exit", "read", "local", "return", "shift", "break", "continue"]);
const RUNNERS = new Set(["npx", "bunx", "pnpx", "uvx", "pipx", "corepack"]);
const PACKAGES = new Set(["npm", "pnpm", "yarn", "bun", "deno", "cargo", "go", "make", "gmake", "just", "rake", "bundle", "poetry", "uv", "pdm", "mix", "gradle", "gradlew", "mvn", "mvnw", "composer", "dotnet", "swift", "flutter", "dart", "task", "mise", "nx", "turbo"]);
const CODE = /^(sh|bash|zsh|dash|ksh|fish|python[\d.]*|pypy[\d.]*|node|nodejs|tsx|ts-node|perl|ruby|php|osascript|awk|gawk)$/;
/** Named outright, so a yes to it is a yes to anything it carries: ask about the exact command instead. */
const CARRIERS = new Set(["ssh", "parallel", "watch", "script", "expect", "tmux", "screen", "at", "nsenter", "chroot", "unshare"]);

const exact = (command: string): Programs => ({ keys: [`exactly:${crypto.createHash("sha256").update(command.trim()).digest("hex").slice(0, 24)}`], names: ["this exact command"] });

export const unreadKey = (u: { path: string; sha: string }) => `unread:${u.path}#${u.sha}`;

export function programsIn(call: ToolCall): Programs {
  const command = String(call.tool_input.command ?? "");
  const cwd = call.cwd ?? "/";
  const a = analyzeShell(command);
  if (a.tooDeep || a.malformed || a.elevated.length || a.inlineCode.length || !a.commands.length) return exact(command);
  const unread = new Map((call.urd_unread ?? []).map((u) => [u.path, u]));
  // npx x fetches x and runs it: not the x installed on this computer.
  const fetched = /\b(npx|bunx|pnpx|uvx|dlx)\b/.exec(command)?.[1];
  const out = new Map<string, string>();
  for (const c of a.commands) {
    // PATH=./bin git …: the name no longer says which program it is.
    if ((c.assigns ?? []).some((x) => /^(PATH|LD_|DYLD_|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|BASH_ENV|ENV|GIT_)/.test(x.name))) return exact(command);
    if (!c.argv.length) continue;
    if (c.dynamicProgram || c.viaXargs || c.codeFromPipe) return exact(command);
    const prog = programName(c);
    const rest = c.argv.slice(1);
    const run = scriptRun(c);
    if (run) {
      const abs = path.resolve(cwd, run.path);
      const u = unread.get(abs);
      const name = path.basename(run.path);
      if (u) out.set(unreadKey(u), name);
      else out.set(`run:${prog === name ? "" : prog + " "}${abs}`, prog === name ? name : `${prog} ${name}`);
      continue;
    }
    if (PLAIN.has(prog) && !c.redirectsOut.some((r) => r !== "/dev/null")) continue;
    if (CODE.test(prog) || CARRIERS.has(prog) || (prog === "find" && rest.some((w) => /^-(exec|execdir|ok|okdir)$/.test(w)))) {
      // `python --version` runs nothing of the agent's.
      if (rest.length === 1 && /^(--version|-V|-v|--help)$/.test(rest[0]!)) continue;
      return exact(command);
    }
    if (RUNNERS.has(prog) || PACKAGES.has(prog)) {
      // npx x · npm run deploy · cargo build · make release: up to the second word that isn't an option.
      if (c.dynamicArgs?.slice(1, 4).some(Boolean)) return exact(command);
      const words = rest.filter((w) => !w.startsWith("-"));
      const runs = /^(run|run-script|exec|x|dlx|tool)$/.test(words[0] ?? "");
      const name = [prog, ...words.slice(0, runs ? 2 : 1)].join(" ");
      // In another folder, the same words can mean another program.
      out.set(`named:${name}@${cwd}`, name);
      continue;
    }
    if (fetched && !c.argv[0]!.includes("/")) {
      out.set(`fetched:${prog}`, `${fetched} ${prog}`);
      continue;
    }
    out.set(`program:${c.argv[0]!.includes("/") ? path.resolve(cwd, c.argv[0]!) : prog}`, prog);
  }
  if (out.size > 6) return exact(command);
  // Only looking: the first program stands for it, so there's something to say yes to.
  if (!out.size) return { keys: ["program:looking"], names: ["commands that only look"] };
  return { keys: [...out.keys()], names: [...new Set(out.values())] };
}

export const listed = (names: string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
