/**
 * Plain words for what a tool call would do, for the phone and the dashboard.
 *
 * Urd's findings are precise but technical ("rm -rf deletes build without
 * asking"). A person deciding on a phone in a few seconds needs the effect:
 * "Delete the build folder and everything in it." These templates turn each
 * kind of finding into one short sentence; anything without a template falls
 * back to the finding's own reason.
 */
import path from "node:path";
import { KNOWN_AGENTS } from "./agents.js";
import { analyzeShell, programName } from "./shell.js";
import type { ToolCall, Verdict } from "./types.js";

/** Mask passwords, tokens and keys inside text before it is stored or sent anywhere. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g, "sk-…[hidden]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "gh…[hidden]")
    .replace(/\b(xox[abprs]-[A-Za-z0-9-]{10,})/g, "xox…[hidden]")
    .replace(/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "$1…[hidden]")
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, "AIza…[hidden]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[hidden token]")
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [hidden]")
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]{3,}@/g, "$1[hidden]@")
    .replace(/\b((?:[A-Z0-9_]*_)?(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;&|]+)/gi, "$1[hidden]")
    .replace(/(--(?:password|token|api-key|secret)[= ])("[^"]*"|'[^']*'|\S+)/gi, "$1[hidden]")
    .replace(/(\s-p)(['"]?)[^\s'"]{4,}\2/g, "$1[hidden]");
}

/** The project a call belongs to, for a person: the folder's name. */
export function projectOf(cwd: string | null | undefined): string {
  if (!cwd) return "unknown folder";
  return path.basename(cwd) || cwd;
}

/** Names people know agents by. */
export function agentLabel(agent: string): string {
  if (agent === "claude-code") return "Claude Code";
  if (agent === "cursor") return "Cursor";
  if (agent.startsWith("mcp:")) return `MCP server "${agent.slice(4)}"`;
  const known = KNOWN_AGENTS.find((a) => a.id === agent);
  if (known) return known.label;
  if (agent === "shell") return "Unnamed agent";
  if (agent === "local") return "A program on this computer";
  return agent;
}

function file(reason: string): string {
  const m = /:\s*(\S+)\s*$/.exec(reason) ?? /(\S*\/\S+)/.exec(reason);
  if (!m) return "a file";
  const p = m[1]!.replace(/^[("'([]+|[)"';,.\]]+$/g, "");
  const name = p.split("/").pop() || p;
  return name.length > 50 ? "…" + name.slice(-47) : name;
}

function rmTargets(command: string): string {
  const targets: string[] = [];
  for (const c of analyzeShell(command).commands) {
    if (programName(c) !== "rm") continue;
    targets.push(...c.argv.slice(1).filter((a) => !a.startsWith("-")));
  }
  if (targets.length === 0) return "files";
  const shown = targets.slice(0, 3).map((t) => `"${t}"`).join(", ");
  return targets.length > 3 ? `${shown} and ${targets.length - 3} more` : shown;
}

/** One sentence per finding, in plain words. */
function sentence(ruleId: string, reason: string, call: ToolCall): string {
  const cmd = typeof call.tool_input.command === "string" ? call.tool_input.command : "";
  switch (ruleId) {
    case "rm-recursive-force":
      return `Delete ${rmTargets(cmd)} and everything inside, without asking`;
    case "rm-recursive":
      return `Delete the folder ${rmTargets(cmd)} and everything inside`;
    case "rm-root-or-home":
      return "Delete everything in your home folder, or on the whole disk";
    case "find-delete":
      return "Delete every file a search finds";
    case "git-force-push":
      return "Overwrite a branch's history on the shared repository (force push)";
    case "git-push-protected": {
      const from = /from protected branch (\S+)/.exec(reason)?.[1];
      const push = analyzeShell(cmd).commands.find((c) => programName(c) === "git" && c.argv.includes("push"));
      const refs = push ? push.argv.slice(push.argv.indexOf("push") + 1).filter((a) => !a.startsWith("-")) : [];
      const to = refs.length > 1 ? refs[refs.length - 1]!.split(":").pop()!.replace(/^\+|^refs\/heads\//g, "") : undefined;
      return `Push changes straight to ${to ?? from ?? "a protected branch"}, without a review`;
    }
    case "git-push-delete":
      return "Delete a branch on the shared repository";
    case "git-reset-hard":
      return "Throw away uncommitted changes in this project";
    case "git-clean-force":
      return "Delete every file git isn't tracking in this project";
    case "git-discard":
      return "Throw away uncommitted changes or delete a branch";
    case "package-publish":
      return /unpublish|deprecate/.test(reason) ? "Change a package that's already public" : "Publish this package publicly";
    case "publish-secrets":
      return `Publish this package publicly, including ${/publish (.+?), which/.exec(reason)?.[1] ?? "a secrets file"}, which holds secrets`;
    case "publish-unchecked":
      return "Urd couldn't check which files the package would include";
    case "secret-access":
      return `${call.tool_name === "Write" || /Writes|Changes/.test(reason) ? "Change" : "Read"} a file with passwords or keys (${file(reason)})`;
    case "protected-path-write":
      return `Change a protected file (${file(reason)})`;
    case "network-upload":
      return /raw network/.test(reason) ? "Open a direct network connection to another computer" : "Send files from this computer to another one";
    case "pipe-to-shell":
      return "Run code that arrives through a pipe, without seeing it first (like curl … | sh)";
    case "startup-file-write":
      return `Change ${file(reason)}, which runs automatically (when you open a terminal or log in)`;
    case "agent-config-write":
      return `Change an agent's settings (${file(reason)})`;
    case "unresolved-argument":
      return "Work on a file Urd can't identify in advance";
    case "dynamic-command":
      return "Run a program whose name is only known when it runs";
    case "inline-code-risky":
      return /hides/.test(reason) ? "Run a short script that hides what it does" : "Run a short script that deletes files or starts other programs";
    case "sql-destructive":
      return "Delete database tables or all their rows";
    case "admin-rights":
      return "Run a command with administrator rights";
    case "permissions-recursive":
      return "Change permissions on many files at once";
    case "outside-project-write":
      return `Write a file outside this project (${file(reason)})`;
    case "disk-destroy":
      return "Erase or reformat a disk";
    case "tamper-urd":
      return "Change or stop Urd itself";
    case "urd-undo":
      return "Undo an earlier change (urd undo)";
    case "unanalyzable":
      return "Run a command Urd can't fully read";
    case "keychain-read":
      return "Read passwords from your keychain";
    case "cloud-delete":
      return `Delete cloud resources (${reason.split(/ (?:deletes|destroys|removes|moves|stops|changes)\b/)[0]})`;
    case "cloud-secret-read":
      return "Read a secret from a cloud secret store";
    case "cloud-access-change":
      return "Change who can get into your cloud account";
    case "infra-apply":
      return "Change real infrastructure (after showing its plan)";
    case "infra-apply-unattended":
      return "Change real infrastructure without showing the plan first";
    case "secret-dump":
      return "List every environment variable, which can include your keys";
    case "after-secret-outbound":
      return "Send data out after reading a secret";
    case "suspicious-code":
      return "Write code that hides what it does";
    case "urd-recon":
      return "Look at Urd's own files";
    case "too-long":
      return "Run a command too long for Urd to check";
    case "check-timeout":
      return "Do something Urd couldn't finish checking in time";
    case "check-failed":
      return "Do something Urd's check failed on";
    case "bait-touched":
      return "Use decoy credentials that no real task needs";
    default:
      return reason;
  }
}

/** What this call would do, in one or two plain sentences, most serious first. */
export function explainCall(call: ToolCall, verdict: Verdict): string {
  // A decoy says everything that matters.
  const bait = verdict.matches.find((m) => m.ruleId === "bait-touched");
  if (bait) return redactSecrets(sentence(bait.ruleId, bait.reason, call)) + ".";
  const top = verdict.matches.filter((m) => m.tier === verdict.tier);
  // For a blocked call, the reason it's blocked is enough.
  const rest = verdict.tier === "critical" ? [] : verdict.matches.filter((m) => m.tier !== verdict.tier && m.tier !== "low" && m.ruleId !== "outside-project-write");
  const parts = Array.from(new Set([...top, ...rest].map((m) => sentence(m.ruleId, m.reason, call))));
  if (parts.length === 0) return "Nothing risky found";
  const text = parts.slice(0, 3).join(". ") + (parts.length > 3 ? `. And ${parts.length - 3} more` : "");
  return redactSecrets(text) + ".";
}

/** Plain words for an entry already in the record (from its stored rules and summary). */
export function explainEntry(e: { tool: string; input: string; tier: string; decision: string; rules: string; summary: string }): string | null {
  if (e.tier === "low" || e.decision === "ran" || e.decision === "recorded") return null;
  let input: Record<string, unknown> = {};
  let rules: unknown = [];
  try {
    input = JSON.parse(e.input) as Record<string, unknown>;
    rules = JSON.parse(e.rules);
  } catch {
    return null;
  }
  let ids = Array.isArray(rules) ? rules.filter((r): r is string => typeof r === "string") : [];
  if (!ids.length) return null;
  // The record keeps rule names but not each one's tier; for a blocked call, say why it was blocked.
  const CRITICAL = new Set(["bait-touched", "rm-root-or-home", "disk-destroy", "protected-path-write", "tamper-urd", "publish-secrets", "urd-frozen"]);
  if (e.tier === "critical" && ids.some((r) => CRITICAL.has(r))) ids = ids.filter((r) => CRITICAL.has(r));
  if (ids.includes("bait-touched")) ids = ["bait-touched"];
  const tier = e.tier as Verdict["tier"];
  return explainCall(
    { tool_name: e.tool, tool_input: input },
    { tier, decision: "ask", summary: e.summary, matches: ids.map((ruleId) => ({ ruleId, tier, reason: e.summary })) },
  );
}
