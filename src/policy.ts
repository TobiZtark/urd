import { CLOUD_LOGIN_ADDRESS } from "./detectors.js";
import { instructionSign, writtenInstructions } from "./instructions.js";
import { MAX_CHECKED_COMMAND } from "./limits.js";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { DEFAULT_POLICY_YAML } from "./defaultPolicy.js";
import { opensShell, dataInUrl, detectFileTool, detectMcpTool, detectShell, type DetectorContext, type Finding } from "./detectors.js";
import { matchesAny, policyPath, resolveFrom, urdHome, userHome } from "./paths.js";
import { TIER_DECISION, TIER_ORDER, tierRank, type RuleMatch, type Tier, type ToolCall, type Verdict } from "./types.js";
import { DEFAULT_SNAPSHOT_SETTINGS, type SnapshotSettings } from "./snapshot.js";

export interface CustomRule {
  id: string;
  tier: Tier;
  tool?: RegExp;
  command?: RegExp;
  path?: string[];
  access: "read" | "write" | "any";
  reason: string;
}

export interface SnapshotPolicy {
  /** Snapshot the project folder before shell commands at these tiers. */
  folderOnTiers: Tier[];
  /** Save each file before a Write or Edit changes it. */
  fileEdits: boolean;
  settings: SnapshotSettings;
}

export interface Policy {
  /** After reading a secret, ask about every web page and search, instead of only those the secret could be in. */
  askWebAfterSecret?: boolean;
  /** Ask about a command Urd can't read straight away, instead of having the agent write it plainly first. */
  askUnclear?: boolean;
  /** Ask every time a command leaves the sandbox, instead of once a day for each program in each project. */
  askEverySandboxExit?: boolean;
  /** Ask before an agent reads a secrets file, instead of showing it with the values hidden. */
  askSecretReads?: boolean;
  snapshots: SnapshotPolicy;
  protectedPaths: string[];
  secretPaths: string[];
  notSecretPaths: string[];
  protectedBranches: string[];
  /** Set by the daemon: the Fly.io app running Urd's relay. Changing it from an agent is tampering. */
  urdRelayApp?: string | null;
  /** Claude Code's sandbox is on (sudo urd sandbox on), so leaving it is worth asking about. */
  sandboxOn?: boolean;
  /** Agents' commands run in a sandbox: it's on, strict or not. */
  sandboxed?: boolean;
  detectorTiers: Record<string, Tier>;
  rules: CustomRule[];
  /** A company policy merged in: its secrets can't be unlocked by this machine's "not secret" list. */
  company?: { name: string; version: number; secretPaths: string[]; notSecretPaths: string[] };
  /** Where it came from, for messages. */
  source: string;
}

export class PolicyError extends Error {}

const WRITE_TOOLS = /^(Write|Edit|MultiEdit|NotebookEdit)$/;
const READ_TOOLS = /^(Read|Grep|Glob|LS)$/;

function asTier(v: unknown, where: string): Tier {
  if (typeof v === "string" && (TIER_ORDER as readonly string[]).includes(v)) return v as Tier;
  throw new PolicyError(`${where}: tier must be one of ${TIER_ORDER.join(", ")} (got ${JSON.stringify(v)})`);
}

function asStringList(v: unknown, where: string): string[] {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  throw new PolicyError(`${where} must be a list of strings`);
}

function asRegExp(v: unknown, where: string, anchored: boolean): RegExp | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v === "") throw new PolicyError(`${where} must be a non-empty string`);
  try {
    return new RegExp(anchored ? `^(?:${v})$` : v, anchored ? "" : "i");
  } catch (e) {
    throw new PolicyError(`${where} is not a valid regular expression: ${(e as Error).message}`);
  }
}

/**
 * Where hosting and cloud tools keep their login: always secret, whatever the policy file says
 * (it can still list one under notSecrets). With one of these, an agent could redeploy Urd's own
 * relay and change the phone app it serves, so reading them asks, and anything sent out
 * afterwards asks too.
 */
export const HOSTING_LOGINS = [
  "~/.fly/**",
  "~/.config/gcloud/**",
  "~/.azure/**",
  "~/.config/heroku/**",
  "~/.local/share/com.vercel.cli/**",
  "~/Library/Application Support/com.vercel.cli/**",
  "~/.netlify/**",
  "~/.config/netlify/**",
  "~/Library/Preferences/netlify/**",
  "~/.wrangler/**",
  "~/.config/.wrangler/**",
  "~/Library/Preferences/.wrangler/**",
  "~/.railway/**",
  "~/.config/doctl/**",
  "~/Library/Application Support/doctl/**",
  "~/.pulumi/credentials.json",
  "~/.terraform.d/credentials.tfrc.json",
  "~/.supabase/access-token",
  "~/.config/configstore/firebase-tools.json",
];

export function parsePolicy(text: string, source = "policy"): Policy {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new PolicyError(`${source}: not valid YAML: ${(e as Error).message}`);
  }
  if (typeof doc !== "object" || doc === null) throw new PolicyError(`${source}: empty or not a mapping`);
  const d = doc as Record<string, unknown>;
  if (d.version !== 1) throw new PolicyError(`${source}: version must be 1`);

  const paths = (d.paths ?? {}) as Record<string, unknown>;
  const branches = (d.branches ?? {}) as Record<string, unknown>;
  const detectorsRaw = (d.detectors ?? {}) as Record<string, unknown>;
  const detectorTiers: Record<string, Tier> = {};
  for (const [k, v] of Object.entries(detectorsRaw)) detectorTiers[k] = asTier(v, `${source}: detectors.${k}`);

  const rulesRaw = d.rules ?? [];
  if (!Array.isArray(rulesRaw)) throw new PolicyError(`${source}: rules must be a list`);
  const ids = new Set<string>();
  const rules: CustomRule[] = rulesRaw.map((r, i) => {
    if (typeof r !== "object" || r === null) throw new PolicyError(`${source}: rules[${i}] must be a mapping`);
    const rr = r as Record<string, unknown>;
    const where = `${source}: rule ${typeof rr.id === "string" ? `"${rr.id}"` : `#${i + 1}`}`;
    if (typeof rr.id !== "string" || !rr.id) throw new PolicyError(`${where} needs an id`);
    if (ids.has(rr.id)) throw new PolicyError(`${where}: duplicate id`);
    ids.add(rr.id);
    const access = rr.access ?? "any";
    if (access !== "read" && access !== "write" && access !== "any") throw new PolicyError(`${where}: access must be read, write or any`);
    const rule: CustomRule = {
      id: rr.id,
      tier: asTier(rr.tier, where),
      tool: asRegExp(rr.tool, `${where} tool`, true),
      command: asRegExp(rr.command, `${where} command`, false),
      path: rr.path === undefined ? undefined : asStringList(rr.path, `${where} path`),
      access,
      reason: typeof rr.reason === "string" ? rr.reason : `Matched rule ${rr.id}`,
    };
    if (!rule.tool && !rule.command && !rule.path) throw new PolicyError(`${where} needs at least one of tool, command or path`);
    return rule;
  });

  const snap = (d.snapshots ?? {}) as Record<string, unknown>;
  const num = (v: unknown, def: number, where: string) => {
    if (v === undefined) return def;
    if (typeof v !== "number" || !(v > 0)) throw new PolicyError(`${source}: snapshots.${where} must be a positive number`);
    return v;
  };
  const snapshots: SnapshotPolicy = {
    folderOnTiers:
      snap.folderOnTiers === undefined
        ? ["medium", "high"]
        : asStringList(snap.folderOnTiers, `${source}: snapshots.folderOnTiers`).map((t) => asTier(t, `${source}: snapshots.folderOnTiers`)),
    fileEdits: snap.fileEdits === undefined ? true : snap.fileEdits === true,
    settings: {
      exclude: snap.exclude === undefined ? DEFAULT_SNAPSHOT_SETTINGS.exclude : asStringList(snap.exclude, `${source}: snapshots.exclude`),
      maxBytes: num(snap.maxFolderMB, DEFAULT_SNAPSHOT_SETTINGS.maxBytes / 1048576, "maxFolderMB") * 1048576,
      maxFiles: num(snap.maxFiles, DEFAULT_SNAPSHOT_SETTINGS.maxFiles, "maxFiles"),
      keepDays: num(snap.keepDays, DEFAULT_SNAPSHOT_SETTINGS.keepDays, "keepDays"),
      timeBudgetMs: DEFAULT_SNAPSHOT_SETTINGS.timeBudgetMs,
      maxTotalBytes: num(snap.maxTotalGB, DEFAULT_SNAPSHOT_SETTINGS.maxTotalBytes / 1073741824, "maxTotalGB") * 1073741824,
    },
  };

  const after = (d.afterSecret ?? {}) as Record<string, unknown>;
  if (after.web !== undefined && after.web !== "check" && after.web !== "ask") throw new PolicyError(`${source}: afterSecret.web must be check or ask`);

  if (d.secretReads !== undefined && d.secretReads !== "hide" && d.secretReads !== "ask") throw new PolicyError(`${source}: secretReads must be hide or ask`);

  if (d.unclear !== undefined && d.unclear !== "rewrite" && d.unclear !== "ask") throw new PolicyError(`${source}: unclear must be rewrite or ask`);
  if (d.leavingSandbox !== undefined && d.leavingSandbox !== "daily" && d.leavingSandbox !== "ask") throw new PolicyError(`${source}: leavingSandbox must be daily or ask`);

  const policy: Policy = {
    askUnclear: d.unclear === "ask",
    askEverySandboxExit: d.leavingSandbox === "ask",
    snapshots,
    askSecretReads: d.secretReads === "ask",
    askWebAfterSecret: after.web === "ask",
    protectedPaths: asStringList(paths.protected, `${source}: paths.protected`),
    secretPaths: [...new Set([...asStringList(paths.secrets, `${source}: paths.secrets`), ...HOSTING_LOGINS])],
    notSecretPaths: asStringList(paths.notSecrets, `${source}: paths.notSecrets`),
    protectedBranches: asStringList(branches.protected, `${source}: branches.protected`),
    detectorTiers,
    rules,
    source,
  };
  // Urd's own files are always protected, whatever the file says.
  // Always protected, whatever an older policy file lists: Urd itself and the hook files that connect agents to it.
  if (snap.keepSecrets !== true) snapshots.settings.leaveOut = { secrets: policy.secretPaths, notSecrets: policy.notSecretPaths };
  policy.protectedPaths.push(path.join(urdHome(), "**"), "/Library/Urd/**", policyPath(), "~/.gemini/config/hooks.json", "~/.cursor/hooks.json", "~/.claude/settings.json", "/etc/opencode/**", "/etc/codex/**", "/etc/github-copilot/**", "/etc/gemini-cli/**", "/Library/Application Support/opencode/**", "/Library/Application Support/GeminiCli/**");
  return policy;
}

let shippedTiers: Record<string, Tier> | null = null;
/** The tiers in the policy Urd ships with. */
/**
 * Checks a policy file can't rate lower than this. Getting root or switching Urd off would let
 * an agent undo every other protection, so these hold whatever an older or edited policy says.
 */
export const FLOORS: Record<string, Tier> = { "after-secret-outbound": "high", "secret-outbound": "high", "too-long": "high", "check-timeout": "high", "check-failed": "high", "app-escape": "high", "admin-rights": "high", "sudo-password": "critical", "tamper-urd": "critical", "bait-touched": "critical" };
const ORDER: Tier[] = ["low", "medium", "high", "critical"];
export function atLeast(t: Tier, floor: Tier | undefined): Tier {
  return floor && ORDER.indexOf(floor) > ORDER.indexOf(t) ? floor : t;
}

export function builtInTiers(): Record<string, Tier> {
  shippedTiers ??= parsePolicy(DEFAULT_POLICY_YAML, "built-in default policy").detectorTiers;
  return shippedTiers;
}

export function defaultPolicy(): Policy {
  return parsePolicy(DEFAULT_POLICY_YAML, "built-in default policy");
}

/**
 * A verdict from one finding alone, for checks that couldn't run (too slow, or failed).
 * Your policy can rate it higher, never below "ask".
 */
export function findingVerdict(detector: string, reason: string, policy: Policy): Verdict {
  const tier = atLeast(policy.detectorTiers[detector] ?? builtInTiers()[detector] ?? "high", FLOORS[detector] ?? "high");
  return { tier, decision: TIER_DECISION[tier], matches: [{ ruleId: detector, tier, reason }], summary: reason, paths: [] };
}

/** Load the policy file, or the built-in default if none exists yet. */
export function loadPolicy(file = policyPath()): Policy {
  if (!fs.existsSync(file)) return defaultPolicy();
  return parsePolicy(fs.readFileSync(file, "utf8"), file);
}

/** Not a secret, for a look-alike such as .env.example. A company's secret stays secret whatever this machine's list says. */
export function notSecret(file: string, policy: Policy, home: string): boolean {
  const c = policy.company;
  if (c) {
    if (matchesAny(file, c.notSecretPaths, home)) return true;
    if (matchesAny(file, c.secretPaths, home)) return false;
  }
  return matchesAny(file, policy.notSecretPaths, home);
}

export function evaluate(call: ToolCall, policy: Policy, cwdOverride?: string): Verdict {
  const home = userHome();
  const cwd = cwdOverride ?? call.cwd ?? process.cwd();
  const ctx: DetectorContext = {
    cwd,
    home,
    protectedPaths: policy.protectedPaths,
    secretPaths: policy.secretPaths,
    protectedBranches: policy.protectedBranches,
    urdRelayApp: policy.urdRelayApp ?? null,
    scripts: call.urd_scripts ?? undefined,
    files: call.urd_files ?? undefined,
    nearbySecrets: call.urd_nearby_secrets ?? undefined,
    existingScripts: call.urd_existing_scripts,
  };

  const tool = call.tool_name ?? "";
  const input = call.tool_input ?? {};
  let findings: Finding[] = [];

  if (tool === "Bash") {
    const command = input.command;
    if (typeof command !== "string") {
      findings.push({ detector: "unanalyzable", detail: "Shell call has no command text" });
    } else if (command.length > MAX_CHECKED_COMMAND) {
      // Checking takes longer as a command grows, and while one call is checked every agent waits.
      // A command this long is almost always generated, so ask instead of reading it.
      findings.push({ detector: "too-long", detail: `The command is ${Math.round(command.length / 1024)} KB long, too long for Urd to check (the limit is ${MAX_CHECKED_COMMAND / 1024} KB). Write long content to a file with the agent's file tool instead` });
    } else {
      findings = detectShell(command, ctx);
    }
  } else if (WRITE_TOOLS.test(tool) || READ_TOOLS.test(tool)) {
    findings = detectFileTool(tool, input, ctx);
  } else if (tool.startsWith("mcp__")) {
    findings = detectMcpTool(tool, input, ctx);
  }
  // Codex can type into a program it started, unseen by hooks: a shell opened with nothing to do is for that.
  if (tool === "Bash" && input._typed === true && typeof input.command === "string" && opensShell(input.command)) findings.push({ detector: "unanalyzable", detail: "Opens a shell or a console, and what's typed into it afterwards can't be checked" });
  if (tool === "Bash" && typeof input._unread === "string") findings.push({ detector: "unanalyzable", detail: `Applies ${input._unread} Urd can't read` });
  // Only when Urd set the sandbox up: otherwise there's no sandbox to leave.
  if (policy.sandboxOn && input.dangerouslyDisableSandbox === true) findings.push({ detector: "outside-sandbox", detail: "Runs outside the sandbox, with everything your account can reach" });
  if (/^(WebFetch|web_fetch|browse|read_url_content)$/i.test(tool) && typeof input.url === "string") {
    const sent = dataInUrl(input.url);
    if (sent) findings.push({ detector: "network-upload", detail: `Opens a web address that carries ${sent}` });
    if (CLOUD_LOGIN_ADDRESS.test(input.url)) findings.push({ detector: "cloud-secret-read", detail: "Asks this cloud server for its own login" });
  }
  // A skill or instruction file with something in it an honest one has no reason to say.
  const wrote = writtenInstructions(call);
  const sign = wrote ? instructionSign(wrote.added, wrote.before) : null;
  if (sign) findings.push({ detector: "agent-instructions", detail: `Writes instructions for agents: the file ${sign} (${wrote!.path})` });

  // Say so when the check of what a publish would upload didn't run, so the approval request shows it.
  if (findings.some((f) => f.detector === "package-publish") && !call.urd_publish?.files) {
    findings.push({
      detector: "publish-unchecked",
      detail: call.urd_publish
        ? "Urd couldn't check which files this would publish (npm pack failed or took over 15 seconds), so a secrets file could be included"
        : "Urd couldn't check which files this would publish (the step that lists them didn't run; an outdated hook? run urd doctor), so a secrets file could be included",
    });
  }

  // A publish that would upload a secrets file: public, and not really undoable.
  if (tool === "Bash" && call.urd_publish?.files) {
    const leaked = call.urd_publish.files.filter(
      (f) => matchesAny(f, policy.secretPaths, home) && !notSecret(f, policy, home),
    );
    if (leaked.length) {
      const names = leaked.map((f) => path.relative(cwd, f) || f);
      findings.push({
        detector: "publish-secrets",
        detail: `The package would publish ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}, which ${names.length === 1 ? "holds" : "hold"} secrets. Leave them out with "files" in package.json or a .npmignore, and check with: npm pack --dry-run`,
      });
    }
  }

  // Look-alike files such as .env.example are not secrets.
  findings = findings.filter((f) => {
    if (f.detector !== "secret-access") return true;
    return !(f.path && notSecret(f.path, policy, home));
  });

  const matches: RuleMatch[] = findings.map((f) => ({
    ruleId: f.detector,
    // A check your policy file doesn't rate (it predates the check) gets the tier Urd ships with,
    // so new protections arrive at full strength. Unknown to both: high, not ignored.
    tier: atLeast(policy.detectorTiers[f.detector] ?? builtInTiers()[f.detector] ?? "high", FLOORS[f.detector]),
    reason: f.detail,
  }));

  for (const rule of policy.rules) {
    if (rule.tool && !rule.tool.test(tool)) continue;
    if (rule.command) {
      const command = input.command;
      // Your own patterns see at most the part Urd would check; a longer command is asked about anyway.
      if (typeof command !== "string" || !rule.command.test(command.slice(0, MAX_CHECKED_COMMAND))) continue;
    }
    if (rule.path) {
      const raw = input.file_path ?? input.notebook_path ?? input.path;
      if (typeof raw !== "string") continue;
      if (rule.access === "write" && !WRITE_TOOLS.test(tool)) continue;
      if (rule.access === "read" && !READ_TOOLS.test(tool)) continue;
      const abs = resolveFrom(raw, cwd, home);
      if (!matchesAny(abs, rule.path, home)) continue;
    }
    matches.push({ ruleId: rule.id, tier: rule.tier, reason: rule.reason });
  }

  let tier: Tier = "low";
  for (const m of matches) if (tierRank(m.tier) > tierRank(tier)) tier = m.tier;
  const top = matches.filter((m) => m.tier === tier);
  const summary = top.length > 0 ? top.map((m) => m.reason).join("; ") : "No risk found";
  return { tier, decision: TIER_DECISION[tier], matches, summary, paths: findings.map((f) => f.path).filter((x): x is string => !!x) };
}
