// Sprint 4: the local dashboard only shows the record, only to this computer, only with its secret address.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-dash-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(tmp, "home"), { recursive: true });

const { startDaemon } = await import("../src/server.js");
const { startDashboard } = await import("../src/dashboard.js");
const daemon = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "urd", "ledger.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {} });
const dash = await startDashboard({ port: daemon.port });
after(async () => {
  await dash.close();
  await daemon.close();
});

function get(url: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the dashboard needs its secret address and this computer's own address", async () => {
  assert.match(dash.url, /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{20,}\/$/);
  const page = await get(dash.url);
  assert.equal(page.status, 200);
  assert.match(page.body, /Urd/);
  const root = dash.url.replace(/[\w-]+\/$/, "");
  assert.equal((await get(root)).status, 403);
  assert.equal((await get(root + "guess/api/log")).status, 403);
  // A web page that points a domain name at 127.0.0.1 (DNS rebinding) is refused.
  assert.equal((await get(dash.url, { host: "evil.example:80" })).status, 403);
});

/** What a browser sends with a POST from the dashboard page itself. */
const fromPage = () => ({ origin: new URL(dash.url).origin });

test("it relays only read-only questions, and stopping agents is the one change it allows", async () => {
  await fetch(`http://127.0.0.1:${daemon.port}/hook/claude-code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo '<img src=x onerror=alert(1)>'" }, cwd: tmp }),
  });
  const log = JSON.parse((await get(dash.url + "api/log?n=5")).body);
  assert.ok(log.entries.length >= 1);
  assert.equal((await get(dash.url + "api/verify")).status, 200);
  assert.equal((await get(dash.url + "api/public-key")).status, 404);
  assert.equal((await get(dash.url + "api/resume", fromPage(), "POST")).status, 404);
  assert.equal((await get(dash.url + "api/mode", fromPage(), "POST")).status, 404);
  assert.equal((await get(dash.url + "api/freeze", { origin: "https://evil.example" }, "POST")).status, 403);
  assert.equal((await get(dash.url + "api/freeze", {}, "POST")).status, 403, "no Origin: not from the page");
  assert.equal((await get(dash.url + "api/freeze", fromPage(), "POST")).status, 200);
  const st = JSON.parse((await get(dash.url + "api/status")).body);
  assert.equal(st.frozen, true);
});

test("the page never inserts record text as HTML", () => {
  for (const f of ["dashboard/index.html", "dashboard/app.js", "relay/public/glass.js", "relay/public/motion.js", "relay/public/app.js", "relay/public/index.html"]) {
    const page = fs.readFileSync(new URL("../../" + f, import.meta.url), "utf8");
    assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, f);
    assert.doesNotMatch(page, /<script>|\son\w+="/, `${f}: no script inside the page`);
  }
});

test("undo from the dashboard: a preview first, then the files go back, and the undo is recorded", async () => {
  // An earlier test stopped all agents; let them run again.
  const token = fs.readFileSync(path.join(tmp, "urd", "control-token"), "utf8").trim();
  await fetch(`http://127.0.0.1:${daemon.port}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  const file = path.join(tmp, "home", "notes.md");
  fs.writeFileSync(file, "original\n");
  // An agent edits the file (development mode: the daemon saves it first).
  await fetch(`http://127.0.0.1:${daemon.port}/hook/claude-code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: file, content: "oops" }, cwd: path.join(tmp, "home") }),
  });
  fs.writeFileSync(file, "oops\n");
  const log = JSON.parse((await get(dash.url + "api/log?n=10")).body) as { entries: Array<{ seq: number; tool: string }> };
  const write = log.entries.filter((e) => e.tool === "Write").pop()!;
  const plan = JSON.parse((await get(dash.url + `api/undo-plan?seq=${write.seq}`)).body);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.restore, ["notes.md"]);
  assert.equal(fs.readFileSync(file, "utf8"), "oops\n", "a preview changes nothing");
  // Another web page can't trigger it.
  const evil = await fetch(dash.url + "api/undo", { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify({ seq: write.seq }) });
  assert.equal(evil.status, 403);
  const r = await fetch(dash.url + "api/undo", { method: "POST", headers: { ...fromPage(), "content-type": "application/json" }, body: JSON.stringify({ seq: write.seq }) });
  assert.equal(r.status, 200);
  assert.equal(fs.readFileSync(file, "utf8"), "original\n");
  const after = JSON.parse((await get(dash.url + "api/log?n=10")).body) as { entries: Array<{ tool: string; summary: string }> };
  assert.ok(after.entries.some((e) => e.tool === "Undo" && /started on this computer \(reported as the dashboard\)/.test(e.summary)));
});

test("rolling back a whole session undoes every change it made, newest first, and nothing from other sessions", async () => {
  const dir = path.join(tmp, "home", "app");
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, "a.txt"), b = path.join(dir, "b.txt"), c = path.join(dir, "c.txt");
  fs.writeFileSync(a, "a1\n");
  fs.writeFileSync(b, "b1\n");
  fs.writeFileSync(c, "c1\n");
  const edit = async (file: string, text: string, session: string) => {
    await fetch(`http://127.0.0.1:${daemon.port}/hook/claude-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: file, content: text }, cwd: dir, session_id: session }),
    });
    fs.writeFileSync(file, text);
  };
  await edit(a, "a2\n", "bad");
  await edit(b, "b2\n", "bad");
  await edit(a, "a3\n", "bad");
  await edit(c, "c2\n", "good"); // another session: must stay
  const q = `agent=claude-code&session=bad&cwd=${encodeURIComponent(dir)}`;
  const plan = JSON.parse((await get(dash.url + `api/rollback-plan?${q}`)).body);
  assert.equal(plan.steps.length, 3);
  assert.deepEqual(plan.files, ["a.txt", "b.txt"]);
  assert.equal(fs.readFileSync(a, "utf8"), "a3\n", "a preview changes nothing");
  const r = await fetch(dash.url + "api/rollback", { method: "POST", headers: { ...fromPage(), "content-type": "application/json" }, body: JSON.stringify({ agent: "claude-code", session: "bad", cwd: dir }) });
  const out = await r.json() as { undone: number[] };
  assert.equal(out.undone.length, 3);
  assert.equal(fs.readFileSync(a, "utf8"), "a1\n");
  assert.equal(fs.readFileSync(b, "utf8"), "b1\n");
  assert.equal(fs.readFileSync(c, "utf8"), "c2\n", "the other session's change stays");
  // Stop actions pass through the dashboard; resuming doesn't.
  assert.equal((await fetch(dash.url + "api/stop", { method: "POST", headers: { ...fromPage(), "content-type": "application/json" }, body: JSON.stringify({ scope: "project", cwd: dir }) })).status, 200);
  assert.equal((await fetch(dash.url + "api/resume", { method: "POST", headers: fromPage(), body: "{}" })).status, 404);
});

test("the page's own files are served, nothing else is, and it runs no script but its own", async () => {
  for (const f of ["app.js", "app.css", "glass.js", "report.css", "logo.svg", "fonts/geist.woff2", "fonts/geist-mono.woff2"]) assert.equal((await get(dash.url + f)).status, 200, f);
  for (const f of ["../package.json", "src/server.ts", "app.js.map", "dashboard/app.js"]) assert.ok([403, 404].includes((await get(dash.url + f)).status), f);
  const csp = await new Promise<string>((resolve) => http.get(dash.url, (res) => (res.resume(), resolve(String(res.headers["content-security-policy"])))));
  assert.match(csp, /default-src 'none'; script-src 'self'; style-src 'self';/);
  assert.doesNotMatch(csp, /unsafe/);
});

test("the dashboard can end or turn down what lets an agent work, and can't start or approve it", async () => {
  const p = (x: string, b: object) => fetch(dash.url + "api" + x, { method: "POST", headers: { ...fromPage(), "content-type": "application/json" }, body: JSON.stringify(b) });
  assert.equal((await p("/work/end", { id: "none" })).status, 200);
  assert.equal((await p("/work/dismiss", { id: "123" })).status, 200);
  for (const x of ["/work/start", "/work/allow", "/resume", "/trust/start", "/shadow/start", "/mode", "/watches/remove", "/note", "/bait"]) assert.equal((await p(x, {})).status, 404, x);
});

test("the installers copy everything the dashboard page is made of", async () => {
  const src = fs.readFileSync(path.join(process.cwd(), "src", "dashboard.ts"), "utf8");
  const files = [...src.matchAll(/file: "([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(files.includes("relay/public/glass.js") && files.length > 5);
  for (const script of ["install-macos.sh", "install-linux.sh"]) {
    const sh = fs.readFileSync(path.join(process.cwd(), "scripts", script), "utf8");
    for (const dir of new Set(files.map((f) => (f.startsWith("relay/public/") ? "relay/public" : f.split("/")[0]!)))) assert.match(sh, new RegExp(`"\\$SRC_DIR/${dir}"`), `${script} copies ${dir}`);
  }
});

test("movement never sits between you and an answer", () => {
  const read = (f: string) => fs.readFileSync(path.join(process.cwd(), f), "utf8");
  const motion = read("relay/public/motion.js"), app = read("relay/public/app.js");
  assert.doesNotMatch(motion, /fetch\(|XMLHttpRequest|import .* from|navigator\.credentials|indexedDB/, "motion.js only moves things");
  assert.match(motion, /prefers-reduced-motion/);
  assert.doesNotMatch(app, /[^.\w]confirm\(|[^.\w]alert\(/, "no browser pop-ups");
  const answer = app.slice(app.indexOf("async function answer("), app.indexOf("function waitForComputer("));
  assert.ok(answer.indexOf('await reply("reply"') < answer.indexOf("await yes.done()"), "sent first, then the tick");
  const freeze = app.slice(app.indexOf("async function freeze("), app.indexOf("async function resume("));
  assert.doesNotMatch(freeze, /sure\(|settled\(|finished/, "a stop goes out at once");
});
