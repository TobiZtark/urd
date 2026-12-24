// Sprint 6: agents Urd has no hook for. Noticing them, and checking their commands through
// `urd run` and Urd's shell.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-shell-"));
const home = path.join(tmp, "home");
const project = path.join(home, "code", "app");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(home, "keep.txt"), "this must survive\n");
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });

const { startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");
const { agentOf, programOf, findUnconnected, runHint } = await import("../src/agents.js");
const { parseShellArgs } = await import("../src/urdShell.js");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

// A process list the test controls, for the scan.
let procs = [
  { pid: 1, ppid: 0, args: "/sbin/launchd" },
  { pid: 500, ppid: 1, args: "/bin/zsh -l" },
  { pid: 501, ppid: 500, args: "node /usr/local/lib/node_modules/@openai/codex/bin/codex.js" },
  { pid: 502, ppid: 501, args: "node /usr/local/lib/node_modules/@openai/codex/bin/codex.js --worker" },
];
const daemon = await startDaemon({
  host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "urd", "ledger.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {},
  agentScan: { intervalMs: 60_000, list: () => procs },
});
const ep = { port: daemon.port };
after(() => daemon.close());
const status = async () => (await request(ep, "GET", "/status")).json as { unconnected: Array<{ agent: string; pid: number; hint: string }>; runs: Array<{ pid: number }> };
const log = async () => ((await request(ep, "GET", "/log?n=200")).json as { entries: Array<{ seq: number; agent: string; tool: string; decision: string; input: string; summary: string }> }).entries;

test("shell arguments are read the way bash reads them", () => {
  assert.deepEqual(parseShellArgs(["-c", "ls -la"]), { command: "ls -la", stdin: false });
  assert.deepEqual(parseShellArgs(["-lc", "npm test", "x"]), { command: "npm test", stdin: false });
  assert.deepEqual(parseShellArgs(["--login", "-e", "-o", "pipefail", "-c", "make"]), { command: "make", stdin: false });
  assert.deepEqual(parseShellArgs(["-eo", "pipefail", "-c", "make"]), { command: "make", stdin: false });
  assert.deepEqual(parseShellArgs(["script.sh", "a"]), { script: ["script.sh", "a"], stdin: false });
  assert.deepEqual(parseShellArgs([]), { stdin: true });
  assert.deepEqual(parseShellArgs(["-s", "x"]), { stdin: true });
});

test("Urd knows agents by name, through node, python and app bundles, and not by accident", () => {
  assert.equal(programOf("node --no-warnings /x/bin/codex.js exec"), "codex");
  assert.equal(programOf("/usr/bin/python3 -u -m aider --model x"), "aider");
  assert.equal(agentOf("node /opt/homebrew/lib/node_modules/@google/gemini-cli/dist/index.js")?.id, "gemini");
  assert.equal(agentOf("/Users/me/.local/bin/aider")?.id, "aider");
  assert.equal(agentOf("/Applications/Antigravity.app/Contents/MacOS/Electron")?.id, "antigravity");
  assert.equal(agentOf("/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Renderer).app/Contents/MacOS/Antigravity Helper (Renderer) --type=renderer"), null);
  assert.equal(agentOf("vim codex-notes.md"), null);
  assert.equal(agentOf("grep -r gemini ."), null);
  assert.equal(runHint({ agent: "windsurf", args: "/Applications/Windsurf.app/Contents/MacOS/Electron --inspect" }), 'urd run --name windsurf -- "/Applications/Windsurf.app/Contents/MacOS/Electron"');
  assert.equal(runHint({ agent: "antigravity", args: "/Applications/Antigravity.app/Contents/MacOS/Electron" }), "urd install-hook --antigravity");
  // One warning per agent, not one per helper process.
  assert.deepEqual(findUnconnected(procs, new Set()).map((u) => u.pid), [501]);
  // Started under `urd run`: connected.
  const viaRun = [...procs, { pid: 600, ppid: 500, args: "node /x/cli.js run aider" }, { pid: 601, ppid: 600, args: "python3 -m aider" }];
  assert.deepEqual(findUnconnected(viaRun, new Set([600])).map((u) => u.pid), [501]);
});

test("an agent running without Urd is reported once, with how to connect it", async () => {
  await new Promise((r) => setTimeout(r, 1300)); // the first scan runs a second after start
  const st = await status();
  assert.equal(st.unconnected.length, 1);
  assert.equal(st.unconnected[0]!.agent, "codex");
  assert.equal(st.unconnected[0]!.hint, "sudo urd install-hook --system");
  const alerts = (await log()).filter((e) => e.tool === "Alert");
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.summary, /Codex is running, and Urd isn't checking what it does\. .*urd install-hook --system/);
  assert.equal(JSON.parse(alerts[0]!.input).kind, "unconnected");
});

test("only a real `urd run` process can say an agent is connected", async () => {
  const bad = await request(ep, "POST", "/run/start", JSON.stringify({ pid: 500, agent: "codex" }));
  assert.equal(bad.status, 403);
  const missing = await request(ep, "POST", "/run/start", JSON.stringify({ pid: 99999, agent: "codex" }));
  assert.equal(missing.status, 400);
  procs = [...procs, { pid: 800, ppid: 500, args: "node /x/cli.js run codex" }];
  procs = procs.map((p) => (p.pid === 501 ? { ...p, ppid: 800 } : p));
  const ok = await request(ep, "POST", "/run/start", JSON.stringify({ pid: 800, agent: "codex", session: "run-1", cwd: project }));
  assert.equal(ok.status, 200);
  const st = await status();
  assert.equal(st.unconnected.length, 0, "the scan runs again when a run starts");
  assert.ok(st.runs.some((r) => r.pid === 800));
  const start = (await log()).filter((e) => e.tool === "SessionStart" && e.agent === "codex");
  assert.equal(start.length, 1);
});

// --- The checked shell, end to end, with the real CLI ---------------------------------------

// A real daemon for the CLI to reach, scanning the real process list.
const live = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "urd", "live.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: { intervalMs: 600_000 } });
after(() => live.close());
const liveLog = async () => ((await request({ port: live.port }, "GET", "/log?n=500")).json as { entries: Array<{ agent: string; tool: string; decision: string; input: string; session_id: string | null }> }).entries;

function urdRun(agentArgs: string[], input?: string, name = "fake"): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--no-warnings", CLI, "run", "--port", String(live.port), "--name", name, "--no-sandbox", "--", ...agentArgs], {
      cwd: project,
      env: { ...process.env, HOME: home, URD_PORT: String(live.port), URD_SOCKET: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (err += c));
    p.stdin.end(input ?? "");
    p.on("exit", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

test("commands an agent runs through bash are checked; blocked ones never run", async () => {
  const agent = path.join(tmp, "bash-agent.mjs");
  fs.writeFileSync(agent, `import { spawnSync } from "node:child_process";
for (const c of ["echo one", "rm -rf ~", "echo two"]) spawnSync("bash", ["-c", c], { stdio: "inherit" });
`);
  const r = await urdRun([process.execPath, agent]);
  assert.match(r.out, /one\n/);
  assert.match(r.out, /two\n/);
  assert.match(r.err, /Urd blocked this command: .*/);
  assert.ok(fs.existsSync(path.join(home, "keep.txt")), "the home folder is still there");
  const entries = (await liveLog()).filter((e) => e.agent === "fake");
  const commands = entries.filter((e) => e.tool === "Bash").map((e) => [JSON.parse(e.input).command, e.decision]);
  assert.ok(commands.some(([c, d]) => c === "rm -rf ~" && d === "deny"));
  assert.ok(commands.some(([c, d]) => c === "echo one" && d === "pass"));
  assert.ok(entries.every((e) => e.session_id?.startsWith("run-")), "all under the run's session");
});

test("Node's exec and execSync, which call /bin/sh by its full path, are checked too", async () => {
  const agent = path.join(tmp, "agent.mjs");
  fs.writeFileSync(agent, `import cp from "node:child_process";
const run = (c) => { try { return cp.execSync(c, { encoding: "utf8" }).trim(); } catch (e) { return "refused:" + e.status; } };
console.log("A", run("echo from-node"));
console.log("B", run("rm -rf ~"));
cp.exec("echo from-exec", (e, out) => console.log("C", e ? "refused" : out.trim()));
`);
  const r = await urdRun([process.execPath, agent]);
  assert.match(r.out, /A from-node/);
  assert.match(r.out, /B refused:126/);
  assert.match(r.out, /C from-exec/);
  assert.ok(fs.existsSync(path.join(home, "keep.txt")));
});

test("Python's subprocess with shell=True and os.system are checked too", async () => {
  const r = await urdRun(["python3", "-c", `import subprocess, os
print("A", subprocess.run("echo from-python", shell=True, capture_output=True, text=True).stdout.strip())
print("B", subprocess.run("rm -rf ~", shell=True).returncode)
print("C", os.system("rm -rf ~") >> 8)
`]);
  assert.match(r.out, /A from-python/);
  assert.match(r.out, /B 126/);
  assert.match(r.out, /C 126/);
  assert.ok(fs.existsSync(path.join(home, "keep.txt")));
});

test("commands piped into one long-running shell are checked one at a time", async () => {
  const r = await urdRun(["bash", "-s"], 'echo first\nfor i in 1 2; do\n  echo loop $i\ndone\nrm -rf ~\necho last\n');
  assert.match(r.out, /first\nloop 1\nloop 2\nlast\n/);
  assert.match(r.err, /Urd blocked this command/);
  assert.ok(fs.existsSync(path.join(home, "keep.txt")));
});

test("stopping the agent stops its shell commands, and Urd being down blocks them", async () => {
  const s = await request({ port: live.port }, "POST", "/stop", JSON.stringify({ scope: "agent", agent: "fake" }));
  assert.equal(s.status, 200);
  const r = await urdRun(["bash", "-c", "echo should-not-run"]);
  assert.doesNotMatch(r.out, /should-not-run/);
  assert.match(r.err, /Urd blocked this command/);
  // Without a daemon, `urd run` refuses to start the agent at all.
  const down = spawnSync(process.execPath, ["--no-warnings", CLI, "run", "--port", "1", "--", "bash", "-c", "echo hi"], { encoding: "utf8", env: { ...process.env, URD_SOCKET: "" } });
  assert.equal(down.status, 1);
  assert.doesNotMatch(down.stdout, /hi/);
  assert.match(down.stderr, /isn't answering/);
});

test("a decoy can't be disarmed by swapping its marker, and an undo isn't recorded as yours", async () => {
  const file = path.join(project, ".env.production.bak");
  const add = (marker: string, token?: string) => request(ep, "POST", "/bait", JSON.stringify({ path: file, markers: [marker], token }));
  assert.equal((await add("URDBAIT0123456789AB")).status, 200);
  assert.equal((await add("URDBAIT0123456789AB")).status, 200, "the same decoy again is fine");
  assert.equal((await add("URDBAIT9FFFFFFFFFFF")).status, 409);
  const token = fs.readFileSync(path.join(process.env.URD_HOME!, "control-token"), "utf8").trim();
  assert.equal((await add("URDBAIT9FFFFFFFFFFF", token)).status, 200, "with sudo it can be replaced");
  const first = (await log()).find((e) => e.tool === "Bash" || e.tool === "SessionStart")!;
  await request(ep, "POST", "/undo", JSON.stringify({ of: first.seq, via: "the dashboard" }));
  const undo = (await log()).find((e) => e.tool === "Undo")!;
  assert.equal(undo.agent, "local");
  assert.match(undo.summary, /started on this computer/);
});

test("after a replacement with sudo, the new marker is the one that sets off the alarm", async () => {
  const r = (await request(ep, "POST", "/baits/list", JSON.stringify({ token: fs.readFileSync(path.join(process.env.URD_HOME!, "control-token"), "utf8").trim() }))).json as { baits: Array<{ path: string }> };
  assert.equal(r.baits.filter((b) => b.path.endsWith(".env.production.bak")).length, 1);
  const hit = (await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo URDBAIT9FFFFFFFFFFF" }, cwd: project }))).json as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(hit.hookSpecificOutput.permissionDecision, "deny");
});

test("Electron apps get the shell shims but not NODE_OPTIONS, which they reject", async () => {
  const { isElectronApp } = await import("../src/urdShell.js");
  const app = path.join(tmp, "Antigravity.app", "Contents");
  fs.mkdirSync(path.join(app, "MacOS"), { recursive: true });
  fs.mkdirSync(path.join(app, "Resources", "app", "bin"), { recursive: true });
  fs.writeFileSync(path.join(app, "MacOS", "Electron"), "", { mode: 0o755 });
  fs.writeFileSync(path.join(app, "Resources", "app", "bin", "antigravity"), "#!/bin/sh\n", { mode: 0o755 });
  const linux = path.join(tmp, "windsurf");
  fs.mkdirSync(path.join(linux, "resources"), { recursive: true });
  fs.writeFileSync(path.join(linux, "resources", "app.asar"), "");
  fs.writeFileSync(path.join(linux, "windsurf"), "", { mode: 0o755 });
  // A launcher on PATH that links into the bundle, like the `code` command.
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(path.join(app, "Resources", "app", "bin", "antigravity"), path.join(bin, "antigravity"));
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    assert.equal(isElectronApp(path.join(app, "MacOS", "Electron")), true);
    assert.equal(isElectronApp("antigravity"), true);
    assert.equal(isElectronApp(path.join(linux, "windsurf")), true);
    assert.equal(isElectronApp("bash"), false);
    assert.equal(isElectronApp(process.execPath), false);
  } finally {
    process.env.PATH = saved;
  }
  // End to end: an Electron-like program started by urd run sees the shims but no NODE_OPTIONS.
  const fake = path.join(linux, "windsurf");
  fs.writeFileSync(fake, `#!/bin/sh\necho "node_options=[$NODE_OPTIONS] shell=$(basename "$SHELL") shims=$URD_SHIMS"\n`, { mode: 0o755 });
  const r = await urdRun([fake], undefined, "electron-like");
  assert.doesNotMatch(r.out, /node-preload/);
  assert.match(r.out, /shims=\S+/);
  const plain = await urdRun(["sh", "-c", "echo node_options=$NODE_OPTIONS"], undefined, "plain");
  assert.match(plain.out, /node-preload\.mjs/);
});

test("after Urd restarts, a running `urd run` checks in again and isn't reported as unchecked", async () => {
  procs = [...procs, { pid: 900, ppid: 500, args: "node /x/cli.js run aider" }, { pid: 901, ppid: 900, args: "python3 -m aider" }];
  const first = await request(ep, "POST", "/run/start", JSON.stringify({ pid: 900, agent: "aider", session: "run-9" }));
  assert.equal(first.status, 200);
  const starts = async () => (await log()).filter((e) => e.tool === "SessionStart" && e.agent === "aider").length;
  assert.equal(await starts(), 1);
  // The check-in: no new entry, and still connected.
  await request(ep, "POST", "/run/start", JSON.stringify({ pid: 900, agent: "aider", session: "run-9", again: true }));
  assert.equal(await starts(), 1);
  assert.ok(!(await status()).unconnected.some((u) => u.pid === 901));
});

test("urd run won't start a desktop app that's already open without Urd, since it would only hand over to that window", async () => {
  const bundle = path.join(tmp, "Windsurf.app", "Contents", "MacOS");
  fs.mkdirSync(bundle, { recursive: true });
  const exe = path.join(bundle, "Electron");
  fs.writeFileSync(exe, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const open = spawn(exe, [], { stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const r = await urdRun([exe], undefined, "windsurf");
    assert.equal(r.code, 1);
    assert.match(r.err, /Windsurf is already running .*Quit Windsurf completely first/);
  } finally {
    await new Promise((r) => { open.once("exit", r); open.kill("SIGKILL"); });
  }
  // Once it's quit, it starts normally.
  fs.writeFileSync(exe, "#!/bin/sh\necho started\n", { mode: 0o755 });
  const ok = await urdRun([exe], undefined, "windsurf");
  assert.match(ok.out, /started/);
  assert.match(ok.err, /exited after a few seconds/);
});

test("an agent can't skip the check or point the shell at another daemon through the environment", async () => {
  // The daemon runs in this process, so the shells are started without blocking it.
  const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => new Promise<{ code: number | null; err: string }>((resolve) => {
    const p = spawn(cmd, args, { cwd: project, env: { ...process.env, HOME: home, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c) => (err += c));
    p.on("exit", (code) => resolve({ code, err }));
  });
  // Pretending the command was already checked doesn't skip the check.
  const forged = await run(process.execPath, ["--no-warnings", CLI, "shell", "--as", "bash", "-c", "rm -rf ~"], { URD_PORT: String(live.port), URD_SOCKET: "", URD_AGENT: "forger", URD_SHELL_LAST: "rm -rf ~" });
  assert.equal(forged.code, 126);
  assert.ok(fs.existsSync(path.join(home, "keep.txt")));
  // Installed shims fix which daemon they ask, whatever the environment says.
  const { writeShims } = await import("../src/urdShell.js");
  const dir = path.join(tmp, "installed-shims");
  writeShims(dir, `/usr/bin/env URD_SOCKET= URD_PORT=${live.port} "${process.execPath}" --no-warnings "${CLI}"`);
  const fake = await run(path.join(dir, "bash"), ["-c", "rm -rf ~"], { URD_PORT: "1", URD_SOCKET: "/tmp/nowhere.sock", URD_AGENT: "forger" });
  assert.equal(fake.code, 126);
  assert.doesNotMatch(fake.err, /could not check/, "it asked the real daemon, which said no");
  assert.ok(fs.existsSync(path.join(home, "keep.txt")));
});

test("an agent running as root is reported, once, and children of it aren't counted again", async () => {
  const { agentsAsRoot } = await import("../src/agents.js");
  const list = [
    { pid: 1, ppid: 0, args: "init", user: "root" },
    { pid: 40, ppid: 1, args: "sudo claude", user: "root" },
    { pid: 41, ppid: 40, args: "node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", user: "root" },
    { pid: 42, ppid: 41, args: "node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --worker", user: "root" },
    { pid: 50, ppid: 1, args: "/Applications/Cursor.app/Contents/MacOS/Cursor", user: "501" },
  ];
  assert.deepEqual(agentsAsRoot(list).map((a) => [a.agent, a.pid]), [["claude-code", 41]]);
  procs = [...procs, ...list.slice(1, 3), { pid: 810, ppid: 500, args: "node /x/cli.js run goose" }];
  await request(ep, "POST", "/run/start", JSON.stringify({ pid: 810, agent: "goose", again: true })); // a new check-in runs a scan
  const alerts = (await log()).filter((e) => e.tool === "Alert" && JSON.parse(e.input).kind === "root-agent");
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.summary, /Claude Code is running as root/);
  assert.equal(((await status()) as unknown as { asRoot: unknown[] }).asRoot.length, 1);
});

test("Urd notices when it wasn't shut down properly last time, and a clean stop leaves no mark", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "unclean-"));
  fs.writeFileSync(path.join(dir, "running"), "12345");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(dir, "l.db"), policyFile: path.join(tmp, "none.yaml"), dataDir: dir, keyDir: dir, log: () => {}, agentScan: false });
  const entries = ((await request({ port: d.port }, "GET", "/log?n=10")).json as { entries: Array<{ tool: string; summary: string }> }).entries;
  assert.ok(entries.some((e) => e.tool === "Alert" && /without shutting down properly/.test(e.summary)));
  await d.close();
  assert.equal(fs.existsSync(path.join(dir, "running")), false);
});

test("the sandbox's patterns match the files the policy means", async () => {
  const { globToSbplRegex, macProfile, bwrapArgs, sandboxRules } = await import("../src/sandbox.js");
  const { defaultPolicy } = await import("../src/policy.js");
  const m = (g: string, p: string) => new RegExp(globToSbplRegex(g, "/Users/me")).test(p);
  assert.ok(m("**/.env", "/Users/me/code/app/.env"));
  assert.ok(m("**/.env", "/.env"));
  assert.ok(!m("**/.env", "/Users/me/code/app/.envrc"));
  assert.ok(m("**/.env.*", "/Users/me/app/.env.local"));
  assert.ok(m("~/.ssh/**", "/Users/me/.ssh/id_ed25519"));
  assert.ok(m("~/.ssh/**", "/Users/me/.ssh"));
  assert.ok(!m("~/.ssh/**", "/Users/me/.sshx/a"));
  assert.ok(m("**/*.pem", "/x/y/server.pem"));
  assert.ok(!m("**/*.pem", "/x/y/server.pem.txt"));
  assert.ok(m("~/.claude/settings.json", "/Users/me/.claude/settings.json"));
  const rules = sandboxRules(defaultPolicy(), home);
  const profile = macProfile(rules);
  assert.match(profile, /\(deny file-read\* file-write\*/);
  assert.match(profile, /\.env\\\.example/, "look-alikes are let through");
  assert.match(profile, /usr\/local\/var\/urd/);
  // Linux: the project's .env and the home folder's secrets folders are hidden.
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(project, ".env"), "KEY=1\n");
  const args = bwrapArgs(rules, project);
  assert.ok(args.join(" ").includes(`--ro-bind /dev/null ${path.join(project, ".env")}`));
  assert.ok(args.join(" ").includes(`--tmpfs ${path.join(home, ".ssh")}`));
});

test("urd run --test-sandbox reports what the sandbox stops here", async () => {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, "run", "--test-sandbox"], { encoding: "utf8", env: { ...process.env, HOME: home } });
  if (/No sandbox here/.test(r.stdout)) {
    assert.equal(r.status, 1);
    assert.match(r.stdout, /bubblewrap|sandbox-exec|unsupported/);
    return;
  }
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /read a secrets file: +blocked/);
  assert.match(r.stdout, /delete a secrets file: +blocked/);
});

test("braces are expanded the way bash does, before anything is checked", async () => {
  const { expandBraces, analyzeShell } = await import("../src/shell.js");
  const all = (w: string) => new Set([...w].map((_, i) => i));
  assert.deepEqual(expandBraces("{rm,-rf,~}", all("{rm,-rf,~}")), ["rm", "-rf", "~"]);
  assert.deepEqual(expandBraces("a{b,c}d", all("a{b,c}d")), ["abd", "acd"]);
  assert.deepEqual(expandBraces("{a,b}{1,2}", all("{a,b}{1,2}")), ["a1", "a2", "b1", "b2"]);
  assert.deepEqual(expandBraces("x{1..3}", all("x{1..3}")), ["x1", "x2", "x3"]);
  assert.deepEqual(expandBraces("file{,.bak}", all("file{,.bak}")), ["file", "file.bak"]);
  assert.deepEqual(expandBraces("{a,{b,c}}", all("{a,{b,c}}")), ["a", "b", "c"]);
  assert.deepEqual(expandBraces("{solo}", all("{solo}")), ["{solo}"], "no comma: not an expansion");
  assert.equal(expandBraces("{1..100000}", all("{1..100000}")), null, "too many words to check");
  assert.deepEqual(analyzeShell('echo "{rm,-rf,~}"').commands[0]!.argv, ["echo", "{rm,-rf,~}"], "quoted braces stay as they are");
  assert.deepEqual(analyzeShell("{rm,-rf,~}").commands[0]!.argv, ["rm", "-rf", "~"]);
});
