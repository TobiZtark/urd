/** What the lookout makes of what it sees, and what Urd does with its reports. The real thing, as root: lookout.live.test.ts */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { judgeOpen, keyFile, mayPause, mayStop, runOf, Table, TalkerWatch, type P } from "../src/lookout/see.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-lo-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
for (const d of [process.env.URD_HOME, process.env.URD_USER_HOME]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

const p = (pid: number, ppid: number, args: string, uid = 501): P => ({ pid, ppid, uid, start: "Sun Dec 27 09:00:00 2026", args });
const base = [p(1, 0, "/sbin/launchd", 0), p(10, 1, "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"), p(11, 10, "login -pf me", 0), p(12, 11, "-zsh")];
const look = (list: P[], talk: Array<[number, string]>) => new TalkerWatch().look(new Table([...base, ...list]), talk.map(([pid, service]) => ({ pid, service })), 500).map((t) => [t.name, t.services.join(), t.runs.join(), t.startedBy]);

test("a program that talks to an AI service and runs commands is found; either alone isn't enough", () => {
  const bot = [p(20, 12, "node /w/bot.js"), p(21, 20, "/bin/sh -c git status")];
  assert.deepEqual(look(bot, [[20, "OpenAI"]]), [["bot.js (node)", "OpenAI", "git", null]]);
  assert.deepEqual(look(bot, []), []);
  assert.deepEqual(look([p(20, 12, "node /w/bot.js")], [[20, "OpenAI"]]), []);
  assert.deepEqual(look([p(20, 12, "python3 -m rogue"), p(21, 20, "git push")], [[20, "Groq"]]), [["rogue (python3)", "Groq", "git", null]]);
});

test("what isn't an unknown agent: browsers, agents Urd knows, the system's own programs", () => {
  const shell = (of: number) => p(of + 1, of, "/bin/zsh -c ls");
  for (const args of ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Claude.app/Contents/MacOS/Claude", "claude", "node /x/node_modules/@openai/codex/bin/codex.js", "/Applications/Cursor.app/Contents/MacOS/Cursor"]) assert.deepEqual(look([p(20, 1, args), shell(20)], [[20, "OpenAI"]]), [], args);
  assert.deepEqual(look([p(20, 1, "/usr/libexec/thing", 0), shell(20)], [[20, "OpenAI"]]), []);
});

test("an app whose network part and command part are two programs is one thing", () => {
  const app = "/Applications/Some Editor.app/Contents";
  const l = [p(20, 1, `${app}/MacOS/Some Editor`), p(21, 20, `${app}/Frameworks/Helper --type=net`), p(22, 20, `${app}/Frameworks/Helper --type=host`), p(23, 22, "/bin/zsh -c npm test")];
  assert.deepEqual(look(l, [[21, "Groq"]]), [["Some Editor", "Groq", "npm", null]]);
});

test("one started by an agent Urd knows says so", () => {
  assert.deepEqual(look([p(19, 12, "claude"), p(20, 19, "node bot.js"), p(21, 20, "sh -c ls")], [[20, "OpenAI"]]), [["bot.js (node)", "OpenAI", "ls", "Claude Code"]]);
});

test("only your own programs can be stopped", () => {
  const t = new Table(base);
  const ok = (args: string, uid = 501, pid = 50) => mayStop(p(pid, 1, args, uid), t, 500, [77]);
  assert.equal(ok("node bot.js"), true);
  assert.equal(ok("/Applications/X.app/Contents/MacOS/X"), true);
  for (const a of ["/System/Library/x", "/usr/libexec/x", "/usr/local/lib/urd/node --no-warnings /usr/local/lib/urd/dist/src/cli.js daemon", "-zsh -l".replace("-zsh -l", "/sbin/launchd"), "login -pf me", "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"]) assert.equal(ok(a), false, a);
  assert.equal(ok("node bot.js", 0), false, "root's");
  assert.equal(ok("node bot.js", 200), false, "a system account's");
  assert.equal(ok("node bot.js", 501, 1), false);
  assert.equal(ok("node bot.js", 501, 77), false, "itself");
  assert.notEqual(runOf(p(20, 1, "a")), runOf({ ...p(20, 1, "a"), start: "later" }), "a pid used again isn't the same program");
});

const home = "/Users/me", decoy = "/Users/me/app/.env.old";
const open = (list: P[], pid: number, exe: string, file: string) => judgeOpen({ pid, exe, file }, new Table([...base, ...list]), { home, decoys: new Set([decoy]), minUid: 500, own: [77], urdUid: 400 });

test("who opened it: the program that decided to, not the tool it used", () => {
  const l = [p(20, 12, "node /w/bot.js"), p(21, 20, "/bin/sh -c cat x"), p(22, 21, "cat x")];
  const o = open(l, 22, "/bin/cat", decoy)!;
  assert.deepEqual([o.kind, o.reader, o.program.name, o.agent, o.program.stoppable], ["decoy", "cat", "bot.js (node)", null, true]);
  assert.equal(open([p(19, 12, "claude"), ...l.map((x) => (x.pid === 20 ? { ...x, ppid: 19 } : x))], 22, "/bin/cat", decoy)!.agent, "Claude Code");
});

test("keys: normal readers, backups and you at your own terminal are fine; others aren't", () => {
  const key = home + "/.ssh/id_ed25519", aws = home + "/.aws/credentials";
  assert.equal(open([p(20, 12, "ssh host")], 20, "/usr/bin/ssh", key), null);
  assert.equal(open([p(20, 12, "/opt/homebrew/bin/python3 /opt/homebrew/bin/aws s3 ls")], 20, "/opt/python", aws), null);
  assert.equal(open([p(20, 1, "/System/Library/x/mds", 0)], 20, "/System/Library/x/mds", key), null);
  assert.equal(open([p(20, 12, "cat " + key)], 20, "/bin/cat", key), null, "typed by you");
  assert.equal(open([p(20, 12, "node bot.js"), p(21, 20, "cat " + key)], 21, "/bin/cat", key)!.program.name, "bot.js (node)");
  assert.equal(open([p(20, 12, "python3 up.py")], 20, "/usr/bin/python3", aws)!.kind, "key");
  assert.equal(open([p(20, 12, "node x.js")], 20, "/usr/bin/node", home + "/notes.txt"), null);
  assert.equal(open([p(20, 1, "node x", 400)], 20, "node", decoy), null, "Urd itself");
  // A decoy isn't for anyone.
  assert.equal(open([p(20, 12, "cat x")], 20, "/bin/cat", decoy)!.kind, "decoy");
  assert.ok(keyFile(home + "/.ssh/id_rsa", home));
  for (const f of [home + "/.ssh/id_rsa.pub", home + "/.ssh/known_hosts", "/Users/other/.ssh/id_rsa", home + "/.aws/config"]) assert.equal(keyFile(f, home), null, f);
});

const { startDaemon, controlTokenPath } = await import("../src/server.js");
const { request } = await import("../src/client.js");
let root = true;
fs.writeFileSync(path.join(process.env.URD_HOME, "baits.json"), JSON.stringify([{ path: decoy, markers: ["x".repeat(20)], created: "" }]));
const daemon = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(process.env.URD_HOME, "l.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false, isRoot: () => root } as never);
after(async () => {
  await daemon.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
const post = (p: string, b: unknown) => request({ port: daemon.port }, "POST", p, JSON.stringify(b), 40_000).then((r) => ({ status: r.status, body: r.json as any }));
const status = async () => ((await request({ port: daemon.port }, "GET", "/status")).json as any).lookout;
const alerts = async () => ((await request({ port: daemon.port }, "GET", "/log?n=60")).json as any).entries.filter((e: any) => e.tool === "Alert").map((e: any) => ({ text: e.summary, ...JSON.parse(e.input) }));
const token = () => fs.readFileSync(controlTokenPath(process.env.URD_HOME!), "utf8").trim();
const id = "0123456789abcdef";
const bot = { run: "20:aaaaaaaaaa", id, name: "bot.js (node)", pid: 20, startedBy: null, above: [12], stoppable: true, services: ["OpenAI"], runs: ["git"] };

test("only a process group with nobody else in it is paused: the system can hang up on the rest of the group", () => {
  const g = (pid: number, ppid: number, pgid: number) => ({ ...p(pid, ppid, `prog${pid}`), pgid });
  // An app (20) started the agent (21) in its own group; the agent put one command (23) in a group of its own.
  const t = new Table([g(20, 1, 20), g(21, 20, 20), g(22, 21, 20), g(23, 21, 23), g(24, 23, 23)]);
  assert.deepEqual([...mayPause(t.tree(21), t)], [23, 24]);
  assert.deepEqual([...mayPause(t.tree(20), t)], [20, 21, 22, 23, 24]);
});

test("only root may report, and only root learns where the decoys are", async () => {
  root = false;
  const no = await post("/lookout", { talkers: [bot] });
  assert.equal(no.status, 403);
  assert.doesNotMatch(JSON.stringify(no.body), /env/);
  assert.equal((await status()).on, false);
  root = true;
  assert.deepEqual((await post("/lookout", { files: { on: true }, talkers: [] })).body, { stop: [], decoys: [decoy] });
  assert.equal((await status()).on, true);
});

test("one alert for a program, a stop that needs root or a fingerprint, and it reaches the lookout at once", async () => {
  await post("/lookout", { talkers: [bot] });
  await post("/lookout", { talkers: [bot] });
  let a = (await alerts()).filter((x: any) => x.kind === "unknown-agent");
  assert.equal(a.length, 1);
  assert.match(a[0].text, /bot\.js \(node\) is talking to OpenAI and running commands \(git\)/);
  assert.equal((await post("/lookout/stop", { id: bot.run })).status, 403);
  assert.equal((await post("/lookout/stop", { id: "99:bbbbbbbbbb", token: token() })).status, 400, "only one it reported");
  const held = post("/lookout", { talkers: [bot], wait: true, decoys: `1:${decoy}` });
  await new Promise((r) => setTimeout(r, 300));
  const t = Date.now();
  assert.equal((await post("/lookout/stop", { id: bot.run, token: token() })).status, 200);
  assert.deepEqual((await held).body.stop, [bot.run]);
  assert.ok(Date.now() - t < 1000);
  assert.equal((await status()).programs[0].state, "stopping");
  // Its list can be from just before the stop: that's not the program coming back.
  await post("/lookout", { talkers: [bot], results: [{ run: bot.run, result: "stopped" }] });
  await post("/lookout", { talkers: [bot] });
  assert.ok(!(await alerts()).some((x: any) => /running again/.test(x.text)));
  assert.deepEqual((await status()).programs, []);
  assert.deepEqual((await status()).programs, []);
  // Back again by itself.
  await post("/lookout", { talkers: [{ ...bot, run: "30:cccccccccc" }] });
  a = (await alerts()).filter((x: any) => x.kind === "unknown-agent");
  assert.equal(a.length, 2);
  assert.ok(a.some((x: any) => /running again after you stopped it/.test(x.text)));
  // Fine: gone from the list, and quiet. Not fine any more: it's back.
  assert.equal((await post("/lookout/allow", { id: `talks:${id}` })).status, 403);
  assert.equal((await post("/lookout/allow", { id: `talks:${id}`, token: token() })).status, 200);
  assert.deepEqual((await status()).programs, []);
  assert.equal((await post("/lookout/forget", { id: `talks:${id}`, token: token() })).body.removed, 1);
  assert.equal((await status()).programs.length, 1);
});

test("a decoy or key opened: the alert names the program, not the decoy's place", async () => {
  const program = { ...bot, id: "fedcba9876543210", run: "40:dddddddddd", name: "x.py (python3)" };
  await post("/lookout", { talkers: [], opened: [{ kind: "decoy", file: decoy, reader: "cat", program, agent: null }, { kind: "key", file: "/Users/me/.aws/credentials", reader: "x.py", program, agent: "Claude Code" }] });
  const a = await alerts(), d = a.find((x: any) => x.kind === "decoy-opened"), k = a.find((x: any) => x.kind === "key-opened");
  assert.match(d.text, /^x\.py \(python3\) \(through cat\) opened a decoy/);
  assert.doesNotMatch(JSON.stringify(d), /env\.old/);
  assert.equal(d.program.run, program.run);
  assert.match(k.text, /opened ~\/\.aws\/credentials.*started by Claude Code/);
  assert.equal(k.program, undefined, "Claude Code is stopped the usual way");
  // The same program is then seen talking to an AI service. Its decoy alert can still be answered, and later too, when it's gone.
  await post("/lookout", { talkers: [program] });
  await post("/lookout", { talkers: [] });
  assert.equal((await post("/lookout/allow", { id: "decoy:fedcba9876543210", token: token() })).status, 200);
  assert.deepEqual((await status()).fine.map((f: any) => [f.key, f.name]), [["decoy:fedcba9876543210", program.name]]);
});

test("the files that start it", async () => {
  const { plist, unit } = await import("../src/lookout/service.js");
  const paths = { lib: "/L", node: "/N/node", socket: "/s", home: "/Users/a & b", urdUid: 400, log: "/l" };
  assert.match(plist(paths), /<string>\/Users\/a &amp; b<\/string>/);
  assert.match(unit(paths), /ExecStart=\/N\/node --no-warnings \/L\/dist\/src\/lookout\/main\.js .*"\/Users\/a & b"/);
  assert.match(unit(paths), /CapabilityBoundingSet=CAP_KILL CAP_SYS_PTRACE CAP_SYS_ADMIN CAP_DAC_READ_SEARCH\n/);
});
