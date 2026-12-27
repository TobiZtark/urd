/** The four risk tiers, lowest to highest. */
export type Tier = "low" | "medium" | "high" | "critical";

export const TIER_ORDER: readonly Tier[] = ["low", "medium", "high", "critical"];

export function tierRank(t: Tier): number {
  return TIER_ORDER.indexOf(t);
}

/**
 * What Urd tells the agent's harness.
 * - pass: Urd has no objection; the harness's own permission rules still apply.
 *   Urd never auto-approves anything, so it can only tighten, never loosen.
 * - ask: the user must approve.
 * - deny: blocked.
 */
export type Decision = "pass" | "ask" | "deny";

export const TIER_DECISION: Record<Tier, Decision> = {
  low: "pass",
  medium: "pass",
  high: "ask",
  critical: "deny",
};

/** A tool call as Claude Code sends it to a PreToolUse hook. */
export interface ToolCall {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id?: string;
  /** Claude Code: the helper this call came from, when it came from one. Only used to draw it. */
  agent_id?: string;
  agent_type?: string;
  /** Added by Urd before a publish: every file the package would contain. */
  urd_publish?: { files: string[] | null };
  /** Added by Urd: the project's package.json scripts, so `npm run x` is checked by what x runs. */
  urd_scripts?: Record<string, string> | null;
  /** Added by Urd: the text of script files the command runs (bash x.sh, python x.py), read before it runs. */
  urd_files?: Record<string, string> | null;
  /** Added by Urd: programs the command runs that Urd can't read, from where an agent could have put them. */
  urd_unread?: Array<{ path: string; sha: string }>;
  /** Added by Urd: secrets files inside the folder a command works in, for recursive searches. */
  urd_nearby_secrets?: string[] | null;
  /** For a write to package.json: the scripts it has now, read by the hook (only you can read your project). */
  urd_existing_scripts?: Record<string, string> | null;
  /** For a whole-file write: the file as it is now, from the hook (null if it doesn't exist), for the diff. */
  urd_before?: string | null;
  /** Added by Urd: the skill or instruction files this call would load, read by the hook. */
  urd_instructions?: Array<{ path: string; text: string }>;
  /**
   * Set by the daemon, never by the caller: which process sent this, according to the operating
   * system. null when it couldn't be told. See daemon/caller.ts.
   */
  urd_caller?: { check: "verified" | "urd-client" | "other"; pid: number; agent?: string; program?: string } | null;
}

export interface RuleMatch {
  ruleId: string;
  tier: Tier;
  reason: string;
}

export interface Verdict {
  tier: Tier;
  decision: Decision;
  matches: RuleMatch[];
  /** One line a person can read. */
  summary: string;
  /** Files the findings are about (for decoy checks). */
  paths?: string[];
}
