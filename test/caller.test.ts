// Who sent each call, according to the operating system, so made-up entries stand out in the record.
// From the fifth review: any program running as you can write to Urd's socket.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-caller-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });
fs.mkdirSync(process.env.URD_HOME, { recursive: true });

const { startDaemon } = await import("../src/server.js");
const { defaultPolicy, evaluate } = await import("../src/policy.js");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const sock = path.join(tmp, "urd.sock");

const d = await startDaemon({ host: "127.0.0.1", port: 0, socket: sock, ledgerFile: path.join(tmp, "l.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false });
after(() => d.close());

function overSocket(method: string, p: string, body?: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, method, path: p, headers: { "content-type": "application/json", host: "localhost" } }, (res) => {
      let t = "";
      res.on("data", (c) => (t += c));
      res.on("end", () => resolve(JSON.parse(t)));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const call = (command: string, extra: Record<string, unknown> = {}) => ({ hook_event_name: "PreToolUse", session_id: "s", cwd: tmp, tool_name: "Bash", tool_input: { command }, ...extra });

async function lastEntryInput(): Promise<Record<string, any>> {
  const r = await overSocket("GET", "/log?n=1");
  return JSON.parse(r.entries[0].input);
}

/** Run `urd hook` with this call on stdin, from a parent process with these arguments. */
function hookFrom(parentScript: string | null, body: unknown): Promise<{ hookPid: number; out: string }> {
  return new Promise((resolve, reject) => {
    const hookArgs = ["--no-warnings", CLI, "hook", "--socket", sock];
    if (!parentScript) {
      const c = spawn(process.execPath, hookArgs, { stdio: ["pipe", "pipe", "inherit"] });
      let out = "";
      c.stdout.on("data", (x) => (out += x));
      c.on("exit", () => resolve({ hookPid: c.pid!, out }));
      c.on("error", reject);
      c.stdin.end(JSON.stringify(body));
      return;
    }
    // A parent that starts the hook the way an agent does, and reports its pid.
    fs.mkdirSync(path.dirname(parentScript), { recursive: true });
    fs.writeFileSync(
      parentScript,
      `const { spawn } = require("node:child_process");
       const c = spawn(process.execPath, ${JSON.stringify(hookArgs)}, { stdio: ["pipe", "pipe", "inherit"] });
       let out = ""; c.stdout.on("data", (x) => (out += x));
       c.on("exit", () => { process.stdout.write(JSON.stringify({ pid: c.pid, out })); });
       c.stdin.end(${JSON.stringify(JSON.stringify(body))});`,
    );
    const p = spawn(process.execPath, [parentScript], { stdio: ["ignore", "pipe", "inherit"] });
    let t = "";
    p.stdout.on("data", (x) => (t += x));
    p.on("exit", () => {
      const r = JSON.parse(t) as { pid: number; out: string };
      resolve({ hookPid: r.pid, out: r.out });
    });
    p.on("error", reject);
  });
}

test("a call from Urd's hook started by Claude Code is recorded as verified", async () => {
  // A stand-in for Claude Code: what matters is the process's command line.
  const fakeClaude = path.join(tmp, "node_modules", "@anthropic-ai", "claude-code", "cli.cjs");
  const r = await hookFrom(fakeClaude, call("ls"));
  assert.ok(r.out.length >= 0);
  const input = await lastEntryInput();
  assert.equal(input._caller?.check, "verified", JSON.stringify(input._caller));
  assert.equal(input._caller.agent, "claude-code");
  assert.equal(input._caller.pid, r.hookPid);
});

test("a call from Urd's hook with no agent above it is recorded as such", async () => {
  const r = await hookFrom(null, call("pwd"));
  const input = await lastEntryInput();
  // When these tests themselves run under an agent (say, Claude Code), that agent really is above the hook.
  const { listProcesses, anyAgentOf } = await import("../src/agents.js");
  const procs = new Map(listProcesses().map((p) => [p.pid, p]));
  let underAgent = false;
  for (let p = procs.get(process.pid); p && p.ppid > 1; p = procs.get(p.ppid)) if (anyAgentOf(p.args)) underAgent = true;
  assert.equal(input._caller?.check, underAgent ? "verified" : "urd-client");
  assert.equal(input._caller.pid, r.hookPid);
});

test("a program writing to the socket directly is recorded as not a hook, and can't claim otherwise", async () => {
  await overSocket("POST", "/hook/claude-code", call("whoami", {
    urd_caller: { check: "verified", pid: 1, agent: "claude-code" },
    tool_input: { command: "whoami", _caller: { check: "verified", pid: 1 } },
  }));
  const input = await lastEntryInput();
  assert.equal(input._caller?.check, "other");
  assert.equal(input._caller.pid, process.pid);
  assert.match(input._caller.program, /node/);
});

test("a program that isn't a hook can't say you're at your desk", async () => {
  const before = (await overSocket("GET", "/status")).lastPresence;
  await overSocket("POST", "/hook/claude-code", { hook_event_name: "UserPromptSubmit", session_id: "s", cwd: tmp, prompt: "hi" });
  assert.equal((await overSocket("GET", "/status")).lastPresence, before);
});

test("an agent running urd hook by hand is stopped", () => {
  const v = evaluate({ tool_name: "Bash", tool_input: { command: `echo '{"tool_name":"Bash"}' | urd hook --socket /x` }, cwd: tmp }, defaultPolicy());
  assert.equal(v.decision, "deny");
  assert.ok(v.matches.some((m) => m.ruleId === "tamper-urd"));
});

test("each way of asking who's calling gives the same answer", async () => {
  const { METHODS, askWith } = await import("../src/daemon/caller.js");
  const net = await import("node:net");
  const file = path.join(tmp, "who.sock");
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(file, r));
  try {
    for (const m of METHODS) {
      const accepted = new Promise<import("node:net").Socket>((r) => server.once("connection", r));
      const client = net.connect(file);
      const socket = await accepted;
      const peer = await askWith(m, socket, 20_000);
      client.destroy();
      socket.destroy();
      if (peer === "missing") continue; // not on this computer
      assert.deepEqual(peer, { pid: process.pid, uid: process.getuid!() }, m.name);
    }
    const client = net.connect(file);
    assert.equal(await askWith({ cmd: "urd-no-such-program", args: [] }, client), "missing");
    client.destroy();
  } finally {
    server.close();
  }
});

test("without Perl, Urd still knows who's calling, another way", async () => {
  // A PATH with everything but Perl, for a daemon of its own.
  const { METHODS } = await import("../src/daemon/caller.js");
  const s2 = path.join(tmp, "noperl.sock");
  const script = path.join(tmp, "noperl.mjs");
  const at = (f: string) => JSON.stringify(new URL(f, import.meta.url).href);
  fs.writeFileSync(
    script,
    `import http from "node:http";
     const { METHODS, callerMethod } = await import(${at("../src/daemon/caller.js")});
     METHODS[0].cmd = "urd-no-such-perl";
     const { startDaemon } = await import(${at("../src/server.js")});
     const d = await startDaemon({ host: "127.0.0.1", port: 0, socket: ${JSON.stringify(s2)}, allowUids: [process.getuid()], ledgerFile: ${JSON.stringify(path.join(tmp, "np.db"))}, policyFile: ${JSON.stringify(path.join(tmp, "none.yaml"))}, log: () => {}, agentScan: false });
     const status = await new Promise((r) => http.get({ socketPath: ${JSON.stringify(s2)}, path: "/log?n=1", headers: { host: "localhost" } }, (res) => { res.resume(); r(res.statusCode); }));
     await d.close();
     process.stdout.write(JSON.stringify({ status, method: callerMethod() }));`,
  );
  const out = await new Promise<string>((resolve) => {
    const c = spawn(process.execPath, ["--no-warnings", script], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, URD_HOME: path.join(tmp, "urd-np") } });
    let t = "";
    c.stdout.on("data", (x) => (t += x));
    c.on("exit", () => resolve(t));
  });
  assert.deepEqual(JSON.parse(out), { status: 200, method: METHODS[1]!.name });
});
