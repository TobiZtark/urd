// The decision log: one line per decision with timings, rotated so it never fills the disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-decisions-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });
fs.mkdirSync(process.env.URD_HOME, { recursive: true });

const { RotatingFile } = await import("../src/daemon/rotatingFile.js");
const { startDaemon } = await import("../src/server.js");

test("a log file rotates past its size, keeping a set number of old copies", () => {
  const f = path.join(tmp, "r.log");
  const r = new RotatingFile(f, 100, 2);
  for (let i = 0; i < 20; i++) r.write(`line ${i} ${"x".repeat(20)}`);
  r.close();
  assert.ok(fs.statSync(f).size <= 100);
  assert.ok(fs.existsSync(`${f}.1`) && fs.existsSync(`${f}.2`));
  assert.ok(!fs.existsSync(`${f}.3`));
  assert.match(fs.readFileSync(f, "utf8"), /line 19/);
});

test("each decision is logged with who decided, its rules and timings, but no command text", async () => {
  const file = path.join(tmp, "d.jsonl");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "l.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false, decisionLogFile: file });
  try {
    for (const command of ["ls", "rm -rf ~"]) {
      await fetch(`http://127.0.0.1:${d.port}/hook/claude-code`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", cwd: tmp, tool_name: "Bash", tool_input: { command } }),
      });
    }
    const health = (await (await fetch(`http://127.0.0.1:${d.port}/health`)).json()) as { decisionLog: string };
    assert.equal(health.decisionLog, file);
  } finally {
    await d.close();
  }
  const text = fs.readFileSync(file, "utf8");
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].decision, "pass");
  assert.equal(lines[0].by, "policy");
  assert.equal(lines[1].decision, "deny");
  assert.ok(lines[1].rules.length > 0);
  for (const l of lines) {
    assert.equal(l.agent, "claude-code");
    assert.equal(l.session, "s1");
    assert.equal(typeof l.checkMs, "number");
    assert.equal(typeof l.totalMs, "number");
  }
  assert.ok(!text.includes("rm -rf"), "commands stay in the record, not the log");
});
