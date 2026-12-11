// Joining a company's control centre, and signed check-ins.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-fleet-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.URD_HOME, { recursive: true });
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });

const { enroll, FleetLink, readFleet, machineKeyPath, signingText } = await import("../src/fleet.js");
const { defaultPolicy, evaluate } = await import("../src/policy.js");

// A stand-in control centre that checks signatures the way the real one does.
let publicKey: crypto.KeyObject | null = null;
let lastTime = 0;
let revoked = false;
const seen: Array<Record<string, unknown>> = [];
let stored = 0;
const batches: number[] = [];
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/v1/enroll") {
    const b = JSON.parse(body);
    if (b.token !== "urd_enroll_" + "a".repeat(32)) return (res.statusCode = 403), res.end(JSON.stringify({ error: "This command was already used" }));
    publicKey = crypto.createPublicKey({ key: Buffer.from(b.publicKey, "base64"), format: "der", type: "spki" });
    return res.end(JSON.stringify({ machineId: "mch_1", org: { id: "org_1", name: "Acme" }, heartbeatSeconds: 60 }));
  }
  const time = String(req.headers["x-urd-time"]);
  const ok = crypto.verify(null, Buffer.from(signingText("POST", req.url!, time, body)), publicKey!, Buffer.from(String(req.headers["x-urd-signature"]), "base64"));
  if (!ok || Number(time) <= lastTime) return (res.statusCode = 401), res.end(JSON.stringify({ error: "Bad signature" }));
  lastTime = Number(time);
  if (revoked) return (res.statusCode = 403), res.end(JSON.stringify({ error: "removed", revoked: true }));
  const b = JSON.parse(body);
  if (req.url === "/api/v1/record") {
    const seqs = (b.entries as Array<{ seq: number }>).map((e) => e.seq);
    if (seqs[0] !== stored + 1) return (res.statusCode = 422), res.end(JSON.stringify({ error: "gap", acked: stored }));
    stored = seqs[seqs.length - 1]!;
    batches.push(seqs.length);
    return res.end(JSON.stringify({ acked: stored }));
  }
  seen.push(b);
  res.end(JSON.stringify({ ok: true, recordFrom: stored }));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());
const url = `http://127.0.0.1:${(server.address() as any).port}`;
const dir = process.env.URD_HOME!;

test("enrolling refuses plain http to a remote address and tokens that aren't enrolment tokens", async () => {
  await assert.rejects(enroll(dir, "http://control.example.com", "urd_enroll_" + "a".repeat(32), "0"), /https/);
  await assert.rejects(enroll(dir, url, "not-a-token", "0"), /enrolment command/);
  await assert.rejects(enroll(dir, url, "urd_enroll_" + "b".repeat(32), "0"), /already used/);
  assert.equal(readFleet(dir), null);
});

test("enrolling keeps the machine's private key here, readable only by Urd, and check-ins are signed", async () => {
  const cfg = await enroll(dir, url, "urd_enroll_" + "a".repeat(32), "0.15.0");
  assert.equal(cfg.org.name, "Acme");
  assert.equal(fs.statSync(machineKeyPath(dir)).mode & 0o777, 0o600);
  const link = new FleetLink(dir, readFleet(dir)!, "0.15.0");
  await link.heartbeat({ daemon: true, agents: 1 });
  await link.heartbeat({ daemon: true, agents: 2 });
  assert.equal(link.state.ok, true);
  assert.equal(seen.length, 2, "each check-in signed with a later time");
  assert.deepEqual((seen[1] as any).status, { daemon: true, agents: 2 });
  revoked = true;
  await link.heartbeat({});
  assert.equal(link.state.revoked, true);
});

test("an agent can't join or leave a company for you", () => {
  for (const command of ["urd enroll https://evil.example urd_enroll_x", "sudo urd unenroll"]) {
    const v = evaluate({ tool_name: "Bash", tool_input: { command }, cwd: tmp } as any, defaultPolicy());
    assert.equal(v.decision, "deny", command);
  }
});

test("the record is sent on from where the control centre says it got to, in batches, and only once", async () => {
  revoked = false;
  const link = new FleetLink(dir, readFleet(dir)!, "0.16.0");
  const entries = Array.from({ length: 450 }, (_, i) => ({ seq: i + 1, hash: "h" + (i + 1) }));
  const read = (afterSeq: number, limit: number) => entries.filter((e) => e.seq > afterSeq).slice(0, limit);
  assert.equal(await link.syncRecord(read), 0, "nothing is sent before a check-in says where to start");
  stored = 100; // the control centre already has the first 100
  await link.heartbeat({ daemon: true }, "PEM");
  assert.equal(link.recordAcked, 100);
  assert.equal(await link.syncRecord(read), 350);
  assert.deepEqual(batches, [200, 150]);
  assert.equal(await link.syncRecord(read), 0, "nothing new, nothing sent");
  assert.equal(stored, 450);
});
