// When the relay is down, say so: "No answer from your phone" sends people looking in the wrong place.
// From the fifth review: the relay is on the critical path for approvals while you're away.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-relayhealth-"));
const urdDir = path.join(tmp, "urd");
fs.mkdirSync(urdDir, { recursive: true });
process.env.URD_HOME = urdDir;
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });

const { PhoneLink, isNetworkError, loadE2EKey, writeRelayConfig, readRelayConfig, relayConfigPath } = await import("../src/phoneLink.js");
const { startDaemon } = await import("../src/server.js");
const uc = await import("../src/urd-crypto.js");

// A port nothing listens on: the relay is down.
const deadPort = await new Promise<number>((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as net.AddressInfo).port;
    s.close(() => resolve(p));
  });
});
const DEAD = `http://127.0.0.1:${deadPort}`;

await loadE2EKey(urdDir, true);
const phoneKeys = await uc.generateKeyPair(false);
writeRelayConfig(urdDir, {
  relay: DEAD,
  deviceId: "d1",
  deviceToken: "t1",
  phones: [{ id: "p1", pubkey: await uc.exportPublic(phoneKeys.publicKey), name: "Test phone", paired: new Date().toISOString() }],
});

test("network failures and relay errors are told apart", () => {
  for (const m of ["fetch failed", "relay answered 502", "The operation was aborted due to timeout", "connect ECONNREFUSED 1.2.3.4:443"]) assert.ok(isNetworkError(m), m);
  for (const m of ["unknown device", "relay answered 401", "relay answered 404"]) assert.ok(!isNetworkError(m), m);
});

test("asking through a relay that's down answers relay-down, and the link reports it", async () => {
  const link = new PhoneLink({ dir: urdDir, log: () => {}, onCommand: () => {}, approvalTimeoutMs: 2000 });
  assert.equal(link.relayHealth().ok, true);
  const r = await link.requestApproval({ seq: 1, tool: "Bash", tier: "high", what: "sudo whoami", summary: "x", explain: "x", agent: "claude-code", project: "p", cwd: null, session: null, rules: [] });
  assert.equal(r.answer, "relay-down");
  const h = link.relayHealth();
  assert.equal(h.ok, false);
  assert.ok(h.downSince);
  assert.match(h.error ?? "", /fetch failed|ECONNREFUSED/);
});

test("the phone wait can be set, within bounds", async () => {
  const link = new PhoneLink({ dir: urdDir, log: () => {}, onCommand: () => {} });
  const cfg = readRelayConfig(urdDir)!;
  for (const [set, want] of [[60, 60], [5, 15], [600, 165]] as const) {
    writeRelayConfig(urdDir, { ...cfg, approvalWaitSeconds: set });
    // The link reloads its settings when the file's time changes.
    const t = new Date(Date.now() + set * 1000);
    fs.utimesSync(relayConfigPath(urdDir), t, t);
    await link.refresh();
    assert.equal(link.approvalWaitMs(), want * 1000);
  }
  writeRelayConfig(urdDir, cfg);
});

test("while away, an approval the relay can't carry is denied, and the agent and record say why", async () => {
  fs.writeFileSync(path.join(urdDir, "state.json"), JSON.stringify({ mode: "away", frozen: false }));
  const lines: string[] = [];
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(urdDir, "l.db"), policyFile: path.join(tmp, "none.yaml"), approvalTimeoutMs: 2000, log: (l) => lines.push(l), agentScan: false });
  after(() => d.close());
  const r = await fetch(`http://127.0.0.1:${d.port}/hook/claude-code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", cwd: tmp, tool_name: "Bash", tool_input: { command: "sudo whoami" } }),
  });
  const out = (await r.json()) as any;
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /relay \(127\.0\.0\.1:\d+\) is unreachable/);
  assert.ok(lines.some((l) => /Couldn't reach the relay/.test(l)), lines.join("\n"));

  const st = (await (await fetch(`http://127.0.0.1:${d.port}/status`)).json()) as any;
  assert.equal(st.relayHealth.ok, false);
  assert.equal(st.approvalWaitSeconds, 2);
});
