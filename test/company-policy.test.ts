// A company's policy: only taken if the company signed it, never older, and never loosening yours.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-company-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.URD_HOME, { recursive: true });
fs.mkdirSync(path.join(process.env.URD_USER_HOME, "shop"), { recursive: true });

const { CompanyPolicyStore, companyPolicyPath, mergeCompany, verifyCompanyPolicy } = await import("../src/companyPolicy.js");
const { builtInTiers, defaultPolicy, evaluate, parsePolicy } = await import("../src/policy.js");

const org = { id: "org_1", name: "Acme" };
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const keyPem = publicKey.export({ format: "pem", type: "spki" }).toString();
const sign = (doc: string, k = privateKey) => crypto.sign(null, Buffer.from(doc), k).toString("base64");
const docFor = (version: number, yaml: string, orgId = org.id) => JSON.stringify({ kind: "urd-company-policy", org: orgId, version, yaml, publishedAt: "2026-12-10T00:00:00Z", publishedBy: "ada@acme.test" });

const COMPANY = `version: 1
paths:
  secrets: ["**/customer-data/**", "**/.env.example"]
branches:
  protected: [staging]
detectors:
  git-force-push: critical
  rm-recursive: low
rules:
  - id: no-prod-db
    tier: critical
    command: "psql .*prod"
    reason: Agents don't touch the production database
`;
const home = process.env.URD_USER_HOME!;
const cwd = path.join(home, "shop");
const check = (p: ReturnType<typeof defaultPolicy>, command: string) => evaluate({ tool_name: "Bash", tool_input: { command }, cwd } as any, p);
const read = (p: ReturnType<typeof defaultPolicy>, file: string) => evaluate({ tool_name: "Read", tool_input: { file_path: path.join(cwd, file) }, cwd } as any, p);

test("only a policy the company signed, for this company, and not older than the last, is taken", () => {
  const doc = docFor(2, COMPANY);
  assert.equal(verifyCompanyPolicy(doc, sign(doc), keyPem, org, 1).version, 2);
  const someoneElse = crypto.generateKeyPairSync("ed25519").privateKey;
  assert.throws(() => verifyCompanyPolicy(doc, sign(doc, someoneElse), keyPem, org, 1), /signature doesn't match/);
  assert.throws(() => verifyCompanyPolicy(doc.replace("critical", "low"), sign(doc), keyPem, org, 1), /signature doesn't match/);
  const other = docFor(2, COMPANY, "org_2");
  assert.throws(() => verifyCompanyPolicy(other, sign(other), keyPem, org, 1), /different company/);
  assert.throws(() => verifyCompanyPolicy(doc, sign(doc), keyPem, org, 3), /older than version 3/);
  const broken = docFor(4, "version: 1\nrules: [{id: x, tier: severe, command: rm}]\n");
  assert.throws(() => verifyCompanyPolicy(broken, sign(broken), keyPem, org, 1), /tier must be one of/);
});

test("the company's minimums are added to yours, and nothing gets looser", () => {
  const local = defaultPolicy();
  const merged = mergeCompany(local, verifyCompanyPolicy(docFor(2, COMPANY), sign(docFor(2, COMPANY)), keyPem, org, 1), builtInTiers());
  assert.equal(check(local, "git push --force origin feature").tier, "high");
  assert.equal(check(merged, "git push --force origin feature").tier, "critical", "stricter tier taken");
  assert.equal(check(merged, "rm -r build").tier, "medium", "a company can't lower a check below yours");
  const prod = check(merged, "psql -h prod.db.acme.internal");
  assert.equal(prod.decision, "deny");
  assert.match(prod.summary, /Acme policy: Agents don't touch the production database/);
  assert.equal(check(merged, "git push origin staging").tier, "high", "the company's protected branch");
  assert.equal(check(merged, "git push origin main").tier, "high", "yours still holds");
  assert.equal(read(merged, "customer-data/list.csv").tier, "high");
  // Your own list says .env.example isn't secret; the company says it is, so it is.
  assert.equal(read(local, ".env.example").tier, "low");
  assert.equal(read(merged, ".env.example").tier, "high");
  assert.match(merged.source, /Acme's company policy v2/);
});

test("your own stricter rules stay when a company policy is merged in", () => {
  const local = parsePolicy("version: 1\ndetectors:\n  git-force-push: critical\n  rm-recursive: high\n", "mine");
  const merged = mergeCompany(local, verifyCompanyPolicy(docFor(2, COMPANY), sign(docFor(2, COMPANY)), keyPem, org, 1), builtInTiers());
  assert.equal(check(merged, "rm -r build").tier, "high");
});

test("the applied policy is kept in Urd's folder, checked again when Urd starts, and a changed copy is refused", () => {
  const dir = process.env.URD_HOME!;
  const logs: string[] = [];
  const store = new CompanyPolicyStore(dir, org, () => keyPem, (l) => logs.push(l));
  assert.equal(store.current, null);
  store.latest = 2;
  assert.equal(store.apply(docFor(2, COMPANY), sign(docFor(2, COMPANY))), true);
  assert.equal(store.status().version, 2);
  // An older one later is refused, and v2 stays.
  store.latest = 1;
  assert.equal(store.apply(docFor(1, COMPANY), sign(docFor(1, COMPANY))), false);
  assert.match(store.status().error!, /older than version 2/);
  assert.equal(store.current!.version, 2);

  const again = new CompanyPolicyStore(dir, org, () => keyPem, () => {});
  assert.equal(again.current!.version, 2);
  const local = defaultPolicy();
  const merged = again.mergeInto(local, builtInTiers());
  assert.equal(merged.company?.version, 2);
  assert.equal(again.mergeInto(local, builtInTiers()), merged, "worked out once, not on every call");

  // Someone edits the saved copy: it no longer checks out, so it isn't used.
  const saved = JSON.parse(fs.readFileSync(companyPolicyPath(dir), "utf8"));
  saved.doc = saved.doc.replace("critical", "low");
  fs.writeFileSync(companyPolicyPath(dir), JSON.stringify(saved));
  const edited = new CompanyPolicyStore(dir, org, () => keyPem, () => {});
  assert.equal(edited.current, null);
  assert.match(edited.error!, /didn't check out/);
});

test("an agent can't write the company policy or its key", () => {
  for (const file of ["company-policy.json", "company-policy-key.pem"]) {
    const v = evaluate({ tool_name: "Write", tool_input: { file_path: path.join(process.env.URD_HOME!, file), content: "{}" }, cwd } as any, defaultPolicy());
    assert.equal(v.decision, "deny", file);
  }
});
