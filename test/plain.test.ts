// Plain words for approvals, and diffs of file changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffForCall, diffLines, diffSummary } from "../src/diff.js";
import { claudeCodeResponse } from "../src/daemon/calls.js";
import { explainForPerson } from "../src/explain.js";
import { Approvals } from "../src/daemon/approvals.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const v = (ruleId: string, tier: "high" | "critical" = "high") => ({ tier, decision: tier === "critical" ? "deny" : "ask", summary: "technical", matches: [{ ruleId, tier, reason: "technical" }] }) as any;
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } }) as any;

test("the line diff finds the shortest change", () => {
  const ops = diffLines(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"]);
  assert.deepEqual(ops.map((o) => o.t + o.s), [" a", "-b", "+x", " c", " d", "+e"]);
  assert.deepEqual(diffLines([], ["a"]).map((o) => o.t + o.s), ["+a"]);
  assert.deepEqual(diffLines(["a"], []).map((o) => o.t + o.s), ["-a"]);
});

test("diffs keep only the changed parts, mask keys, and never show a secrets file", () => {
  const long = Array.from({ length: 50 }, (_, i) => `line ${i}`);
  const changed = [...long];
  changed[25] = "changed AKIAABCDEFGHIJKLMNOP";
  const d = diffForCall("Write", { file_path: "/p/a.txt", content: changed.join("\n") }, long.join("\n"), () => false)!;
  assert.deepEqual(d.lines, [" line 23", " line 24", "-line 25", "+changed AKIA…[hidden]", " line 26", " line 27"]);
  assert.equal(diffSummary(d), "1 line added, 1 removed in a.txt");
  const fresh = diffForCall("Write", { file_path: "/p/new.md", content: "# Hi\n" }, null, () => false)!;
  assert.equal(diffSummary(fresh), "New file new.md, 1 line");
  const unknown = diffForCall("Write", { file_path: "/p/b.txt", content: "x" }, undefined, () => false)!;
  assert.match(unknown.note!, /every line shows as new/);
  const secret = diffForCall("Edit", { file_path: "/p/.env", old_string: "A=1", new_string: "A=2" }, undefined, () => true)!;
  assert.deepEqual(secret.lines, []);
  assert.match(secret.hidden!, /passwords or keys/);
  assert.equal(diffForCall("Bash", { command: "ls" }, undefined, () => false), null);
});

test("approvals say what, why it matters and whether it can be undone, without jargon", () => {
  const p = explainForPerson(bash("rm -rf /Users/ada/code/shop/node_modules/.cache/webpack-production-build"), v("rm-recursive-force"), true);
  assert.match(p.action, /Delete "…\/.cache\/webpack-production-build" and everything inside/);
  assert.equal(p.why, "Deleted files don't go to the Trash.");
  assert.match(p.undo!, /saves a copy/);
  assert.match(explainForPerson(bash("git push --force"), v("git-force-push"), false).action, /Replace the shared copy of (a branch|the branch \S+)/);
  assert.match(explainForPerson(bash("aws rds delete-db-instance --db-instance-identifier prod"), v("cloud-delete"), false).action, /Delete something in your AWS account/);
  assert.equal(explainForPerson(bash("rm -rf /"), v("rm-root-or-home", "critical"), true).undo, null, "nothing to undo for a blocked action");
  const r = claudeCodeResponse(v("git-force-push"), { action: "Replace the shared copy of a branch.", why: "Changes other people sent to that branch can be lost.", undo: null, seq: 12 }) as any;
  assert.equal(r.hookSpecificOutput.permissionDecisionReason, "Urd asks you: Replace the shared copy of a branch. Changes other people sent to that branch can be lost. (Urd #12)");
});

test("a trust covers one session in one project, never secrets, and stops at its limit", () => {
  const a = new Approvals(fs.mkdtempSync(path.join(os.tmpdir(), "urd-trust-")));
  const t = a.addTrust({ id: "t1", agent: "claude-code", session: "s1", cwd: "/p/shop", project: "shop", until: Date.now() + 60_000, by: "test", limit: 2 });
  assert.equal(a.trustFor(v("rm-recursive"), "claude-code", "s1", "/p/shop/src"), t);
  assert.equal(a.trustFor(v("rm-recursive"), "claude-code", "s2", "/p/shop"), undefined, "another session");
  assert.equal(a.trustFor(v("rm-recursive"), "cursor", "s1", "/p/shop"), undefined, "another agent");
  assert.equal(a.trustFor(v("rm-recursive"), "claude-code", "s1", "/p/shopping"), undefined, "a folder that only starts the same");
  for (const r of ["secret-access", "network-upload", "package-publish", "admin-rights", "cloud-access-change"]) assert.equal(a.trustFor(v(r), "claude-code", "s1", "/p/shop"), undefined, r);
  assert.equal(a.trustFor(v("rm-root-or-home", "critical"), "claude-code", "s1", "/p/shop"), undefined, "never what's blocked");
  assert.equal(a.useTrust(t, 1, "x"), false);
  assert.equal(a.useTrust(t, 2, "y"), true, "used up");
  assert.equal(a.trustFor(v("rm-recursive"), "claude-code", "s1", "/p/shop"), undefined);
  assert.equal(a.expiredTrusts().length, 1);
  assert.equal(a.trustList().length, 0);
});

test("the plain words name the specifics: where data goes, which branch, which table, what gets deleted", async () => {
  const { evaluate, defaultPolicy } = await import("../src/policy.js");
  const p = defaultPolicy();
  const say = (command: string) => {
    const call = { tool_name: "Bash", tool_input: { command }, cwd: "/tmp/shop" };
    return explainForPerson(call, evaluate(call, p), false).action;
  };
  assert.match(say("curl -X POST https://api.example.com/upload -d @data.json"), /^Send data\.json to api\.example\.com/);
  assert.match(say("git push --force origin feature"), /the branch feature/);
  assert.match(say("psql -c 'DROP TABLE users'"), /the database table users/);
  assert.match(say("kubectl delete namespace prod"), /Delete namespace prod in your Kubernetes cluster/);
});
