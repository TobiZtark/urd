// Limits on checking: no single call may take long enough to hold up every agent.
// From the fifth review: a 40 KB command starting with sudo took 2 seconds to check,
// on the thread that answers every agent's hook.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-limits-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });

const { defaultPolicy, evaluate, parsePolicy } = await import("../src/policy.js");
const { CheckPool } = await import("../src/checkPool.js");
const { startDaemon } = await import("../src/server.js");
const { MAX_CHECKED_COMMAND } = await import("../src/limits.js");

const policy = defaultPolicy();
const words = (prefix: string, n: number) => prefix + " " + Array.from({ length: n }, (_, i) => "w" + i).join(" ");
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command }, cwd: tmp });

// A pattern that takes exponential time on a string of a's that doesn't end in "b".
const SLOW_POLICY = `
version: 1
rules:
  - id: slow-pattern
    tier: critical
    tool: Bash
    command: "^(a+)+b$"
    reason: A badly written pattern
`;
const STUCK = "a".repeat(40) + "!";

test("a command over the size limit is asked about, without being analysed", () => {
  const cmd = words("sudo", 8000);
  assert.ok(cmd.length > MAX_CHECKED_COMMAND);
  const t = performance.now();
  const v = evaluate(bash(cmd), policy);
  assert.ok(performance.now() - t < 50, "answered quickly");
  assert.equal(v.decision, "ask");
  assert.deepEqual(v.matches.map((m) => m.ruleId), ["too-long"]);
  assert.match(v.summary, /too long for Urd to check/);
});

test("a long sudo command under the limit is checked quickly", () => {
  const cmd = words("sudo", 5000);
  assert.ok(cmd.length < MAX_CHECKED_COMMAND);
  const t = performance.now();
  const v = evaluate(bash(cmd), policy);
  const ms = performance.now() - t;
  // About 0.2 s, and 0.7 s on GitHub's slowest Mac with every test running at once. Going wrong takes many seconds.
  assert.ok(ms < 1500, `took ${Math.round(ms)} ms`);
  assert.ok(v.matches.some((m) => m.ruleId === "admin-rights"));
});

test("a policy can't rate the limits below ask", () => {
  const p = parsePolicy("version: 1\ndetectors:\n  too-long: low\n  check-timeout: low\n", "test");
  assert.equal(evaluate(bash(words("echo", 8000)), p).decision, "ask");
});

test("a stuck check is stopped at the time limit and asked about; the next check still works", async () => {
  const p = parsePolicy(SLOW_POLICY, "test");
  const pool = new CheckPool(1, 300);
  try {
    const t = Date.now();
    const stuck = await pool.check(bash(STUCK), p);
    assert.equal(stuck.problem, "timeout");
    assert.equal(stuck.verdict.decision, "ask");
    assert.equal(stuck.verdict.matches[0]!.ruleId, "check-timeout");
    assert.ok(Date.now() - t < 1500, "stopped near the limit");

    const fine = await pool.check(bash("ls -la"), p);
    assert.equal(fine.problem, undefined);
    assert.equal(fine.verdict.decision, "pass");
  } finally {
    pool.close();
  }
});

test("checks in the pool give the same answers as checks on the main thread", async () => {
  const pool = new CheckPool(2);
  try {
    for (const cmd of ["ls", "rm -rf ~", "cat .env", "sudo whoami", "git push --force origin main"]) {
      const r = await pool.check(bash(cmd), policy);
      assert.deepEqual(r.verdict, evaluate(bash(cmd), policy), cmd);
    }
  } finally {
    pool.close();
  }
});

test("while one agent's check is stuck, other agents are still answered", async () => {
  const policyFile = path.join(tmp, "slow.yaml");
  fs.writeFileSync(policyFile, SLOW_POLICY);
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "d.db"), policyFile, log: () => {}, agentScan: false, checkLimitMs: 4000 });
  const post = async (command: string) => {
    const t = Date.now();
    const r = await fetch(`http://127.0.0.1:${d.port}/hook/claude-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", ...bash(command) }),
    });
    return { json: (await r.json()) as any, ms: Date.now() - t };
  };
  try {
    let stuckDone = 0;
    const stuck = post(STUCK).then((r) => ((stuckDone = Date.now()), r));
    await new Promise((r) => setTimeout(r, 100));
    const other = await post("ls");
    const otherDone = Date.now();
    // Answered while the other check was still stuck, rather than queued behind it.
    assert.equal(stuckDone, 0, `the other agent waited ${other.ms} ms, until the stuck check ended`);
    assert.equal(other.json.hookSpecificOutput?.permissionDecision ?? "allow", "allow");

    const s = await stuck;
    assert.ok(stuckDone > otherDone);
    assert.equal(s.json.hookSpecificOutput.permissionDecision, "ask");
    assert.match(s.json.hookSpecificOutput.permissionDecisionReason, /seconds/);

    const h = (await (await fetch(`http://127.0.0.1:${d.port}/health`)).json()) as any;
    assert.equal(h.checkMs.recent, 2);
    // About 4 seconds; timers on a busy CI machine can fire a few milliseconds early.
    assert.ok(h.checkMs.slowest >= 3800, `slowest check ${h.checkMs.slowest} ms`);
  } finally {
    await d.close();
  }
});

test("a slow process scan doesn't hold up agents", async () => {
  // ps taking 3 seconds, as on a busy machine.
  const slowList = () => new Promise<never[]>((r) => setTimeout(() => r([]), 3000));
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "scan.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: { intervalMs: 100, list: slowList } });
  try {
    await new Promise((r) => setTimeout(r, 1200)); // the first scan is under way
    const t = Date.now();
    const r = await fetch(`http://127.0.0.1:${d.port}/hook/claude-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", ...bash("ls") }),
    });
    assert.equal(r.status, 200);
    assert.ok(Date.now() - t < 500, `waited ${Date.now() - t} ms`);
  } finally {
    await d.close();
  }
});
