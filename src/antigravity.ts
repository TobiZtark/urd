/**
 * Antigravity support, through its hooks (antigravity.google/docs/hooks).
 *
 * Antigravity sends a JSON object on stdin: `hookEventName`, `toolCall` { id, name, args },
 * `conversationId`, `cwd`, `workspacePaths`. Before a tool runs, the hook answers with
 * `{ "decision": ..., "reason": ... }`. Urd translates its tools to the ones it checks:
 *
 *   run_command   -> Bash   (args.CommandLine)
 *   read_file     -> Read   (args.Path)
 *   write_file    -> Write  (args.Path)
 *   edit_file     -> Edit   (args.Path)
 *   call_mcp_tool -> mcp__server__tool (args.ServerName, args.ToolName, args.Arguments)
 *
 * Antigravity's docs don't say what happens when a hook fails or times out, so `urd hook`
 * always answers with a decision: when Urd can't be reached, the answer is deny.
 */
import fs from "node:fs";
import path from "node:path";
import { userHome } from "./paths.js";
import type { ToolCall } from "./types.js";

export interface AntigravityInput {
  hookEventName?: string;
  toolCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  lastUserInput?: string;
  [k: string]: unknown;
}

export const ANTIGRAVITY_CHECK_EVENTS = new Set(["PreToolUse"]);

function cwdOf(i: AntigravityInput): string | undefined {
  return (typeof i.cwd === "string" && i.cwd) || i.workspacePaths?.[0] || undefined;
}

/** Turn an Antigravity tool call into the one Urd checks, or null for tools Urd doesn't check. */
export function antigravityToCall(i: AntigravityInput): ToolCall | null {
  const name = i.toolCall?.name ?? "";
  const a = i.toolCall?.args ?? {};
  const base = { session_id: i.conversationId, cwd: cwdOf(i), hook_event_name: "PreToolUse", tool_use_id: i.toolCall?.id };
  const p = typeof a.Path === "string" ? a.Path : undefined;
  switch (name) {
    case "run_command":
      if (typeof a.CommandLine !== "string") return null;
      return { ...base, tool_name: "Bash", tool_input: { command: a.CommandLine, ...(a.BypassSandbox ? { dangerouslyDisableSandbox: true } : {}) } };
    case "read_file":
    case "view_file":
      return p ? { ...base, tool_name: "Read", tool_input: { file_path: p } } : null;
    case "write_file":
    case "write_to_file":
      return p ? { ...base, tool_name: "Write", tool_input: { file_path: p, content: typeof a.Content === "string" ? a.Content : "" } } : null;
    case "edit_file":
    case "replace_file_content":
      return p ? { ...base, tool_name: "Edit", tool_input: { file_path: p } } : null;
    case "call_mcp_tool": {
      const server = String(a.ServerName ?? "unknown").replace(/[^\w-]/g, "_");
      const tool = String(a.ToolName ?? "unknown");
      const args = a.Arguments && typeof a.Arguments === "object" ? (a.Arguments as Record<string, unknown>) : {};
      return { ...base, tool_name: `mcp__${server}__${tool}`, tool_input: args };
    }
  }
  // A tool Urd doesn't know (newer Antigravity versions add tools) that names a file is checked
  // as a read or a change of that file, so a new file tool can't skip the secrets rules.
  const fileArgs = Object.entries(a).filter(([k, v]) => typeof v === "string" && v && /path|file|target|source|dest|dir|uri/i.test(k));
  if (fileArgs.length) {
    const readOnly = /^(list|view|read|search|grep|find|get|glob|open|show|stat)/i.test(name);
    const file = String(fileArgs[0]![1]).replace(/^file:\/\//, "");
    return { ...base, tool_name: readOnly ? "Read" : "Edit", tool_input: { file_path: file, _antigravity_tool: name } };
  }
  return null;
}

/** Turn Urd's answer (Claude Code's shape) into Antigravity's. */
export function antigravityResponse(r: Record<string, unknown>): Record<string, unknown> {
  const out = r.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
  const reason = out?.permissionDecisionReason ?? (typeof r.stopReason === "string" ? r.stopReason : "");
  const keep = r.urd ? { urd: r.urd } : {};
  const decision = r.continue === false ? "deny" : out?.permissionDecision;
  if (decision === "deny") return { ...keep, decision: "deny", reason };
  // Approved on your phone: that was you, so Antigravity doesn't need to ask again.
  if (decision === "allow") return { ...keep, decision: "auto_approve", reason };
  // "force_ask" asks you even when Antigravity would otherwise run the tool on its own.
  if (decision === "ask") return { ...keep, decision: "force_ask", reason };
  // No objection: Antigravity's own settings decide, as they would without Urd.
  return { ...keep, decision: "allow" };
}

// ---------------------------------------------------------------------------
// hooks.json
// ---------------------------------------------------------------------------

/** Antigravity's global hooks file. */
export function antigravityHooksPath(): string {
  if (process.env.URD_ANTIGRAVITY_HOOKS) return process.env.URD_ANTIGRAVITY_HOOKS;
  return path.join(userHome(), ".gemini", "config", "hooks.json");
}

interface AgHandler {
  type?: string;
  command: string;
  timeout?: number;
  [k: string]: unknown;
}
interface AgMatcher {
  matcher?: string;
  hooks: AgHandler[];
  [k: string]: unknown;
}
type AgHookSet = { enabled?: boolean; [event: string]: Array<AgMatcher | AgHandler> | boolean | undefined };
type AgFile = Record<string, AgHookSet>;

export const URD_HOOK_NAME = "urd";

export function antigravityHooksFor(command: string): AgHookSet {
  const cmd = `${command} --agent antigravity --deadline 170`;
  return {
    enabled: true,
    PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: cmd, timeout: 180 }] }],
    PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: cmd, timeout: 15 }] }],
    // Events without a matcher take the handlers directly, not wrapped in { hooks: [...] }.
    SessionStart: [{ type: "command", command: cmd, timeout: 15 }],
    // Something you said yes to since: it hears before it stops, and carries on.
    Stop: [{ type: "command", command: cmd, timeout: 15 }],
  };
}

function readFile(file: string): AgFile {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (text.trim() === "") return {};
  try {
    const parsed = JSON.parse(text) as AgFile;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch (e) {
    throw new Error(`${file} is not valid JSON, so Urd won't touch it: ${(e as Error).message}`);
  }
}

/** Add Urd's hooks under the name "urd", keeping every other hook in the file. */
export function installAntigravityHooks(command: string, file = antigravityHooksPath()): { file: string } {
  const doc = readFile(file);
  doc[URD_HOOK_NAME] = antigravityHooksFor(command);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.urd-tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { file };
}

export function uninstallAntigravityHooks(file = antigravityHooksPath()): boolean {
  if (!fs.existsSync(file)) return false;
  const doc = readFile(file);
  if (!(URD_HOOK_NAME in doc)) return false;
  delete doc[URD_HOOK_NAME];
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", { mode: fs.statSync(file).mode & 0o777 });
  return true;
}

export function antigravityHookStatus(file = antigravityHooksPath()): { installed: boolean; enabled: boolean; file: string; outdated?: boolean } {
  try {
    const set = readFile(file)[URD_HOOK_NAME];
    const pre = Array.isArray(set?.PreToolUse) ? (set!.PreToolUse as AgMatcher[]) : [];
    const start = Array.isArray(set?.SessionStart) ? (set!.SessionStart as Array<AgMatcher | AgHandler>) : [];
    // Older Urd versions wrapped SessionStart's handlers, which Antigravity doesn't accept.
    if (start.some((h) => "hooks" in h)) return { installed: true, enabled: false, file, outdated: true };
    const ours = pre.some((m) => (m.matcher === ".*" || m.matcher === undefined) && m.hooks.some((h) => /\burd(\.js)?["']?\s+hook\b/.test(h.command)));
    return { installed: ours, enabled: ours && set?.enabled !== false, file, outdated: false };
  } catch {
    return { installed: false, enabled: false, file, outdated: false };
  }
}
