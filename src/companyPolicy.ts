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
import { parsePolicy, type Policy } from "./policy.js";
import { tierRank, type Tier } from "./types.js";

export interface CompanyPolicy {
  org: { id: string; name: string };
  version: number;
  yaml: string;
  publishedAt: string;
  publishedBy: string;
  policy: Policy;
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
  return { org, version: d.version, yaml: d.yaml, publishedAt: String(d.publishedAt ?? ""), publishedBy: String(d.publishedBy ?? ""), policy };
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

  /** For check-ins and urd doctor. */
  status(): { version: number; latest: number; error: string | null } {
    return { version: this.current?.version ?? 0, latest: this.latest, error: this.error };
  }
}
