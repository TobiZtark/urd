import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-s2-"));
const home = path.join(tmp, "home");
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(home, { recursive: true });

const { startDaemon } = await import("../src/server.js");
const { Ledger } = await import("../src/ledger.js");
const { defaultPolicy, evaluate } = await import("../src/policy.js");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

function cli(args: string[], input = "") {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, ["--no-warnings", CLI, ...args], { env: process.env }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr });
    });
    child.stdin!.end(input);
  });
}

function makeProject(name: string): string {
  const p = path.join(home, "code", name);
  fs.mkdirSync(path.join(p, "src"), { recursive: true });
  fs.mkdirSync(path.join(p, "build"), { recursive: true });
  fs.mkdirSync(path.join(p, ".git"), { recursive: true });
  fs.mkdirSync(path.join(p, "node_modules", "big"), { recursive: true });
  fs.writeFileSync(path.join(p, ".git", "HEAD"), "ref: refs/heads/feature\n");
  fs.writeFileSync(path.join(p, "src", "app.ts"), "export const answer = 42;\n");
  fs.writeFileSync(path.join(p, "src", "util.ts"), "export const pi = 3.14;\n");
  fs.writeFileSync(path.join(p, "build", "out.js"), "compiled();\n");
  fs.writeFileSync(path.join(p, "node_modules", "big", "index.js"), "huge();\n");
  fs.writeFileSync(path.join(p, ".env.local"), "TOKEN=abc\n");
  return p;
}

async function hook(port: number, body: object) {
  const r = await fetch(`http://127.0.0.1:${port}/hook/claude-code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", ...body }),
  });
  return (await r.json()) as any;
}

async function lastEntries(port: number, n = 50) {
  const r = await fetch(`http://127.0.0.1:${port}/log?n=${n}`);
  return ((await r.json()) as any).entries as any[];
}

test("edit undo: a file an agent changed goes back, and the undo can be undone", async () => {
  const project = makeProject("edit");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "edit.db"), log: () => {} });
  try {
    const file = path.join(project, "src", "app.ts");
    await hook(d.port, { cwd: project, tool_name: "Edit", tool_input: { file_path: "src/app.ts", old_string: "42", new_string: "0" } });
    fs.writeFileSync(file, "export const answer = 0; // broken by agent\n");

    const pre = (await lastEntries(d.port)).find((e) => e.tool === "Edit");
    const snap = (await lastEntries(d.port)).find((e) => e.tool === "Snapshot");
    assert.equal(JSON.parse(snap.input).for, pre.seq);

    const dry = await cli(["undo", String(pre.seq), "--dry-run", "--port", String(d.port)]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /Changed since, will be restored \(1\)/);
    assert.match(fs.readFileSync(file, "utf8"), /broken/, "dry run changes nothing");

    const r = await cli(["undo", String(pre.seq), "--yes", "--port", String(d.port)]);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(fs.readFileSync(file, "utf8"), "export const answer = 42;\n");
    const redo = Number(/urd undo (\d+)/.exec(r.stdout)![1]);

    const r2 = await cli(["undo", String(redo), "--yes", "--port", String(d.port)]);
    assert.equal(r2.code, 0, r2.stderr + r2.stdout);
    assert.match(fs.readFileSync(file, "utf8"), /broken by agent/, "undoing the undo brings the agent's version back");
  } finally {
    await d.close();
  }
});

test("a new file written by an agent is removed on undo", async () => {
  const project = makeProject("newfile");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "new.db"), log: () => {} });
  try {
    await hook(d.port, { cwd: project, tool_name: "Write", tool_input: { file_path: "src/extra.ts", content: "x" } });
    fs.writeFileSync(path.join(project, "src", "extra.ts"), "x");
    const pre = (await lastEntries(d.port)).find((e) => e.tool === "Write");
    const r = await cli(["undo", String(pre.seq), "--yes", "--port", String(d.port)]);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(fs.existsSync(path.join(project, "src", "extra.ts")), false);
  } finally {
    await d.close();
  }
});

test("folder undo after rm -rf: deleted and changed files return, newer files stay unless --exact", async () => {
  const project = makeProject("folder");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "folder.db"), log: () => {} });
  try {
    const res = await hook(d.port, { cwd: path.join(project, "src"), tool_name: "Bash", tool_input: { command: "rm -rf ../build" } });
    assert.equal(res.hookSpecificOutput.permissionDecision, "ask");
    const entries = await lastEntries(d.port);
    const pre = entries.find((e) => e.tool === "Bash");
    const snap = JSON.parse(entries.find((e) => e.tool === "Snapshot").input);
    assert.equal(snap.root, project, "snapshots the whole git project, not just the current folder");
    assert.ok(snap.files >= 4);
    assert.equal(snap.leftOut, 1, "the secrets file isn't copied");

    // The agent runs it, and does some more damage.
    fs.rmSync(path.join(project, "build"), { recursive: true });
    fs.writeFileSync(path.join(project, "src", "util.ts"), "oops\n");
    fs.writeFileSync(path.join(project, "src", "later.ts"), "written later\n");
    fs.writeFileSync(path.join(project, "node_modules", "big", "index.js"), "changed dependency\n");

    const r = await cli(["undo", String(pre.seq), "--yes", "--port", String(d.port)]);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(fs.readFileSync(path.join(project, "build", "out.js"), "utf8"), "compiled();\n");
    assert.equal(fs.readFileSync(path.join(project, "src", "util.ts"), "utf8"), "export const pi = 3.14;\n");
    assert.equal(fs.readFileSync(path.join(project, ".env.local"), "utf8"), "TOKEN=abc\n");
    assert.ok(fs.existsSync(path.join(project, "src", "later.ts")), "newer files stay by default");
    assert.equal(fs.readFileSync(path.join(project, "node_modules", "big", "index.js"), "utf8"), "changed dependency\n", "excluded folders are left alone");

    const exact = await cli(["undo", String(pre.seq), "--yes", "--exact", "--port", String(d.port)]);
    assert.equal(exact.code, 0, exact.stderr + exact.stdout);
    assert.equal(fs.existsSync(path.join(project, "src", "later.ts")), false);
  } finally {
    await d.close();
  }
});

test("altered snapshots are refused", async () => {
  const project = makeProject("tamper");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "tamper.db"), log: () => {} });
  try {
    await hook(d.port, { cwd: project, tool_name: "Edit", tool_input: { file_path: "src/app.ts" } });
    await hook(d.port, { cwd: project, tool_name: "Edit", tool_input: { file_path: "src/util.ts" } });
    const entries = await lastEntries(d.port);
    const [s1, s2] = entries.filter((e) => e.tool === "Snapshot").map((e) => JSON.parse(e.input));
    const [e1, e2] = entries.filter((e) => e.tool === "Edit");
    const dir = path.join(home, ".urd", "snapshots");
    fs.writeFileSync(path.join(project, "src", "app.ts"), "changed\n");
    fs.writeFileSync(path.join(project, "src", "util.ts"), "changed\n");

    // Someone swaps the saved copy for malicious content of the same size.
    fs.writeFileSync(path.join(dir, s1.id, "data", "app.ts"), "export const answer = 66;\n"); // same size as the real one
    const r1 = await cli(["undo", String(e1.seq), "--yes", "--port", String(d.port)]);
    assert.notEqual(r1.code, 0);
    assert.match(r1.stdout + r1.stderr, /don't match/);
    assert.equal(fs.readFileSync(path.join(project, "src", "app.ts"), "utf8"), "changed\n");

    // Someone edits the manifest itself.
    const mf = path.join(dir, s2.id, "manifest.json");
    fs.writeFileSync(mf, fs.readFileSync(mf, "utf8").replace('"version":1', '"version":1 '));
    const r2 = await cli(["undo", String(e2.seq), "--yes", "--port", String(d.port)]);
    assert.notEqual(r2.code, 0);
    assert.match(r2.stderr, /changed after it was taken/);
  } finally {
    await d.close();
  }
});

test("production mode: urd hook takes the snapshot, and forged records are refused", async () => {
  const project = makeProject("socket");
  const sock = path.join(tmp, "s2.sock");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, socket: sock, ledgerFile: path.join(tmp, "sock.db"), log: () => {} });
  try {
    const call = { hook_event_name: "PreToolUse", session_id: "s", cwd: project, tool_name: "Edit", tool_use_id: "toolu_1", tool_input: { file_path: "src/app.ts" } };
    const r = await cli(["hook", "--socket", sock], JSON.stringify(call));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "", "Urd's own fields never reach Claude Code");

    const { request } = await import("../src/client.js");
    const log = ((await request({ socket: sock, port: 0 }, "GET", "/log?n=10")).json as any).entries as any[];
    const snap = log.find((e) => e.tool === "Snapshot");
    assert.ok(snap, "the hook recorded its snapshot");
    assert.match(snap.summary, /Saved .*app\.ts/);

    const forged = await request({ socket: sock, port: 0 }, "POST", "/snapshot",
      JSON.stringify({ token: "0".repeat(48), record: { ...JSON.parse(snap.input) } }));
    assert.equal(forged.status, 403);

    // PostToolUse is recorded and shown as "(ran)" on the call.
    await cli(["hook", "--socket", sock], JSON.stringify({ ...call, hook_event_name: "PostToolUse", tool_response: { success: true } }));
    const out = await cli(["log", "--socket", sock]);
    assert.match(out.stdout, /Edit .*app\.ts \(ran\)/);
  } finally {
    await d.close();
  }
  // With the daemon down, a session start warns the user instead of failing silently.
  const down = await cli(["hook", "--socket", sock], JSON.stringify({ hook_event_name: "SessionStart", cwd: project }));
  assert.equal(down.code, 0);
  assert.match(JSON.parse(down.stdout).systemMessage, /not answering/);
});

test("session start: warns when hooks or permissions change, or hooks are switched off", async () => {
  const project = makeProject("session");
  const settings = path.join(home, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ theme: "dark", permissions: { allow: ["Bash(npm test)"] } }));
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "session.db"), log: () => {} });
  const start = () => hook(d.port, { hook_event_name: "SessionStart", cwd: project, source: "startup" });
  try {
    assert.deepEqual(await start(), {});
    fs.writeFileSync(settings, JSON.stringify({ theme: "light", permissions: { allow: ["Bash(npm test)"] } }));
    assert.deepEqual(await start(), {}, "a theme change is not a safety change");
    fs.writeFileSync(settings, JSON.stringify({ theme: "light", permissions: { allow: ["Bash(*)"] } }));
    assert.match((await start()).systemMessage, /hooks or permissions in .*settings\.json changed/);
    fs.writeFileSync(settings, JSON.stringify({ disableAllHooks: true }));
    const r = await start();
    assert.match(r.systemMessage, /Hooks are switched off/);
    const last = (await lastEntries(d.port)).at(-1);
    assert.equal(last.tool, "SessionStart");
    assert.equal(last.tier, "high");
  } finally {
    await d.close();
  }
});

test("entries are signed, and a forged signature is caught", async () => {
  const file = path.join(tmp, "signed.db");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: file, log: () => {} });
  await hook(d.port, { cwd: home, tool_name: "Bash", tool_input: { command: "ls" } });
  await hook(d.port, { cwd: home, tool_name: "Bash", tool_input: { command: "pwd" } });
  const v = (await (await fetch(`http://127.0.0.1:${d.port}/verify`)).json()) as any;
  assert.equal(v.ok, true);
  assert.equal(v.signed, 2);
  assert.match(v.keyId, /^[0-9a-f]{16}$/);
  await d.close();

  const raw = new DatabaseSync(file);
  raw.exec("DROP TRIGGER signatures_no_update; UPDATE signatures SET sig = (SELECT sig FROM signatures WHERE seq = 2) WHERE seq = 1;");
  raw.close();
  const l = new Ledger(file, { keyDir: process.env.URD_HOME });
  const v2 = l.verify();
  l.close();
  assert.equal(v2.ok, false);
  assert.match(v2.problems.join(";"), /Entry 1 has a signature that doesn't match/);
  assert.ok(fs.existsSync(path.join(process.env.URD_HOME!, "signing-key.pem")));
  assert.equal(fs.statSync(path.join(process.env.URD_HOME!, "signing-key.pem")).mode & 0o777, 0o600);
});

test("agents running urd itself are caught", () => {
  const p = defaultPolicy();
  const bash = (command: string) => evaluate({ tool_name: "Bash", tool_input: { command }, cwd: home }, p).decision;
  assert.equal(bash("urd undo 12 --yes"), "ask");
  assert.equal(bash("urd uninstall-hook"), "deny");
  assert.equal(bash("/usr/local/lib/urd/bin/urd install-hook --port 1"), "deny");
  assert.equal(bash("urd log"), "pass");
  assert.equal(bash("rm -rf ~/.urd/snapshots"), "deny");
  assert.equal(evaluate({ tool_name: "Write", tool_input: { file_path: "~/.urd/snapshots/x/manifest.json" }, cwd: home }, p).decision, "deny");
});
