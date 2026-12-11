// Saved searches that alert you, and exporting what a search finds.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-watch-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });
fs.mkdirSync(process.env.URD_HOME, { recursive: true });

const { startDaemon } = await import("../src/server.js");
const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "l.db"), policyFile: path.join(tmp, "none.yaml"), dataDir: process.env.URD_HOME, keyDir: process.env.URD_HOME, log: () => {}, agentScan: false });
after(() => d.close());
const base = `http://127.0.0.1:${d.port}`;
const post = (p: string, body: unknown) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
const get = (p: string) => fetch(base + p).then((r) => r.json() as Promise<any>);
const hook = (command: string, cwd = "/u/code/shop-api") => post("/hook/claude-code", { hook_event_name: "PreToolUse", session_id: "s", cwd, tool_name: "Bash", tool_input: { command } });
const alerts = async () => (await get("/log?n=200")).entries.filter((e: any) => e.tool === "Alert" && JSON.parse(e.input).kind === "watch");

test("a saved search alerts on a matching call, once a minute at most, and not on others", async () => {
  const w = await post("/watches/add", { query: "deleted project:shop-api" });
  assert.equal(w.status, 200);
  assert.match(w.json.watch.label, /deleting · project: shop-api/);
  await hook("rm -rf build", "/u/code/blog"); // other project
  await hook("ls -la"); // not a deletion
  assert.equal((await alerts()).length, 0);
  await hook("rm -rf build");
  const a = await alerts();
  assert.equal(a.length, 1);
  assert.match(a[0].summary, /Saved search "deleting · project: shop-api": Claude Code in shop-api/);
  await hook("rm -rf dist");
  assert.equal((await alerts()).length, 1, "the second match within a minute is held back");
});

test("saved searches need something to look for, can't repeat, and are listed", async () => {
  assert.equal((await post("/watches/add", { query: "the of and" })).status, 400);
  assert.equal((await post("/watches/add", { query: "Deleted project:shop-api" })).status, 400);
  assert.equal((await get("/watches")).watches.length, 1);
  assert.equal((await get("/status")).watches.length, 1);
});

test("removing a saved search needs the control token: it switches an alert off", async () => {
  const id = (await get("/watches")).watches[0].id;
  assert.equal((await post("/watches/remove", { id })).status, 403);
  const token = fs.readFileSync(path.join(process.env.URD_HOME!, "control-token"), "utf8").trim();
  assert.equal((await post("/watches/remove", { id, token })).json.removed, 1);
  assert.equal((await get("/watches")).watches.length, 0);
});

test("export returns every match with the record's integrity and each entry's fingerprint", async () => {
  for (let i = 0; i < 230; i++) await hook(`echo export-${i}`);
  const x = await get("/export?q=" + encodeURIComponent("export"));
  assert.equal(x.entries.length, 230, "more than one page");
  assert.equal(x.record.intact, true);
  assert.match(x.entries[0].hash, /^[0-9a-f]{64}$/);
  assert.equal(x.entries[0].project, "shop-api");
  assert.equal(x.truncated, false);
});
