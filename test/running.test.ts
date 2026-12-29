/** "Stop and end what's running": the right commands, all of what they started, and nothing else. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-running-"));
const urdDir = path.join(tmp, "urd"), home = path.join(tmp, "home"), proj = path.join(home, "proj"), bin = path.join(tmp, "bin");
process.env.URD_HOME = urdDir;
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
for (const d of [urdDir, proj, bin]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
const { stillRunning, wordsOf, endAll } = await import("../src/running.js");
const { startDaemon } = await import("../src/server.js");
const { request } = await import("../src/client.js");

const START = "Tue Dec 29 12:00:10 2026", T0 = Date.parse(START);
const P = (pid: number, ppid: number, args: string, start = START) => ({ pid, ppid, uid: 501, start, args });
const R = (seq: number, command: string, more = {}) => ({ seq, at: T0 - 500, agent: "claude-code", session: "s", cwd: "/p", project: "p", explain: command, words: wordsOf(command), ...more });
const AGENT = P(10, 1, "claude");
const pids = (r: ReturnType<typeof stillRunning>) => r.map((x) => [x.seq, x.procs.map((p) => p.pid).sort((a, b) => a - b)]);

test("found by what Urd let through, however the agent's shell wraps it", () => {
  const cmd = `echo "it's" && npm run build`;
  for (const [name, args] of [
    ["Claude Code", `/bin/zsh -c source /Users/x/.claude/shell-snapshots/s.sh && eval 'echo "it'"'"'s" && npm run build' && pwd -P >| /tmp/c`],
    ["Codex", `/bin/zsh -lc echo "it's" && npm run build`],
    ["a Mac's ps, with a line break in it", `/bin/bash -c ( trap x EXIT\\012echo "it's" && npm run build\\012)`],
  ] as const) {
    const list = [AGENT, P(20, 10, args), P(21, 20, "npm run build"), P(22, 21, "node /p/node_modules/.bin/vite build")];
    assert.deepEqual(pids(stillRunning([R(1, cmd)], list)), [[1, [20, 21, 22]]], name);
  }
});

test("found when the shell handed over to the last program", () => {
  for (const args of ["npm run dev", "node /opt/homebrew/bin/npm run dev"]) assert.deepEqual(pids(stillRunning([R(1, "cd app && npm run dev")], [AGENT, P(20, 10, args), P(21, 20, "node vite")])), [[1, [20, 21]]], args);
});

test("not the agent, its tool servers, other agents' commands, your own terminal, or anything older", () => {
  const list = [
    AGENT,
    P(11, 10, "node /x/mcp-server.js", "Tue Dec 29 11:00:00 2026"),
    P(12, 10, "bash -c node tools.js"),
    P(30, 1, "/bin/zsh -l"),
    P(31, 30, "/bin/zsh -c npm run build"),
    P(40, 1, "codex"),
    P(41, 40, "/bin/zsh -lc npm run build"),
    P(13, 10, "/bin/zsh -c npm run build", "Tue Dec 29 11:59:00 2026"),
  ];
  assert.deepEqual(stillRunning([R(1, "npm run build"), R(2, "ls")], list), []);
  assert.deepEqual(pids(stillRunning([R(1, "npm run build", { agent: "codex" })], list)), [[1, [41]]]);
  // An agent whose process Urd doesn't recognise by name, but whose hook it saw.
  assert.deepEqual(pids(stillRunning([R(1, "npm run build", { host: 30 })], list)), [[1, [31]]]);
});

const running = new Set<ChildProcess>();
const alive = (pid: number) => { try { process.kill(pid, 0); return !/\sZ|^Z/.test(fs.existsSync(`/proc/${pid}/stat`) ? fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]! : ""); } catch { return false; } };
const until = async (f: () => boolean | Promise<boolean>, ms = 15_000) => { for (const e = Date.now() + ms; Date.now() < e; await new Promise((r) => setTimeout(r, 100))) if (await f()) return true; return false; };

/** A stand-in for an agent: a program called "claude" that runs a command the way Claude Code does. */
const fake = path.join(bin, "claude");
fs.writeFileSync(fake, `const { spawn } = require("node:child_process"); const c = spawn("/bin/bash", ["-c", "eval " + JSON.stringify(process.argv[2]).replace(/\\$/g, "\\\\$") + " && pwd"], { stdio: "ignore" }); console.log(c.pid); setInterval(() => {}, 1000);`);
const agent = async (command: string) => {
  const c = spawn(process.execPath, [fake, command], { cwd: proj, stdio: ["ignore", "pipe", "ignore"] });
  running.add(c);
  const shell = await new Promise<number>((r) => c.stdout!.once("data", (d) => r(Number(String(d).trim()))));
  return { c, shell };
};

fs.writeFileSync(path.join(urdDir, "state.json"), JSON.stringify({ mode: "here", frozen: false }));
const uid = process.getuid!.bind(process);
const start = () => startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(urdDir, "ledger.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false } as never);
let daemon = await start();
after(() => daemon.close());
const post = async (p: string, body: unknown) => (await request({ port: daemon.port }, "POST", p, JSON.stringify(body), 20_000)).json as any;
const get = async (p: string) => (await request({ port: daemon.port }, "GET", p, undefined, 40_000)).json as any;
const pre = (command: string, session = "s1") => post("/hook/claude-code", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: command, tool_input: { command }, cwd: proj, session_id: session });
const last = async () => (await get("/log?n=3")).entries.map((e: any) => e.summary).join("\n");

test("a stop leaves what's running alone and says so; ending it ends all of it, and only what the stop covers", async () => {
  const one = `node -e "setInterval(()=>{},1000)" one`, two = `node -e "setInterval(()=>{},1000)" two`;
  await pre(one, "s1");
  await pre(two, "s2");
  const a = await agent(one), b = await agent(two);
  await post("/stop", { scope: "session", agent: "claude-code", session: "s1", cwd: proj });
  assert.ok(await until(async () => (await get("/status")).running.length === 1), "what's still running shows");
  const [r] = (await get("/status")).running;
  assert.match(r.explain, /one/);
  assert.ok(alive(a.shell) && alive(b.shell), "a stop by itself ends nothing");
  const end = await post("/end-running", {});
  assert.equal(end.found, 1);
  assert.ok(await until(() => !alive(a.shell)));
  assert.ok(alive(b.shell), "the other session's command isn't touched");
  assert.ok(a.c.exitCode === null && a.c.signalCode === null, "nor the agent");
  assert.ok(await until(async () => /Ended 1 running command \(node -e .*one.*\), by the dashboard or command line/s.test(await last())), "it's in the record");
  assert.ok(await until(async () => (await get("/status")).running.length === 0));
  assert.equal((await post("/end-running", {})).found, 0, "nothing without a stop that covers it");
});

test("after a restart it still knows, and when Urd runs as its own user the notifier does it", async () => {
  await daemon.close();
  daemon = await start();
  // From here Urd isn't you.
  process.getuid = () => uid() + 12345;
  try {
    await post("/freeze", {});
    assert.ok(await until(async () => (await get("/status")).running.length === 1));
    const none = await post("/end-running", {});
    assert.equal(none.found, 1);
    assert.ok(none.ones.length >= 1, "the dashboard and command line get the list, and end it themselves");
  } finally {
    process.getuid = uid;
  }
  await endAll((await post("/end-running", {})).ones);
  assert.ok(await until(async () => (await get("/running")).running.length === 0));
});

test("what ignores a polite request, and what it starts meanwhile, is ended for good", async () => {
  const c = spawn("/bin/bash", ["-c", `trap '' TERM; while true; do sleep 0.2 & wait; done`], { stdio: "ignore" });
  running.add(c);
  await new Promise((r) => setTimeout(r, 300));
  const { processes } = await import("../src/running.js");
  const p = (await processes()).find((x) => x.pid === c.pid)!;
  assert.deepEqual(await endAll([{ pid: p.pid, start: "Tue Dec 29 01:00:00 2020" }], 300), { left: 0 });
  assert.ok(alive(c.pid!), "a process that only has the same number isn't it");
  assert.deepEqual(await endAll([p], 600), { left: 0 });
  assert.ok(await until(() => !alive(c.pid!)));
  for (const x of running) x.kill("SIGKILL");
});
