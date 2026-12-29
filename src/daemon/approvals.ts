/**
 * Approvals you gave from your phone that cover more than one action:
 * time-limited ones ("approve for 10 minutes", kept in memory) and standing ones
 * ("always allow this here", kept on disk).
 */
import path from "node:path";
import type { Verdict } from "../types.js";
import { readJson, writeJsonAtomic } from "./jsonFile.js";
import { ONE_AT_A_TIME } from "./rules.js";
import { scopeCovers, scopeWords, type Scope } from "./scope.js";

export interface Grant {
  id: string;
  of: number;
  rules: string[];
  agent: string;
  cwd: string | null;
  until: number;
  explain: string;
  project: string;
  /** The command, file, tool or website it covers. */
  scope: Scope;
  /** For one time only: a yes to something saved while the agent worked. */
  once?: boolean;
  /** Only this exact change, address or tool call. */
  exact?: string;
}

export interface Allowance {
  id: string;
  rules: string[];
  agent: string;
  cwd: string | null;
  explain: string;
  project: string;
  created: string;
  by: string;
  /** The command, file, tool or website it covers. Missing on ones from before 0.28, which covered a whole kind. */
  scope?: Scope;
}

/** Approvals that can't cover more than the one action: getting root could switch Urd off. */
export const oneAtATime = (verdict: Verdict): boolean =>
  verdict.tier === "critical" || verdict.matches.some((m) => ONE_AT_A_TIME.has(m.ruleId));

/**
 * Risks that can be approved once or for a while, never for good: anything that sends data
 * out, touches secrets or sets something to run by itself. A standing "yes" there is what
 * an attacker would ask for.
 */
export const NO_STANDING = new Set([
  "secret-access", "keychain-read", "secret-dump", "after-secret-outbound", "secret-outbound", "network-upload", "package-publish",
  "publish-unchecked", "publish-secrets", "suspicious-code", "startup-file-write", "pipe-to-shell", "agent-config-write",
  "cloud-secret-read", "cloud-access-change", "network-scan", "agent-instructions",
  "container-mount", "make-public", "git-remote-change", "expose-port", "env-code-load", "mcp-delete", "mcp-send",
  // A new plan always needs you: a trust from an earlier plan never approves the next one.
  "plan-approval",
]);
export const noStanding = (verdict: Verdict): boolean => oneAtATime(verdict) || verdict.matches.some((m) => NO_STANDING.has(m.ruleId));

/** The risks a broader approval has to cover for this call. */
export const neededRules = (verdict: Verdict): string[] => verdict.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId);

/**
 * Trust for one agent session, for a while: its requests are approved without asking, so a
 * long task isn't a stream of prompts. It stays narrow on purpose:
 * - one session of one agent, in one project folder;
 * - never for what can't be approved for good (secrets, sending data out, publishing, root,
 *   changing Urd, cloud keys and access): those still ask, every time;
 * - never past a number of actions, so a runaway loop can't use it up unseen;
 * - stopping agents ends it, and you can end it any time from anywhere.
 * Everything it approves is in the record, and you're told what it approved when it ends.
 */
export interface Trust {
  id: string;
  agent: string;
  session: string;
  cwd: string | null;
  project: string;
  started: number;
  until: number;
  by: string;
  limit: number;
  used: Array<{ seq: number; explain: string }>;
  /** Started by approving the plan in this entry. */
  plan?: number;
}

export const TRUST_LIMIT = 40;
export const TRUST_MINUTES = [15, 30, 60];

const inside = (cwd: string | null, root: string | null) => {
  if (!root) return true;
  if (!cwd) return false;
  return cwd === root || cwd.startsWith(root.endsWith("/") ? root : root + "/");
};

export class Approvals {
  private trusts: Trust[] = [];
  private grants: Grant[] = [];
  private allowances: Allowance[];
  private file: string;
  /** Standing approvals from before 0.28, which covered every action of a kind. Dropped when loaded; you're told once. */
  tooBroad: Allowance[] = [];

  constructor(dataDir: string, onDamaged?: (why: string) => void) {
    this.file = path.join(dataDir, "allowances.json");
    const loaded = readJson<unknown>(this.file, [], onDamaged);
    const all = Array.isArray(loaded) ? (loaded as Allowance[]) : [];
    this.allowances = all.filter((a) => a.scope);
    this.tooBroad = all.filter((a) => !a.scope);
    if (this.tooBroad.length) this.save();
  }

  private live(): Grant[] {
    return (this.grants = this.grants.filter((g) => g.until > Date.now()));
  }

  grantFor(verdict: Verdict, agent: string, scope: Scope, exact?: string): Grant | undefined {
    if (oneAtATime(verdict)) return undefined;
    const needed = neededRules(verdict);
    return this.live().find((g) => g.agent === agent && scopeCovers(g.scope, scope) && (g.exact === undefined || g.exact === exact) && needed.every((r) => g.rules.includes(r)));
  }

  allowanceFor(verdict: Verdict, agent: string, scope: Scope): Allowance | undefined {
    if (noStanding(verdict)) return undefined;
    const needed = neededRules(verdict);
    return this.allowances.find((a) => a.agent === agent && scopeCovers(a.scope, scope) && needed.every((r) => a.rules.includes(r)));
  }

  addGrant(g: Grant): void {
    this.grants.push(g);
  }

  addAllowance(a: Allowance): void {
    this.allowances.push(a);
    this.save();
  }

  /** End time-limited approvals: one by id, "all", or those matching a test. Returns the ended ones. */
  endGrants(which: string | ((g: Grant) => boolean)): Grant[] {
    const test = typeof which === "function" ? which : (g: Grant) => which === "all" || g.id === which;
    const ended = this.live().filter(test);
    this.grants = this.grants.filter((g) => !ended.includes(g));
    return ended;
  }

  removeAllowances(id: string): Allowance[] {
    const gone = this.allowances.filter((a) => id === "all" || a.id === id);
    if (!gone.length) return [];
    this.allowances = this.allowances.filter((a) => !gone.includes(a));
    this.save();
    return gone;
  }

  grantList() {
    return this.live().map((g) => ({ id: g.id, of: g.of, explain: g.explain, covers: scopeWords(g.scope), project: g.project, agent: g.agent, until: g.until }));
  }

  allowanceList() {
    return this.allowances.map((a) => ({ id: a.id, explain: a.explain, covers: scopeWords(a.scope!), agent: a.agent, project: a.project, created: a.created }));
  }

  /** Trust in place for this session that covers this action, if any. */
  trustFor(verdict: Verdict, agent: string, session: string | null | undefined, cwd: string | null): Trust | undefined {
    if (!session || noStanding(verdict)) return undefined;
    return this.trusts.find((t) => t.until > Date.now() && t.used.length < t.limit && t.agent === agent && t.session === session && inside(cwd, t.cwd));
  }

  addTrust(t: Omit<Trust, "used" | "limit" | "started"> & { limit?: number }): Trust {
    // One trust per session: a new one replaces the old.
    this.trusts = this.trusts.filter((x) => !(x.agent === t.agent && x.session === t.session));
    const full: Trust = { ...t, started: Date.now(), limit: t.limit ?? TRUST_LIMIT, used: [] };
    this.trusts.push(full);
    return full;
  }

  /** Note an action trust approved. Returns true when that used up the trust. */
  useTrust(t: Trust, seq: number, explain: string): boolean {
    t.used.push({ seq, explain });
    return t.used.length >= t.limit;
  }

  /** End trusts: by id, "all", or those matching a test. Returns the ended ones (for their summaries). */
  endTrusts(which: string | ((t: Trust) => boolean)): Trust[] {
    const test = typeof which === "function" ? which : (t: Trust) => which === "all" || t.id === which;
    const ended = this.trusts.filter(test);
    this.trusts = this.trusts.filter((t) => !ended.includes(t));
    return ended;
  }

  /** Trusts whose time is up or that are used up: taken out, for their summaries. */
  expiredTrusts(): Trust[] {
    return this.endTrusts((t) => t.until <= Date.now() || t.used.length >= t.limit);
  }

  trustList() {
    return this.trusts.filter((t) => t.until > Date.now()).map((t) => ({ id: t.id, agent: t.agent, session: t.session, project: t.project, until: t.until, used: t.used.length, limit: t.limit, by: t.by, ...(t.plan ? { plan: t.plan } : {}) }));
  }

  private save(): void {
    writeJsonAtomic(this.file, this.allowances);
  }
}
