/**
 * Approvals you gave from your phone that cover more than one action:
 * time-limited ones ("approve for 10 minutes", kept in memory) and standing ones
 * ("always allow this here", kept on disk).
 */
import path from "node:path";
import type { Verdict } from "../types.js";
import { readJson, writeJsonAtomic } from "./jsonFile.js";
import { ONE_AT_A_TIME } from "./rules.js";

export interface Grant {
  id: string;
  of: number;
  rules: string[];
  agent: string;
  cwd: string | null;
  until: number;
  explain: string;
  project: string;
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
  "secret-access", "keychain-read", "secret-dump", "after-secret-outbound", "network-upload", "package-publish",
  "publish-unchecked", "publish-secrets", "suspicious-code", "startup-file-write", "pipe-to-shell", "agent-config-write",
  "cloud-secret-read", "cloud-access-change",
]);
export const noStanding = (verdict: Verdict): boolean => oneAtATime(verdict) || verdict.matches.some((m) => NO_STANDING.has(m.ruleId));

/** The risks a broader approval has to cover for this call. */
export const neededRules = (verdict: Verdict): string[] => verdict.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId);

export class Approvals {
  private grants: Grant[] = [];
  private allowances: Allowance[];
  private file: string;

  constructor(dataDir: string, onDamaged?: (why: string) => void) {
    this.file = path.join(dataDir, "allowances.json");
    const loaded = readJson<unknown>(this.file, [], onDamaged);
    this.allowances = Array.isArray(loaded) ? (loaded as Allowance[]) : [];
  }

  private live(): Grant[] {
    return (this.grants = this.grants.filter((g) => g.until > Date.now()));
  }

  grantFor(verdict: Verdict, agent: string, cwd: string | null): Grant | undefined {
    if (oneAtATime(verdict)) return undefined;
    const needed = neededRules(verdict);
    return this.live().find((g) => g.agent === agent && g.cwd === cwd && needed.every((r) => g.rules.includes(r)));
  }

  allowanceFor(verdict: Verdict, agent: string, cwd: string | null): Allowance | undefined {
    if (noStanding(verdict)) return undefined;
    const needed = neededRules(verdict);
    return this.allowances.find((a) => a.agent === agent && a.cwd === cwd && needed.every((r) => a.rules.includes(r)));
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
    return this.live().map((g) => ({ id: g.id, of: g.of, explain: g.explain, project: g.project, agent: g.agent, until: g.until }));
  }

  allowanceList() {
    return this.allowances.map((a) => ({ id: a.id, explain: a.explain, agent: a.agent, project: a.project, created: a.created }));
  }

  private save(): void {
    writeJsonAtomic(this.file, this.allowances);
  }
}
