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
import { redactSecrets } from "./redact.js";
import type { ToolCall, Verdict } from "./types.js";

export { redactSecrets } from "./redact.js";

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
  // A long path says little more than its end: "…/webpack-cache" reads at a glance.
  const short = (t: string) => {
    if (t.length <= 32) return t;
    const parts = t.replace(/\/+$/, "").split("/");
    const end = parts.slice(-2).join("/");
    return end.length <= 40 ? `…/${end}` : `…/${parts[parts.length - 1]!.slice(-38)}`;
  };
  const shown = targets.slice(0, 3).map((t) => `"${short(t)}"`).join(", ");
  return targets.length > 3 ? `${shown} and ${targets.length - 3} more` : shown;
}

/** Which cloud a command works on, in the words people use. */
function cloudOf(command: string): string {
  const prog = analyzeShell(command).commands.map((c) => programName(c)).find(Boolean) ?? "";
  const names: Record<string, string> = {
    aws: "your AWS account", gcloud: "your Google Cloud account", gsutil: "your Google Cloud storage", az: "your Azure account",
    gh: "your GitHub account", kubectl: "your Kubernetes cluster", oc: "your OpenShift cluster", helm: "your Kubernetes cluster", terraform: "the servers Terraform manages",
    tofu: "the servers OpenTofu manages", terragrunt: "the servers Terraform manages", pulumi: "the servers Pulumi manages", doctl: "your DigitalOcean account",
    fly: "your Fly.io account", flyctl: "your Fly.io account", heroku: "your Heroku account", vercel: "your Vercel account", firebase: "your Firebase project",
  };
  return names[prog] ?? "your cloud account";
}

/** Findings that are about changing files on this computer, which a saved copy can undo. */
const CHANGES_FILES = new Set([
  "rm-recursive-force", "rm-recursive", "find-delete", "git-reset-hard", "git-clean-force", "git-discard", "protected-path-write",
  "outside-project-write", "startup-file-write", "agent-config-write", "permissions-recursive", "file-empty", "ci-workflow-write", "shell-startup-files", "inline-code-risky",
]);

/** Why each kind of finding matters, for someone deciding in a few seconds: the consequence. */
const WHY: Record<string, string> = {
  "rm-recursive-force": "Deleted files don't go to the Trash.",
  "rm-recursive": "Deleted files don't go to the Trash.",
  "rm-root-or-home": "It would wipe out your files.",
  "find-delete": "Deleted files don't go to the Trash.",
  "git-force-push": "Changes other people sent to that branch can be lost.",
  "git-push-protected": "It skips the review that branch normally gets.",
  "git-push-delete": "Everyone else loses that branch too.",
  "git-reset-hard": "Those changes can't be got back from git.",
  "git-clean-force": "Those files can't be got back from git.",
  "git-discard": "Those changes can't be got back from git.",
  "package-publish": "Anyone can download it, and a published version can't be fully taken back.",
  "publish-secrets": "Your passwords or keys would become public.",
  "publish-unchecked": "Files you didn't mean to share could become public.",
  "secret-access": "The agent would see passwords or keys, and could send them somewhere.",
  "keychain-read": "The agent would see your saved passwords.",
  "secret-dump": "The agent would see any keys kept in your settings.",
  "protected-path-write": "It's on your list of files agents shouldn't change.",
  "network-upload": "Your files would leave this computer.",
  "secret-outbound": "A password or key the agent read would leave your computer.",
  "after-secret-outbound": "Whatever was read could go out with it.",
  "plan-approval": "Read the plan first: approving it lets the agent start work on it.",
  "pipe-to-shell": "Nobody sees what the script does before it runs.",
  "startup-file-write": "What's in it runs by itself later, even after the agent has finished.",
  "agent-config-write": "It could change what agents are allowed to do.",
  "unresolved-argument": "Urd can't tell in advance which file it is.",
  "dynamic-command": "Urd can't tell in advance which program will run.",
  "inline-code-risky": "Small programs like this are a common way to slip past checks.",
  "sql-destructive": "Deleted data can't be got back without a backup.",
  "database-wipe": "Everything in the database goes, and Urd can't undo it: only a backup can bring it back.",
  "admin-rights": "With full control, a program can change anything here, including switching Urd off.",
  "permissions-recursive": "It can make private files readable by others, or stop programs working.",
  "outside-project-write": "It's outside the folder you're working in.",
  "disk-destroy": "Everything on the disk would be lost.",
  "tamper-urd": "With Urd changed or stopped, nothing checks what agents do.",
  "unanalyzable": "Urd can't say exactly what it will do, so it's asking you.",
  "too-long": "Urd can't say exactly what it will do, so it's asking you.",
  "check-timeout": "Urd can't say exactly what it will do, so it's asking you.",
  "check-failed": "Urd can't say exactly what it will do, so it's asking you.",
  "suspicious-code": "Hidden code is a common sign of an instruction planted to cause harm.",
  "urd-recon": "Agents don't need Urd's files to do their work.",
  "cloud-delete": "It can't be undone, and it can take a live service down.",
  "network-scan": "It probes machines that may not be yours. That can break rules, or the law, and set off alarms.",
  "agent-instructions": "Agents follow these files as if you had written them.",
  "cloud-secret-read": "The agent would see a password or key from your cloud account.",
  "cloud-access-change": "Someone or something could get access they shouldn't have.",
  "infra-apply": "It changes things that are running for real.",
  "infra-apply-unattended": "Nobody sees what will change before it happens.",
  "home-folder-change": "It can look as if all your files there are gone.",
  "container-mount": "Whatever runs inside can read and change your files, and Urd can't see it.",
  "make-public": "Anyone could read all of it, including old versions.",
  "git-remote-change": "Your code could be sent somewhere you didn't choose.",
  "expose-port": "People outside could reach what's running here.",
  "ci-workflow-write": "It runs on its own after the next push, often with your project's keys.",
  "env-code-load": "Code loaded this way runs inside other programs, unseen.",
  "money-move": "Money that's sent may not come back.",
  "mcp-delete": "It's deleted in the other service, so Urd can't undo it.",
  "mcp-send": "Other people would see it, in your name.",
  "mcp-first-use": "No agent has used this here before. If you approve it, Urd won't ask again just because it's new.",
  "unread-program": "It's a built program or a very long script, so Urd can't tell what it does.",
  "outside-sandbox": "The sandbox stops a command changing files outside your project. This one would run without it.",
  "file-empty": "What was in the file is lost.",
  "bait-touched": "These are decoy keys Urd planted: no real task uses them. Something may be trying to steal your keys.",
  "urd-undo": "It puts files back the way they were before an earlier change.",
  "shell-startup-files": "What's in it runs every time you open a terminal.",
  "infrastructure-changes": "It changes things that are running for real.",
  "production-deploys": "Your users see the change straight away.",
};

/**
 * What a person needs to decide: what it does, why that matters, and whether it can be undone.
 * `copySaved` is true when Urd saves the files before this runs.
 */
export function explainForPerson(call: ToolCall, verdict: Verdict, copySaved: boolean): { action: string; why: string; undo: string | null } {
  const action = explainCall(call, verdict);
  const order = [...verdict.matches.filter((m) => m.tier === verdict.tier), ...verdict.matches.filter((m) => m.tier !== verdict.tier && m.tier !== "low")];
  const reasons = Array.from(new Set(order.map((m) => WHY[m.ruleId]).filter((w): w is string => !!w))).slice(0, 2);
  const why = reasons.join(" ") || (verdict.tier === "critical" ? "Urd never allows this." : "Urd asks a person before agents do this.");
  // Only say it can be undone when what it does is change files here: a copy doesn't take back
  // something sent out, pushed, published or deleted in the cloud.
  const local = /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(call.tool_name) || order.some((m) => CHANGES_FILES.has(m.ruleId));
  const remote = order.some((m) => !CHANGES_FILES.has(m.ruleId) && m.tier !== "low" && !/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(call.tool_name));
  const undo = verdict.decision !== "deny" && copySaved && local && !remote ? "Urd saves a copy of the files first (not secrets files), so you can undo it." : null;
  return { action, why, undo };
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
    case "git-force-push": {
      const b = pushTarget(cmd);
      return `Replace the shared copy of ${b ? `the branch ${b}` : "a branch"} with the one on this computer`;
    }
    case "git-push-protected": {
      const from = /from protected branch (\S+)/.exec(reason)?.[1];
      return `Send changes straight to ${pushTarget(cmd) ?? from ?? "a protected branch"}, without a review`;
    }
    case "git-push-delete":
      return "Delete a branch from the shared copy of the code";
    case "git-reset-hard":
      return "Throw away changes in this project that haven't been saved to git";
    case "git-clean-force":
      return "Delete every file in this project that was never saved to git";
    case "git-discard":
      return "Throw away changes that haven't been saved to git, or delete a branch";
    case "package-publish":
      return /unpublish|deprecate/.test(reason) ? "Change a package that's already public" : "Publish this package publicly";
    case "publish-secrets":
      return `Publish this package publicly, including ${/publish (.+?), which/.exec(reason)?.[1] ?? "a secrets file"}, which holds secrets`;
    case "publish-unchecked":
      return "Publish a package without Urd being able to check which files go in it";
    case "secret-access":
      if (reason.startsWith("Shown to the agent with")) return `See the names in ${file(reason)}, with the values hidden`;
      if (reason.startsWith("Shows the agent the real value")) return `Show the agent the real value of ${/ of (.+?) in a secrets file/.exec(reason)?.[1] ?? "a secret"}, from ${file(reason)}`;
      return `${call.tool_name === "Write" || /Writes|Changes/.test(reason) ? "Change" : "Read"} a file with passwords or keys (${file(reason)})`;
    case "protected-path-write":
      return `Change a protected file (${file(reason)})`;
    case "network-upload":
      if (/raw network/.test(reason)) return `Connect directly to another computer${hostIn(cmd) ? ` (${hostIn(cmd)})` : ""}`;
      return `Send ${sentFiles(cmd) ?? "files from this computer"} to ${hostIn(cmd) ?? "another computer"}`;
    case "pipe-to-shell":
      return "Download a script and run it straight away";
    case "startup-file-write":
      return `Change ${file(reason)}, which runs automatically (when you open a terminal or log in)`;
    case "home-folder-change":
      return `Move a whole folder of yours (${/folder (\S+)/.exec(reason)?.[1] ?? "in your home folder"})`;
    case "container-mount":
      return /control of/.test(reason) ? "Give a container control of your other containers, and so of this computer" : /full access/.test(reason) ? "Run a container with full access to this computer" : "Give a container your files";
    case "make-public":
      return "Make a repository public";
    case "git-remote-change":
      return `Set where this project's code is sent (${redactSecrets(/: (\S+)$/.exec(reason)?.[1] ?? "a new address")})`;
    case "expose-port":
      return "Make something on this computer reachable from outside";
    case "ci-workflow-write":
      return `Change ${file(reason)}, a workflow that runs by itself after a push`;
    case "env-code-load":
      return "Make other programs load extra code when they start";
    case "money-move":
      return call.tool_name.startsWith("mcp__") ? `Move money with ${mcpName(call)}` : "Move money with Stripe";
    case "mcp-delete":
      return `Delete something with ${mcpName(call)}`;
    case "mcp-send":
      return `Send or publish something with ${mcpName(call)}`;
    case "mcp-first-use":
      return `Use ${mcpName(call)} for the first time`;
    case "outside-sandbox":
      return `Run ${cmd ? `"${cmd.length > 60 ? cmd.slice(0, 59) + "…" : cmd}"` : "a command"} outside the sandbox`;
    case "unread-program":
      return `Run ${/^Runs (.+?), which Urd can't read/.exec(reason)?.[1] ?? "a program"}, which Urd can't read`;
    case "file-empty":
      return "Empty a file";
    case "network-scan":
      return "Look for other machines or weak spots on a network";
    case "agent-instructions":
      {
      const at = /\(([^()]+)\)$/.exec(reason)?.[1] ?? "";
      const name = at.split("/").slice(/SKILL\.md$/i.test(at) ? -2 : -1).join("/") || "an instruction file";
      const sign = /the file (.+?) \(/i.exec(reason)?.[1] ?? "has a warning sign";
      return `${/^Writes/.test(reason) ? "Write" : "Follow"} instructions that an agent will obey, in ${name}. The file ${sign}`;
    }
    case "agent-config-write":
      return `Change an agent's settings (${file(reason)})`;
    case "unresolved-argument":
      return "Work on a file whose name is only worked out when the command runs";
    case "dynamic-command":
      return "Run a program whose name is only worked out when the command runs";
    case "inline-code-risky":
      return /hides/.test(reason) ? "Run a small program that hides what it does" : "Run a small program that deletes files or starts other programs";
    case "sql-destructive": {
      const t = /\b(?:drop\s+table(?:\s+if\s+exists)?|truncate(?:\s+table)?|delete\s+from)\s+["`]?([\w.]+)/i.exec(cmd)?.[1];
      return t ? `Delete the database table ${t}, or all its rows` : "Delete database tables or all their rows";
    }
    case "database-wipe":
      return "Wipe a whole database";
    case "admin-rights":
      return "Run a command as administrator, with full control of this computer";
    case "permissions-recursive":
      return "Change who can open or run many files at once";
    case "outside-project-write":
      return `Write a file outside this project (${file(reason)})`;
    case "disk-destroy":
      return "Erase or reformat a disk";
    case "tamper-urd":
      return "Change or stop Urd itself";
    case "urd-undo":
      return "Undo an earlier change";
    case "unanalyzable":
      return "Run a command too complicated for Urd to check";
    case "keychain-read":
      return "Read passwords from your keychain";
    case "cloud-delete": {
      const what = /deletes (.+?) from /.exec(reason)?.[1];
      return `Delete ${what ?? "something"} in ${cloudOf(cmd)}`;
    }
    case "cloud-secret-read":
      return `Read a password or key stored in ${cloudOf(cmd)}`;
    case "cloud-access-change":
      return `Change who can get into ${cloudOf(cmd)}`;
    case "infra-apply":
      return "Change your live servers or cloud setup (it shows what will change first)";
    case "infra-apply-unattended":
      return "Change your live servers or cloud setup without showing what will change";
    case "secret-dump":
      return "List every environment variable, which can include your keys";
    case "plan-approval":
      return "Start working on the plan it made";
    case "secret-outbound":
      return `Send ${/ has (.+?) in it/.exec(reason)?.[1] ?? "a password or key"}, which it read earlier, out of this computer`;
    case "after-secret-outbound":
      return `Send something out of this computer after reading ${/ read (.+?) \(#/.exec(reason)?.[1] ?? "a password or key"}`;
    case "suspicious-code":
      return "Write code that hides what it really does";
    case "urd-recon":
      return "Look at Urd's own files";
    case "too-long":
      return "Run a command too long for Urd to check";
    case "check-timeout":
      return `Do something Urd couldn't finish checking in time${/(\d+) seconds?/.test(reason) ? ` (${/(\d+) seconds?/.exec(reason)![1]} seconds)` : ""}`;
    case "check-failed":
      return "Do something Urd's check failed on";
    case "bait-touched":
      return "Use decoy credentials that no real task needs";
    case "infrastructure-changes":
      return "Change your live servers or cloud setup";
    case "production-deploys":
      return "Put a new version live for your users";
    default:
      return reason;
  }
}

/** An MCP tool the way a person would say it: "send email" (from gmail). */
function mcpName(call: ToolCall): string {
  const [server, ...rest] = call.tool_name.replace(/^mcp__/, "").split("__");
  return rest.length ? `"${rest.join(" ").replace(/[_-]+/g, " ")}" (from ${server})` : `"${server}"`;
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

/** The branch a git push sends to, if the command names one. */
function pushTarget(cmd: string): string | undefined {
  const push = analyzeShell(cmd).commands.find((c) => programName(c) === "git" && c.argv.includes("push"));
  const refs = push ? push.argv.slice(push.argv.indexOf("push") + 1).filter((a) => !a.startsWith("-")) : [];
  return refs.length > 1 ? refs[refs.length - 1]!.split(":").pop()!.replace(/^\+|^refs\/heads\//g, "") : undefined;
}

/** The computer a command sends to: the host of its first web address. */
function hostIn(cmd: string): string | undefined {
  const m = /\b(?:https?|ftp|wss?):\/\/([^/\s'"@:]+(?::\d+)?)/i.exec(cmd) ?? /\b(?:nc|ncat|netcat|telnet)\s+(?:-\S+\s+)*([\w.-]+)/.exec(cmd);
  return m?.[1];
}

/** The local files a command uploads (curl -d @file, -F x=@file, -T file), if it names them. */
function sentFiles(cmd: string): string | undefined {
  const files = new Set<string>();
  for (const m of cmd.matchAll(/(?:^|\s)(?:-d|--data(?:-binary|-raw|-urlencode)?|-F|--form)\s+['"]?[^'"\s]*?@([^'"\s;]+)/g)) files.add(m[1]!);
  for (const m of cmd.matchAll(/(?:^|\s)(?:-T|--upload-file)\s+['"]?([^'"\s;]+)/g)) files.add(m[1]!);
  const list = [...files].filter((f) => f !== "-");
  return list.length ? list.slice(0, 3).join(", ") + (list.length > 3 ? " and more" : "") : undefined;
}
