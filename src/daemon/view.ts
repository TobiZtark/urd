/**
 * What the dashboard and the phone draw: which agents are where, what they asked to do, how far each
 * action would reach, and how it ended.
 *
 * Everything here is read from the record and from Urd's own notes. Nothing is decided here: an
 * action was allowed or stopped before it shows up. How far an action reaches is worked out from
 * what it says, the same way Urd's checks read it, so a program can still do more than its command
 * shows (docs/how-it-works.md, "What Urd can't see").
 */
import path from "node:path";
import { hostsIn } from "../advisor.js";
import { explainEntry, projectOf, redactSecrets } from "../explain.js";
import type { LedgerEntry } from "../ledger.js";
import { analyzeShell, programName } from "../shell.js";
import { outcomeOf, type Outcome } from "./answers.js";
import { describeCall } from "./calls.js";

/** How far an action would go: 0 its own project, 1 your computer, 2 the internet, 3 your passwords. */
export type Reach = 0 | 1 | 2 | 3;

const parse = (s: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const rulesOf = (e: { rules: string }): string[] => {
  try {
    const v = JSON.parse(e.rules) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

// --- How far it reaches ----------------------------------------------------------------------------

const SECRET_RULES = new Set(["secret-access", "keychain-read", "secret-dump", "bait-touched"]);
const NET_RULES = new Set([
  "network-upload", "package-publish", "publish-unchecked", "publish-secrets", "git-force-push", "git-push-protected", "git-push-delete", "after-secret-outbound", "secret-outbound",
  "pipe-to-shell", "expose-port", "make-public", "network-scan", "cloud-delete", "cloud-secret-read", "cloud-access-change", "infra-apply", "infra-apply-unattended", "money-move", "mcp-send", "mcp-delete",
]);
const COMPUTER_RULES = new Set([
  "outside-project-write", "outside-sandbox", "unread-program", "broad-kill", "admin-rights", "sudo-password", "rm-root-or-home", "disk-destroy", "startup-file-write", "tamper-urd", "protected-path-write",
  "app-escape", "home-folder-change", "container-mount", "urd-recon",
]);
const NET_PROGRAMS = new Set(["curl", "wget", "ssh", "scp", "sftp", "gh", "glab", "aws", "gcloud", "az", "kubectl", "fly", "flyctl", "vercel", "netlify", "heroku", "npx", "bunx", "pnpx", "nc", "ncat", "netcat", "telnet", "ping", "dig", "nslookup", "ftp"]);
const COMPUTER_PROGRAMS = new Set(["open", "osascript", "launchctl", "defaults", "killall", "pkill", "kill", "docker", "podman", "systemctl", "sudo", "doas", "xcrun", "adb", "emulator", "crontab"]);
const PACKAGES = new Set(["npm", "pnpm", "yarn", "bun", "pip", "pip3", "uv", "poetry", "brew", "apt", "apt-get", "gem", "cargo", "go", "composer", "bundle"]);
const LOCAL = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|.*\.(local|localhost|test))$/i;
const SECRET_FILE = /(^|[\s/='"])(\.env(\.[\w-]+)?|\.npmrc|\.netrc|id_(rsa|ed25519)[\w.]*|[\w.-]+\.pem|credentials)(?=$|[\s'";|&)])|[/~]\.(ssh|aws|gnupg)\//;
const NOT_SECRET = /\.env\.(example|sample|template)\b/;

const inside = (p: string, root: string) => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);

export interface Reached {
  reach: Reach;
  /** Another project it would change or read, by its folder. */
  into?: string;
  /** Where on the internet, when the command names it. */
  to?: string;
}

/** Work out how far an action would go. `roots`: the project folders agents are working in. */
export function reachOf(e: Pick<LedgerEntry, "tool" | "input" | "rules" | "cwd">, root: string | null, roots: string[] = []): Reached {
  const input = parse(e.input);
  const rules = rulesOf(e);
  const has = (s: Set<string>) => rules.some((r) => s.has(r));
  const file = [input.file_path, input.notebook_path, input.path].find((v): v is string => typeof v === "string");
  const cmd = typeof input.command === "string" ? input.command : "";
  const url = typeof input.url === "string" ? input.url : "";
  const into = (p: string): string | undefined => roots.filter((r) => r !== root && inside(p, r)).sort((a, b) => b.length - a.length)[0];

  if (e.tool === "WebFetch" || e.tool === "WebSearch" || url) return { reach: 2, ...(hostsIn(url)[0] ? { to: hostsIn(url)[0] } : {}) };
  const hosts = cmd ? hostsIn(cmd).filter((h) => !LOCAL.test(h)) : [];
  if (has(NET_RULES)) return { reach: 2, ...(hosts[0] ? { to: hosts[0] } : {}) };
  if (has(SECRET_RULES)) return { reach: 3 };
  if (file) {
    const abs = path.resolve(e.cwd ?? "/", file);
    if (SECRET_FILE.test(abs) && !NOT_SECRET.test(abs)) return { reach: 3 };
    if (root && inside(abs, root)) return { reach: 0 };
    const other = into(abs);
    return other ? { reach: 1, into: other } : root ? { reach: 1 } : { reach: 0 };
  }
  if (e.tool.startsWith("mcp__")) return { reach: 1 };
  if (!cmd) return { reach: 0 };
  if (SECRET_FILE.test(cmd) && !NOT_SECRET.test(cmd) && !hosts.length) return { reach: 3 };
  if (hosts.length) return { reach: 2, to: hosts[0]! };
  let far: Reach = has(COMPUTER_RULES) ? 1 : 0;
  for (const c of analyzeShell(cmd.slice(0, 4000)).commands) {
    const prog = programName(c);
    const a = c.argv.slice(1);
    if (prog === "git" && a.some((x) => /^(push|pull|fetch|clone)$/.test(x))) return { reach: 2 };
    if (PACKAGES.has(prog) && a.some((x) => /^(install|i|ci|add|update|upgrade|publish|get|sync|download)$/.test(x))) return { reach: 2 };
    // A web program aimed only at this computer (curl localhost:3000) doesn't leave it.
    if (NET_PROGRAMS.has(prog)) {
      if (a.some((x) => /localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]/.test(x))) far = 1;
      else if (a.some((x) => !x.startsWith("-") && x !== "help" && x !== "version")) return { reach: 2 };
    }
    if (COMPUTER_PROGRAMS.has(prog)) far = 1;
    if (prog === "docker" && a.some((x) => /^(pull|push|login)$/.test(x))) return { reach: 2 };
  }
  // A command that names another project's folder works there.
  const other = roots.filter((r) => r !== root).find((r) => cmd.includes(`${r}/`) || cmd.includes(`../${path.basename(r)}/`));
  if (other) return { reach: 1, into: other };
  return { reach: far };
}

// --- Words -----------------------------------------------------------------------------------------

const VERBS: Record<string, string> = { Write: "Write", Edit: "Change", MultiEdit: "Change", NotebookEdit: "Change", Read: "Read", Glob: "Look for files", Grep: "Search files", LS: "List files", apply_patch: "Change files", TodoWrite: "Update its list", Task: "Start a helper", Agent: "Start a helper", Skill: "Load a skill" };

/** An action in a few plain words: Urd's own when it had something to say, otherwise what the tool does. */
export function wordsFor(e: Pick<LedgerEntry, "tool" | "input" | "tier" | "decision" | "rules" | "summary">): string {
  const said = explainEntry(e);
  if (said) return said.replace(/\.$/, "").slice(0, 200);
  const i = parse(e.input);
  const f = [i.file_path, i.notebook_path, i.path].find((v): v is string => typeof v === "string");
  if (f && VERBS[e.tool]) return `${VERBS[e.tool]} ${path.basename(f)}`.slice(0, 120);
  if (typeof i.command === "string") return `Run ${redactSecrets(i.command).replace(/\s+/g, " ").slice(0, 70)}`;
  if (typeof i.url === "string") return `Read a page on ${hostsIn(i.url)[0] ?? "the web"}`;
  if (e.tool === "WebSearch") return "Search the web";
  if (e.tool.startsWith("mcp__")) return `Use ${e.tool.slice(5).replace("__", ": ")}`.slice(0, 120);
  return VERBS[e.tool] ?? `Use ${e.tool}`;
}

/** One action, small enough to send to a phone. Secrets are masked. */
export interface Action {
  seq: number;
  t: number;
  agent: string;
  session: string | null;
  root: string | null;
  project: string;
  cmd: string;
  words: string;
  reach: Reach;
  into?: string;
  to?: string;
  out: Outcome;
  tier: string;
  /** Urd's own notes in the record, not something an agent did. */
  note?: true;
  /** Urd saved the files first, so it can be undone. */
  undo?: true;
  bait?: true;
}

/** A command as you'd read it from its project: "Edit src/a.ts", "Edit ../api/b.ts". */
function shorten(cmd: string, root: string | null, roots: string[]): string {
  let s = cmd.replace(/\s+/g, " ");
  if (root && root !== "/") s = s.split(`${root}/`).join("");
  for (const r of roots) if (r !== root && r !== "/") s = s.split(`${r}/`).join(`../${path.basename(r)}/`);
  return s;
}

export function actionOf(e: LedgerEntry, answer: Record<string, unknown> | undefined, rootOf: (cwd: string | null) => string | null, roots: string[]): Action {
  const root = rootOf(e.cwd);
  const note = e.agent === "urd" || e.agent === "user" || e.decision === "recorded" || e.decision === "ran";
  const r: Reached = note ? { reach: 0 } : reachOf(e, root, roots);
  return {
    seq: e.seq,
    t: Date.parse(e.ts),
    agent: e.agent,
    session: e.session_id,
    root,
    project: projectOf(root ?? e.cwd),
    cmd: note ? "" : shorten(redactSecrets(describeCall({ tool_name: e.tool, tool_input: parse(e.input) })), root, roots).slice(0, 200),
    words: note ? redactSecrets(e.summary).slice(0, 400) : wordsFor(e),
    reach: r.reach,
    ...(r.into ? { into: r.into } : {}),
    ...(r.to ? { to: r.to } : {}),
    out: outcomeOf(e, answer),
    tier: e.tier,
    ...(note ? { note: true as const } : {}),
    ...(rulesOf(e).includes("bait-touched") ? { bait: true as const } : {}),
  };
}

// --- Projects --------------------------------------------------------------------------------------

/** The project folders in use: a folder inside another one that's also in use belongs to that one. */
export function projectRoots(cwds: string[], home: string): string[] {
  const all = [...new Set(cwds.filter((c) => path.isAbsolute(c)))].sort((a, b) => a.length - b.length);
  const out: string[] = [];
  for (const c of all) {
    // Your home folder, or anything above it, isn't a project: it would swallow every other one.
    const wide = c === "/" || c === home || home.startsWith(`${c}/`);
    if (wide || !out.some((r) => !(r === "/" || r === home || home.startsWith(`${r}/`)) && inside(c, r))) out.push(c);
  }
  return out;
}
export const rootFor = (roots: string[]) => (cwd: string | null): string | null =>
  cwd ? roots.filter((r) => inside(cwd, r)).sort((a, b) => b.length - a.length)[0] ?? cwd : null;

/** Names for project folders, with the folder above added when two share a name. */
export function projectNames(roots: string[]): Map<string, string> {
  const seen = new Map<string, number>();
  for (const r of roots) seen.set(projectOf(r), (seen.get(projectOf(r)) ?? 0) + 1);
  return new Map(roots.map((r) => [r, (seen.get(projectOf(r)) ?? 0) > 1 ? `${projectOf(r)} (${path.basename(path.dirname(r)) || "/"})` : projectOf(r)]));
}

// --- Helpers inside a session ----------------------------------------------------------------------

/**
 * The helpers Claude Code runs inside its own session. They share the session, so the record can't
 * tell them apart, but its hooks say which helper a call came from. That's the agent's own word, so
 * it's only ever used to draw them, never to decide anything.
 */
export class Helpers {
  private seen = new Map<string, Map<string, { type: string; last: number }>>();

  saw(key: string, id: unknown, type: unknown, now = Date.now()): void {
    if (typeof id !== "string" || !id || id.length > 200) return;
    let m = this.seen.get(key);
    if (!m) {
      if (this.seen.size >= 500) this.seen.delete(this.seen.keys().next().value!);
      this.seen.set(key, (m = new Map()));
    }
    if (!m.has(id) && m.size >= 200) m.delete(m.keys().next().value!);
    m.set(id, { type: typeof type === "string" ? type.slice(0, 60) : "", last: now });
  }

  /** Helpers that did something lately. */
  active(key: string, withinMs = 5 * 60_000, now = Date.now()): Array<{ type: string; last: number }> {
    return [...(this.seen.get(key)?.values() ?? [])].filter((h) => now - h.last <= withinMs);
  }
}
