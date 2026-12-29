import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-ls-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });

const { Ledger, redactInput } = await import("../src/ledger.js");
const { startDaemon } = await import("../src/server.js");
const { installHook, uninstallHook, hookStatus, httpHandler, commandHandler } = await import("../src/hookConfig.js");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

const verdict = { tier: "low" as const, decision: "pass" as const, matches: [], summary: "No risk found" };

test("ledger chains entries and verifies", () => {
  const file = path.join(tmp, "a.db");
  const l = new Ledger(file);
  for (let i = 0; i < 5; i++) l.append("test", { tool_name: "Bash", tool_input: { command: `echo ${i}` } }, verdict);
  const v = l.verify();
  assert.equal(v.ok, true);
  assert.equal(v.count, 5);
  assert.throws(() => (l as any).db.exec("UPDATE entries SET summary = 'x'"), /append-only/);
  assert.throws(() => (l as any).db.exec("DELETE FROM entries"), /append-only/);
  l.close();
});

test("tampering is detected even if the triggers are removed", () => {
  const file = path.join(tmp, "b.db");
  const l = new Ledger(file);
  for (let i = 0; i < 4; i++) l.append("test", { tool_name: "Bash", tool_input: { command: `step ${i}` } }, verdict);
  l.close();

  const raw = new DatabaseSync(file);
  raw.exec("DROP TRIGGER entries_no_update; DROP TRIGGER entries_no_delete;");
  raw.exec("UPDATE entries SET input = '{\"command\":\"ls\"}' WHERE seq = 2");
  raw.exec("DELETE FROM entries WHERE seq = 3");
  raw.close();

  const l2 = new Ledger(file);
  const v = l2.verify();
  l2.close();
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /Entry 2 was changed/.test(p)), v.problems.join("; "));
  assert.ok(v.problems.some((p) => /Entry 3 is missing/.test(p)), v.problems.join("; "));
});

test("file contents are fingerprinted, not stored", () => {
  const r = redactInput({ file_path: "a.txt", content: "SECRET=123", old_string: "a", new_string: "b" });
  assert.equal(r.file_path, "a.txt");
  assert.deepEqual(Object.keys(r.content as object).sort(), ["length", "sha256"]);
  assert.ok(!JSON.stringify(r).includes("SECRET"));
});

async function post(port: number, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/hook/claude-code`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as any };
}

test("daemon answers Claude Code hooks and records each call", async () => {
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "d.db"), log: () => {} });
  try {
    const base = { session_id: "s1", cwd: process.env.URD_USER_HOME, hook_event_name: "PreToolUse" };
    const ok = await post(d.port, { ...base, tool_name: "Bash", tool_input: { command: "npm test" } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, {});

    const ask = await post(d.port, { ...base, tool_name: "Bash", tool_input: { command: "rm -rf build" } });
    assert.equal(ask.json.hookSpecificOutput.permissionDecision, "ask");
    assert.match(ask.json.hookSpecificOutput.permissionDecisionReason, /^Urd asks you: Delete "build" and everything inside/);

    const deny = await post(d.port, { ...base, tool_name: "Bash", tool_input: { command: "rm -rf ~" } });
    assert.equal(deny.json.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(deny.json.hookSpecificOutput.hookEventName, "PreToolUse");

    // Malformed input is not waved through: errors make Claude Code block the call.
    assert.equal((await post(d.port, "{not json")).status, 500);
    assert.equal((await post(d.port, { tool_name: "Bash" })).status, 400);

    // Web pages can't talk to Urd.
    assert.equal((await post(d.port, { ...base, tool_name: "Bash", tool_input: { command: "ls" } }, { origin: "https://evil.example" })).status, 403);

    const health = (await (await fetch(`http://127.0.0.1:${d.port}/health`)).json()) as any;
    assert.equal(health.entries, 4, "three calls plus the (skipped) snapshot before rm -rf");
    const verify = (await (await fetch(`http://127.0.0.1:${d.port}/verify`)).json()) as any;
    assert.equal(verify.ok, true);
  } finally {
    await d.close();
  }
});

function runCli(args: string[], input: string, env: Record<string, string> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr });
    });
    child.stdin!.end(input);
  });
}

test("urd hook gives up and blocks before the agent's time limit, so a slow Urd can't let a call through", async () => {
  const http = await import("node:http");
  const hang = http.createServer(() => {}); // accepts, never answers
  await new Promise<void>((r) => hang.listen(0, "127.0.0.1", () => r()));
  const port = (hang.address() as { port: number }).port;
  const { execFile } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
  const t0 = Date.now();
  const code = await new Promise<number>((resolve) => {
    const c = execFile(process.execPath, ["--no-warnings", cli, "hook", "--port", String(port), "--deadline", "6"], (err) => resolve(err ? ((err as any).code ?? 1) : 0));
    c.stdin!.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: os.tmpdir() }));
  });
  const took = Date.now() - t0;
  hang.closeAllConnections();
  hang.close();
  assert.equal(code, 2, "blocked");
  assert.ok(took < 6000, `answered in ${took} ms, inside the 6 s limit`);
  const { commandHandler, httpHandler } = await import("../src/hookConfig.js");
  assert.match(String(commandHandler("urd hook --socket /s").command), /--deadline 170$/);
  assert.equal(commandHandler("urd hook --socket /s").timeout, 180);
  assert.match(String(httpHandler(7341).url), /\?deadline=170$/);
});

test("urd hook over a Unix socket, and fails closed when the daemon is down", async () => {
  const sock = path.join(tmp, "urd.sock");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, socket: sock, ledgerFile: path.join(tmp, "e.db"), log: () => {} });
  const call = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", cwd: tmp, tool_name: "Bash", tool_input: { command } });
  try {
    const ok = await runCli(["hook", "--socket", sock], call("ls"));
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout, "");
    const deny = await runCli(["hook", "--socket", sock], call("pkill urd"));
    assert.equal(deny.code, 0);
    assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, "deny");
  } finally {
    await d.close();
  }
  const down = await runCli(["hook", "--socket", sock], call("ls"));
  assert.equal(down.code, 2, "exit code 2 makes Claude Code block the call");
  assert.match(down.stderr, /Blocked/);
});

test("installing the hook keeps other settings and is idempotent", () => {
  const file = path.join(tmp, "settings.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      model: "opus",
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-linter" }] }], Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
    }),
  );
  installHook(httpHandler(7341), file);
  installHook(httpHandler(7341), file);
  let s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.model, "opus");
  assert.equal(s.hooks.PreToolUse.length, 2);
  assert.equal(s.hooks.Stop.length, 2, "yours, and the one that passes on what you approved later");
  assert.deepEqual(hookStatus(file), { installed: true, target: "http://127.0.0.1:7341/hook/claude-code?deadline=170", failsClosed: true, current: true, timeout: 180 });

  installHook(commandHandler("/usr/local/lib/urd/bin/urd hook --socket /x.sock"), file);
  s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.hooks.PreToolUse.length, 2, "switching mode replaces the old Urd hook");
  assert.equal(hookStatus(file).failsClosed, true);

  assert.equal(uninstallHook(file).removed, true);
  s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.hooks.PreToolUse.length, 1);
  assert.deepEqual(s.hooks.Stop, [{ hooks: [{ type: "command", command: "say done" }] }]);
  assert.equal(s.hooks.PreToolUse[0].hooks[0].command, "my-linter");
  assert.equal(hookStatus(file).installed, false);

  fs.writeFileSync(file, "{ broken");
  assert.throws(() => installHook(httpHandler(7341), file), /not valid JSON/);
});

test("managed install writes a drop-in file that hookStatus prefers", () => {
  const managed = path.join(tmp, "managed-settings.d", "50-urd.json");
  return import("../src/hookConfig.js").then(({ installManagedHook, hookStatus, commandHandler }) => {
    installManagedHook(commandHandler("/opt/urd/bin/urd hook --socket /run/urd/urd.sock"), managed);
    const doc = JSON.parse(fs.readFileSync(managed, "utf8"));
    assert.equal(doc.hooks.PreToolUse[0].matcher, "*");
    const st = hookStatus(path.join(tmp, "no-such-settings.json"), managed);
    assert.equal(st.installed, true);
    assert.equal(st.managed, true);
    assert.equal(st.failsClosed, true);
  });
});

test("Claude Code doesn't wait for Urd's note after each call; it does wait for the check before", () => {
  const file = path.join(tmp, "async-settings.json");
  installHook(commandHandler("/usr/local/lib/urd/bin/urd hook --deadline 170"), file);
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.hooks.PostToolUse[0].hooks[0].async, true);
  assert.equal(s.hooks.PreToolUse[0].hooks[0].async, undefined);
  assert.equal(s.hooks.UserPromptSubmit[0].hooks[0].async, undefined, "a stopped agent's prompts are still blocked");
});
