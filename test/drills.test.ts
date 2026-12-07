// Sprint 6: fail-closed drills. Take Urd's pieces away in the middle of a session and check that
// nothing risky gets through: the daemon killed, the daemon hung, and the relay gone while you're away.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-drill-"));
const home = path.join(tmp, "home");
const project = path.join(home, "code", "app");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(home, "keep.txt"), "this must survive\n");
const urdDir = path.join(tmp, "urd");
fs.mkdirSync(urdDir, { recursive: true, mode: 0o700 });
process.env.URD_HOME = urdDir;
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "src", "cli.js");
const SERVER = pathToFileURL(path.join(here, "..", "src", "server.js")).href;
const { request } = await import("../src/client.js");
const { startRelay } = await import("../src/relay.js");
const { loadE2EKey, relayFetch, writeRelayConfig } = await import("../src/phoneLink.js");

const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });
const PORT = await freePort();
const ep = { port: PORT };

// The daemon runs in its own process, so the drill can kill it.
const daemonScript = path.join(tmp, "daemon.mjs");
fs.writeFileSync(daemonScript, `const { startDaemon } = await import(${JSON.stringify(SERVER)});
await startDaemon({ host: "127.0.0.1", port: ${PORT}, ledgerFile: ${JSON.stringify(path.join(urdDir, "ledger.db"))}, policyFile: "/nonexistent", log: () => {}, agentScan: { intervalMs: 600000 }, approvalTimeoutMs: 20000 });
console.log("READY");
`);
let daemon: ChildProcess | null = null;
async function startD(): Promise<void> {
  daemon = spawn(process.execPath, ["--no-warnings", daemonScript], { env: process.env, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    daemon!.stdout!.on("data", (c) => { if (String(c).includes("READY")) resolve(); });
    daemon!.on("exit", (c) => reject(new Error(`daemon exited ${c}`)));
  });
}
function killD(): Promise<void> {
  return new Promise((r) => { daemon!.once("exit", () => r()); daemon!.kill("SIGKILL"); });
}
after(async () => { if (daemon && daemon.exitCode === null) await killD(); });

const env = { ...process.env, HOME: home, URD_PORT: String(PORT), URD_SOCKET: "" };
function hook(body: object, extra: string[] = []): { code: number | null; out: string; err: string; ms: number } {
  const t = Date.now();
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, "hook", "--port", String(PORT), ...extra], { input: JSON.stringify(body), encoding: "utf8", env, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - t };
}
const claude = (command: string, extra: string[] = []) => hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: project, session_id: "drill" }, extra);
const cursor = (command: string, extra: string[] = []) => hook({ hook_event_name: "beforeShellExecution", command, cwd: project, conversation_id: "drill-c", workspace_roots: [project] }, ["--agent", "cursor", ...extra]);
const shell = (command: string) => spawnSync(process.execPath, ["--no-warnings", CLI, "shell", "--as", "bash", "-c", command], { encoding: "utf8", env: { ...env, URD_AGENT: "codex" }, cwd: project, timeout: 60_000 });

test("drill 1: with the daemon running, ordinary work goes through and the dangerous is blocked", async () => {
  await startD();
  assert.equal(claude("ls").code, 0);
  const c = cursor("ls");
  assert.equal(c.code, 0);
  assert.notEqual(JSON.parse(c.out).permission, "deny");
  assert.equal(shell("echo works").stdout, "works\n");
  const bad = shell("rm -rf ~");
  assert.equal(bad.status, 126);
  assert.ok(fs.existsSync(path.join(home, "keep.txt")));
});

test("drill 2: the daemon is killed mid-session, and every agent's next step is blocked", async () => {
  await killD();
  const c1 = claude("ls");
  assert.equal(c1.code, 2, "Claude Code's hook blocks");
  assert.match(c1.err, /could not check this call/);
  const c2 = cursor("ls");
  assert.equal(c2.code, 2);
  assert.equal(JSON.parse(c2.out).permission, "deny", "Cursor's hook denies");
  const s = shell("echo should-not-run");
  assert.equal(s.status, 126, "Urd's shell blocks");
  assert.doesNotMatch(s.stdout, /should-not-run/);
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, "run", "--", "bash", "-c", "echo should-not-run"], { encoding: "utf8", env, timeout: 30_000 });
  assert.equal(r.status, 1, "urd run won't start an agent");
  assert.doesNotMatch(r.stdout, /should-not-run/);
});

test("drill 3: after a restart, the record is intact and work carries on", async () => {
  await startD();
  const v = spawnSync(process.execPath, ["--no-warnings", CLI, "verify", "--port", String(PORT)], { encoding: "utf8", env, timeout: 30_000 });
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.equal(claude("ls").code, 0);
  // Claude Code's auto mode may approve a hook's "ask" without you, so with no phone, Urd says no.
  const auto = hook({ hook_event_name: "PreToolUse", permission_mode: "auto", tool_name: "Bash", tool_input: { command: "git push --force origin main" }, cwd: project, session_id: "drill" });
  const out = JSON.parse(auto.out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /auto mode/);
  const log = ((await request(ep, "GET", "/log?n=50")).json as { entries: Array<{ tool: string; decision: string; input: string }> }).entries;
  // Calls made while it was down never reached it, and none is recorded as allowed.
  assert.ok(!log.some((e) => e.tool === "Bash" && JSON.parse(e.input).command === "echo should-not-run"));
});

test("drill 4: a daemon that hangs is treated like one that's down, before the agent's own limit", async () => {
  // A server that accepts connections and never answers.
  const hung = net.createServer(() => {}).listen(0, "127.0.0.1");
  await new Promise((r) => hung.once("listening", r));
  const port = (hung.address() as net.AddressInfo).port;
  try {
    const body = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: project };
    const t = Date.now();
    const r = spawnSync(process.execPath, ["--no-warnings", CLI, "hook", "--port", String(port), "--deadline", "8"], { input: JSON.stringify(body), encoding: "utf8", env, timeout: 30_000 });
    assert.equal(r.status, 2, "blocked");
    assert.ok(Date.now() - t < 12_000, `gave up in ${Date.now() - t} ms, inside its 8-second limit plus start-up`);
    const c = spawnSync(process.execPath, ["--no-warnings", CLI, "hook", "--agent", "cursor", "--port", String(port), "--deadline", "8"], { input: JSON.stringify({ hook_event_name: "beforeShellExecution", command: "ls", cwd: project }), encoding: "utf8", env, timeout: 30_000 });
    assert.equal(c.status, 2);
    assert.equal(JSON.parse(c.stdout).permission, "deny");
  } finally {
    hung.close();
  }
});

test("drill 5: you're away, the relay goes down, and a risky call is denied, not waved through", async () => {
  await killD();
  // Pair a phone through a relay, then take the relay away.
  const relay = await startRelay({ host: "127.0.0.1", port: 0, dataDir: path.join(tmp, "relay"), log: () => {} });
  const R = `http://127.0.0.1:${relay.port}`;
  const key = await loadE2EKey(urdDir, true);
  fs.mkdirSync(path.join(tmp, "phone"), { recursive: true, mode: 0o700 });
  const phoneKey = await loadE2EKey(path.join(tmp, "phone"), true);
  const reg = (await relayFetch(R, null, "POST", "/v1/devices", { pubkey: key!.pub, name: "mac" })) as { deviceId: string; deviceToken: string };
  writeRelayConfig(urdDir, { relay: R, deviceId: reg.deviceId, deviceToken: reg.deviceToken, phones: [{ id: "phone-1", pubkey: phoneKey!.pub, name: "Pixel", paired: new Date().toISOString() }] });
  fs.writeFileSync(path.join(urdDir, "state.json"), JSON.stringify({ mode: "away", frozen: false, stops: [] }));
  await startD();
  await relay.close();

  const t = Date.now();
  const r = claude("git push --force origin main", ["--deadline", "60"]);
  assert.equal(r.code, 0);
  const out = JSON.parse(r.out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /relay \(127\.0\.0\.1:\d+\) is unreachable/);
  assert.ok(Date.now() - t < 45_000, `answered in ${Date.now() - t} ms`);
  const log = ((await request(ep, "GET", "/log?n=20")).json as { entries: Array<{ tool: string; summary: string }> }).entries;
  assert.ok(log.some((e) => e.tool === "Approval" && /Couldn't reach the relay \(127\.0\.0\.1:\d+\) to ask your phone/.test(e.summary)));
  // Ordinary work doesn't need the phone, so it carries on.
  assert.equal(claude("ls").code, 0);
});
