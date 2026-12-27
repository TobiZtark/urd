// Stops and rules from a company's control centre: signed, quick, and not for this machine to lift. And Urd on its own, untouched by any of it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-cc-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
const work = path.join(process.env.URD_USER_HOME, "shop");
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(work, "package.json"), "{}");
const dir = process.env.URD_HOME;

const { enroll, FleetLink, readFleet } = await import("../src/fleet.js");
const { verifyCompanyStops, verifyCompanyPolicy } = await import("../src/companyPolicy.js");
const { startDaemon, controlTokenPath } = await import("../src/server.js");
const { request } = await import("../src/client.js");

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
const sign = (doc: string, k = privateKey) => crypto.sign(null, Buffer.from(doc), k).toString("base64");
const org = { id: "org_1", name: "Acme" };
type S = { id: string; machine?: string | null; agent?: string | null; session?: string | null; by?: string; at?: string; note?: string };
const stopsDoc = (version: number, stops: S[], orgId = org.id) => JSON.stringify({ kind: "urd-company-stops", org: orgId, version, stops: stops.map((s) => ({ machine: null, agent: null, session: null, by: "ada@acme.test", at: "2026-12-27T00:00:00Z", note: "", ...s })) });
const policyDoc = (version: number, yaml: string) => JSON.stringify({ kind: "urd-company-policy", org: org.id, version, yaml, publishedAt: "", publishedBy: "ada@acme.test" });

let stops: { doc: string; sig: string; version: number } = { doc: "", sig: "", version: 0 };
let policy = { doc: "", sig: "", version: 0 };
const beats: any[] = [];
const paths: string[] = [];
let left = 0, last = 0, refuse = 0;
const control = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  paths.push(req.url!);
  const say = (s: number, b: unknown) => (res.writeHead(s, { "content-type": "application/json" }), res.end(JSON.stringify(b)));
  if (req.url === "/api/v1/enroll") return say(200, { machineId: "mch_1", org, heartbeatSeconds: 60, policyKey: pem });
  const t = Number(req.headers["x-urd-time"]);
  if (t <= last || refuse-- > 0) return say(409, { error: "Already seen" });
  last = t;
  const b = JSON.parse(body);
  if (req.url === "/api/v1/leave") return left++, say(200, { ok: true });
  if (req.url === "/api/v1/policy") return say(200, policy);
  if (req.url === "/api/v1/heartbeat") return beats.push(b.status), say(200, { ok: true, recordFrom: 1e9, policyVersion: policy.version });
  if (req.url === "/api/v1/orders") {
    const until = Date.now() + 1500;
    while (Date.now() < until && b.stops === stops.version && b.policy === policy.version && !res.destroyed) await new Promise((r) => setTimeout(r, 20));
    return say(200, { stops: stops.version !== b.stops ? stops : null, policyVersion: policy.version });
  }
  say(404, { error: "?" });
});
await new Promise<void>((r) => control.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${(control.address() as any).port}`;
const setStops = (version: number, list: S[]) => { const doc = stopsDoc(version, list); stops = { doc, sig: sign(doc), version }; };
const setPolicy = (version: number, yaml: string) => { const doc = policyDoc(version, yaml); policy = { doc, sig: sign(doc), version }; };

const start = (over: Record<string, unknown> = {}) => startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(dir, "l.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false, isRoot: () => true, settleMs: 30, ...over } as never);
let d: Awaited<ReturnType<typeof start>>;
const post = (p: string, b: unknown) => request({ port: d.port }, "POST", p, JSON.stringify(b), 20_000).then((r) => ({ status: r.status, body: r.json as any }));
const status = async () => (await request({ port: d.port }, "GET", "/status")).json as any;
const run = async (command: string, agent = "claude-code", session = "s1") => {
  const call = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, session_id: session, cwd: work };
  const r = await post(agent === "claude-code" ? "/hook/claude-code" : "/hook/more", agent === "claude-code" ? call : { agent, event: "PreToolUse", call });
  return r.body.hookSpecificOutput?.permissionDecision === "deny" ? r.body.hookSpecificOutput.permissionDecisionReason : r.body.hookSpecificOutput?.permissionDecision ?? "ok";
};
const until = async (what: string, f: () => Promise<unknown>, ms = 6000) => {
  const t0 = Date.now();
  while (!(await f())) {
    if (Date.now() - t0 > ms) assert.fail(`never: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  return Date.now() - t0;
};
const token = () => fs.readFileSync(controlTokenPath(dir), "utf8").trim();
after(async () => {
  await d?.close();
  control.close();
  control.closeAllConnections();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Urd on its own has no company, never calls one, and stops only by its own hand", async () => {
  d = await start();
  assert.equal(await run("npm test"), "ok");
  const s = await status();
  assert.equal(s.company, null);
  await post("/freeze", {});
  assert.match(await run("npm test"), /stopped/i);
  assert.equal((await post("/resume", { token: token() })).body.company, undefined);
  assert.equal(await run("npm test"), "ok");
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual(paths, [], "nothing was sent anywhere");
  await d.close();
});

test("only a list the company signed, for it, and not an older one, is taken", () => {
  const doc = stopsDoc(3, [{ id: "a" }]);
  assert.equal(verifyCompanyStops(doc, sign(doc), pem, org, 2).stops[0]!.id, "a");
  assert.throws(() => verifyCompanyStops(doc, sign(doc, crypto.generateKeyPairSync("ed25519").privateKey), pem, org, 0), /signature/);
  assert.throws(() => verifyCompanyStops(doc, sign(doc), pem, org, 4), /older/);
  assert.throws(() => verifyCompanyStops(stopsDoc(3, [], "org_2"), sign(stopsDoc(3, [], "org_2")), pem, org, 0), /different company/);
  const p = policyDoc(9, "version: 1\n");
  assert.throws(() => verifyCompanyStops(p, sign(p), pem, org, 0), /isn't a list of stops/, "a signed policy can't pass as stops");
  assert.throws(() => verifyCompanyPolicy(doc, sign(doc), pem, org, 1), /isn't a company policy/, "nor the other way round");
  const odd = JSON.stringify({ kind: "urd-company-stops", org: org.id, version: 3, stops: [{ id: "a", agent: 7 }] });
  assert.throws(() => verifyCompanyStops(odd, sign(odd), pem, org, 0), /can't be read/, "a narrow stop doesn't become one for everybody");
});

test("a stop gets here in about a second, and neither sudo, the dashboard nor a restart lifts it", async () => {
  await enroll(dir, url, "urd_enroll_" + "a".repeat(32), "0");
  d = await start();
  assert.equal(await run("npm test"), "ok");
  await post("/work/start", { token: token(), agent: "claude-code", cwd: work, minutes: 60 });
  assert.equal((await status()).work.length, 1);
  await until("it's listening", async () => paths.includes("/api/v1/orders"));
  setStops(1, [{ id: "st1", note: "Laptop lost" }]);
  assert.ok((await until("the stop is here", async () => (await status()).company.stops.length)) < 3000);
  const why = await run("npm test");
  assert.match(why, /Acme has stopped every agent at Acme.*"Laptop lost".*only Acme can lift this/s);
  assert.equal((await status()).work.length, 0, "Let it cook ended");
  assert.equal((await post("/work/start", { token: token(), agent: "claude-code", cwd: work, minutes: 60 })).status, 400);
  const r = await post("/resume", { token: token() });
  assert.equal(r.body.company.stops[0].by, "ada@acme.test");
  assert.match(await run("npm test"), /Acme has stopped/);
  await until("the check-in says so", async () => beats.at(-1)?.stopsVersion === 1);
  await d.close();
  const keep = stops;
  stops = { doc: "", sig: "", version: 1 };
  d = await start();
  assert.match(await run("npm test"), /Acme has stopped/, "from the first moment after a restart");
  // An old list, replayed, doesn't undo it; nor does one someone else signed.
  const none = stopsDoc(5, []);
  stops = { doc: none, sig: sign(none, crypto.generateKeyPairSync("ed25519").privateKey), version: 5 };
  await new Promise((r) => setTimeout(r, 400));
  assert.match(await run("npm test"), /Acme has stopped/);
  await d.close();
  stops = keep;
  setStops(6, []);
  d = await start();
  await until("lifted", async () => (await status()).company.stops.length === 0);
  assert.equal(await run("npm test"), "ok");
});

test("one machine, one agent or one session; a question already waiting is answered no", async () => {
  setStops(7, [{ id: "x", machine: "mch_other" }]);
  await until("it arrived", async () => beats.at(-1)?.stopsVersion === 7);
  assert.equal(await run("npm test"), "ok", "a stop for another machine");
  setStops(8, [{ id: "y", machine: "mch_1", agent: "codex" }]);
  await until("it's here", async () => (await status()).company.stops.length);
  assert.match(await run("npm test", "codex", "c1"), /Codex on this computer/);
  assert.equal(await run("npm test"), "ok");
  setStops(9, [{ id: "z", machine: "mch_1", agent: "claude-code", session: "s2" }]);
  await until("the new one", async () => (await status()).company.stops[0]?.id === "z");
  assert.match(await run("npm test", "claude-code", "s2"), /one session/);
  assert.equal(await run("npm test", "claude-code", "s1"), "ok");
  assert.equal(await run("npm test", "codex", "c1"), "ok");
  setStops(10, []);
  await until("lifted", async () => (await status()).company.stops.length === 0);
});

test("the company can limit Let it cook, turn shadow mode off, and require the sandbox and the lookout", async () => {
  setPolicy(1, "version: 1\nletItCook:\n  maxHours: 2\n");
  await until("the policy is here within seconds", async () => (await status()).company.cook === 2);
  const w = await post("/work/start", { token: token(), agent: "claude-code", cwd: work, minutes: 600 });
  assert.ok(w.body.work.until - Date.now() < 2 * 3_600_000 + 1000, "cut to the most it may be");
  await post("/shadow/start", { token: token(), hours: 2 });
  assert.ok((await status()).shadow);
  setPolicy(2, "version: 1\nletItCook: off\nshadowMode: off\nrequire:\n  sandbox: on\n  lookout: on\n");
  await until("rules are here", async () => (await status()).company.cook === false);
  let s = await status();
  assert.equal(s.work.length, 0);
  assert.equal(s.shadow, null);
  assert.deepEqual(s.company.missing.map((m: any) => m.what), ["sandbox", "lookout"]);
  assert.equal(s.company.blocking, false);
  assert.equal(await run("npm test"), "ok", "only told, unless the company says stop");
  assert.match((await post("/work/start", { token: token(), agent: "claude-code", cwd: work, minutes: 60 })).body.error, /Acme has turned Let it cook off/);
  assert.match((await post("/shadow/start", { token: token(), hours: 2 })).body.error, /Acme has turned shadow mode off/);
  setPolicy(3, "version: 1\nrequire:\n  lookout: on\n  otherwise: stop\n");
  await until("agents don't run without it", async () => (await status()).company.blocking);
  assert.match(await run("npm test"), /requires the lookout to be on.*sudo urd lookout on/s);
  await post("/lookout", { files: { on: true }, talkers: [] });
  assert.equal(await run("npm test"), "ok", "as soon as it's on");
  s = beats.at(-1);
  assert.ok(Array.isArray(s.working) && typeof s.sandbox === "boolean");
  setPolicy(4, "version: 1\nletItCook: sometimes\n");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await status()).company.blocking, false);
  assert.equal(await run("npm test"), "ok", "a policy that can't be read isn't applied");
});

test("requests that cross on the way are sent again, and leaving is said out loud", async () => {
  const link = new FleetLink(dir, readFleet(dir)!, "0");
  refuse = 2;
  assert.equal((await link.post("/api/v1/heartbeat", { status: {} })).ok, true);
  assert.equal(await link.leave(), true);
  assert.equal(left, 1);
});
