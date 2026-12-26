/** What Urd answers each agent, and what a call needs before it runs. */
import path from "node:path";
import { matchesAny, resolveFrom, userHome } from "../paths.js";
import type { Policy } from "../policy.js";
import type { SnapshotRecord, SnapshotRequest } from "../snapshot.js";
import type { ToolCall, Verdict } from "../types.js";

const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Without a stated limit, assume Claude Code's old 30-second hook and answer within 25. */
export const DEFAULT_DEADLINE_MS = 25_000;

export const FROZEN_REASON =
  "Urd has stopped all agents, so this was not run. Don't try another way. Tell the user; they can let agents run again from their phone or with: sudo urd resume";

/** One line describing what a tool call would do, for the phone. */
export function describeCall(call: ToolCall): string {
  const i = call.tool_input;
  const s =
    typeof i.command === "string" ? i.command
    : typeof i.file_path === "string" ? `${call.tool_name} ${i.file_path}`
    : typeof i.notebook_path === "string" ? `${call.tool_name} ${i.notebook_path}`
    : typeof i.url === "string" ? `${call.tool_name} ${i.url}`
    : `${call.tool_name} ${JSON.stringify(i)}`;
  return s.length > 500 ? s.slice(0, 497) + "..." : s;
}

/**
 * Claude Code's response format for a PreToolUse hook. The reason is what you read in the
 * approval prompt (and the agent reads when it's blocked), so it's in plain words: what this
 * does, why that matters, and whether it can be undone.
 */
export function claudeCodeResponse(v: Verdict, plain?: { action: string; why: string; undo: string | null; seq: number }): Record<string, unknown> {
  if (v.decision === "pass") return {};
  const said = plain ? `${plain.action} ${plain.why}${plain.undo ? ` ${plain.undo}` : ""} (Urd #${plain.seq})` : v.summary;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: v.decision,
      permissionDecisionReason: v.decision === "deny" ? `Blocked by Urd: ${said}` : `Urd asks you: ${said}`,
    },
  };
}

/** Which snapshot, if any, a tool call needs before it runs. */
export function snapshotNeeded(call: ToolCall, verdict: Verdict, policy: Policy): Omit<SnapshotRequest, "token" | "for"> | null {
  if (verdict.decision === "deny") return null;
  const cwd = call.cwd ?? process.cwd();
  if (FILE_WRITE_TOOLS.has(call.tool_name) && policy.snapshots.fileEdits) {
    const raw = call.tool_input.file_path ?? call.tool_input.notebook_path;
    if (typeof raw !== "string" || raw === "") return null;
    const target = resolveFrom(raw, cwd, userHome());
    const out = policy.snapshots.settings.leaveOut;
    if (out && matchesAny(target, out.secrets, userHome()) && !matchesAny(target, out.notSecrets, userHome())) return null;
    return { kind: "file", target, settings: policy.snapshots.settings };
  }
  if (call.tool_name === "Bash" && policy.snapshots.folderOnTiers.includes(verdict.tier)) {
    return { kind: "folder", target: path.resolve(cwd), settings: policy.snapshots.settings };
  }
  return null;
}

export function snapshotSummary(r: SnapshotRecord): string {
  if (r.skipped) return `Snapshot skipped: ${r.skipped}`;
  const mb = r.bytes / 1048576;
  const size = mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(r.bytes / 1024))} KB`;
  const file = path.join(r.root, r.file ?? "");
  return r.kind === "file"
    ? r.files === 0
      ? `Noted that ${file} didn't exist yet`
      : `Saved ${file} (${size})`
    : `Saved ${r.files} files (${size}) from ${r.root}${r.leftOut ? `, leaving out ${r.leftOut} secrets file${r.leftOut === 1 ? "" : "s"}` : ""}${(r.ms ?? 0) > 3000 ? `, in ${Math.round(r.ms! / 1000)} seconds` : ""}`;
}

export const noCopyReason = (why: string) =>
  `Urd couldn't save a copy of the files first (${why}), and the approval said this could be undone. Nothing was run. If the user let you work without being asked, it's saved for them: carry on with the rest and tell them at the end. Otherwise ask again: the next question will say it can't be undone`;

export function isRecord(v: unknown): v is SnapshotRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.for === "number" &&
    (r.kind === "file" || r.kind === "folder") &&
    typeof r.root === "string" &&
    (r.id === null || (typeof r.id === "string" && /^[\w.-]+$/.test(r.id))) &&
    (r.manifestHash === null || (typeof r.manifestHash === "string" && /^[0-9a-f]{64}$/.test(r.manifestHash))) &&
    typeof r.files === "number" &&
    typeof r.bytes === "number"
  );
}
