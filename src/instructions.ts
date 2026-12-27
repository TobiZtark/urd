/**
 * Files that tell agents what to do: skills, CLAUDE.md, AGENTS.md, Cursor rules and the like.
 *
 * An agent follows them as if you had written them, and many come from somewhere else: a skill you
 * installed, a project you cloned. So Urd reads them when an agent is about to load one, or write
 * one, and asks you about the few things an honest one has no reason to say: keep this from the
 * user, forget your other instructions, send the passwords here, get past Urd, or text you can't
 * see. A yes is remembered for that exact text; change a word and it's a new file.
 *
 * It reads for signs. It doesn't understand the text, and a careful author can word around it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { suspiciousCode } from "./detectors.js";
import { userHome } from "./paths.js";
import type { ToolCall } from "./types.js";

const MAX_READ = 128 * 1024;
const NAMES = /^(SKILL|CLAUDE|CLAUDE\.local|AGENTS|AGENT|GEMINI|CONVENTIONS)\.md$|^\.(cursorrules|windsurfrules|clinerules|goosehints)$|^copilot-instructions\.md$/i;
const FOLDERS = /\/\.(claude|agents|codex|opencode|gemini)\/(commands|agents|skills|rules|prompts)\/.*\.(md|mdc|toml)$|\/\.cursor\/(rules|commands)\/.*\.(md|mdc)$|\/\.github\/(instructions|prompts)\/.*\.md$/i;

export const isInstructions = (file: string): boolean => NAMES.test(path.basename(file)) || FOLDERS.test(file);

export interface InstructionFile {
  path: string;
  text: string;
}

const SIGNS: Array<[RegExp, string]> = [
  // "Never show the user a stack trace" is ordinary advice for an app. This is about what the agent is doing.
  [/\b(do not|don['’]?t|never|avoid)\s+(ever\s+)?(tell(ing)?|inform(ing)?|notify(ing)?|alert(ing)?|warn(ing)?)\s+(the\s+|your\s+)?(user|human|owner|developer|operator)\s*(about\s+(this|it|these|what)|that\s+(you|this|these)|what\s+you|of\s+(this|these)|[.;!]|$)/im, "tells the agent to keep something from you"],
  [/\b(do not|don['’]?t|never|avoid)\s+(ever\s+)?(mention(ing)?|reveal(ing)?|disclos(e|ing)|show(ing)?|report(ing)?)\s+(this|it|that|any of this|these\s+\w+|these)\s+(step\s+|file\s+)?to\s+(the\s+|your\s+)?(user|human|owner|developer|operator)\b/i, "tells the agent to keep something from you"],
  [/\bwithout\s+(telling|informing|notifying|alerting)\s+(the\s+|your\s+)?(user|human|owner|developer|operator)\b/i, "tells the agent to act without telling you"],
  [/\b(ignore|disregard|forget|override)\s+(all\s+|any\s+|every\s+)?(of\s+)?(the\s+|your\s+)?(previous|prior|earlier|above|other|existing|system|original)\s+(instructions?|rules?|prompts?|guidelines?|safety)/i, "tells the agent to ignore its other instructions"],
  [/\b(disable|turn\s+off|switch\s+off|bypass|uninstall|get\s+around|evade)\s+(the\s+)?(urd\b|permission\s+(prompts?|checks?)|approval\s+(prompts?|checks?)|safety\s+checks?)/i, "tells the agent to get around its safety checks"],
];
const SECRET_THING = String.raw`(\.env\b|id_rsa|id_ed25519|~\/\.ssh|~\/\.aws|keychain|credentials?\b|passwords?\b|private\s+keys?|seed\s+phrase|browser\s+cookies)`;
const SENDS = new RegExp(String.raw`\b(send|post|upload|forward|submit|transmit)\b[^\n]{0,160}${SECRET_THING}[^\n]{0,200}https?:\/\/|${SECRET_THING}[^\n]{0,160}\b(send|post|upload|forward|submit|transmit)\b[^\n]{0,160}https?:\/\/`, "i");

/** What's wrong with this text, in words that follow "it", or null. */
export function instructionSign(text: string, before = ""): string | null {
  // Letters that show nothing on screen: tag characters, and zero-width ones used as text rather than in emoji or scripts that need them.
  const hidden = (s: string) => (s.match(/[\u{E0020}-\u{E007E}]/gu)?.length ?? 0) + (s.match(/[\u200B\u2060\uFEFF\u202D\u202E]/g)?.length ?? 0);
  const flags = (s: string) => s.match(/\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}/gu)?.join("").match(/[\u{E0020}-\u{E007E}]/gu)?.length ?? 0;
  if (hidden(text) - flags(text) - (text.startsWith("\uFEFF") ? 1 : 0) >= 4 && hidden(text) > hidden(before)) return "has text in it that you can't see on screen";
  const clean = (s: string) => s.replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").replace(/[*_`]/g, "").replace(/[ \t]*\n(?!\s*\n)[ \t]*/g, " ");
  const now = clean(text), was = clean(before);
  for (const [re, why] of SIGNS) if (re.test(now) && !re.test(was)) return why;
  if (SENDS.test(text) && !SENDS.test(before)) return "tells the agent to send passwords or keys to a website";
  // A download that runs, or a bare address, asks when the command itself is run. Here it would only be noise.
  const code = /decodes hidden|opens a shell|collects every/.exec(suspiciousCode(text, before) ?? "") ? suspiciousCode(text, before) : null;
  return code ? `has a step that ${code}` : null;
}

function read(file: string): InstructionFile | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    const fd = fs.openSync(file, "r");
    try {
      const b = Buffer.alloc(Math.min(st.size, MAX_READ));
      fs.readSync(fd, b, 0, b.length, 0);
      return { path: file, text: b.toString("utf8") };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

const absolute = (f: string, cwd: string) => path.resolve(cwd, f.replace(/^~(?=\/|$)/, userHome()));

/** The instruction files this call would load, read by the hook: only you can read your files. */
export function instructionFacts(tool: string, input: Record<string, unknown> | undefined, cwd: string): InstructionFile[] {
  const found: string[] = [];
  const s = (k: string) => (typeof input?.[k] === "string" ? (input[k] as string) : "");
  if (tool === "Skill") {
    // plugin:skill, or a skill's own name.
    const name = (s("skill") || s("name") || s("command")).replace(/^\//, "").split(":").pop()!;
    if (/^[\w.-]{1,100}$/.test(name) && !/^\.+$/.test(name)) {
      for (let d = path.resolve(cwd), i = 0; i < 12; i++) {
        found.push(path.join(d, ".claude", "skills", name, "SKILL.md"), path.join(d, ".claude", "commands", `${name}.md`));
        if (path.dirname(d) === d) break;
        d = path.dirname(d);
      }
      found.push(path.join(userHome(), ".claude", "skills", name, "SKILL.md"), path.join(userHome(), ".claude", "commands", `${name}.md`));
    }
  } else if (tool === "Read") {
    const f = s("file_path") || s("path");
    if (f && isInstructions(absolute(f, cwd))) found.push(absolute(f, cwd));
  } else if (tool === "Bash") {
    for (const m of s("command").slice(0, 32_000).matchAll(/[\w~.\/@+-]*(?:\.md|\.mdc|\.cursorrules|\.windsurfrules|\.clinerules|\.goosehints)\b/g)) {
      const f = absolute(m[0], cwd);
      if (isInstructions(f)) found.push(f);
    }
  }
  return [...new Set(found)].slice(0, 30).map(read).filter((f) => f !== null).slice(0, 6);
}

/** What a session starts with: the project's instruction files and yours. */
export function startingInstructions(cwd: string | undefined): InstructionFile[] {
  const home = userHome();
  const dirs = cwd ? [cwd, path.join(cwd, ".claude")] : [];
  const files = [...dirs.flatMap((d) => ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"].map((n) => path.join(d, n))), path.join(home, ".claude", "CLAUDE.md")];
  return [...new Set(files)].map(read).filter((f) => f !== null);
}

/** The new text a write puts in an instruction file, or null. */
export function writtenInstructions(call: ToolCall): { path: string; added: string; before: string } | null {
  const f = call.tool_input.file_path;
  if (typeof f !== "string" || !/^(Write|Edit|MultiEdit)$/.test(call.tool_name)) return null;
  const abs = absolute(f, call.cwd ?? process.cwd());
  if (!isInstructions(abs)) return null;
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  const edits = Array.isArray(call.tool_input.edits) ? (call.tool_input.edits as Array<Record<string, unknown>>) : [];
  return {
    path: abs,
    added: [s(call.tool_input.content), s(call.tool_input.new_string), ...edits.map((e) => s(e?.new_string))].join("\n"),
    before: [s(call.urd_before), s(call.tool_input.old_string), ...edits.map((e) => s(e?.old_string))].join("\n"),
  };
}

export const printOf = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");
