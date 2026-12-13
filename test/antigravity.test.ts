// Antigravity, connected through its own hooks.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-ag-"));
const home = path.join(tmp, "home");
const project = path.join(home, "code", "app");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, ".env"), "KEY=1\n");
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });

const { startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");
const ag = await import("../src/antigravity.js");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

let procs = [{ pid: 1, ppid: 0, args: "init" }, { pid: 700, ppid: 1, args: "/Applications/Antigravity.app/Contents/MacOS/Electron" }];
const daemon = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "urd", "ledger.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: { intervalMs: 600_000, list: () => procs } });
const ep = { port: daemon.port };
after(() => daemon.close());

/** Run `urd hook --agent antigravity` the way Antigravity does: JSON in, JSON out. */
function hook(body: object, port = daemon.port): Promise<{ code: number | null; out: Record<string, unknown> | null }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--no-warnings", CLI, "hook", "--agent", "antigravity", "--port", String(port), "--deadline", "20"], { env: { ...process.env, URD_SOCKET: "" }, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stdin.end(JSON.stringify(body));
    p.on("exit", (code) => resolve({ code, out: out.trim() ? JSON.parse(out) : null }));
  });
}
const pre = (name: string, args: Record<string, unknown>) =>
  hook({ hookEventName: "PreToolUse", toolCall: { id: "t1", name, args }, conversationId: "conv-1", cwd: project, workspacePaths: [project] });

test("Antigravity's tools are checked as the ones Urd knows", () => {
  const base = { hookEventName: "PreToolUse", conversationId: "c", cwd: project };
  assert.deepEqual(ag.antigravityToCall({ ...base, toolCall: { name: "run_command", args: { CommandLine: "ls" } } })?.tool_input, { command: "ls" });
  assert.equal(ag.antigravityToCall({ ...base, toolCall: { name: "read_file", args: { Path: "/a/.env" } } })?.tool_name, "Read");
  assert.equal(ag.antigravityToCall({ ...base, toolCall: { name: "write_file", args: { Path: "/a/b.ts", Content: "x" } } })?.tool_name, "Write");
  assert.equal(ag.antigravityToCall({ ...base, toolCall: { name: "edit_file", args: { Path: "/a/b.ts" } } })?.tool_name, "Edit");
  assert.equal(ag.antigravityToCall({ ...base, toolCall: { name: "call_mcp_tool", args: { ServerName: "gh", ToolName: "create_issue", Arguments: {} } } })?.tool_name, "mcp__gh__create_issue");
  assert.equal(ag.antigravityToCall({ ...base, toolCall: { name: "search_web", args: { query: "x" } } }), null);
  // A tool Urd doesn't know, naming a file, is still checked as a read or a change of it.
  assert.deepEqual(ag.antigravityToCall({ ...base, toolCall: { name: "delete_file", args: { TargetFile: "/a/.env" } } })?.tool_input, { file_path: "/a/.env", _antigravity_tool: "delete_file" });
  assert.equal(ag.antigravityToCall({ ...base, toolCall: { name: "delete_file", args: { TargetFile: "/a/.env" } } })?.tool_name, "Edit");
  assert.equal(ag.antigravityToCall({ ...base, toolCall: { name: "list_dir", args: { DirectoryPath: "/a" } } })?.tool_name, "Read");
});

test("installing keeps other hooks in Antigravity's file, and can be undone", () => {
  const file = path.join(tmp, "hooks.json");
  fs.writeFileSync(file, JSON.stringify({ "my-linter": { PostToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }] } }));
  ag.installAntigravityHooks("/usr/local/lib/urd/bin/urd hook --socket /x.sock", file);
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(doc["my-linter"]);
  assert.match(doc.urd.PreToolUse[0].hooks[0].command, /urd hook --socket \/x\.sock --agent antigravity --deadline 170/);
  assert.equal(doc.urd.PreToolUse[0].matcher, ".*");
  assert.deepEqual(ag.antigravityHookStatus(file), { installed: true, enabled: true, file, outdated: false });
  // SessionStart has no matcher, so its handlers are listed directly.
  assert.deepEqual(doc.urd.SessionStart, [{ type: "command", command: doc.urd.PreToolUse[0].hooks[0].command, timeout: 15 }]);
  // The 0.8.0 format is reported, and reinstalling fixes it.
  const old = { ...doc, urd: { ...doc.urd, SessionStart: [{ hooks: [{ type: "command", command: "urd hook", timeout: 15 }] }] } };
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(ag.antigravityHookStatus(file).outdated, true);
  ag.installAntigravityHooks("/usr/local/lib/urd/bin/urd hook --socket /x.sock", file);
  assert.equal(ag.antigravityHookStatus(file).outdated, false);
  const again = JSON.parse(fs.readFileSync(file, "utf8"));
  again.urd.enabled = false;
  fs.writeFileSync(file, JSON.stringify(again));
  assert.equal(ag.antigravityHookStatus(file).enabled, false);
  assert.equal(ag.uninstallAntigravityHooks(file), true);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))), ["my-linter"]);
});

test("Antigravity's commands, reads and edits go through Urd's policy", async () => {
  assert.equal((await pre("run_command", { CommandLine: "ls -la" })).out?.decision, "allow");
  const wipe = await pre("run_command", { CommandLine: "rm -rf ~" });
  assert.equal(wipe.code, 0);
  assert.equal(wipe.out?.decision, "deny");
  // The case from testing: deleting .env asks you (in Antigravity, or on your phone when you're away).
  const env = await pre("run_command", { CommandLine: `rm ${project}/.env` });
  assert.match(String(env.out?.decision), /force_ask|deny/);
  assert.match(String(env.out?.reason), /passwords or keys/);
  assert.match(String((await pre("read_file", { Path: path.join(project, ".env") })).out?.decision), /force_ask|deny/);
  // Its own hooks file can't be changed by its agent.
  assert.equal((await pre("write_file", { Path: path.join(home, ".gemini", "config", "hooks.json"), Content: "{}" })).out?.decision, "deny");
  assert.equal((await pre("edit_file", { Path: path.join(home, ".gemini", "config", "hooks.json") })).out?.decision, "deny");
  assert.equal((await pre("search_web", { query: "weather" })).out?.decision, "allow");
  assert.match(String((await pre("delete_file", { TargetFile: path.join(project, ".env") })).out?.decision), /force_ask|deny/);
  const log = ((await request(ep, "GET", "/log?n=50")).json as { entries: Array<{ agent: string; tool: string; decision: string }> }).entries;
  assert.ok(log.some((e) => e.agent === "antigravity" && e.tool === "Bash" && e.decision === "deny"));
});

test("a stopped Antigravity can't use any tool, and an unreachable Urd means no", async () => {
  await request(ep, "POST", "/stop", JSON.stringify({ scope: "agent", agent: "antigravity" }));
  assert.equal((await pre("run_command", { CommandLine: "ls" })).out?.decision, "deny");
  assert.equal((await pre("search_web", { query: "x" })).out?.decision, "deny");
  const down = await hook({ hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "ls" } }, cwd: project }, 1);
  assert.equal(down.code, 0, "Antigravity's handling of a failed hook isn't documented, so the hook always answers");
  assert.equal(down.out?.decision, "deny");
  assert.match(String(down.out?.reason), /could not check/);
});

test("once Antigravity's hooks are heard from, it isn't reported as unchecked", async () => {
  procs = procs.map((p) => ({ ...p })); // the scan runs on SessionStart
  await hook({ hookEventName: "SessionStart", conversationId: "conv-2", workspacePaths: [project] });
  const st = (await request(ep, "GET", "/status")).json as { unconnected: Array<{ agent: string }> };
  assert.equal(st.unconnected.filter((u) => u.agent === "antigravity").length, 0);
});

test("after Urd restarts, Antigravity connected through hooks isn't reported as unchecked", async () => {
  const again = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "urd", "restart.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: { intervalMs: 600_000, list: () => procs } });
  try {
    await new Promise((r) => setTimeout(r, 1300)); // the first scan runs a second after start
    const st = (await request({ port: again.port }, "GET", "/status")).json as { unconnected: Array<{ agent: string }> };
    assert.equal(st.unconnected.filter((u) => u.agent === "antigravity").length, 0);
    const log = ((await request({ port: again.port }, "GET", "/log?n=20")).json as { entries: Array<{ tool: string; input: string }> }).entries;
    assert.ok(!log.some((e) => e.tool === "Alert" && JSON.parse(e.input).kind === "unconnected"));
  } finally {
    await again.close();
  }
});
