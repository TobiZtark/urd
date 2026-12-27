/**
 * A company's policy, from its control centre, applied as minimums on top of this machine's own.
 *
 * The control centre signs each version with the company's policy key. This machine pins that key
 * when it joins, so a policy is only taken if the company signed it: an agent writing a file, or
 * someone in the middle of the connection, can't hand this machine a weaker one. Versions only go
 * forward, so an old policy can't be replayed either.
 *
 * Merging never loosens anything: lists are added together, each check takes the stricter tier,
 * and the company's rules are added to yours. Your own policy can be stricter, never looser.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./daemon/jsonFile.js";
import { parse as parseYaml } from "yaml";
import { parsePolicy, type Policy } from "./policy.js";
import { tierRank, type Tier, type Verdict } from "./types.js";

/**
 * Who answers when an action needs a yes. "person": whoever runs the agent, as without a company.
 * "approvers": the company's approvers in the control centre, and nobody on this machine, so a
 * person can't approve their own agent's risky actions. `checks` narrows it to some of Urd's checks.
 */
export interface CompanyApprovals {
  by: "person" | "approvers";
  checks: string[] | null;
  waitMinutes: number;
}

function readApprovals(yaml: string): CompanyApprovals {
  const d = (parseYaml(yaml) ?? {}) as Record<string, unknown>;
  const a = (d.approvals ?? {}) as Record<string, unknown>;
  if (typeof a !== "object" || Array.isArray(a)) throw new Error("approvals should be a set of settings");
  const by = a.by ?? "person";
  if (by !== "person" && by !== "approvers") throw new Error("approvals: by should be person or approvers");
  const checks = a.checks === undefined || a.checks === null ? null : a.checks;
  if (checks !== null && (!Array.isArray(checks) || !checks.every((c) => typeof c === "string"))) throw new Error("approvals: checks should be a list of check names");
  const wait = a.waitMinutes ?? 5;
  if (typeof wait !== "number" || !(wait >= 1 && wait <= 30)) throw new Error("approvals: waitMinutes should be between 1 and 30");
  return { by, checks: checks as string[] | null, waitMinutes: wait };
}

/** What a company requires of its machines, and how far Urd may be quietened on them. */
export interface CompanyRules {
  sandbox: boolean;
  lookout: boolean;
  /** Agents don't run where something required is missing, rather than only telling people. */
  stopWithout: boolean;
  /** Let it cook: off, on, or at most this many hours. */
  cook: boolean | number;
  shadow: boolean;
}

function readRules(yaml: string): CompanyRules {
  const d = (parseYaml(yaml) ?? {}) as Record<string, unknown>;
  const set = (v: unknown, where: string): Record<string, unknown> => {
    if (v === undefined || v === null) return {};
    if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} should be a set of settings`);
    return v as Record<string, unknown>;
  };
  const yes = (v: unknown, where: string): boolean => {
    if (v === undefined || v === null || v === false || v === "off" || v === "no") return false;
    if (v === true || v === "on" || v === "yes") return true;
    throw new Error(`${where} should be on or off`);
  };
  const need = set(d.require, "require");
  if (need.otherwise !== undefined && need.otherwise !== "tell" && need.otherwise !== "stop") throw new Error("require: otherwise should be tell or stop");
  let cook: boolean | number = true;
  if (d.letItCook !== undefined && d.letItCook !== null) {
    if (typeof d.letItCook === "object" && !Array.isArray(d.letItCook)) {
      const h = (d.letItCook as Record<string, unknown>).maxHours;
      if (typeof h !== "number" || !(h >= 0.5 && h <= 16)) throw new Error("letItCook: maxHours should be from 0.5 to 16");
      cook = h;
    } else cook = yes(d.letItCook, "letItCook");
  }
  return { sandbox: yes(need.sandbox, "require: sandbox"), lookout: yes(need.lookout, "require: lookout"), stopWithout: need.otherwise === "stop", cook, shadow: d.shadowMode === undefined || d.shadowMode === null ? true : yes(d.shadowMode, "shadowMode") };
}

/** One stop from the company. Without a machine it's every machine; without an agent, every agent. */
export interface CompanyStop {
  id: string;
  machine: string | null;
  agent: string | null;
  session: string | null;
  by: string;
  at: string;
  note: string;
}
export interface CompanyStops {
  version: number;
  stops: CompanyStop[];
}

/** Check a signed list of stops. Throws, in words, if it isn't the company's or is older than the one in force. */
export function verifyCompanyStops(doc: string, sig: string, keyPem: string, org: { id: string }, notBelow: number): CompanyStops {
  if (!crypto.verify(null, Buffer.from(doc), crypto.createPublicKey(keyPem), Buffer.from(sig, "base64"))) throw new Error("its signature doesn't match the company's key");
  const d = JSON.parse(doc) as Record<string, unknown>;
  // The same key signs policies and approvals: the kind keeps one from passing as another.
  if (d.kind !== "urd-company-stops") throw new Error("it isn't a list of stops");
  if (d.org !== org.id) throw new Error("it's for a different company");
  if (typeof d.version !== "number" || !Number.isSafeInteger(d.version) || d.version < 1) throw new Error("it has no version");
  if (d.version < notBelow) throw new Error(`it's version ${d.version}, older than version ${notBelow} already in force`);
  if (!Array.isArray(d.stops)) throw new Error("it has no list in it");
  const text = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, n) : "");
  return {
    version: d.version,
    stops: (d.stops as Array<Record<string, unknown>>).slice(0, 500).map((x) => {
      if (!x || typeof x.id !== "string") throw new Error("a stop in it has no id");
      // A narrower stop Urd can't read must not turn into one for everybody, or for nobody.
      for (const k of ["machine", "agent", "session"]) if (x[k] !== null && x[k] !== undefined && typeof x[k] !== "string") throw new Error("a stop in it can't be read");
      return { id: text(x.id, 40), machine: (x.machine as string) || null, agent: (x.agent as string) || null, session: (x.session as string) || null, by: text(x.by, 200), at: text(x.at, 40), note: text(x.note, 300) };
    }),
  };
}

export interface CompanyPolicy {
  org: { id: string; name: string };
  version: number;
  yaml: string;
  publishedAt: string;
  publishedBy: string;
  policy: Policy;
  approvals: CompanyApprovals;
  rules: CompanyRules;
}

export const companyPolicyPath = (dir: string) => path.join(dir, "company-policy.json");

/**
 * Check a signed policy from the control centre. Throws, in words, if it isn't the company's,
 * is older than one already applied, or isn't a valid policy.
 */
export function verifyCompanyPolicy(doc: string, sig: string, keyPem: string, org: { id: string; name: string }, notBelow: number): CompanyPolicy {
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey(keyPem);
  } catch {
    throw new Error("the company's policy key is unreadable");
  }
  if (!crypto.verify(null, Buffer.from(doc), key, Buffer.from(sig, "base64"))) throw new Error("its signature doesn't match the company's policy key, so it wasn't applied");
  const d = JSON.parse(doc) as Record<string, unknown>;
  if (d.kind !== "urd-company-policy") throw new Error("it isn't a company policy");
  if (d.org !== org.id) throw new Error("it's for a different company");
  if (typeof d.version !== "number" || !Number.isInteger(d.version) || d.version < 1) throw new Error("it has no version");
  if (d.version < notBelow) throw new Error(`it's version ${d.version}, older than version ${notBelow} already applied`);
  if (typeof d.yaml !== "string") throw new Error("it has no policy in it");
  const policy = parsePolicy(d.yaml, `${org.name}'s company policy v${d.version}`);
  const approvals = readApprovals(d.yaml);
  const rules = readRules(d.yaml);
  return { org, version: d.version, yaml: d.yaml, publishedAt: String(d.publishedAt ?? ""), publishedBy: String(d.publishedBy ?? ""), policy, approvals, rules };
}

const stricter = (a: Tier | undefined, b: Tier | undefined): Tier | undefined => (!a ? b : !b ? a : tierRank(b) > tierRank(a) ? b : a);
const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];

/** This machine's policy with the company's minimums added. Never looser than either. */
export function mergeCompany(local: Policy, company: CompanyPolicy, builtIn: Record<string, Tier>): Policy {
  const c = company.policy;
  const detectorTiers = { ...local.detectorTiers };
  for (const [k, t] of Object.entries(c.detectorTiers)) detectorTiers[k] = stricter(local.detectorTiers[k] ?? builtIn[k], t)!;
  const taken = new Set(local.rules.map((r) => r.id));
  return {
    // Everything of yours first, so a setting added to Urd later can't be lost by joining a company.
    ...local,
    askUnclear: local.askUnclear || c.askUnclear,
    askEverySandboxExit: local.askEverySandboxExit || c.askEverySandboxExit,
    askSecretReads: local.askSecretReads || c.askSecretReads,
    askWebAfterSecret: local.askWebAfterSecret || c.askWebAfterSecret,
    snapshots: {
      folderOnTiers: [...new Set([...local.snapshots.folderOnTiers, ...c.snapshots.folderOnTiers])],
      fileEdits: local.snapshots.fileEdits || c.snapshots.fileEdits,
      settings: local.snapshots.settings,
    },
    protectedPaths: union(local.protectedPaths, c.protectedPaths),
    secretPaths: union(local.secretPaths, c.secretPaths),
    notSecretPaths: local.notSecretPaths,
    protectedBranches: union(local.protectedBranches, c.protectedBranches),
    detectorTiers,
    rules: [
      ...local.rules,
      ...c.rules.map((r) => ({ ...r, id: taken.has(`company:${r.id}`) ? `company:${r.id}:${company.version}` : `company:${r.id}`, reason: `${company.org.name} policy: ${r.reason}` })),
    ],
    // Your own "not secret" list can't unlock a file the company says is secret.
    company: { name: company.org.name, version: company.version, secretPaths: c.secretPaths, notSecretPaths: c.notSecretPaths },
    source: `${local.source}, with ${company.org.name}'s company policy v${company.version}`,
  };
}

/** The company policy this machine has applied, kept in Urd's folder. */
export class CompanyPolicyStore {
  current: CompanyPolicy | null = null;
  /** Why the newest version wasn't applied, if it wasn't. */
  error: string | null = null;
  /** The newest version the control centre has, as it last said. */
  latest = 0;
  private merged: { local: Policy; company: CompanyPolicy; result: Policy } | null = null;

  constructor(
    private dir: string,
    private org: { id: string; name: string },
    private pinnedKey: () => string | null,
    private log: (l: string) => void,
  ) {
    const saved = (() => {
      try {
        return JSON.parse(fs.readFileSync(companyPolicyPath(dir), "utf8")) as { doc: string; sig: string };
      } catch {
        return null;
      }
    })();
    const key = pinnedKey();
    if (saved && key) {
      try {
        this.current = verifyCompanyPolicy(saved.doc, saved.sig, key, org, 1);
        this.latest = this.current.version;
      } catch (e) {
        // Changed on disk since it was saved. Fetch it again; until then, say so.
        this.error = `the saved company policy didn't check out (${(e as Error).message}); fetching it again`;
        this.log(this.error);
      }
    }
  }

  /** Apply a newly fetched version. Keeps the current one if the new one doesn't check out. */
  apply(doc: string, sig: string): boolean {
    const key = this.pinnedKey();
    if (!key) {
      this.error = "this machine doesn't have the company's policy key yet";
      return false;
    }
    try {
      const next = verifyCompanyPolicy(doc, sig, key, this.org, this.current?.version ?? 1);
      writeJsonAtomic(companyPolicyPath(this.dir), { doc, sig });
      const changed = next.version !== this.current?.version;
      this.current = next;
      this.error = null;
      if (changed) this.log(`applied ${this.org.name}'s company policy v${next.version}, published by ${next.publishedBy}`);
      return true;
    } catch (e) {
      this.error = `version ${this.latest} wasn't applied: ${(e as Error).message}`;
      this.log(`company policy: ${this.error}`);
      return false;
    }
  }

  /** Your policy with the company's minimums, worked out once per change. */
  mergeInto(local: Policy, builtIn: Record<string, Tier>): Policy {
    if (!this.current) return local;
    if (this.merged?.local !== local || this.merged.company !== this.current) {
      this.merged = { local, company: this.current, result: mergeCompany(local, this.current, builtIn) };
    }
    return this.merged.result;
  }

  /** Whether this action needs one of the company's approvers, rather than the person at this machine. */
  needsApprover(verdict: Verdict): boolean {
    const a = this.current?.approvals;
    if (!a || a.by !== "approvers" || verdict.decision !== "ask") return false;
    if (!a.checks) return true;
    return verdict.matches.some((m) => m.tier !== "low" && a.checks!.includes(m.ruleId));
  }

  /** For check-ins and urd doctor. */
  status(): { version: number; latest: number; error: string | null; approvals?: "person" | "approvers" } {
    return { version: this.current?.version ?? 0, latest: this.latest, error: this.error, ...(this.current ? { approvals: this.current.approvals.by } : {}) };
  }
}

/**
 * An approver's answer, signed by the control centre with the company's policy key. It names this
 * machine, the record entry, and a fingerprint of exactly what was asked, so it can't be reused
 * for another action or another machine.
 */
export function verifyApprovalAnswer(
  doc: string,
  sig: string,
  keyPem: string,
  expect: { org: string; machine: string; seq: number; request: string },
): { answer: "allow" | "deny"; by: string; note: string } {
  if (!crypto.verify(null, Buffer.from(doc), crypto.createPublicKey(keyPem), Buffer.from(sig, "base64"))) throw new Error("the answer's signature doesn't match the company's key");
  const d = JSON.parse(doc) as Record<string, unknown>;
  if (d.kind !== "urd-approval" || d.org !== expect.org || d.machine !== expect.machine || d.seq !== expect.seq || d.request !== expect.request) throw new Error("the answer is for a different request");
  if (d.answer !== "allow" && d.answer !== "deny") throw new Error("the answer is neither yes nor no");
  return { answer: d.answer, by: String(d.by ?? "an approver"), note: String(d.note ?? "").slice(0, 300) };
}
