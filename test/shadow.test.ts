// Shadow mode: a quiet start that learns before it asks, without switching off the guardrails.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-shadow-"));
const home = path.join(tmp, "home");
const urdDir = path.join(tmp, "urd");
process.env.URD_HOME = urdDir;
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(path.join(home, "proj", "build"), { recursive: true });
fs.mkdirSync(urdDir, { recursive: true, mode: 0o700 });

const { startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");
const { shadowCovers, shadowReport, applySuggestions, stillAsks } = await import("../src/shadow.js");
const { parsePolicy } = await import("../src/policy.js");
const { DEFAULT_POLICY_YAML } = await import("../src/defaultPolicy.js");
const { detectShell } = await import("../src/detectors.js");

fs.writeFileSync(path.join(urdDir, "state.json"), JSON.stringify({ mode: "here", frozen: false }));
const daemon = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(urdDir, "ledger.db"), policyFile: (await import("./ask-policy.js")).askPolicy(path.join(tmp, "ask.yaml")), log: () => {} });
const ep = { port: daemon.port };
after(() => daemon.close());

const token = () => fs.readFileSync(path.join(urdDir, "control-token"), "utf8").trim();
const hook = (command: string, session = "s1") =>
  request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: path.join(home, "proj"), session_id: session }), 20_000).then((r) => r.json as Record<string, any>);
const decisionOf = (r: Record<string, any>) => r.hookSpecificOutput?.permissionDecision ?? "pass";
const v = (ruleId: string, tier: "high" | "critical" = "high") => ({ tier, decision: tier === "critical" ? "deny" : "ask", summary: "x", matches: [{ ruleId, tier, reason: "x" }] }) as any;

test("shadow mode only quietens everyday checks", () => {
  for (const r of ["rm-recursive-force", "find-delete", "git-clean-force"]) assert.equal(shadowCovers(v(r)), true, r);
  for (const r of ["secret-access", "network-upload", "package-publish", "admin-rights", "after-secret-outbound", "git-force-push", "git-push-protected", "sql-destructive", "database-wipe", "cloud-delete", "infra-apply-unattended", "unanalyzable", "too-long", "my-own-rule"]) {
    assert.equal(shadowCovers(v(r)), false, r);
    assert.equal(stillAsks(r), true, r);
  }
  assert.equal(shadowCovers(v("rm-root-or-home", "critical")), false, "what's blocked stays blocked");
  // One everyday reason and one that still asks: it asks.
  assert.equal(shadowCovers({ ...v("rm-recursive-force"), matches: [{ ruleId: "rm-recursive-force", tier: "high", reason: "" }, { ruleId: "secret-access", tier: "high", reason: "" }] }), false);
});

test("starting shadow mode needs root, and an agent can't start it", async () => {
  assert.equal((await request(ep, "POST", "/shadow/start", JSON.stringify({ hours: 48 }))).status, 403);
  assert.equal((await request(ep, "POST", "/shadow/start", JSON.stringify({ hours: 500, token: token() }))).status, 400);
  assert.ok(detectShell("urd shadow on --hours=48", { cwd: "/p", home, protectedPaths: [], secretPaths: [], protectedBranches: [] }).some((f) => f.detector === "tamper-urd"));
  assert.ok(detectShell("sudo urd shadow apply --yes", { cwd: "/p", home, protectedPaths: [], secretPaths: [], protectedBranches: [] }).some((f) => f.detector === "tamper-urd"));
  assert.ok(!detectShell("urd shadow", { cwd: "/p", home, protectedPaths: [], secretPaths: [], protectedBranches: [] }).some((f) => f.detector === "tamper-urd"), "reading the report is fine");
});

test("while it's on, everyday actions go through and are recorded; the rest still asks or is blocked", async () => {
  assert.equal(decisionOf(await hook("rm -rf build")), "ask", "normal mode asks");
  const r = await request(ep, "POST", "/shadow/start", JSON.stringify({ hours: 48, token: token() }));
  assert.equal(r.status, 200);

  const rm = await hook("rm -rf build");
  assert.equal(decisionOf(rm), "pass", "no opinion: the agent's own settings still decide");
  assert.equal(decisionOf(await hook("git push --force origin feature")), "ask", "force pushes still ask");
  assert.equal(decisionOf(await hook("cat .env")), "ask", "secrets still ask");
  assert.equal(decisionOf(await hook("rm -rf ~")), "deny", "critical is still blocked");
  assert.equal(decisionOf(await hook("ls")), "pass");

  // Five more in another session: enough to suggest a change.
  for (let i = 0; i < 2; i++) await hook("rm -rf build", "s1");
  for (let i = 0; i < 3; i++) await hook("rm -rf build", "s2");
  await hook("find . -name '*.tmp' -delete", "s2");

  const rep = (await request(ep, "GET", "/shadow")).json as any;
  assert.equal(rep.on, true);
  assert.equal(rep.wouldHaveAsked, 7);
  assert.equal(rep.state.quiet["rm-recursive-force"].count, 6);
  assert.equal(rep.state.asked["git-force-push"], 1);
  assert.ok(rep.state.blocked["rm-root-or-home"] >= 1);
  assert.deepEqual(rep.suggestions.map((s: any) => [s.rule, s.to]), [["rm-recursive-force", "medium"]]);
  assert.deepEqual(rep.keep.map((k: any) => k.rule), ["find-delete"], "a rare one stays a question");

  const status = (await request(ep, "GET", "/status")).json as any;
  assert.equal(status.shadow.quiet, 7);
});

test("ending it brings the questions back, and the record says what it let through", async () => {
  const r = (await request(ep, "POST", "/shadow/end", "{}")).json as any;
  assert.equal(r.ended, true);
  assert.equal(r.report.on, false);
  assert.equal(decisionOf(await hook("rm -rf build")), "ask");
  const log = (await request(ep, "GET", "/log?limit=100")).json as any;
  const entries = (log.entries ?? log) as Array<{ summary: string }>;
  assert.ok(entries.some((e) => /let through by shadow mode/.test(e.summary)));
  assert.ok(entries.some((e) => /Shadow mode ended/.test(e.summary)));
});

test("stopping agents ends shadow mode", async () => {
  await request(ep, "POST", "/shadow/start", JSON.stringify({ hours: 2, token: token() }));
  await request(ep, "POST", "/freeze", JSON.stringify({ by: "test" }));
  assert.equal(((await request(ep, "GET", "/shadow")).json as any).on, false);
  await request(ep, "POST", "/resume", JSON.stringify({ token: token() }));
});

test("suggestions need repeats across sessions, and applying them keeps the policy file's comments", () => {
  const state = { id: "x", started: 0, until: Date.now() + 1000, by: "t", checked: 9, quietActions: 9, asked: {}, blocked: {}, quiet: { "git-clean-force": { count: 9, sessions: ["a"], projects: ["p"], examples: [] } } };
  const one = shadowReport(state as any, true, {});
  assert.equal(one.suggestions.length, 0, "one session isn't a habit");
  const s = shadowReport({ ...state, quiet: { "git-clean-force": { count: 9, sessions: ["a", "b"], projects: ["p"], examples: [] } } } as any, true, {});
  const next = applySuggestions(DEFAULT_POLICY_YAML, s.suggestions);
  assert.equal(parsePolicy(next).detectorTiers["git-clean-force"], "medium");
  assert.match(next, /git-clean-force: medium # lowered by shadow mode: came up 9 times in 2 sessions/);
  assert.match(next, /rm-root-or-home: critical +# rm -r on \//, "other lines and comments are kept");
});
