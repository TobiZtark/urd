/**
 * Showing an agent a secrets file without its secrets.
 *
 * An agent mostly opens .env to learn which settings there are. So instead of asking you whether it
 * may read the real thing, Urd turns that read down and gives the agent, in the same answer, the
 * file with its values hidden. Nothing is asked, and there is no moment when the real file is read.
 * Your program still reads the real file when it runs.
 *
 * Anything this can't read with certainty is hidden: showing too little costs a question, showing
 * too much costs a secret. The file is read by the hook, which runs as you.
 */
import fs from "node:fs";
import path from "node:path";
import { looksRandom } from "./secretWatch.js";
import { analyzeShell } from "./shell.js";
import type { ToolCall, Verdict } from "./types.js";

export interface HideRequest {
  files: string[];
  /** The command did other things too, which didn't happen either. */
  more: boolean;
}

/** Programs that print a file. */
const VIEWERS = new Set(["cat", "head", "tail", "less", "more", "bat", "nl", "grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "cut", "sort"]);
/** What people put around them: nothing here needs the real values. */
const AROUND = new Set([...VIEWERS, "uniq", "wc", "tr", "echo", "printf", "cd", "ls", "pwd", "true", "false", ":", "test", "[", "stat", "file", "du"]);
/** Signs the values are wanted for something: loading them, or handing them to a program. */
const USES_VALUES = /\$\(|`|[<>]\(|<(?!\s*\/dev\/null)|\b(xargs|export|source|eval|exec|read|while|for|tee)\b|(^|[;&|]\s*)\.\s/;

/** The files to show with their values hidden, when that is all this call needs. Otherwise null: you're asked. */
export function canHide(call: ToolCall, verdict: Verdict): HideRequest | null {
  if (verdict.decision !== "ask") return null;
  const why = verdict.matches.filter((m) => m.tier !== "low" && m.tier !== "medium");
  if (!why.length || why.some((m) => m.ruleId !== "secret-access" || m.tier !== "high")) return null;
  if (call.tool_name === "Read") {
    const f = call.tool_input.file_path;
    if (typeof f !== "string" || !why.every((m) => m.reason.startsWith("Reads a secrets file: "))) return null;
    const files = why.map((m) => m.reason.slice("Reads a secrets file: ".length));
    return { files: [...new Set(files)], more: false };
  }
  const command = call.tool_input.command;
  if (call.tool_name !== "Bash" || typeof command !== "string") return null;
  const a = analyzeShell(command);
  if (a.tooDeep || a.malformed || a.elevated.length || a.inlineCode.length || !a.commands.length || USES_VALUES.test(command)) return null;
  for (const c of a.commands) {
    if (c.dynamicProgram || c.viaXargs || c.dynamicArgs?.some(Boolean) || !AROUND.has(path.basename(c.argv[0] ?? ""))) return null;
    // sed -i, sort -o and awk -i change files rather than print them.
    if (/^(sed|sort|awk|gawk)$/.test(path.basename(c.argv[0]!)) && c.argv.slice(1).some((x) => /^-[a-zA-Z]*[io]|^--(in-place|output|include)/.test(x))) return null;
    if (c.redirectsOut.some((r) => r !== "/dev/null")) return null;
  }
  const files: string[] = [];
  for (const m of why) {
    const p = /^(\S+) uses a secrets file: (.+)$/s.exec(m.reason);
    // Written out in full in the command: with a wildcard, the name in the reason is only an example.
    if (!p || !VIEWERS.has(p[1]!) || !command.includes(path.basename(p[2]!))) return null;
    files.push(p[2]!);
  }
  const all = [...new Set(files)];
  return all.length <= 5 ? { files: all, more: a.commands.length > 1 } : null;
}

const HIDDEN = "(hidden)";
const SENSITIVE = /pass|secret|token|key|auth|cred|pwd|private|salt|pin\b|dsn|cert|signature|webhook|user|login|email|account|_id$|id$/i;
/** Values that say how a program is set up and nothing more. */
const PLAIN = /^(true|false|yes|no|on|off|null|none|0|1|production|prod|development|dev|test|testing|staging|local|debug|info|warn|warning|error|utf-?8|https?|tcp|json|localhost|127\.0\.0\.1|0\.0\.0\.0)$/i;
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/?$/i;
/** The start of a well-known kind of key says which kind it is (live or test), not what it is. */
const KIND = /^(sk_live_|sk_test_|rk_live_|rk_test_|pk_live_|pk_test_|whsec_|ghp_|gho_|ghs_|github_pat_|glpat-|xoxb-|xoxp-|sk-ant-|sk-proj-|npm_|AKIA|ASIA)/;

function hideValue(name: string, raw: string): string {
  const v = raw.trim().replace(/^(["'])(.*)\1$/s, "$2").trim();
  if (v === "") return "(empty)";
  if (!SENSITIVE.test(name) && (PLAIN.test(v) || LOCAL.test(v) || /^\d{1,5}$/.test(v))) return v;
  const kind = KIND.exec(v);
  return kind && v.length > kind[1]!.length + 8 ? `(hidden, starts with ${kind[1]})` : HIDDEN;
}

/** A setting's name, and not a key someone put in its place. When it could be either, it's hidden. */
function okName(n: string): boolean {
  if (n.length > 80 || KIND.test(n) || /[=+]/.test(n) || looksRandom(n.replace(/[_.-]/g, ""), 20)) return false;
  // Names are words. A long stretch with several digits, only hex letters, or capitals scattered through it isn't.
  return !n.split(/[_.\-/:@ ]/).some((w) => w.length >= 16 && (/\d.*\d.*\d/.test(w) || /^[0-9a-f]+$/i.test(w) || (/[a-z]/.test(w) && (w.match(/[A-Z]{2,}/g)?.length ?? 0) >= 2)));
}

function hideJson(v: unknown, name = "", depth = 0): unknown {
  if (depth > 12) return HIDDEN;
  if (Array.isArray(v)) return v.length > 20 ? [`(${v.length} items, hidden)`] : v.map((x) => hideJson(x, name, depth + 1));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x], i) => [okName(k.replace(/^https?:\/\//, "")) && !/@/.test(k) ? k : `(hidden name ${i + 1})`, hideJson(x, k, depth + 1)]));
  if (v === null || typeof v === "boolean") return v;
  return hideValue(name, String(v));
}

const MAX_BYTES = 256 * 1024;
const MAX_LINES = 400;

/** The text of a secrets file with everything that could be a secret hidden. */
export function hideValues(text: string): string {
  const start = text.trimStart();
  if (start.startsWith("{") || start.startsWith("[{")) {
    try {
      return JSON.stringify(hideJson(JSON.parse(text)), null, 2);
    } catch {
      return "(can't be read as JSON, so all of it is hidden)";
    }
  }
  if (/-----BEGIN [A-Z0-9 ]+-----/.test(text) && !/^\s*(export\s+)?[A-Za-z_][\w.-]*\s*=/m.test(text)) {
    return [...text.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----/g)].map((m) => `(${m[1]!.toLowerCase()}, hidden)`).join("\n");
  }
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  let until: string | null = null; // the quote that ends a value spread over several lines
  for (const line of lines) {
    if (out.length >= MAX_LINES) {
      out.push(`(${lines.length - MAX_LINES} more lines, hidden)`);
      break;
    }
    if (until !== null) {
      if (closes(line, until)) until = null;
      continue;
    }
    if (/^\s*$/.test(line)) {
      out.push("");
      continue;
    }
    const comment = /^\s*([#;]|\/\/)(.*)$/s.exec(line);
    if (comment && !/^\s*\/\/[\w.-]+\//.test(line)) {
      // Old values are often left in comments. Only plain words are shown.
      const words = comment[2]!;
      out.push(/[=:]\s*\S|[\w+/-]*\d[\w+/-]*[A-Za-z]|[A-Za-z][\w+/-]*\d|\S{25,}/.test(words) ? `${comment[1]} (hidden comment)` : line);
      continue;
    }
    const section = /^\s*\[([\w .:/-]{1,60})\]\s*$/.exec(line);
    if (section && okName(section[1]!)) {
      out.push(line);
      continue;
    }
    const m = /^(\s*(?:-\s+)?(?:export\s+)?)([A-Za-z_][\w.-]*|\/\/[\w.:/-]+:_?\w+|@[\w-]+:registry)(\s*[=:]\s*)(.*)$/s.exec(line);
    if (!m || !okName(m[2]!)) {
      out.push("(hidden line)");
      continue;
    }
    const [, lead, name, sep, rest] = m as unknown as [string, string, string, string, string];
    const q = /^(["'`])/.exec(rest.trim())?.[1];
    if (q && !closes(rest.trim().slice(1), q)) {
      until = q;
      out.push(`${lead}${name}${sep}${HIDDEN}`);
      continue;
    }
    // A note after the value may hold an old one: it goes too.
    const value = q ? rest.trim() : rest.replace(/\s+#.*$/, "");
    out.push(`${lead}${name}${sep}${/^[|>][+-]?$/.test(value.trim()) ? HIDDEN : value.trim() === "" && /:/.test(sep) ? "" : hideValue(name, value)}`);
  }
  return out.join("\n");
}

function closes(text: string, quote: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && quote !== "'") i++;
    else if (text[i] === quote) return true;
  }
  return false;
}

/** What the agent is told instead of the real file. Never throws, and never says more than it's sure of. */
export function hiddenAnswer(r: HideRequest): string {
  const parts: string[] = [];
  let first: string | null = null;
  for (const f of r.files.slice(0, 5)) {
    const name = path.basename(f);
    let shown: string;
    try {
      const st = fs.statSync(f);
      if (!st.isFile()) shown = "(not a file)";
      else if (st.size > MAX_BYTES) shown = `(${Math.round(st.size / 1024)} KB: too long to show, so all of it is hidden)`;
      else {
        const text = fs.readFileSync(f, "utf8");
        shown = text.includes("\u0000") || text.includes("\ufffd") ? "(not text, so all of it is hidden)" : text.trim() === "" ? "(empty file)" : hideValues(text);
        first ??= name;
      }
    } catch (e) {
      shown = (e as NodeJS.ErrnoException).code === "ENOENT" ? "(there is no such file)" : "(couldn't be read)";
    }
    parts.push(`${f}\n${shown}`);
  }
  return [
    "This isn't an error. Urd shows secrets files with their values hidden, so nobody had to approve this:",
    ...parts,
    `Programs still get the real values when they run, so you rarely need them.${first ? ` If you do need one, run: urd reveal ${/[^\w./-]/.test(r.files[0]!) ? `'${r.files[0]!.replace(/'/g, "'\\''")}'` : r.files[0]} NAME (the user is asked first).` : ""} Don't look for another way to read the file.`,
    ...(r.more ? ["The rest of that command didn't run either. Run it again without this file."] : []),
  ].join("\n\n");
}

/** One value, as NAME=value, for `urd reveal` after you said yes. Null when it isn't there. */
export function revealValue(text: string, name: string): string | null {
  const start = text.trimStart();
  if (start.startsWith("{")) {
    try {
      let v: unknown = JSON.parse(text);
      if (v && typeof v === "object" && name in v) v = (v as Record<string, unknown>)[name];
      else for (const k of name.split(".")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
      return v === undefined ? null : `${name}=${typeof v === "string" ? v : JSON.stringify(v)}`;
    } catch {
      return null;
    }
  }
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${esc}[ \\t]*[=:][ \\t]*("(?:\\\\.|[^"\\\\])*"|'[^']*'|[^\\r\\n]*)`, "m").exec(text);
  return m ? `${name}=${m[1]!.trim().replace(/^(["'])([\s\S]*)\1$/, "$2")}` : null;
}
