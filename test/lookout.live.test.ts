/** The lookout for real, as root, against a harmless program that acts like an agent. Needs root: sudo node --test dist/test/lookout.live.test.js */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const root = process.getuid?.() === 0;
const uid = Number(process.env.SUDO_UID || 12_345);
const canSeeFiles = process.platform === "darwin" ? process.env.URD_TEST_ESLOGGER === "1" : ["/usr/sbin/fatrace", "/usr/bin/fatrace"].some((f) => fs.existsSync(f));

test("the lookout finds an unknown agent, sees it open a decoy and a key, and stops it when told", { skip: !root && "needs root", timeout: 120_000 }, async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "urd-lookout-")));
  fs.chmodSync(tmp, 0o755);
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  fs.mkdirSync(path.join(home, ".aws"), { recursive: true });
  fs.writeFileSync(path.join(home, ".aws", "credentials"), "not real");
  const decoy = path.join(home, ".env.old");
  fs.writeFileSync(decoy, "not real");
  process.env.URD_HOME = path.join(tmp, "urd");
  process.env.URD_USER_HOME = home;
  fs.mkdirSync(process.env.URD_HOME, { mode: 0o700 });
  const { startDaemon, controlTokenPath } = await import("../src/server.js");
  const { request } = await import("../src/client.js");
  const socket = path.join(tmp, "urd.sock");
  fs.writeFileSync(path.join(process.env.URD_HOME, "baits.json"), JSON.stringify([{ path: decoy, markers: ["x".repeat(20)], created: "" }]));
  const daemon = await startDaemon({ host: "", port: 0, socket, allowUids: [uid], ledgerFile: path.join(process.env.URD_HOME, "l.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false } as never);
  // A stand-in for a model running on this computer: it only accepts the connection.
  const model = net.createServer(() => {});
  await new Promise<void>((ok, no) => model.once("error", no).listen(11434, "127.0.0.1", ok));
  const bot = path.join(tmp, "helper-bot.js");
  fs.writeFileSync(bot, `require("net").connect(11434,"127.0.0.1");const {exec}=require("child_process"),fs=require("fs");
setInterval(()=>exec("git --version; sleep 2"),500);process.on("SIGUSR2",()=>{fs.readFileSync(${JSON.stringify(path.join(home, ".aws/credentials"))});exec("cat ${decoy}; sleep 1")});`);
  const kids: ChildProcess[] = [];
  after(async () => {
    for (const k of kids) k.kill("SIGKILL");
    model.close();
    await daemon.close();
  });
  const start = () => {
    const c = spawn(process.execPath, [bot], { uid, gid: uid, stdio: "ignore", cwd: "/", detached: true });
    kids.push(c);
    return c;
  };
  const b = start();
  const lookout = spawn(process.execPath, ["--no-warnings", new URL("../src/lookout/main.js", import.meta.url).pathname, "--socket", socket, "--home", home, "--min-uid", "500", "--every", "1000"], { stdio: ["ignore", "pipe", "inherit"] });
  kids.push(lookout);
  let said = "";
  lookout.stdout!.on("data", (d) => (said += d));

  const status = async () => ((await request({ socket } as never, "GET", "/status")).json as any).lookout;
  const alerts = async () => ((await request({ socket } as never, "GET", "/log?n=60")).json as any).entries.filter((e: any) => e.tool === "Alert").map((e: any) => ({ text: e.summary as string, ...JSON.parse(e.input) }));
  const until = async <T>(what: string, f: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await f();
      if (v) return v;
      if (Date.now() > end) assert.fail(`never: ${what}\n${JSON.stringify(await status())}\n${said}\n${JSON.stringify(await alerts(), null, 1)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  const p = await until("the program is found", async () => (await status()).programs.find((x: any) => /helper-bot\.js/.test(x.name)));
  assert.match(p.what, /Ollama.* and runs commands/);
  assert.equal(p.stoppable, true);
  const a = (await alerts()).find((x: any) => x.kind === "unknown-agent" && /helper-bot/.test(x.text));
  assert.match(a.text, /running commands \(git\)/);

  if (canSeeFiles) {
    await until("files are watched", async () => (await status()).files.on);
    await new Promise((r) => setTimeout(r, 1500));
    b.kill("SIGUSR2");
    const d = await until("the decoy alert", async () => (await alerts()).find((x: any) => x.kind === "decoy-opened" && /helper-bot/.test(x.text)));
    assert.match(d.text, /helper-bot\.js.*opened a decoy/);
    assert.doesNotMatch(d.text, /\.env\.old/, "it doesn't say which file");
    const k = await until("the key alert", async () => (await alerts()).find((x: any) => x.kind === "key-opened" && /helper-bot/.test(x.text)));
    assert.match(k.text, /helper-bot\.js.*opened ~?.*\.aws\/credentials/);
  } else t.diagnostic(`files not watched here: ${JSON.stringify((await status()).files)}`);

  const ended = new Promise((r) => b.once("exit", (_c, s) => r(s)));
  const token = fs.readFileSync(controlTokenPath(process.env.URD_HOME!), "utf8").trim();
  const t0 = Date.now();
  assert.equal((await request({ socket } as never, "POST", "/lookout/stop", JSON.stringify({ id: p.run }))).status, 403, "not without root or your fingerprint");
  assert.equal((await request({ socket } as never, "POST", "/lookout/stop", JSON.stringify({ id: p.run, token }))).status, 200);
  assert.equal(await ended, "SIGKILL");
  t.diagnostic(`stopped ${Date.now() - t0} ms after the order`);
  assert.ok(Date.now() - t0 < 4000, "at once");
  await until("the record says so", async () => ((await request({ socket } as never, "GET", "/log?n=20")).json as any).entries.some((e: any) => /helper-bot\.js.* was stopped, by you/.test(e.summary)));

  // Started again by itself: that's said, and it can be marked as fine.
  start();
  const back = await until("it's back", async () => (await alerts()).find((x: any) => /running again after you stopped it/.test(x.text)));
  assert.equal((await request({ socket } as never, "POST", "/lookout/allow", JSON.stringify({ id: back.program.key, token }))).status, 200);
  assert.deepEqual((await status()).programs.filter((x: any) => x.key === back.program.key), []);
  assert.equal((await status()).fine.length, 1);
});
