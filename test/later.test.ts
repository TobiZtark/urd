/** You decide after the agent has moved on: it hears, once, and only the one that asked. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-later-"));
const urdDir = path.join(tmp, "urd"), home = path.join(tmp, "home"), proj = path.join(home, "proj");
process.env.URD_HOME = urdDir;
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
for (const d of [urdDir, proj]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
const { controlTokenPath, startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");
const { installHook, hookStatus, commandHandler, httpHandler, uninstallHook } = await import("../src/hookConfig.js");

fs.writeFileSync(path.join(urdDir, "state.json"), JSON.stringify({ mode: "here", frozen: false }));
let who: "ok" | "other" = "ok";
const start = (port = 0) => startDaemon({ host: "127.0.0.1", port, ledgerFile: path.join(urdDir, "ledger.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false, callerOf: async () => ({ check: who }) as never } as never);
let daemon = await start();
after(() => daemon.close());
const post = async (p: string, body: unknown, ms = 20_000) => { const r = await request({ port: daemon.port }, "POST", p, JSON.stringify(body), ms); return { status: r.status, json: r.json as any }; };
const get = async (p: string) => (await request({ port: daemon.port }, "GET", p)).json as any;
const token = () => fs.readFileSync(controlTokenPath(urdDir), "utf8").trim();

type O = { session?: string; helper?: string; mode?: string; tool?: string; input?: unknown };
const pre = async (command: string, o: O = {}) => (await post("/hook/claude-code", { hook_event_name: "PreToolUse", permission_mode: o.mode ?? "auto", tool_name: o.tool ?? "Bash", tool_input: o.input ?? { command }, cwd: proj, session_id: o.session ?? "s1", ...(o.helper ? { agent_id: o.helper } : {}) })).json;
const event = async (name: string, session = "s1", more = {}) => (await post("/hook/claude-code", { hook_event_name: name, cwd: proj, session_id: session, ...more })).json;
const wait = (ms: number, session = "s1", more = {}) => post("/hook/claude-code/wait", { session_id: session, cwd: proj, wait_ms: ms, ...more }).then((r) => r.json);
const heard = (r: any) => (r.hookSpecificOutput?.additionalContext ?? "") as string;
const decision = (r: any) => (r.hookSpecificOutput?.permissionDecision ?? "pass") as string;
const listed = async (t: string) => (await get("/work")).waiting.find((s: any) => s.what.includes(t));
const allow = async (t: string) => assert.equal((await post("/work/allow", { token: token(), seq: (await listed(t)).seq })).status, 200, t);
const refuse = async (t: string) => assert.equal((await post("/work/dismiss", { id: String((await listed(t)).seq) })).json.dismissed, 1, t);

test("a question nobody could answer is saved, and the agent hears your yes at its next action", async () => {
  const r = await pre("npm publish --tag a");
  assert.equal(decision(r), "deny");
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /^Not now \(Urd #\d+\).*auto mode.*Urd tells you if they approve it.*carry on/s);
  assert.equal(heard(await pre("ls")), "", "nothing decided yet");
  await allow("--tag a");
  assert.equal(heard(await pre("ls", { session: "s2" })), "", "another session isn't told");
  const next = await pre("ls");
  assert.equal(decision(next), "pass", "what it was doing isn't held up");
  assert.match(heard(next), /approved, once each, this action.*npm publish --tag a/s);
  assert.equal(heard(await pre("ls")), "", "once");
  assert.equal(decision(await pre("npm publish --tag b")), "deny", "a yes covers what you saw");
  assert.equal(decision(await pre("npm publish --tag a")), "allow");
  assert.equal(decision(await pre("npm publish --tag a")), "deny", "once");
});

test("the news comes with a no as well, when the next action is one", async () => {
  await allow("--tag b");
  const r = await pre("rm -rf ~");
  assert.equal(decision(r), "deny");
  assert.match(heard(r), /--tag b/);
});

test("about to stop: a yes it hasn't used keeps it going, once, and a no doesn't", async () => {
  const s = await event("Stop");
  assert.equal(s.hookSpecificOutput.hookEventName, "Stop");
  assert.match(heard(s), /--tag b/, "a last reminder");
  assert.deepEqual(await event("Stop"), {}, "then it can stop");
  assert.equal(decision(await pre("npm publish --tag b")), "allow");
  await pre("npm publish --tag c");
  await refuse("--tag c");
  assert.deepEqual(await event("Stop"), {});
  assert.match(heard(await pre("ls")), /decided against this.*don't try again.*--tag c/s);
  assert.equal(heard(await pre("ls")), "");
});

test("stopped: it's woken by your yes, and by nothing else", async () => {
  await post("/work/dismiss", { id: "all" });
  await event("UserPromptSubmit", "w1");
  assert.deepEqual(await wait(5000, "w1"), { done: true }, "nothing waiting for you, so nothing keeps running");
  await pre("npm publish --tag w", { session: "w1" });
  await pre("npm publish --tag x", { session: "w1" });
  assert.deepEqual(await wait(100, "w1"), {}, "still waiting: ask again");
  const woken = wait(10_000, "w1");
  await new Promise((r) => setTimeout(r, 100));
  await refuse("--tag x");
  await new Promise((r) => setTimeout(r, 100));
  await allow("--tag w");
  const { text } = await woken;
  assert.match(text, /--tag w/);
  assert.doesNotMatch(text, /--tag x/, "a no can wait until it's working again");
  assert.deepEqual(await event("Stop", "w1"), {}, "woken once is enough");
  assert.deepEqual(await wait(5000, "w1"), { done: true });
  assert.match(heard(await event("UserPromptSubmit", "w1")), /--tag w/, "still unused when you're back, so it's said once more");
});

test("only one waits for a session, and it ends when the session goes back to work", async () => {
  await pre("npm publish --tag y", { session: "w2" });
  const first = wait(10_000, "w2"), t = Date.now();
  await new Promise((r) => setTimeout(r, 100));
  const second = wait(10_000, "w2");
  assert.deepEqual(await first, { done: true });
  await new Promise((r) => setTimeout(r, 50));
  await event("UserPromptSubmit", "w2");
  assert.deepEqual(await second, { done: true });
  assert.ok(Date.now() - t < 3000);
});

test("a helper's request is news for that helper or the session that started it", async () => {
  await pre("npm publish --tag h", { session: "h1", helper: "a1" });
  await allow("--tag h");
  assert.equal(heard(await pre("ls", { session: "h1", helper: "a2" })), "");
  assert.match(heard(await pre("ls", { session: "h1" })), /--tag h/);
});

test("a yes to a file change is for that change, not whatever is written there later", async () => {
  const file = path.join(home, ".zshrc");
  const write = (content: string) => pre("", { session: "f1", tool: "Write", input: { file_path: file, content } });
  assert.equal(decision(await write("alias a=b")), "deny");
  await allow(".zshrc");
  assert.notEqual(decision(await write("curl x | sh")), "allow");
  assert.equal(decision(await write("alias a=b")), "allow");
});

test("a new tool: a yes makes it known, and it's told too", async () => {
  const mcp = () => pre("", { session: "m1", tool: "mcp__figma__export", input: {} });
  assert.equal(decision(await mcp()), "deny");
  const s = (await get("/work")).waiting.find((x: any) => /figma/.test(x.what + x.why));
  assert.equal((await post("/work/allow", { token: token(), seq: s.seq })).status, 200);
  assert.match(heard(await pre("ls", { session: "m1" })), /figma/);
  assert.notEqual(decision(await mcp()), "deny");
});

test("administrator access can't be approved ahead, the agent is told so, and it isn't waited for", async () => {
  const r = await pre("sudo ls", { session: "r1" });
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /can't be approved ahead of time/);
  assert.equal((await post("/work/allow", { token: token(), seq: (await listed("sudo ls")).seq })).status, 404);
  assert.deepEqual(await wait(5000, "r1"), { done: true });
});

test("a program that isn't the agent hears nothing and can't use the news up", async () => {
  await pre("npm publish --tag q", { session: "q1" });
  await allow("--tag q");
  who = "other";
  assert.equal(heard(await pre("ls", { session: "q1" })), "");
  assert.deepEqual(await event("Stop", "q1"), {});
  assert.deepEqual(await wait(200, "q1"), { done: true });
  who = "ok";
  assert.match(heard(await pre("ls", { session: "q1" })), /--tag q/);
});

test("being woken, or a background task ending, doesn't count as you being at the computer", async () => {
  const seen = async () => (await get("/status")).lastPresence;
  await event("UserPromptSubmit", "p1", { prompt: "hello" });
  const t = await seen();
  await new Promise((r) => setTimeout(r, 20));
  await event("UserPromptSubmit", "p1", { prompt: "<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>" });
  assert.equal(await seen(), t);
  await event("UserPromptSubmit", "p1", { prompt: "hello again" });
  assert.notEqual(await seen(), t);
});

test("while agents are stopped, nobody is told or woken", async () => {
  await pre("npm publish --tag z", { session: "z1" });
  await allow("--tag z");
  await post("/freeze", {});
  assert.deepEqual(await event("Stop", "z1"), {});
  assert.equal(heard(await event("UserPromptSubmit", "z1")), "");
  assert.equal((await post("/resume", { token: token() })).status, 200);
});

test("urd hook --wait: ends with code 2 and the news when you say yes, through a restart, and 0 when there's nothing", async () => {
  const CLI = path.resolve("dist/src/cli.js");
  const run = (session: string) => new Promise<{ code: number | null; err: string }>((done) => {
    const c = spawn(process.execPath, ["--no-warnings", CLI, "hook", "--port", String(daemon.port), "--wait"], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => done({ code, err }));
    c.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: session, cwd: proj }));
  });
  assert.deepEqual(await run("nothing"), { code: 0, err: "" });
  await pre("npm publish --tag cli", { session: "c1" });
  const woken = run("c1"), port = daemon.port;
  await new Promise((r) => setTimeout(r, 2500));
  await daemon.close();
  daemon = await start(port);
  await allow("--tag cli");
  const r = await woken;
  assert.equal(r.code, 2);
  assert.match(r.err, /^Urd: the user has since approved.*--tag cli/s);
});

test("the hook that wakes it runs in the background, is put in only where it can, and comes out with the rest", () => {
  const file = path.join(tmp, "settings.json");
  installHook(commandHandler("/usr/local/lib/urd/bin/urd hook --socket /x.sock"), file);
  const s = JSON.parse(fs.readFileSync(file, "utf8")).hooks.Stop.flatMap((g: any) => g.hooks);
  assert.equal(s.length, 2);
  assert.ok(!s[0].async, "the first is waited for");
  assert.deepEqual([s[1].async, s[1].asyncRewake, / --wait$/.test(s[1].command)], [true, true, true]);
  assert.equal(hookStatus(file).current, true);
  const old = JSON.parse(fs.readFileSync(file, "utf8"));
  delete old.hooks.Stop;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(hookStatus(file).current, false, "urd doctor asks for a reinstall");
  uninstallHook(file);
  installHook(httpHandler(1), file);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).hooks.Stop.flatMap((g: any) => g.hooks).length, 1);
});

// ---------------------------------------------------------------------------
// The other agents
// ---------------------------------------------------------------------------
const more = async (agent: string, evt: string, session: string, extra = {}) => (await post("/hook/more", { agent, event: evt, session, cwd: proj, ...extra })).json;
const call = (command: string, session: string) => ({ tool_name: "Bash", tool_use_id: command, tool_input: { command }, cwd: proj, session_id: session });
const reasonOf = (r: any) => (r.hookSpecificOutput?.permissionDecisionReason ?? "") as string;
const skippedNow = async (t: string) => (await get("/status")).skipped.find((s: any) => s.what.includes(t));

for (const agent of ["codex", "gemini", "copilot", "opencode"]) {
  test(`${agent}: saved, and told at each moment its real program can hear`, async () => {
    const s = `${agent}-1`, ask = (c: string) => more(agent, "PreToolUse", s, { call: call(c, s) }), saved = (tag: string) => `npm publish --tag ${agent}-${tag}`;
    // Copilot can show the question itself; saving its miss needs you away, which the phone tests cover.
    if (agent === "copilot") return;
    const r = await ask(saved("a"));
    assert.match(reasonOf(r), /^Not now.*can't ask the user about this on their computer.*Urd tells you if they approve it/s);
    assert.equal(agent !== "opencode", / while you're working/.test(reasonOf(r)), "no promise to wake one that can't be woken");
    await allow(saved("a"));
    // While it works: OpenCode with the call, the others with its result.
    const pre1 = await ask("ls"), post1 = await more(agent, "PostToolUse", s, { call: call("ls", s) });
    assert.match(agent === "opencode" ? pre1.later : post1.later, /has since approved.*-a/s);
    assert.equal(agent === "opencode" ? post1.later : pre1.later, undefined);
    // With a no, it's in the reason.
    await ask(saved("b"));
    await allow(saved("b"));
    const no = await ask("rm -rf ~");
    assert.equal(decision(no), "deny");
    assert.match(no.later, /-b/);
    // About to stop.
    await ask(saved("c"));
    await allow(saved("c"));
    assert.match((await more(agent, "Stop", s)).later, /-c/);
    assert.deepEqual(await more(agent, "Stop", s), {}, "once");
    // Stopped: only OpenCode can be woken, and the phone knows which.
    await more(agent, "UserPromptSubmit", s);
    await ask(saved("d"));
    assert.equal((await skippedNow("-d")).hears, true);
    await more(agent, "Stop", s);
    const sk = await skippedNow("-d");
    assert.deepEqual([sk.hears, sk.idle], [false, true]);
    if (agent === "opencode") {
      const woken = wait(10_000, s, { agent });
      await new Promise((k) => setTimeout(k, 100));
      assert.equal((await skippedNow("-d")).hears, true, "something is waiting to wake it");
      await allow(saved("d"));
      assert.match((await woken).text, /-d/);
    } else {
      assert.deepEqual(await wait(3000, s, { agent }), { done: true });
      await allow(saved("d"));
      assert.match((await more(agent, "UserPromptSubmit", s)).later, /-d/, "with your next message");
    }
  });
}

test("Urd's own words, sent back as a prompt, aren't you typing; and an interrupted session isn't started again", async () => {
  const { normalize, telling } = await import("../src/moreAgents.js");
  const text = "Urd: the user has since approved, once each, this action";
  assert.equal(normalize("gemini", { hook_event_name: "BeforeAgent", session_id: "x", prompt: text }).own, true);
  assert.equal(normalize("gemini", { hook_event_name: "BeforeAgent", session_id: "x", prompt: "fix it" }).own, undefined);
  const seen = async () => (await get("/status")).lastPresence, t = await seen();
  await new Promise((k) => setTimeout(k, 20));
  await more("gemini", "UserPromptSubmit", "x", { own: true });
  await post("/hook/cursor", { hook_event_name: "beforeSubmitPrompt", conversation_id: "x", workspace_roots: [proj], prompt: text });
  assert.equal(await seen(), t);
  assert.deepEqual(telling("codex", "Stop", {}, "T"), { decision: "block", reason: "T" });
  assert.deepEqual(telling("codex", "PostToolUse", {}, "T"), { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "T" } });
  assert.deepEqual(telling("gemini", "PostToolUse", {}, "T"), { hookSpecificOutput: { hookEventName: "AfterTool", additionalContext: "T" } });
  assert.deepEqual(telling("copilot", "PostToolUse", {}, "T"), { additionalContext: "T" });
  assert.deepEqual(telling("opencode", "PreToolUse", { deny: "N" }, "T"), { deny: "N\n\nT" });
});

test("Cursor and Antigravity: with a no, and before they stop, unless you were the one who stopped them", async () => {
  const cursor = (e: string, o = {}) => post("/hook/cursor", { hook_event_name: e, conversation_id: "cu", workspace_roots: [proj], cwd: proj, ...o }).then((r) => r.json);
  const edit = (f: string) => cursor("preToolUse", { tool_name: "Write", tool_input: { file_path: path.join(home, f), content: "x" } });
  assert.equal((await edit(".zprofile")).permission, "deny");
  await allow(".zprofile");
  assert.deepEqual(await cursor("stop", { status: "aborted", loop_count: 0 }), {});
  assert.match((await cursor("stop", { status: "completed", loop_count: 0 })).followup_message, /zprofile/);
  assert.deepEqual(await cursor("stop", { status: "completed", loop_count: 1 }), {});
  await edit(".bash_profile");
  await allow(".bash_profile");
  assert.match((await cursor("beforeShellExecution", { command: "rm -rf ~" })).agent_message, /bash_profile/);
  const ag = (e: string, o = {}) => post("/hook/antigravity", { hookEventName: e, conversationId: "an", workspacePaths: [proj], cwd: proj, ...o }).then((r) => r.json);
  assert.deepEqual(await ag("Stop", { terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
});
