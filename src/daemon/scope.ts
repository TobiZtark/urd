/**
 * What an approval that lasts covers. "For 10 minutes" and "always" used to cover a kind of action,
 * so a yes to deleting `build` also covered deleting `src`. Now they cover the thing you saw: that
 * command, that file, that tool or that website.
 *
 * A command also keeps the fingerprint of the scripts it runs: `bash deploy.sh` stays approved only
 * while deploy.sh stays the same.
 */
import crypto from "node:crypto";
import path from "node:path";
import { analyzeShell, programName, type SimpleCommand } from "../shell.js";
import type { ToolCall } from "../types.js";

export interface Scope {
  kind: "command" | "file" | "tool" | "site";
  /** The command, the file's full path, the tool's name or the website. */
  text: string;
  cwd: string | null;
  /** Fingerprint of the scripts a command runs, when it runs any. */
  scripts?: string;
}

const FILE_TOOLS = /^(Write|Edit|MultiEdit|NotebookEdit|Read|NotebookRead)$/;

function scriptsOf(call: ToolCall, command: string): string | undefined {
  const files = Object.entries(call.urd_files ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  // package.json scripts count for the package managers that run them.
  const pkg = /\b(npm|pnpm|yarn|bun|npx|bunx)\b/.test(command) ? call.urd_scripts ?? null : null;
  if (!files.length && !pkg) return undefined;
  return crypto.createHash("sha256").update(JSON.stringify([files, pkg])).digest("hex");
}

const tidy = (command: string) => command.trim();

export function scopeOf(call: ToolCall): Scope {
  const cwd = call.cwd ?? null;
  const i = call.tool_input;
  if (typeof i.command === "string" && !call.tool_name.startsWith("mcp__")) {
    // Leaving the sandbox is its own approval: a yes inside it doesn't carry over.
    const text = (i.dangerouslyDisableSandbox === true ? "[outside the sandbox] " : "") + tidy(i.command);
    const scripts = scriptsOf(call, i.command);
    return { kind: "command", text, cwd, ...(scripts ? { scripts } : {}) };
  }
  const file = i.file_path ?? i.notebook_path;
  if (FILE_TOOLS.test(call.tool_name) && typeof file === "string") {
    return { kind: "file", text: `${/Read/.test(call.tool_name) ? "read" : "change"} ${path.resolve(cwd ?? "/", file)}`, cwd };
  }
  if (typeof i.url === "string") {
    try {
      return { kind: "site", text: new URL(i.url).host, cwd };
    } catch {
      // not an address: the tool as a whole
    }
  }
  return { kind: "tool", text: call.tool_name, cwd };
}

/**
 * For a yes that's used later: exactly what you were shown. A command and its scripts are in the scope
 * already, and reading a file is the same whichever part is read. A change to a file, a web address or
 * a tool has to be the same one.
 */
export function exactOf(call: ToolCall): string | undefined {
  const s = scopeOf(call);
  if (s.kind === "command" || (s.kind === "file" && /Read/.test(call.tool_name))) return undefined;
  const order = (v: unknown): unknown => (Array.isArray(v) ? v.map(order) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, order(x)])) : v);
  return crypto.createHash("sha256").update(JSON.stringify([call.tool_name, order(call.tool_input)])).digest("hex");
}

/** One plain command, with nothing worked out at run time: safe to compare word by word. */
function plainOne(text: string): SimpleCommand | null {
  const a = analyzeShell(text);
  if (a.tooDeep || a.malformed || a.elevated.length || a.inlineCode.length || a.commands.length !== 1) return null;
  const c = a.commands[0]!;
  if (c.dynamicProgram || c.pipedInput || c.redirectsOut.length || c.viaXargs || c.stdinText !== undefined || c.dynamicArgs?.some(Boolean) || c.globArgs?.some(Boolean)) return null;
  // The analysis unwraps env, timeout and the like; the text must start with the program itself.
  return text.trim().startsWith(c.argv[0]!) ? c : null;
}

/** Deleting something inside what you approved deleting: the same yes. */
function deletesWithin(approved: string, now: string, cwd: string | null): boolean {
  const a = plainOne(approved);
  const b = plainOne(now);
  if (!a || !b || programName(a) !== "rm" || programName(b) !== "rm") return false;
  const flags = (c: SimpleCommand) => new Set(c.argv.slice(1).filter((w) => w.startsWith("-")).flatMap((w) => (w.startsWith("--") ? [w] : [...w.slice(1)])));
  const had = flags(a);
  if ([...flags(b)].some((f) => !had.has(f))) return false;
  const targets = (c: SimpleCommand) => c.argv.slice(1).filter((w) => !w.startsWith("-") && !w.startsWith("~")).map((w) => path.resolve(cwd ?? "/", w));
  const [from, to] = [targets(a), targets(b)];
  if (to.length === 0 || to.length !== b.argv.slice(1).filter((w) => !w.startsWith("-")).length) return false;
  return to.every((t) => from.some((f) => t === f || t.startsWith(f + "/")));
}

/** Does something you approved cover this call? */
export function scopeCovers(approved: Scope | undefined, now: Scope): boolean {
  if (!approved || approved.kind !== now.kind || approved.cwd !== now.cwd) return false;
  if (approved.text === now.text) return approved.scripts === now.scripts;
  return now.kind === "command" && !now.scripts && deletesWithin(approved.text, now.text, now.cwd);
}

/** For the phone, the dashboard and the record: what the approval covers. */
export function scopeWords(s: Scope): string {
  const short = (t: string) => (t.length > 80 ? t.slice(0, 79) + "…" : t);
  if (s.kind === "command") return `this command: ${short(s.text)}`;
  if (s.kind === "file") return `this file: ${short(s.text.replace(/^(read|change) /, ""))}`;
  if (s.kind === "site") return `this website: ${s.text}`;
  return `this tool: ${s.text.replace(/^mcp__/, "").replace(/__/g, " ")}`;
}
