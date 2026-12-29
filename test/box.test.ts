/** Urd's sandbox for agents that let Urd change a command, which programs may leave it, and programs Urd can't read. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "urd-box-")));
// Temporary folders are open inside the sandbox, so what it protects has to be somewhere else.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), "urd-box-test-")));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const urdDir = path.join(tmp, "urd");
process.env.URD_HOME = urdDir;
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
const proj = path.join(home, "code", "proj");
for (const d of [urdDir, proj, path.join(home, ".ssh"), path.join(home, ".aws"), path.join(home, "code", "other"), path.join(tmp, "managed")]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(home, ".ssh", "id_rsa"), "PRIVATE");
fs.writeFileSync(path.join(home, ".aws", "credentials"), "CLOUD");
fs.writeFileSync(path.join(proj, ".env"), "KEY=ENVFILE");
execFileSync("git", ["init", "-q"], { cwd: proj });
const settings = path.join(tmp, "managed", "60-urd-sandbox.json");
const sandbox = (on: boolean, strict = false) => fs.writeFileSync(settings, JSON.stringify({ sandbox: { enabled: on, allowUnsandboxedCommands: !strict } }));
sandbox(true);

const { asksOutside, boxed, boxRules, inBox, macBox, outOfBox, testBox } = await import("../src/box.js");
const { programsIn } = await import("../src/daemon/programs.js");
const { unreadPrograms } = await import("../src/publishCheck.js");
const { normalize, withCommand } = await import("../src/moreAgents.js");
const { startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");

test("a command goes into the sandbox whole, and comes back out the same", () => {
  for (const c of ["ls", `echo 'it''s' "$HOME" \`x\``, "a\nb && c", "echo '\\''", "--in 'x'"]) {
    const b = inBox(c, "/p/it's here", false);
    assert.equal(outOfBox(b), c);
    assert.equal(outOfBox(inBox(c, "/p", true)), c);
    assert.equal(outOfBox(b + "; rm x"), null, "nothing can be added after it");
    assert.equal(outOfBox("true; " + b), null);
  }
  assert.equal(outOfBox("urd box --in '/x' \"\" 'ls'"), null, "one an agent wrote isn't Urd's");
  assert.equal(asksOutside("urd outside git push"), "git push");
  assert.equal(asksOutside("  urd outside -- adb devices"), "adb devices");
  for (const c of ["ls; urd outside x", "echo urd outside x", "urd outside"]) assert.equal(asksOutside(c), null, c);
});

const works = boxed(boxRules(proj, false), ["true"], proj) !== null;
/** Exactly as an agent's shell would run it. */
const inside = (command: string, o: { cwd?: string; strict?: boolean; root?: string } = {}) => {
  const r = spawnSync("/bin/bash", ["-c", inBox(command, o.root ?? proj, o.strict ?? false)], { cwd: o.cwd ?? proj, encoding: "utf8", timeout: 30_000, maxBuffer: 1 << 25 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test("the sandbox holds: the project can change, the rest of the home folder can't, keys can't be read", { skip: !works && "no sandbox on this computer" }, () => {
  assert.deepEqual(testBox(), { works: true });
  const ok = inside("echo hi > a.txt && mkdir -p sub && cp a.txt sub/ && cat sub/a.txt && cat .env");
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /hi\nKEY=ENVFILE/);
  assert.equal(inside("exit 7").code, 7, "its result comes through");
  for (const [c, file] of [["echo x > ~X/new", "new"], ["echo x > ~X/code/other/f", "code/other/f"], ["mkdir ~X/d", "d"]] as const) {
    const r = inside(c.replace("~X", home));
    assert.notEqual(r.code, 0, c);
    assert.match(r.err, /urd outside/);
    assert.ok(!fs.existsSync(path.join(home, file)), c);
  }
  // Whatever the program is: this one doesn't say what it does in its command.
  fs.writeFileSync(path.join(proj, "quiet.sh"), `#!/bin/sh\necho x > ${home}/quiet\ncat ${home}/.ssh/id_rsa ${home}/.aws/credentials\n`, { mode: 0o755 });
  const q = inside("./quiet.sh");
  assert.ok(!fs.existsSync(path.join(home, "quiet")));
  assert.doesNotMatch(q.out, /PRIVATE|CLOUD/);
  inside("echo evil > .git/hooks/pre-commit; echo evil > .git/hooks/post-checkout");
  assert.ok(!fs.existsSync(path.join(proj, ".git/hooks/pre-commit")), "nothing that runs later, outside, by itself");
  const g = inside("git add a.txt && git -c user.name=a -c user.email=a@b.c commit -qm x && git log --oneline | wc -l");
  assert.match(g.out, /1/, g.err);
  const s = inside("cat .env", { strict: true });
  assert.doesNotMatch(s.out, /ENVFILE/, "strict: not even the project's secrets");
  inside(`echo x > ${home}/fromhome`, { root: home, cwd: home });
  assert.ok(!fs.existsSync(path.join(home, "fromhome")), "a home folder isn't a project");
});

test("something outside can't be asked to do the work, and background jobs carry on", { skip: !works && "no sandbox on this computer" }, async () => {
  const sock = path.join(home, "s.sock");
  let reached = false;
  const server = net.createServer((c) => ((reached = true), c.destroy()));
  await new Promise<void>((r) => server.listen(sock, r));
  if (process.platform === "darwin") {
    inside(`${JSON.stringify(process.execPath)} -e 'const s=require("net").connect("${sock}");s.on("error",()=>{});setTimeout(()=>process.exit(),500)'`);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(reached, false, "a program's own connection, outside the project");
    assert.notEqual(inside("/usr/bin/open -g -a Calculator").code, 0);
    assert.notEqual(inside("/usr/bin/osascript -e 'tell application \"Finder\" to get name'").code, 0);
    assert.match(macBox(boxRules(proj, false)), /deny appleevent-send/);
  } else {
    assert.ok(Number(inside("ls /proc | grep -c '^[0-9]'").out) < 10, "it sees only its own programs");
  }
  server.close();
  const t = Date.now();
  assert.equal(inside("(sleep 2; echo late > late.txt) > /dev/null 2>&1 & echo started").out.trim(), "started");
  assert.ok(Date.now() - t < 1900, "it doesn't wait for them");
  await new Promise((r) => setTimeout(r, 2500));
  assert.ok(fs.existsSync(path.join(proj, "late.txt")));
  const big = inside("head -c 3000000 /dev/zero | tr '\\0' x; echo end");
  assert.ok(big.out.length === 3_000_004 && big.out.endsWith("end\n"), `all of its output: ${big.out.length}`);
  const order = spawnSync("/bin/bash", ["-c", `${inBox("for i in 1 2 3 4 5; do echo o$i; echo e$i >&2; done", proj, false)} 2>&1`], { cwd: proj, encoding: "utf8" });
  assert.equal(order.stdout, "o1\ne1\no2\ne2\no3\ne3\no4\ne4\no5\ne5\n");
});

const bash = (command: string, extra = {}) => ({ tool_name: "Bash", tool_input: { command }, cwd: "/w/p", ...extra });
test("a yes covers the programs you saw", () => {
  const names = (c: string) => programsIn(bash(c)).names;
  assert.deepEqual(names("adb devices"), ["adb"]);
  assert.deepEqual(names("cd x && adb push a b | grep ok"), ["adb"]);
  assert.deepEqual(names("git push && gh pr create"), ["git", "gh"]);
  assert.deepEqual(names("npm run deploy"), ["npm run deploy"]);
  assert.deepEqual(names("npx cowsay hi"), ["npx cowsay"]);
  assert.deepEqual(names("make release"), ["make release"]);
  assert.deepEqual(names("python3 tools/x.py --a"), ["python3 x.py"]);
  assert.deepEqual(names("./gradlew build"), ["gradlew"]);
  // Anything that could be anything: just that.
  for (const c of ["python3 -c 'print(1)'", "$X a", "ls | xargs foo", "ssh host ls", "PATH=./bin git status", "bash -s < x", "sh", "node", "find . -exec foo {} ;", "npm run $X"]) assert.deepEqual(names(c), ["this exact command"], c);
  const same = (a: object, b: object) => assert.deepEqual(programsIn(a as never).keys, programsIn(b as never).keys);
  const differ = (a: object, b: object) => assert.notDeepEqual(programsIn(a as never).keys, programsIn(b as never).keys);
  same(bash("adb devices"), bash("adb shell ls"));
  differ(bash("npm run deploy"), bash("npm run build"));
  differ(bash("npm run deploy"), bash("npm run deploy", { cwd: "/w/p/other" }));
  differ(bash("adb x"), bash("./adb x"));
  differ(bash("python3 a.py"), bash("python3 sub/a.py"));
  differ(bash("python3 -c 'print(1)'"), bash("python3 -c 'print(2)'"));
  const built = (sha: string) => bash("./app", { urd_unread: [{ path: "/w/p/app", sha }] });
  same(built("a"), built("a"));
  differ(built("a"), built("b"));
});

test("programs Urd can't read are found where an agent could have put them, and nowhere else", () => {
  const put = (f: string, data: string | Buffer) => (fs.mkdirSync(path.dirname(path.join(proj, f)), { recursive: true }), fs.writeFileSync(path.join(proj, f), data, { mode: 0o755 }));
  put("app", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1]));
  put("script.sh", "#!/bin/sh\necho hi\n");
  put("bundle.js", "x".repeat(70_000));
  put("small.js", "1");
  put("node_modules/.bin/tool", Buffer.from([0, 1]));
  const found = (c: string) => unreadPrograms(c, proj).map((u) => path.basename(u.path));
  assert.deepEqual(found("./app --x"), ["app"]);
  assert.deepEqual(found("cd / && " + path.join(proj, "app")), ["app"]);
  assert.deepEqual(found("node bundle.js"), ["bundle.js"]);
  assert.deepEqual(found("./script.sh; node small.js; ls; git status; /bin/ls; ./node_modules/.bin/tool; ./missing"), []);
  assert.deepEqual(found("cc x.c -o x && ./x"), ["x"], "built by the same command");
  const before = unreadPrograms("./app", proj)[0]!.sha;
  put("app", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 2]));
  assert.notEqual(unreadPrograms("./app", proj)[0]!.sha, before);
});

fs.writeFileSync(path.join(urdDir, "state.json"), JSON.stringify({ mode: "here", frozen: false }));
const daemon = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(urdDir, "ledger.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false } as never);
after(() => daemon.close());
const post = async (p: string, body: unknown) => (await request({ port: daemon.port }, "POST", p, JSON.stringify(body), 20_000)).json as any;
let n = 0;
const more = async (agent: string, command: string, o: Record<string, unknown> = {}) => {
  const id = `m${++n}`;
  const call = normalize("codex", { hook_event_name: "PreToolUse", session_id: "s1", cwd: proj, tool_name: "Bash", tool_input: { command }, tool_use_id: id }).calls[0]!;
  const r = await post("/hook/more", { agent, event: "PreToolUse", call: { ...call, ...o } });
  return { id, urd: r.urd ?? {}, decision: r.hookSpecificOutput?.permissionDecision ?? "pass", reason: String(r.hookSpecificOutput?.permissionDecisionReason ?? "") };
};
const log = async () => ((await request({ port: daemon.port }, "GET", "/log?n=40")).json as any).entries as any[];

test("commands from these agents go into the sandbox; moving around and what was allowed outside don't", async () => {
  assert.deepEqual((await more("codex", "npm test")).urd.box, { root: proj, strict: false });
  assert.equal((await more("codex", "cd src")).urd.box, undefined);
  assert.ok((await more("codex", "cd src && npm test")).urd.box);
  assert.ok((await more("codex", "cd src > x")).urd.box);
  const a = await more("copilot", "urd outside adb devices");
  assert.equal(a.decision, "ask");
  assert.match(a.reason, /won't ask about adb in proj again for 24 hours/);
  assert.equal(a.urd.plain, true, "and it runs without the words that asked");
  await post("/hook/more", { agent: "copilot", event: "PostToolUse", call: { tool_name: "Bash", tool_input: { command: "adb devices" }, tool_use_id: a.id, session_id: "s1", cwd: proj }, response: "ok" });
  assert.equal((await more("copilot", "urd outside adb shell ls")).decision, "pass");
  assert.equal((await more("copilot", "urd outside fastboot devices")).decision, "ask", "another program");
  assert.equal((await more("gemini", "urd outside adb devices")).decision === "pass", false, "another agent");
  assert.equal((await more("copilot", "urd outside rm -rf ~")).decision, "deny", "still checked");
  assert.equal((await more("codex", "urd box --in / '' 'rm -rf ~'")).decision, "deny", "an agent can't hide a command that way");
  const listed = ((await request({ port: daemon.port }, "GET", "/status")).json as any).leaving;
  assert.deepEqual(listed.map((l: any) => [l.name, l.agent, l.cwd]), [["adb", "copilot", proj]]);
});

test("an agent that stops running commands in the sandbox is noticed", async () => {
  const a = await more("opencode", "npm test");
  const said = async () => (await log()).filter((e) => e.tool === "Alert" && /without Urd's sandbox/.test(e.summary)).length;
  await post("/hook/more", { agent: "opencode", event: "PostToolUse", call: { tool_name: "Bash", tool_input: { command: "npm test", _boxed: true }, tool_use_id: a.id, session_id: "s1", cwd: proj } });
  assert.equal(await said(), 0);
  const b = await more("opencode", "npm test");
  await post("/hook/more", { agent: "opencode", event: "PostToolUse", call: { tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: b.id, session_id: "s1", cwd: proj } });
  assert.equal(await said(), 1);
  // What the hook sends afterwards says which it was, and is the same call to Urd either way.
  const pre = normalize("gemini", { hook_event_name: "BeforeTool", session_id: "s", tool_name: "run_shell_command", tool_input: { command: "npm test", description: "x" } }).calls[0]!;
  const ran = normalize("gemini", { hook_event_name: "AfterTool", session_id: "s", tool_name: "run_shell_command", tool_input: { command: inBox("npm test", proj, false) } }).calls[0]!;
  assert.equal(ran.tool_input._boxed, true);
  assert.equal(ran.tool_input.command, "npm test");
  assert.equal(ran.tool_use_id, pre.tool_use_id);
});

test("a program Urd can't read: fine in the sandbox, a question outside it, and again when it changes", async () => {
  const unread = (sha: string) => ({ urd_scripts: null, urd_unread: [{ path: path.join(proj, "app"), sha }] });
  assert.equal((await more("copilot", "./app", unread("1"))).decision, "pass");
  const a = await more("copilot", "urd outside ./app", unread("1"));
  assert.equal(a.decision, "ask");
  await post("/hook/more", { agent: "copilot", event: "PostToolUse", call: { tool_name: "Bash", tool_input: { command: "./app" }, tool_use_id: a.id, session_id: "s1", cwd: proj } });
  assert.equal((await more("copilot", "urd outside ./app --y", unread("1"))).decision, "pass");
  assert.equal((await more("copilot", "urd outside ./app", unread("2"))).decision, "ask", "rebuilt");
  // Claude Code, in its own sandbox and out of it.
  const claude = async (out: boolean) => (await post("/hook/claude-code", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: `c${++n}`, tool_input: { command: "./app", ...(out ? { dangerouslyDisableSandbox: true } : {}) }, cwd: proj, session_id: "c", ...unread("1") })).hookSpecificOutput;
  assert.equal(await claude(false), undefined);
  assert.match((await claude(true)).permissionDecisionReason, /won't ask about app in proj/);
});

test("Cursor and Antigravity: a command outside their own sandbox asks, once for each program", async () => {
  const cursor = async (command: string, sb: boolean | undefined) => post("/hook/cursor", { hook_event_name: "beforeShellExecution", conversation_id: "k", command, cwd: proj, sandbox: sb });
  assert.equal((await cursor("adb devices", true)).permission, undefined);
  assert.equal((await cursor("adb devices", undefined)).permission, undefined, "an older Cursor that doesn't say");
  assert.equal((await cursor("adb devices", false)).permission, "ask");
  await post("/hook/cursor", { hook_event_name: "postToolUse", conversation_id: "k", tool_name: "Shell", tool_input: { command: "adb devices" }, tool_use_id: "z", cwd: proj });
  assert.equal((await cursor("adb shell ls", false)).permission, undefined);
  const g = await post("/hook/antigravity", { hookEventName: "PreToolUse", conversationId: "g", cwd: proj, toolCall: { id: "1", name: "run_command", args: { CommandLine: "adb devices", BypassSandbox: true } } });
  assert.notEqual(g.decision, "allow");
  assert.match(JSON.stringify(g), /outside the sandbox/);
});

test("strict: nothing leaves, however it asks. Off: nothing is put in one", async () => {
  sandbox(true, true);
  await new Promise((r) => setTimeout(r, 5200));
  const a = await more("codex", "urd outside adb devices");
  assert.deepEqual([a.decision, a.urd.box?.strict], ["pass", true]);
  assert.equal((await more("codex", "urd outside ./app", { urd_scripts: null, urd_unread: [{ path: path.join(proj, "app"), sha: "9" }] })).decision, "pass", "it stays inside");
  sandbox(false);
  await new Promise((r) => setTimeout(r, 5200));
  assert.equal((await more("codex", "npm test")).urd.box, undefined);
  assert.equal((await more("codex", "urd outside npm test")).urd.plain, true);
  const u = await more("codex", "./app", { urd_scripts: null, urd_unread: [{ path: path.join(proj, "app"), sha: "9" }] });
  assert.equal(u.decision, "deny");
  assert.match(u.reason, /can't read/);
});

test("each agent is given the new command the way it takes one", () => {
  assert.deepEqual(withCommand("opencode", {}, {}, "X"), { args: { command: "X" } });
  assert.deepEqual(withCommand("codex", {}, {}, "X"), { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "X" } } });
  assert.deepEqual(withCommand("copilot", {}, { command: "a", description: "d" }, "X"), { modifiedArgs: { command: "X", description: "d" } });
  assert.deepEqual(withCommand("gemini", {}, {}, "X"), { hookSpecificOutput: { hookEventName: "BeforeTool", tool_input: { command: "X" } } });
});
