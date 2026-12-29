// Sprint 4: Cursor shares Urd's policy, record and stop button.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-cursor-"));
const home = path.join(tmp, "home");
const project = path.join(home, "code", "app");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, "a.txt"), "hello\n");
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
process.env.URD_CURSOR_MANAGED = path.join(tmp, "cursor-managed", "hooks.json");
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });

const { startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");
const { installCursorHooks, uninstallCursorHooks, cursorHookStatus, cursorManagedPath } = await import("../src/cursor.js");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

const daemon = await startDaemon({
  host: "127.0.0.1",
  port: 0,
  ledgerFile: path.join(tmp, "urd", "ledger.db"),
  policyFile: path.join(tmp, "none.yaml"),
  log: () => {},
});
const ep = { port: daemon.port };
after(() => daemon.close());

const base = { conversation_id: "conv-1", generation_id: "gen-1", cursor_version: "2.6.0", workspace_roots: [project] };
const cursor = async (body: Record<string, unknown>) =>
  (await request(ep, "POST", "/hook/cursor", JSON.stringify({ ...base, ...body }), 10_000)).json as Record<string, any>;

function cli(args: string[], input: string) {
  return new Promise<{ code: number; stdout: string }>((resolve) => {
    const child = execFile(process.execPath, ["--no-warnings", CLI, ...args], { env: process.env }, (err, stdout) => {
      resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout });
    });
    child.stdin!.end(input);
  });
}

test("installing Cursor hooks keeps other hooks, fails closed, and can be undone", () => {
  const file = cursorManagedPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: "./format.sh" }], beforeShellExecution: [{ command: "./audit.sh" }] } }));
  installCursorHooks("/usr/local/bin/urd hook --socket /x.sock", file, true);
  installCursorHooks("/usr/local/bin/urd hook --socket /x.sock", file, true); // twice: no duplicates
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(doc.hooks.beforeShellExecution.length, 2);
  assert.equal(doc.hooks.beforeShellExecution[0].command, "/usr/local/bin/urd hook --socket /x.sock --agent cursor --deadline 170");
  assert.equal(doc.hooks.beforeShellExecution[0].failClosed, true);
  assert.equal(doc.hooks.beforeReadFile[0].failClosed, true);
  assert.equal(doc.hooks.afterFileEdit[0].command, "./format.sh");
  assert.deepEqual(cursorHookStatus(), { installed: true, managed: true, file, failsClosed: true });
  assert.equal(uninstallCursorHooks(file), true);
  const left = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(left.hooks, { afterFileEdit: [{ command: "./format.sh" }], beforeShellExecution: [{ command: "./audit.sh" }] });
});

test("shell commands from Cursor get the same verdicts as from Claude Code", async () => {
  assert.deepEqual(await cursor({ hook_event_name: "beforeShellExecution", command: "ls -la", cwd: project }), {});
  const ask = await cursor({ hook_event_name: "beforeShellExecution", command: "git push --force origin x", cwd: project });
  assert.equal(ask.permission, "ask");
  assert.match(ask.user_message, /Replace the shared copy of (a branch|the branch \S+)/);
  const deny = await cursor({ hook_event_name: "beforeShellExecution", command: "rm -rf ~", cwd: project });
  assert.equal(deny.permission, "deny");
  // Indirect reads are caught for Cursor too.
  assert.equal((await cursor({ hook_event_name: "beforeShellExecution", command: "f=.env; cat $f", cwd: project })).permission, "ask");
});

test("reads and edits Cursor can't ask about are denied with a reason, not waved through", async () => {
  assert.deepEqual(await cursor({ hook_event_name: "beforeReadFile", file_path: path.join(project, "a.txt") }), {});
  const env = await cursor({ hook_event_name: "beforeReadFile", file_path: path.join(project, ".env") });
  assert.equal(env.permission, "deny");
  assert.match(env.user_message, /Cursor can't ask the user about this on their computer.*saved for them to decide/);
  const rc = await cursor({ hook_event_name: "preToolUse", tool_name: "Write", tool_input: { file_path: path.join(home, ".zshrc") }, cwd: project });
  assert.equal(rc.permission, "deny");
  const settings = await cursor({ hook_event_name: "preToolUse", tool_name: "Delete", tool_input: { file_path: path.join(home, ".claude", "settings.json") }, cwd: project });
  assert.equal(settings.permission, "deny");
  assert.match(settings.user_message, /protected/);
  const hooks = await cursor({ hook_event_name: "preToolUse", tool_name: "Write", tool_input: { file_path: path.join(home, ".cursor", "hooks.json") }, cwd: project });
  assert.equal(hooks.permission, "deny");
  // An ordinary edit inside the project is fine and is snapshotted first (dev mode: the daemon takes it).
  assert.deepEqual(await cursor({ hook_event_name: "preToolUse", tool_name: "Write", tool_input: { file_path: path.join(project, "a.txt") }, cwd: project }), {});
  const snaps = (await request(ep, "GET", "/snapshots?n=5")).json as { entries: Array<{ agent: string; summary: string }> };
  assert.ok(snaps.entries.some((e) => /a\.txt/.test(e.summary)));
});

test("MCP calls, notes, and the record", async () => {
  // The first look-up on a server nobody has used asks; once it has run, the server's look-ups don't.
  const list = { hook_event_name: "beforeMCPExecution", mcp_server_name: "github", tool_name: "list_issues", tool_input: {} };
  assert.equal((await cursor(list)).permission, "ask");
  assert.equal((await cursor(list)).permission, "ask");
  await cursor({ hook_event_name: "postToolUse", tool_name: "MCP:list_issues", tool_input: {} });
  assert.deepEqual(await cursor(list), {});
  assert.deepEqual(await cursor({ ...list, tool_name: "get_issue" }), {});
  assert.deepEqual(await cursor({ hook_event_name: "postToolUse", tool_name: "Shell", tool_input: {}, tool_use_id: "t1" }), {});
  assert.deepEqual(await cursor({ hook_event_name: "sessionStart", session_id: "s" }), {});
  const log = (await request(ep, "GET", "/log?n=50")).json as { entries: Array<{ agent: string; tool: string }> };
  const mine = log.entries.filter((e) => e.agent === "cursor");
  assert.ok(mine.some((e) => e.tool === "Bash"));
  assert.ok(mine.some((e) => e.tool === "mcp__github__list_issues"));
  assert.ok(mine.some((e) => e.tool === "SessionStart"));
  // Cursor can also run Claude Code-style hooks; those calls aren't counted twice.
  const before = log.entries.length;
  const dup = await request(ep, "POST", "/hook/claude-code", JSON.stringify({ ...base, hook_event_name: "PreToolUse", tool_name: "Shell", tool_input: { command: "ls" } }));
  assert.deepEqual(dup.json, {});
  assert.equal(((await request(ep, "GET", "/log?n=50")).json as any).entries.length, before);
});

test("the stop button stops Cursor too", async () => {
  await request(ep, "POST", "/freeze", "{}");
  assert.equal((await cursor({ hook_event_name: "beforeShellExecution", command: "ls", cwd: project })).permission, "deny");
  assert.equal((await cursor({ hook_event_name: "beforeReadFile", file_path: path.join(project, "a.txt") })).permission, "deny");
  assert.equal((await cursor({ hook_event_name: "beforeSubmitPrompt", prompt: "hi" })).continue, false);
  const token = fs.readFileSync(path.join(tmp, "urd", "control-token"), "utf8").trim();
  await request(ep, "POST", "/resume", JSON.stringify({ token }));
  assert.equal((await cursor({ hook_event_name: "beforeSubmitPrompt", prompt: "hi" })).continue, true);
});

test("urd hook --agent cursor answers Cursor, and fails closed when Urd is down", async () => {
  const ok = await cli(["hook", "--agent", "cursor", "--port", String(daemon.port)], JSON.stringify({ ...base, hook_event_name: "beforeShellExecution", command: "rm -rf ~", cwd: project }));
  assert.equal(ok.code, 0);
  assert.equal(JSON.parse(ok.stdout).permission, "deny");
  const fine = await cli(["hook", "--agent", "cursor", "--port", String(daemon.port)], JSON.stringify({ ...base, hook_event_name: "beforeShellExecution", command: "ls", cwd: project }));
  assert.equal(fine.stdout, "{}"); // never empty: Cursor treats empty output from a fail-closed hook as a failure
  const down = await cli(["hook", "--agent", "cursor", "--port", "1"], JSON.stringify({ ...base, hook_event_name: "beforeReadFile", file_path: "/x" }));
  assert.equal(down.code, 2);
  assert.equal(JSON.parse(down.stdout).permission, "deny");
  const note = await cli(["hook", "--agent", "cursor", "--port", "1"], JSON.stringify({ ...base, hook_event_name: "postToolUse" }));
  assert.equal(note.code, 0); // notes never get in the way
});
