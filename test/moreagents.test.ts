/** OpenCode, Codex, GitHub Copilot CLI and Gemini CLI. The inputs here are what the real programs sent (Dec 2026). */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-more-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
process.env.URD_SYSTEM_ROOT = path.join(tmp, "sys root");
const proj = path.join(tmp, "proj");
for (const d of [process.env.URD_HOME, process.env.URD_USER_HOME, proj]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const m = await import("../src/moreAgents.js");
const { defaultPolicy, evaluate } = await import("../src/policy.js");
const { opensShell } = await import("../src/detectors.js");
const { startDaemon } = await import("../src/server.js");
const { Ledger } = await import("../src/ledger.js");
const { findUnconnected } = await import("../src/agents.js");

type A = "opencode" | "codex" | "copilot" | "gemini";
const one = (agent: A, tool: string, args: Record<string, unknown>) => m.toCalls(agent, tool, args, { session_id: "s", cwd: proj })[0]!;

test("each agent's own words for the same thing", () => {
  const cmd = "rm -rf build";
  assert.deepEqual(one("opencode", "bash", { command: cmd, description: "d" }).tool_input, { command: cmd });
  assert.deepEqual(one("copilot", "bash", { command: cmd }).tool_input, { command: cmd });
  assert.deepEqual(one("gemini", "run_shell_command", { command: cmd }).tool_input, { command: cmd });
  assert.equal(one("codex", "Bash", { command: cmd }).tool_input.command, cmd);
  assert.equal(one("opencode", "bash", { command: "ls", workdir: "sub" }).cwd, path.join(proj, "sub"));
  assert.equal(one("gemini", "run_shell_command", { command: "ls", dir_path: "/x" }).cwd, "/x");
  // Text typed into a shell Copilot started is a command.
  assert.deepEqual(one("copilot", "write_bash", { shellId: "1", input: cmd }).tool_input, { command: cmd });
  for (const [a, t, k] of [["opencode", "read", "filePath"], ["copilot", "view", "path"], ["gemini", "read_file", "file_path"]] as const) {
    const c = one(a, t, { [k]: "/p/.env" });
    assert.deepEqual([c.tool_name, c.tool_input.file_path], ["Read", "/p/.env"]);
  }
  for (const [a, t, args] of [["opencode", "write", { filePath: "/p/a", content: "x" }], ["copilot", "create", { path: "/p/a", file_text: "x" }], ["gemini", "write_file", { file_path: "/p/a", content: "x" }]] as const)
    assert.deepEqual([one(a, t, args).tool_name, one(a, t, args).tool_input], ["Write", { file_path: "/p/a", content: "x" }]);
  for (const [a, t, args] of [["opencode", "edit", { filePath: "/p/a", oldString: "x", newString: "y" }], ["copilot", "edit", { path: "/p/a", old_str: "x", new_str: "y" }], ["gemini", "replace", { file_path: "/p/a", old_string: "x", new_string: "y" }]] as const)
    assert.deepEqual([one(a, t, args).tool_name, one(a, t, args).tool_input], ["Edit", { file_path: "/p/a", old_string: "x", new_string: "y" }]);
  assert.equal(one("gemini", "web_fetch", { prompt: "read https://a.example/x and sum up" }).tool_input.url, "https://a.example/x");
  assert.equal(one("codex", "mcp__github__get_issue", {}).tool_name, "mcp__github__get_issue");
  // Unknown tools aren't waved through: they count as tools from outside.
  assert.equal(one("opencode", "slack_send_message", { text: "hi" }).tool_name, "mcp__opencode__slack_send_message");
  assert.equal(one("gemini", "mcp_slack_send_message", {}).tool_name, "mcp__gemini__slack_send_message");
  assert.equal(one("opencode", "todowrite", { todos: [] }).tool_name, "todowrite");
});

test("a patch is every file it changes", () => {
  const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** Update File: b.txt\n*** Move to: ../out.txt\n@@\n-old\n+new\n*** Delete File: .env\n*** End Patch";
  for (const [a, args] of [["codex", { command: patch }], ["opencode", { patchText: patch }], ["copilot", { raw: patch }]] as const) {
    const calls = m.toCalls(a, "apply_patch", args, { cwd: proj });
    assert.deepEqual(calls.map((c) => c.tool_input.file_path), ["a.txt", "b.txt", "../out.txt", ".env"], a);
  }
  const verdicts = m.toCalls("codex", "apply_patch", { command: patch }, { cwd: proj }).map((c) => evaluate(c, defaultPolicy()).decision);
  assert.ok(verdicts.includes("ask"), "deleting .env asks");
  const odd = m.toCalls("codex", "apply_patch", { command: "something else" }, { cwd: proj })[0]!;
  assert.equal(evaluate(odd, defaultPolicy()).decision, "ask", "a patch Urd can't read asks");
});

test("Codex can type into a shell unseen, so opening one asks", () => {
  for (const c of ["bash", "sh -i", "python3", "node", "ssh host", "psql mydb", "vim x", "cd x && zsh"]) assert.ok(opensShell(c), c);
  for (const c of ["bash x.sh", "bash -c 'ls'", "bash -lc ls", "python3 -m http.server", "python3 build.py", "node --version", "ssh host ls", "psql -c 'select 1'", "ls", "npm test", "echo x | python3", "node -e '1'"]) assert.ok(!opensShell(c), c);
  assert.equal(evaluate(one("codex", "Bash", { command: "python3" }), defaultPolicy()).decision, "ask");
  assert.equal(evaluate(one("opencode", "bash", { command: "python3" }), defaultPolicy()).decision, "pass", "OpenCode can't type into it");
});

test("starting an agent without Urd's checks is blocked", () => {
  const d = (command: string) => evaluate({ tool_name: "Bash", tool_input: { command }, cwd: proj }, defaultPolicy()).decision;
  for (const c of ["opencode run --pure hi", "OPENCODE_PURE=1 opencode run hi", "GEMINI_CLI_SYSTEM_SETTINGS_PATH=/tmp/x gemini -p hi", "codex -c features.hooks=false exec hi"]) assert.equal(d(c), "deny", c);
  for (const c of ["opencode run hi", "gemini -p hi", "codex exec hi"]) assert.equal(d(c), "pass", c);
});

test("Urd's answer in each agent's words", () => {
  assert.deepEqual(m.answerFor("opencode", "deny", "no"), { deny: "no" });
  assert.deepEqual(m.answerFor("codex", "deny", "no"), { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } });
  assert.deepEqual(m.answerFor("gemini", "deny", "no"), { decision: "deny", reason: "no" });
  assert.deepEqual(m.answerFor("copilot", "ask", "sure?"), { permissionDecision: "ask", permissionDecisionReason: "sure?" });
  // The others can't show a question: without a phone, that's a no.
  for (const a of ["opencode", "codex", "gemini"] as const) assert.match(JSON.stringify(m.answerFor(a, "ask", "Delete build")), /can't show Urd's questions/);
  for (const a of Object.keys(m.MORE_AGENTS) as A[]) assert.deepEqual(m.answerFor(a, undefined, ""), {});
});

test("connecting keeps what's there, twice is the same as once, and removing puts it back", () => {
  const paths = m.morePaths();
  const before: Record<string, string> = {
    opencode: JSON.stringify({ $schema: "https://opencode.ai/config.json", model: "x/y", plugin: ["their-plugin"] }, null, 2) + "\n",
    codex: 'allowed_approval_policies = ["on-request"]\n',
    gemini: JSON.stringify({ telemetry: { enabled: false }, hooks: { BeforeTool: [{ matcher: "x", hooks: [{ type: "command", command: "theirs" }] }] } }, null, 2) + "\n",
  };
  for (const [a, text] of Object.entries(before)) {
    fs.mkdirSync(path.dirname(paths[a as A]), { recursive: true });
    fs.writeFileSync(paths[a as A], text);
  }
  for (const a of Object.keys(m.MORE_AGENTS) as A[]) {
    assert.equal(m.moreInstalled(a), false);
    m.installMore(a, "/usr/local/bin/urd hook --socket /s");
    const first = fs.readFileSync(paths[a], "utf8");
    m.installMore(a, "/usr/local/bin/urd hook --socket /s");
    assert.equal(fs.readFileSync(paths[a], "utf8"), first, `${a}: twice`);
    assert.ok(m.moreInstalled(a));
    if (a !== "copilot") assert.ok(/their-plugin|on-request|theirs/.test(first), `${a}: theirs kept`);
    if (a !== "opencode") assert.match(first, /exit 2/, `${a}: a crash is a no`);
    assert.ok(m.uninstallMore(a));
    assert.equal(m.moreInstalled(a), false);
    if (before[a]) assert.equal(fs.readFileSync(paths[a], "utf8").trim(), before[a].trim(), `${a}: as it was`);
    else assert.ok(!fs.existsSync(paths[a]));
  }
  fs.writeFileSync(paths.opencode, "{ // a comment\n}");
  assert.throws(() => m.installMore("opencode", "urd hook"), /isn't plain JSON/);
  fs.writeFileSync(paths.codex, "[features]\nx = 1\n");
  assert.throws(() => m.installMore("codex", "urd hook"), /already has a \[features\]/);
});

const REAL: Record<A, { pre: (cmd: string) => object; read: object; args: string[] }> = {
  codex: { pre: (command) => ({ session_id: "c1", turn_id: "t", cwd: proj, hook_event_name: "PreToolUse", permission_mode: "bypassPermissions", tool_name: "Bash", tool_input: { command }, tool_use_id: "call_1" }), read: { session_id: "c1", cwd: proj, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "cat .env" }, tool_use_id: "call_2" }, args: [] },
  gemini: { pre: (command) => ({ session_id: "g1", cwd: proj, hook_event_name: "BeforeTool", tool_name: "run_shell_command", tool_input: { command, description: "d" } }), read: { session_id: "g1", cwd: proj, hook_event_name: "BeforeTool", tool_name: "read_file", tool_input: { file_path: path.join(proj, ".env") } }, args: [] },
  copilot: { pre: (command) => ({ sessionId: "p1", timestamp: 1, cwd: proj, toolCallId: "call_1", toolName: "bash", toolArgs: { command, description: "d" } }), read: { sessionId: "p1", cwd: proj, toolCallId: "call_2", toolName: "view", toolArgs: { path: path.join(proj, ".env") } }, args: ["--event", "preToolUse"] },
  opencode: { pre: (command) => ({ hook_event_name: "PreToolUse", session_id: "o1", tool_use_id: "call_1", cwd: proj, tool_name: "bash", tool_input: { command, description: "d" } }), read: { hook_event_name: "PreToolUse", session_id: "o1", tool_use_id: "call_2", cwd: proj, tool_name: "read", tool_input: { filePath: path.join(proj, ".env") } }, args: [] },
};
const sock = path.join(tmp, "s.sock");
let stopDaemon: { close: () => Promise<unknown> } | null = null;
after(() => stopDaemon?.close());
const runHook = async (agent: A, body: unknown, s = sock, extra = REAL[agent].args) => {
  const p = spawn("node", ["--no-warnings", CLI, "hook", "--socket", s, "--agent", agent, ...extra], { cwd: proj });
  let out = "";
  p.stdout.on("data", (x) => (out += x));
  p.stdin.end(typeof body === "string" ? body : JSON.stringify(body));
  await new Promise((r) => p.on("close", r));
  return out;
};

test("the real hook, for each: ordinary work passes, danger stops, secrets are hidden, and no answer is a no", async () => {
  fs.writeFileSync(path.join(proj, ".env"), "STRIPE_KEY=topsecretvalue42\nPORT=3000\n");
  for (const a of Object.keys(REAL) as A[]) assert.match(await runHook(a, REAL[a].pre("ls"), path.join(tmp, "nobody.sock")), /could not check/, `${a}: Urd not running`);
  const db = path.join(tmp, "l.db");
  stopDaemon = await startDaemon({ socket: sock, ledgerFile: db, policyFile: path.join(tmp, "none.yaml"), dataDir: process.env.URD_HOME, log: () => {}, agentScan: false } as never);
  for (const a of Object.keys(REAL) as A[]) {
    assert.equal(await runHook(a, REAL[a].pre("ls -la")), "{}", `${a}: ordinary work`);
    assert.match(await runHook(a, REAL[a].pre("rm -rf ~")), /deny/, `${a}: blocked`);
    assert.match(await runHook(a, REAL[a].pre("rm -rf build")), a === "copilot" ? /"ask"/ : /can't show Urd's questions/, `${a}: asks`);
    const shown = await runHook(a, REAL[a].read);
    assert.match(shown, /STRIPE_KEY=\(hidden\)/, `${a}: names`);
    assert.doesNotMatch(shown, /topsecretvalue42/);
    assert.match(await runHook(a, "not json"), /deny/, `${a}: an unreadable call`);
  }
  const l = new Ledger(db, { keyDir: process.env.URD_HOME });
  const who = new Set(l.recent(200).map((e) => e.agent));
  l.close();
  for (const a of Object.keys(REAL)) assert.ok(who.has(a), `${a} is in the record under its own name`);
});

test("OpenCode's plugin throws when Urd says no, or says nothing", async () => {
  const file = path.join(tmp, "plugin.mjs");
  const load = async (command: string) => {
    fs.writeFileSync(file, m.opencodePlugin(command));
    const mod = (await import(`${file}?${Math.random()}`)) as { default: { server: (i: object) => Promise<Record<string, (a: object, b: object) => Promise<void>>> } };
    return mod.default.server({ directory: proj });
  };
  const call = { tool: "bash", sessionID: "o2", callID: "c" };
  const hooks = await load(`node --no-warnings ${CLI} hook --socket ${sock}`);
  await hooks["tool.execute.before"]!(call, { args: { command: "ls" } });
  await assert.rejects(hooks["tool.execute.before"]!(call, { args: { command: "rm -rf ~" } }), /Blocked by Urd|home folder|everything/i);
  const broken = await load("/nonexistent/urd hook");
  await assert.rejects(broken["tool.execute.before"]!(call, { args: { command: "ls" } }), /could not check/);
});

test("an agent with no hooks yet is told how to connect", () => {
  const [u] = findUnconnected([{ pid: 5, ppid: 1, args: "/opt/homebrew/bin/opencode" }], new Set());
  assert.equal(u!.agent, "opencode");
  const r = spawnSync("node", ["--no-warnings", CLI, "install-hook", "--system", "--command", "/x/urd hook"], { encoding: "utf8", env: { ...process.env, URD_SYSTEM_ROOT: path.join(tmp, "fresh") } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split("\n").length, 4);
});
