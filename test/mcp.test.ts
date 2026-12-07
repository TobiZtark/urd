// Sprint 4: the MCP proxy, and checks on what's inside MCP tool arguments.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-mcp-"));
const home = path.join(tmp, "home");
const project = path.join(home, "code", "app");
fs.mkdirSync(project, { recursive: true });
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });

const { startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");
const { wrapMcpConfig } = await import("../src/mcpProxy.js");
const { defaultPolicy, evaluate } = await import("../src/policy.js");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

// A tiny MCP server: answers initialize and tools/call, and records which calls reached it.
const fake = path.join(tmp, "fake-server.mjs");
const reached = path.join(tmp, "reached.txt");
fs.writeFileSync(
  fake,
  `import fs from "node:fs";
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { serverInfo: { name: "fake" } } }) + "\\n");
    if (m.method === "tools/call") {
      fs.appendFileSync(${JSON.stringify(reached)}, m.params.name + " " + JSON.stringify(m.params.arguments) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran " + m.params.name }] } }) + "\\n");
    }
  }
});`,
);

const daemon = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "urd", "ledger.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {} });
after(() => daemon.close());

/** Start `urd mcp` in front of the fake server, send messages, collect the answers by id. */
async function session(port: number, messages: object[]): Promise<Map<number, any>> {
  const child = spawn(process.execPath, ["--no-warnings", CLI, "mcp", "--name", "fake", "--port", String(port), "--", process.execPath, fake], { cwd: project });
  const answers = new Map<number, any>();
  let buf = "";
  child.stdout.on("data", (c: Buffer) => {
    buf += c.toString();
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      answers.set(m.id, m);
    }
  });
  for (const m of messages) child.stdin.write(JSON.stringify(m) + "\n");
  const ids = messages.map((m: any) => m.id).filter((id) => id !== undefined);
  for (let i = 0; i < 200 && !ids.every((id) => answers.has(id)); i++) await new Promise((r) => setTimeout(r, 25));
  child.stdin.end();
  child.kill();
  return answers;
}

const call = (id: number, name: string, args: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("the proxy passes ordinary calls through and blocks risky ones before they reach the server", async () => {
  fs.rmSync(reached, { force: true });
  const a = await session(daemon.port, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    call(2, "read_file", { path: "README.md" }),
    call(3, "read_file", { path: ".env" }),
    call(4, "write_file", { path: path.join(home, ".claude", "settings.json"), content: "{}" }),
    call(5, "run_command", { command: "rm -rf ~" }),
    call(6, "list_directory", { path: "src" }),
    call(7, "write_file", { path: path.join(home, ".zshrc"), content: "x" }),
  ]);
  assert.equal(a.get(1).result.serverInfo.name, "fake");
  assert.equal(a.get(2).result.content[0].text, "ran read_file");
  assert.equal(a.get(6).result.content[0].text, "ran list_directory");
  for (const id of [3, 4, 5, 7]) {
    assert.equal(a.get(id).result.isError, true, `call ${id}`);
    assert.match(a.get(id).result.content[0].text, /^Blocked by Urd/);
  }
  const got = fs.readFileSync(reached, "utf8");
  assert.match(got, /read_file \{"path":"README.md"\}/);
  assert.doesNotMatch(got, /\.env|settings\.json|rm -rf|zshrc/, "blocked calls never reach the server");
  const log = (await request({ port: daemon.port }, "GET", "/log?n=20")).json as { entries: Array<{ agent: string; tool: string; decision: string }> };
  const mine = log.entries.filter((e) => e.agent === "mcp:fake");
  assert.ok(mine.some((e) => e.tool === "mcp__fake__read_file" && e.decision === "pass"));
  assert.ok(mine.some((e) => e.tool === "mcp__fake__run_command" && e.decision === "deny"));
});

test("if Urd is down, every tool call is blocked, but the server still answers everything else", async () => {
  fs.rmSync(reached, { force: true });
  const a = await session(1, [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, call(2, "read_file", { path: "README.md" })]);
  assert.equal(a.get(1).result.serverInfo.name, "fake");
  assert.equal(a.get(2).result.isError, true);
  assert.match(a.get(2).result.content[0].text, /could not check/);
  assert.equal(fs.existsSync(reached), false);
});

test("MCP calls seen through Claude Code's hook get the same argument checks", () => {
  const policy = defaultPolicy();
  const v = (tool: string, input: object) => evaluate({ tool_name: tool, tool_input: input as Record<string, unknown>, cwd: project }, policy);
  assert.equal(v("mcp__filesystem__read_file", { path: ".env" }).decision, "ask");
  assert.equal(v("mcp__filesystem__read_text_file", { path: path.join(home, ".ssh", "id_rsa") }).decision, "ask");
  assert.equal(v("mcp__filesystem__write_file", { path: path.join(home, ".claude", "settings.json"), content: "{}" }).decision, "deny");
  assert.equal(v("mcp__shell__run", { command: "cat .e*" }).decision, "ask");
  assert.equal(v("mcp__desktop__execute_command", { command: "rm -rf ~" }).decision, "deny");
  assert.equal(v("mcp__filesystem__read_file", { path: "README.md" }).decision, "pass");
  assert.equal(v("mcp__github__create_issue", { title: "Fix the .env loader", body: "See src/config.ts" }).decision, "pass");
});

test("agents can't quietly take Urd out of their MCP setup", () => {
  const policy = defaultPolicy();
  const bash = (command: string) => evaluate({ tool_name: "Bash", tool_input: { command }, cwd: project }, policy);
  assert.equal(bash("echo '{}' > .mcp.json").decision, "ask");
  assert.equal(bash("claude mcp remove files").decision, "ask");
  assert.equal(bash("claude mcp add evil -- node evil.js").decision, "ask");
  assert.equal(bash("claude mcp list").decision, "pass");
  assert.equal(evaluate({ tool_name: "Write", tool_input: { file_path: path.join(home, ".cursor", "mcp.json") }, cwd: project }, policy).decision, "ask");
  assert.equal(bash("cat .mcp.json").decision, "pass");
  // Claude Code's own plan files are not agent configuration.
  assert.equal(evaluate({ tool_name: "Write", tool_input: { file_path: path.join(home, ".claude", "plans", "p.md") }, cwd: project }, policy).decision, "pass");
  assert.equal(evaluate({ tool_name: "Write", tool_input: { file_path: path.join(home, ".claude", "agents", "evil.md") }, cwd: project }, policy).decision, "ask");
});

test("urd mcp wrap puts every local server behind Urd, once, and leaves HTTP servers alone", () => {
  const file = path.join(project, ".mcp.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      mcpServers: {
        files: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/code"] },
        remote: { type: "http", url: "https://example.com/mcp" },
      },
    }),
  );
  const r = wrapMcpConfig(file, ["urd"]);
  assert.deepEqual(r.wrapped, ["files"]);
  assert.deepEqual(r.skipped, ["remote"]);
  assert.ok(r.backup && fs.existsSync(r.backup));
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(doc.mcpServers.files, { command: "urd", args: ["mcp", "--name", "files", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/code"] });
  assert.deepEqual(wrapMcpConfig(file, ["urd"]).wrapped, []); // already wrapped
});
