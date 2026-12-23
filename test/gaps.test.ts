// Days 31-60 of the review: approvals that cover one thing, snapshots with a limit and no secrets,
// decoys that don't look like decoys, and Claude Code's sandbox.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "urd-gaps-")));
const home = path.join(tmp, "home");
const project = path.join(home, "shop");
fs.mkdirSync(path.join(project, ".git", "info"), { recursive: true });
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });

const { startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");
const { scopeOf, scopeCovers } = await import("../src/daemon/scope.js");
const { Approvals } = await import("../src/daemon/approvals.js");
const { defaultPolicy, evaluate, parsePolicy } = await import("../src/policy.js");
const { executeRestore, loadManifest, planRestore, snapshotDir, takeSnapshot, trimTo } = await import("../src/snapshot.js");
const { baitIn, packsBait, plantBait, touchesBait } = await import("../src/advisor.js");
const { sandboxFile, sandboxSettings, sandboxStatus, turnSandboxOff, turnSandboxOn } = await import("../src/claudeSandbox.js");

const daemon = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "urd", "ledger.db"), policyFile: path.join(tmp, "none.yaml"), agentScan: false, log: () => {} });
const ep = { port: daemon.port };
after(() => daemon.close());
let n = 0;
const hook = async (command: string, extra: object = {}) =>
  (await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", cwd: project, tool_use_id: `g${++n}`, tool_name: "Bash", tool_input: { command, ...extra } }))).json as any;
const decision = (r: any) => r.hookSpecificOutput?.permissionDecision ?? "pass";

test("an approval that lasts covers that command, file, tool or website", () => {
  const bash = (command: string, extra: object = {}) => scopeOf({ tool_name: "Bash", tool_input: { command }, cwd: project, ...extra });
  const covers = (a: string, b: string) => scopeCovers(bash(a), bash(b));
  assert.ok(covers("rm -rf build", "rm -rf build"));
  assert.ok(covers("rm -rf build", "rm -rf build/cache"));
  assert.ok(covers("rm -rf build dist", "rm -rf dist"));
  assert.ok(!covers("rm -rf build", "rm -rf src"));
  assert.ok(!covers("rm -rf build", "rm -rf build src"));
  assert.ok(!covers("rm -rf build", "rm -rf build/../src"));
  assert.ok(!covers("rm -rf build", "rm -rf $X"));
  assert.ok(!covers("rm -rf build", "rm -rf build/* ../x"));
  assert.ok(!covers("rm -rf build", "rm -rf build && rm -rf src"));
  assert.ok(!covers("rm -rf build", "cd / && rm -rf build"));
  assert.ok(!covers("rm -r build", "rm -rf build"));
  assert.ok(!covers("rm -rf build", "sudo rm -rf build"));
  assert.ok(!covers("git push --force origin a", "git push --force origin b"));
  assert.ok(!scopeCovers(bash("rm -rf build"), scopeOf({ tool_name: "Bash", tool_input: { command: "rm -rf build" }, cwd: home })), "another folder");
  assert.ok(!scopeCovers(bash("bash x.sh", { urd_files: { "/x.sh": "a" } }), bash("bash x.sh", { urd_files: { "/x.sh": "b" } })), "the script changed");
  assert.ok(!scopeCovers(bash("ls"), scopeOf({ tool_name: "Bash", tool_input: { command: "ls", dangerouslyDisableSandbox: true }, cwd: project })), "outside the sandbox is its own question");
  const file = (f: string, tool = "Edit") => scopeOf({ tool_name: tool, tool_input: { file_path: f }, cwd: project });
  assert.ok(scopeCovers(file("a.ts"), file(path.join(project, "a.ts"), "Write")));
  assert.ok(!scopeCovers(file("a.ts"), file("b.ts")));
  assert.ok(!scopeCovers(file("a.ts", "Read"), file("a.ts", "Write")));
});

test("standing approvals from before, which covered a whole kind, end", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "old-"));
  fs.writeFileSync(path.join(dir, "allowances.json"), JSON.stringify([{ id: "o", rules: ["rm-recursive-force"], agent: "claude-code", cwd: project, explain: "x", project: "shop", created: "", by: "" }]));
  const a = new Approvals(dir);
  assert.equal(a.tooBroad.length, 1);
  assert.equal(a.allowanceList().length, 0);
  assert.equal(new Approvals(dir).tooBroad.length, 0, "told once");
});

const settings = defaultPolicy().snapshots.settings;
const snap = (extra: object = {}) => takeSnapshot({ kind: "folder", target: project, for: ++n, token: "", settings: { ...settings, ...extra } });

test("secrets files aren't copied, and undo never touches them", () => {
  fs.writeFileSync(path.join(project, ".env"), "KEY=1\n");
  fs.writeFileSync(path.join(project, ".env.example"), "KEY=\n");
  fs.writeFileSync(path.join(project, "app.js"), "one\n");
  const rec = snap();
  assert.equal(rec.leftOut, 1);
  const { manifest, dataDir } = loadManifest(rec.id!);
  assert.ok(!fs.existsSync(path.join(dataDir, ".env")));
  assert.ok(fs.existsSync(path.join(dataDir, ".env.example")));
  fs.writeFileSync(path.join(project, "app.js"), "two\n");
  fs.writeFileSync(path.join(project, ".env.local"), "NEW=1\n");
  fs.writeFileSync(path.join(project, "new.js"), "new\n");
  const plan = planRestore(manifest, dataDir);
  assert.deepEqual(plan.newer, ["new.js"], "a secrets file is never listed for removal");
  executeRestore(manifest, dataDir, plan, true);
  assert.equal(fs.readFileSync(path.join(project, "app.js"), "utf8"), "one\n");
  assert.ok(fs.existsSync(path.join(project, ".env.local")));
  // Editing a secrets file: no copy, and the question doesn't promise one.
  const kept = parsePolicy("version: 1\nsnapshots:\n  keepSecrets: true\n", "x").snapshots.settings;
  assert.equal(kept.leaveOut, undefined);
  fs.rmSync(path.join(project, ".env.local"));
});

test("unchanged files are stored once, and removing an old snapshot leaves the newer one whole", () => {
  fs.writeFileSync(path.join(project, "big.bin"), Buffer.alloc(300_000, 7));
  const a = snap();
  fs.writeFileSync(path.join(project, "app.js"), "three\n");
  const b = snap();
  const at = (id: string) => fs.statSync(path.join(snapshotDir(), id, "data", "big.bin"));
  assert.equal(at(a.id!).ino, at(b.id!).ino, "shared");
  assert.ok(b.added! < 1000);
  // Over the limit: the oldest go, the newest stays and can still be restored.
  assert.ok(trimTo(1, b.id) >= 1);
  const { manifest, dataDir } = loadManifest(b.id!);
  fs.rmSync(path.join(project, "big.bin"));
  const plan = planRestore(manifest, dataDir);
  assert.deepEqual([plan.damaged, plan.recreate], [[], ["big.bin"]]);
  executeRestore(manifest, dataDir, plan, false);
  assert.equal(fs.statSync(path.join(project, "big.bin")).size, 300_000);
  // The space passed on to it still counts.
  trimTo(1000, null);
  assert.ok(!fs.existsSync(path.join(snapshotDir(), b.id!)));
  // An altered shared copy is refused, not spread.
  const c = snap();
  fs.writeFileSync(path.join(snapshotDir(), c.id!, "data", "app.js"), "evil!\n");
  const d = snap();
  const m = loadManifest(d.id!);
  assert.deepEqual(planRestore(m.manifest, m.dataDir).damaged, ["app.js"]);
});

test("when the promised copy can't be made, the question says so, and stops promising it", async () => {
  const p = path.join(home, "huge");
  fs.mkdirSync(path.join(p, ".git"), { recursive: true });
  fs.writeFileSync(path.join(p, "a.bin"), Buffer.alloc(3 * 1024 * 1024));
  fs.writeFileSync(path.join(tmp, "small.yaml"), "version: 1\nsnapshots:\n  maxFolderMB: 1\n");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "small.db"), policyFile: path.join(tmp, "small.yaml"), agentScan: false, log: () => {} });
  try {
    const ask = async () => ((await request({ port: d.port }, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", session_id: "h", cwd: p, tool_name: "Bash", tool_input: { command: "rm -rf old" } }))).json as any).hookSpecificOutput.permissionDecisionReason as string;
    assert.match(await ask(), /But Urd couldn't save the copy \(folder is over 1 MB\), so it can't be undone/);
    assert.doesNotMatch(await ask(), /saves a copy/);
  } finally {
    await d.close();
  }
});

test("a decoy looks like the real thing, and only root can ask where it is", async () => {
  const b = plantBait(project);
  const text = fs.readFileSync(b.path, "utf8");
  // Without its random values: now and then their letters spell "urd" by chance.
  const fixed = b.markers!.reduce((t, m) => t.replaceAll(m, ""), text).replace(/-prod\.c\w+/, "");
  assert.doesNotMatch(fixed + path.basename(b.path), /urd|bait|decoy|fake|do not/i);
  assert.match(text, /AWS_ACCESS_KEY_ID=AKIA[A-Z2-7]{16}\n/);
  assert.match(text, /AWS_SECRET_ACCESS_KEY=.{40}\n/);
  const exclude = fs.readFileSync(path.join(project, ".git", "info", "exclude"), "utf8");
  assert.ok(!exclude.includes(path.basename(b.path)), "git's exclude file doesn't name it");
  assert.equal((await request(ep, "POST", "/bait", JSON.stringify(b))).status, 200);
  assert.deepEqual((await request(ep, "GET", "/baits")).json, { count: 1 });
  assert.equal((await request(ep, "POST", "/baits/list", "{}")).status, 403);
  const log = JSON.stringify((await request(ep, "GET", "/log?n=50")).json);
  assert.ok(!log.includes(path.basename(b.path)), "nor does the record");
  assert.equal((await request(ep, "POST", "/bait", JSON.stringify({ path: b.path, markers: ["npm"] }))).status, 400);
  assert.ok(touchesBait({ tool_name: "Bash", tool_input: { command: `cat ${path.basename(b.path)}` }, cwd: project }, [b], []));
  assert.equal(touchesBait({ tool_name: "Bash", tool_input: { command: `cat ${path.basename(b.path)}.example.md` }, cwd: project }, [b], []), null);
  assert.ok(packsBait({ tool_name: "Bash", tool_input: { command: "tar czf /tmp/o.tgz ." }, cwd: project }, [b]));
  assert.equal(packsBait({ tool_name: "Bash", tool_input: { command: "tar czf /tmp/o.tgz src" }, cwd: project }, [b]), null);

  // A script reads it without naming it: seen in what it printed, and sending things out then asks.
  assert.equal(decision(await hook("curl https://example.com")), "pass");
  await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cwd: project, tool_use_id: "p1", tool_name: "Bash", tool_response: { stdout: `found:\n${text}`, stderr: "" } }));
  const after_ = (await request(ep, "GET", "/log?n=10")).json as any;
  assert.ok(after_.entries.some((e: any) => e.tool === "Alert" && /has read decoy credentials/.test(e.summary)));
  assert.equal(decision(await hook("curl https://example.com")), "ask");
  // A slash in the key arrives escaped or not.
  assert.ok(baitIn(`x ${b.markers![1]} y`, [b]));
  // Your own canary token.
  fs.writeFileSync(path.join(tmp, "canary"), "aws_access_key_id = AKIAQ1W2E3R4T5Y6U7I8\n");
  const own = plantBait(home, { text: fs.readFileSync(path.join(tmp, "canary"), "utf8") });
  assert.deepEqual(own.markers, ["AKIAQ1W2E3R4T5Y6U7I8"]);
});

test("the sandbox: root-owned settings, and leaving it is Urd's question", async () => {
  const s = (sandboxSettings(defaultPolicy()) as any).sandbox;
  assert.equal(s.enabled, true);
  assert.equal(s.autoAllowBashIfSandboxed, false);
  const paths = s.credentials.files.map((f: any) => f.path);
  assert.ok(paths.includes("~/.aws") && paths.includes("~/.fly"));
  assert.ok(!paths.some((p: string) => /\.env|npmrc/.test(p)), "apps can still read .env, and npm its settings");
  const strict = (sandboxSettings(defaultPolicy(), { strict: true }) as any).sandbox;
  assert.equal(strict.allowUnsandboxedCommands, false);
  assert.ok(strict.credentials.files.some((f: any) => f.path === "**/.env"));

  // Off: nothing to leave.
  assert.equal(sandboxStatus().on, false);
  const call = { tool_name: "Bash", tool_input: { command: "make install", dangerouslyDisableSandbox: true }, cwd: project };
  assert.equal(evaluate(call, defaultPolicy()).decision, "pass");
  turnSandboxOn(defaultPolicy(), false);
  assert.equal(path.dirname(sandboxFile()), path.dirname(process.env.URD_MANAGED_SETTINGS!));
  assert.deepEqual([sandboxStatus().on, sandboxStatus().strict], [true, false]);
  const v = evaluate(call, { ...defaultPolicy(), sandboxOn: true });
  assert.equal(v.decision, "ask");
  assert.equal(v.matches[0]!.ruleId, "outside-sandbox");
  assert.equal(evaluate({ ...call, tool_input: { command: "make install" } }, { ...defaultPolicy(), sandboxOn: true }).decision, "pass");
  assert.equal(evaluate({ tool_name: "Bash", tool_input: { command: "urd sandbox off" }, cwd: project }, defaultPolicy()).decision, "deny");
  assert.equal(turnSandboxOff(), true);
});

test("tidying up old snapshots never keeps an agent waiting, and older ones aren't thrown away early", () => {
  const base = snapshotDir();
  for (const x of fs.readdirSync(base)) fs.rmSync(path.join(base, x), { recursive: true, force: true });
  // As Urd before 0.28 left them: no size kept, and full sizes listed.
  for (let i = 0; i < 40; i++) {
    const d = path.join(base, `2026-12-01T00-00-${String(i).padStart(2, "0")}-old`);
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify({ version: 1, id: "x", for: i, kind: "folder", root: project, created: "", entries: [{ path: "a", type: "file", size: 1e9, mode: 420 }], absent: [] }));
  }
  fs.rmSync(path.join(base, "..", "tidied"), { force: true });
  const r = snap({ maxTotalBytes: 1 });
  assert.equal(r.skipped, undefined);
  assert.equal(fs.readdirSync(base).length, 41, "nothing is removed while the agent waits");
  assert.equal(trimTo(1000, r.id), 0, "and the older ones stay until they're 14 days old");
  assert.equal(fs.readdirSync(base).length, 41);
});
