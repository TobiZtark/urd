/**
 * Cursor support. Cursor's hooks (documented today under Grok Build's
 * "Agents Window", still using .cursor paths) send different events and
 * fields than Claude Code. This file translates them to Urd's tool calls and
 * translates Urd's verdict back, so Cursor shares the same policy, record,
 * phone approvals and stop button.
 *
 *   beforeShellExecution  -> Bash          (allow / deny / ask)
 *   beforeReadFile        -> Read          (allow / deny only)
 *   preToolUse Write|Edit|Delete -> Write  (allow / deny only)
 *   beforeMCPExecution    -> mcp__server__tool (allow / deny / ask)
 *   postToolUse           -> "ran" note
 *   beforeSubmitPrompt    -> you're at the computer; blocked while agents are stopped
 *   sessionStart          -> session note
 *
 * Where Cursor can't show an approval prompt (file reads and edits), a call
 * Urd would ask about is denied with a message saying why, unless it was
 * approved on your phone. Urd never approves anything on its own.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { userHome } from "./paths.js";
import type { ToolCall } from "./types.js";

export interface CursorInput {
  hook_event_name?: string;
  conversation_id?: string;
  generation_id?: string;
  workspace_roots?: string[];
  cursor_version?: string;
  cwd?: string;
  command?: string;
  file_path?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_use_id?: string;
  mcp_server_name?: string;
  prompt?: string;
  [k: string]: unknown;
}

export const CURSOR_PERMISSION_EVENTS = new Set(["beforeShellExecution", "beforeReadFile", "preToolUse", "beforeMCPExecution"]);
/** Events where Cursor can show its own approval prompt. Elsewhere "ask" has to become deny. */
const CAN_ASK = new Set(["beforeShellExecution", "beforeMCPExecution"]);

function cwdOf(i: CursorInput): string | undefined {
  return (typeof i.cwd === "string" && i.cwd) || i.workspace_roots?.[0] || undefined;
}

/** Cursor gives a shell command no id before it runs. The same command in the same chat has the same one before and after. */
export const shellId = (chat: unknown, command: string): string => `sh-${crypto.createHash("sha256").update(JSON.stringify([chat, command])).digest("hex").slice(0, 24)}`;

/** Turn a Cursor permission event into the tool call Urd checks, or null if it isn't one Urd checks. */
export function cursorToCall(i: CursorInput): ToolCall | null {
  const base = { session_id: i.conversation_id, cwd: cwdOf(i), hook_event_name: "PreToolUse" };
  switch (i.hook_event_name) {
    case "beforeShellExecution":
      if (typeof i.command !== "string") return null;
      // Cursor says whether it will run this in its own sandbox.
      return { ...base, tool_name: "Bash", tool_input: { command: i.command, ...(i.sandbox === false ? { dangerouslyDisableSandbox: true } : i.sandbox === true ? { _sandboxed: true } : {}) }, tool_use_id: shellId(i.conversation_id, i.command) };
    case "beforeReadFile":
      if (typeof i.file_path !== "string") return null;
      return { ...base, tool_name: "Read", tool_input: { file_path: i.file_path } };
    case "preToolUse": {
      const t = i.tool_input ?? {};
      const file = t.file_path ?? t.path ?? t.target_file ?? t.targetFile;
      if (typeof file !== "string") return null;
      // Deleting a file is checked like overwriting it: protected files are blocked, and it is snapshotted first.
      return { ...base, tool_name: "Write", tool_input: { file_path: file, _cursor_tool: i.tool_name ?? "Write" }, tool_use_id: i.tool_use_id };
    }
    case "beforeMCPExecution": {
      const server = String(i.mcp_server_name ?? "unknown").replace(/[^\w-]/g, "_");
      const tool = String(i.tool_name ?? "unknown").replace(/^MCP:/, "");
      return { ...base, tool_name: `mcp__${server}__${tool}`, tool_input: (i.tool_input as Record<string, unknown>) ?? {} };
    }
  }
  return null;
}

/** Turn Urd's answer (Claude Code's shape) into Cursor's. */
export function cursorResponse(event: string, r: Record<string, unknown>): Record<string, unknown> {
  const out = r.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
  const reason = out?.permissionDecisionReason ?? (typeof r.stopReason === "string" ? r.stopReason : "");
  const keep = r.urd ? { urd: r.urd } : {};
  const decision = r.continue === false ? "deny" : out?.permissionDecision;
  if (decision === "deny") return { ...keep, permission: "deny", user_message: reason, agent_message: reason };
  if (decision === "allow") return { ...keep, permission: "allow", user_message: reason };
  if (decision === "ask") {
    if (CAN_ASK.has(event)) return { ...keep, permission: "ask", user_message: reason, agent_message: reason };
    const msg = `${reason}. Cursor can't ask for approval for this kind of action, so Urd blocked it. Pair a phone with Urd to approve these, or do it yourself.`;
    return { ...keep, permission: "deny", user_message: msg, agent_message: `${reason}. Blocked by Urd: ask the user to do this themselves.` };
  }
  // No objection: say nothing, so Cursor's own permission settings still apply.
  return keep;
}

// ---------------------------------------------------------------------------
// hooks.json
// ---------------------------------------------------------------------------

/** Cursor's system-wide hooks file. It belongs to root, so agents can't remove Urd's hooks from it. */
export function cursorManagedPath(): string {
  if (process.env.URD_CURSOR_MANAGED) return process.env.URD_CURSOR_MANAGED;
  return process.platform === "darwin" ? "/Library/Application Support/Cursor/hooks.json" : "/etc/cursor/hooks.json";
}

export function cursorUserPath(): string {
  return path.join(userHome(), ".cursor", "hooks.json");
}

interface CursorHook {
  command: string;
  timeout?: number;
  failClosed?: boolean;
  matcher?: string;
  [k: string]: unknown;
}
interface CursorHooksFile {
  version?: number;
  hooks?: Record<string, CursorHook[]>;
  [k: string]: unknown;
}

const isUrd = (h: CursorHook) => typeof h.command === "string" && /\burd(\.js)?["']?\s+hook\b/.test(h.command);

export function cursorHooksFor(command: string): Record<string, CursorHook[]> {
  const cmd = `${command} --agent cursor --deadline 170`;
  return {
    // Checks: if Urd is down, slow or errors, Cursor blocks the action.
    beforeShellExecution: [{ command: cmd, timeout: 180, failClosed: true }],
    beforeMCPExecution: [{ command: cmd, timeout: 180, failClosed: true }],
    beforeReadFile: [{ command: cmd, timeout: 180, failClosed: true }],
    preToolUse: [{ command: cmd, timeout: 180, failClosed: true, matcher: "^(Write|Edit|Delete|StrReplace|MultiEdit)$" }],
    // Notes: these never get in the way.
    postToolUse: [{ command: cmd, timeout: 15 }],
    beforeSubmitPrompt: [{ command: cmd, timeout: 15 }],
    sessionStart: [{ command: cmd, timeout: 15 }],
    // Something you said yes to since: it hears before it stops, and carries on.
    stop: [{ command: cmd, timeout: 15 }],
  };
}

function readHooks(file: string): CursorHooksFile {
  if (!fs.existsSync(file)) return { version: 1, hooks: {} };
  const text = fs.readFileSync(file, "utf8");
  if (text.trim() === "") return { version: 1, hooks: {} };
  try {
    const parsed = JSON.parse(text) as CursorHooksFile;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch (e) {
    throw new Error(`${file} is not valid JSON, so Urd won't touch it: ${(e as Error).message}`);
  }
}

function writeHooks(file: string, doc: CursorHooksFile, mode: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.urd-tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode });
  fs.renameSync(tmp, file);
}

/** Add Urd's hooks, keeping every other hook in the file. */
export function installCursorHooks(command: string, file: string, managed: boolean): { file: string } {
  const doc = readHooks(file);
  const hooks: Record<string, CursorHook[]> = { ...(doc.hooks ?? {}) };
  for (const [event, ours] of Object.entries(cursorHooksFor(command))) {
    hooks[event] = [...ours, ...(hooks[event] ?? []).filter((h) => !isUrd(h))];
  }
  writeHooks(file, { ...doc, version: doc.version ?? 1, hooks }, managed ? 0o644 : 0o600);
  return { file };
}

export function uninstallCursorHooks(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const doc = readHooks(file);
  let removed = false;
  const hooks: Record<string, CursorHook[]> = {};
  for (const [event, list] of Object.entries(doc.hooks ?? {})) {
    const kept = list.filter((h) => !isUrd(h));
    if (kept.length !== list.length) removed = true;
    if (kept.length) hooks[event] = kept;
  }
  if (removed) writeHooks(file, { ...doc, hooks }, fs.statSync(file).mode & 0o777);
  return removed;
}

export interface CursorHookStatus {
  installed: boolean;
  managed: boolean;
  file?: string;
  failsClosed: boolean;
}

export function cursorHookStatus(): CursorHookStatus {
  for (const [file, managed] of [[cursorManagedPath(), true], [cursorUserPath(), false]] as const) {
    try {
      const doc = readHooks(file);
      const shell = (doc.hooks?.beforeShellExecution ?? []).find(isUrd);
      if (shell) {
        const checks = ["beforeShellExecution", "beforeReadFile", "preToolUse", "beforeMCPExecution"];
        const closed = checks.every((e) => (doc.hooks?.[e] ?? []).some((h) => isUrd(h) && h.failClosed === true));
        return { installed: true, managed, file, failsClosed: closed };
      }
    } catch {
      // unreadable: try the next
    }
  }
  return { installed: false, managed: false, failsClosed: false };
}
