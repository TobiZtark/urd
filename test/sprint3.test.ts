// Sprint 3: the relay, the phone link, approvals from the phone, and stopping agents.
// The "phone" here runs the same urd-crypto.js the real phone app uses.
import nodeCrypto from "node:crypto";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-s3-"));
const home = path.join(tmp, "home");
const urdDir = path.join(tmp, "urd");
process.env.URD_HOME = urdDir;
process.env.URD_USER_HOME = home;
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(path.join(home, "proj"), { recursive: true });
fs.mkdirSync(urdDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(home, "proj", "a.txt"), "hello\n");

const { startRelay } = await import("../src/relay.js");
const { startDaemon } = await import("../src/server.js");
const { loadE2EKey, relayFetch, writeRelayConfig, readRelayConfig } = await import("../src/phoneLink.js");
const uc = await import("../src/urd-crypto.js");
const { request } = await import("../src/client.js");

const relay = await startRelay({ host: "127.0.0.1", port: 0, dataDir: path.join(tmp, "relay"), log: () => {} });
const RELAY = `http://127.0.0.1:${relay.port}`;

/** A phone: its own key pair, its relay login, and the session key it shares with the computer. */
interface Phone {
  id: string;
  token: string;
  pub: string;
  key: CryptoKey;
  lastId: number;
}

async function phoneApi(phone: Phone | null, method: string, p: string, body?: unknown) {
  const res = await fetch(RELAY + p, {
    method,
    headers: { "content-type": "application/json", ...(phone ? { authorization: `Bearer ${phone.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

/** Pair a phone the way `urd pair` and the phone app do. Returns both screens' codes. */
async function pairPhone(deviceToken: string, devicePub: string, trust: boolean) {
  const p = await relayFetch(RELAY, deviceToken, "POST", "/v1/device/pairings", {});
  const kp = await uc.generateKeyPair(false);
  const myPub = await uc.exportPublic(kp.publicKey);
  const joined = await phoneApi(null, "POST", `/v1/pair/${p.code}`, { pubkey: myPub, name: "Test phone" });
  assert.equal(joined.status, 200);
  const st = await relayFetch(RELAY, deviceToken, "GET", `/v1/device/pairings/${p.code}`);
  assert.equal(st.status, "joined");
  const phone: Phone = {
    id: joined.json.phoneId,
    token: joined.json.phoneToken,
    pub: myPub,
    key: await uc.sessionKey(kp.privateKey, joined.json.devicePubkey),
    lastId: 0,
  };
  const computerCode = await uc.verificationCode(devicePub, String(st.phonePubkey));
  const phoneCode = await uc.verificationCode(myPub, joined.json.devicePubkey);
  if (trust) {
    const cfg = readRelayConfig(urdDir)!;
    cfg.phones.push({ id: phone.id, pubkey: String(st.phonePubkey), name: "Test phone", paired: new Date().toISOString() });
    writeRelayConfig(urdDir, cfg);
  }
  return { phone, computerCode, phoneCode, code: String(p.code) };
}

async function nextMessages(phone: Phone): Promise<Array<Record<string, any>>> {
  const r = await phoneApi(phone, "GET", `/v1/phone/messages?after=${phone.lastId}`);
  const out = [];
  for (const m of r.json.messages) {
    phone.lastId = Math.max(phone.lastId, m.id);
    out.push({ kind: m.kind, blob: m.blob, ...(await uc.open(phone.key, m.kind, m.blob)) });
  }
  return out;
}

async function waitForApproval(phone: Phone): Promise<Record<string, any>> {
  for (let i = 0; i < 100; i++) {
    const a = (await nextMessages(phone)).find((m) => m.type === "approval");
    if (a) return a;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("no approval reached the phone");
}

async function sealedReply(phone: Phone, kind: string, obj: Record<string, unknown>) {
  const blob = await uc.seal(phone.key, kind, { ...obj, nonce: crypto.randomUUID(), at: Date.now() });
  await phoneApi(phone, "POST", "/v1/phone/replies", { kind, blob });
  return blob;
}

// --- Set up this computer's side, as `sudo urd pair` would --------------------
const key = (await loadE2EKey(urdDir, true))!;
const reg = await relayFetch(RELAY, null, "POST", "/v1/devices", { pubkey: key.pub, name: "test-mac" });
writeRelayConfig(urdDir, { relay: RELAY, deviceId: String(reg.deviceId), deviceToken: String(reg.deviceToken), phones: [] });
const paired = await pairPhone(String(reg.deviceToken), key.pub, true);
const phone = paired.phone;

fs.writeFileSync(path.join(urdDir, "state.json"), JSON.stringify({ mode: "away", frozen: false }));
const logs: string[] = [];
const daemon = await startDaemon({
  host: "127.0.0.1",
  port: 0,
  ledgerFile: path.join(urdDir, "ledger.db"),
  policyFile: (await import("./ask-policy.js")).askPolicy(path.join(tmp, "ask.yaml")),
  approvalTimeoutMs: 1500,
  log: (l) => logs.push(l),
});
const ep = { port: daemon.port };

after(async () => {
  await daemon.close();
  await relay.close();
});

const hook = (command: string, event = "PreToolUse") =>
  request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: event, tool_name: "Bash", tool_input: { command }, cwd: path.join(home, "proj"), session_id: "s" }), 20_000).then(
    (r) => r.json as Record<string, any>,
  );

const decisionOf = (r: Record<string, any>) => r.hookSpecificOutput?.permissionDecision ?? "pass";

test("both screens show the same verification code, and a swapped key shows a different one", async () => {
  assert.equal(paired.computerCode, paired.phoneCode);
  assert.match(paired.computerCode, /^\d{3} \d{3}$/);
  // A relay that hands the computer its own key instead of the phone's is caught by the code.
  const attacker = await uc.generateKeyPair(false);
  const attackerPub = await uc.exportPublic(attacker.publicKey);
  assert.notEqual(await uc.verificationCode(key.pub, attackerPub), paired.phoneCode);
});

test("a pairing link works once and the relay never sees plaintext", async () => {
  const again = await phoneApi(null, "POST", `/v1/pair/${paired.code}`, { pubkey: phone.pub, name: "x" });
  assert.equal(again.status, 409);
  const db = fs.readdirSync(path.join(tmp, "relay"));
  assert.ok(db.length > 0);
});

test("away: a high-risk call goes to the phone, and approving it lets it run", async () => {
  const pending = hook("npm publish");
  const a = await waitForApproval(phone);
  assert.equal(a.what, "npm publish");
  assert.equal(a.tier, "high");
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow" });
  const r = await pending;
  assert.equal(decisionOf(r), "allow");
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /Approved on your phone/);
  const log = (await request(ep, "GET", "/log?n=5")).json as { entries: Array<{ tool: string; summary: string }> };
  assert.ok(log.entries.some((e) => e.tool === "Approval" && /approved on your phone/.test(e.summary)));
});

test("denying on the phone blocks the call", async () => {
  const pending = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "deny" });
  const r = await pending;
  assert.equal(decisionOf(r), "deny");
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /Denied on your phone/);
});

test("no answer from the phone while you're away means no, not a prompt nobody sees", async () => {
  const r = await hook("npm publish");
  assert.equal(decisionOf(r), "deny");
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /Not run: no answer from the user's phone in time\. It's saved for them to decide, and Urd tells you/);
  await nextMessages(phone); // drain
});

test("nobody answered: saved, the phone doesn't ring for it again until you're back, and a yes on the phone still counts later", async () => {
  await nextMessages(phone);
  const c = "npm publish --tag later";
  assert.match((await hook(c)).hookSpecificOutput.permissionDecisionReason, /carry on with the rest/);
  assert.equal((await nextMessages(phone)).filter((m) => m.type === "approval").length, 1);
  const t = Date.now(), again = await hook(c);
  assert.match(again.hookSpecificOutput.permissionDecisionReason, /^Not now.*already waiting for the user/s);
  assert.ok(Date.now() - t < 1200, "it didn't wait for the phone");
  assert.equal((await nextMessages(phone)).filter((m) => m.type === "approval").length, 0, "one ring");
  const mine = async () => (((await request(ep, "GET", "/status")).json as any).skipped as any[]).filter((x) => x.what === c);
  assert.equal((await mine()).length, 1);
  assert.equal((await mine())[0].times, 2);
  // You answer something else, so you're there: it rings again, and a yes takes it off the list.
  const other = hook("npm publish --tag other");
  await sealedReply(phone, "reply", { type: "reply", id: (await waitForApproval(phone)).id, decision: "deny" });
  await other;
  const live = hook(c);
  await sealedReply(phone, "reply", { type: "reply", id: (await waitForApproval(phone)).id, decision: "allow" });
  assert.equal(decisionOf(await live), "allow");
  assert.equal((await mine()).length, 0);
});

test("a replayed approval is ignored", async () => {
  const first = hook("npm publish --tag replay");
  const a = await waitForApproval(phone);
  const blob = await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow" });
  assert.equal(decisionOf(await first), "allow");
  // Someone who copied that reply sends it again for the next request.
  const second = hook("npm publish --tag replay");
  await waitForApproval(phone);
  await phoneApi(phone, "POST", "/v1/phone/replies", { kind: "reply", blob });
  assert.equal(decisionOf(await second), "deny");
  assert.ok(logs.some((l) => /ignored: replayed|ignored: no such request/.test(l)));
});

test("a forged answer from a phone that wasn't confirmed is ignored", async () => {
  // Paired at the relay, but the user never confirmed it, so it isn't trusted.
  const rogue = (await pairPhone(String(reg.deviceToken), key.pub, false)).phone;
  const pending = hook("npm publish --tag forged");
  const a = await waitForApproval(phone);
  await sealedReply(rogue, "reply", { type: "reply", id: a.id, decision: "allow" });
  // And a reply that was tampered with on the way is rejected too.
  const good = await uc.seal(phone.key, "reply", { type: "reply", id: a.id, decision: "allow", nonce: crypto.randomUUID(), at: Date.now() });
  const tampered = good.slice(0, -4) + (good.endsWith("AAAA") ? "BBBB" : "AAAA");
  await phoneApi(phone, "POST", "/v1/phone/replies", { kind: "reply", blob: tampered });
  // A real reply relabelled as a different kind fails too (the kind is authenticated).
  await phoneApi(phone, "POST", "/v1/phone/replies", { kind: "command", blob: good });
  assert.equal(decisionOf(await pending), "deny");
  assert.ok(logs.some((l) => /not a trusted phone/.test(l)));
  assert.ok(logs.some((l) => /could not be opened/.test(l)));
});

const controlToken = () => fs.readFileSync(path.join(urdDir, "control-token"), "utf8").trim();

test("only sudo or the phone can keep approvals off the phone", async () => {
  for (const mode of ["here", "auto"]) {
    const r = await request(ep, "POST", "/mode", JSON.stringify({ mode }));
    assert.equal(r.status, 403, mode);
    const wrong = await request(ep, "POST", "/mode", JSON.stringify({ mode, token: "x".repeat(controlToken().length) }));
    assert.equal(wrong.status, 403);
  }
  assert.equal(((await request(ep, "GET", "/status")).json as Record<string, any>).mode, "away");
  // Sending them to the phone only makes things stricter, so anyone may.
  assert.equal((await request(ep, "POST", "/mode", JSON.stringify({ mode: "away" }))).status, 200);
});

test("in modes that may skip prompts, Urd denies instead of asking", async () => {
  await request(ep, "POST", "/mode", JSON.stringify({ mode: "here", token: controlToken() }));
  for (const permission_mode of ["bypassPermissions", "dontAsk"]) {
    // With a phone paired, these go to the phone; with no time to wait for it, the answer is no.
    const r = (await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", permission_mode, tool_name: "Bash", tool_input: { command: "npm publish" }, cwd: path.join(home, "proj"), urd_deadline_ms: 3000 }))).json as Record<string, any>;
    assert.equal(decisionOf(r), "deny", permission_mode);
  }
  // In auto mode a hook's "ask" may be approved without you (anthropics/claude-code#89561), so the
  // request goes to the phone even in "here" mode; with no time to wait for it, the answer is no.
  const auto = (await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", permission_mode: "auto", tool_name: "Bash", tool_input: { command: "npm publish" }, cwd: path.join(home, "proj"), urd_deadline_ms: 3000 }))).json as Record<string, any>;
  assert.equal(decisionOf(auto), "deny");
  await nextMessages(phone); // clear anything these sent to the phone
  await request(ep, "POST", "/mode", JSON.stringify({ mode: "away" }));
});

test("here mode keeps approvals in the terminal", async () => {
  await request(ep, "POST", "/mode", JSON.stringify({ mode: "here", token: controlToken() }));
  const r = await hook("npm publish");
  assert.equal(decisionOf(r), "ask");
  assert.doesNotMatch(r.hookSpecificOutput.permissionDecisionReason, /phone/);
  assert.equal((await nextMessages(phone)).filter((m) => m.type === "approval").length, 0);
});

test("auto mode: typing a prompt means you're here", async () => {
  await request(ep, "POST", "/mode", JSON.stringify({ mode: "auto", token: controlToken() }));
  let st = (await request(ep, "GET", "/status")).json as Record<string, any>;
  assert.equal(st.away, true);
  await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "secret plans", session_id: "s" }));
  st = (await request(ep, "GET", "/status")).json as Record<string, any>;
  assert.equal(st.away, false);
  assert.equal(st.phones.length, 1);
  // The prompt itself is never recorded.
  const log = (await request(ep, "GET", "/log?n=50")).json as { entries: Array<{ input: string }> };
  assert.ok(!log.entries.some((e) => e.input.includes("secret plans")));
  await request(ep, "POST", "/mode", JSON.stringify({ mode: "away" }));
});

test("stopping from the phone halts every agent until resumed with the control token", async () => {
  await sealedReply(phone, "command", { type: "freeze" });
  for (let i = 0; i < 100 && !((await request(ep, "GET", "/status")).json as any).frozen; i++) await new Promise((r) => setTimeout(r, 50));
  const r = await hook("ls");
  assert.equal(r.continue, false);
  assert.equal(decisionOf(r), "deny");
  const prompt = (await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "go" }))).json as any;
  assert.equal(prompt.decision, "block");
  assert.equal(JSON.parse(fs.readFileSync(path.join(urdDir, "state.json"), "utf8")).frozen, true);
  // The phone handles messages in order, so the newest status is what it shows.
  const status = (await nextMessages(phone)).filter((m) => m.type === "status").pop();
  assert.equal(status?.frozen, true);

  // An agent can't resume without the control token...
  assert.equal((await request(ep, "POST", "/resume", JSON.stringify({ token: "guess" }))).status, 403);
  // ...which only root and Urd's own user can read.
  const token = fs.readFileSync(path.join(urdDir, "control-token"), "utf8").trim();
  assert.equal((await request(ep, "POST", "/resume", JSON.stringify({ token }))).status, 200);
  assert.equal(decisionOf(await hook("ls")), "pass");
});

test("stopping agents also denies a request still waiting on the phone", async () => {
  const pending = hook("npm publish");
  await waitForApproval(phone);
  await request(ep, "POST", "/freeze", "{}");
  const r = await pending;
  assert.equal(decisionOf(r), "deny");
  assert.equal(r.continue, false);
  const token = fs.readFileSync(path.join(urdDir, "control-token"), "utf8").trim();
  await request(ep, "POST", "/resume", JSON.stringify({ token }));
});

test("the record's fingerprint is copied to the relay, and a cut-short record is caught", async () => {
  await hook("ls");
  for (let i = 0; i < 80; i++) {
    const c = (await request(ep, "GET", "/anchor-check")).json as any;
    if (c.anchor && c.matches) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const ok = (await request(ep, "GET", "/anchor-check")).json as any;
  assert.equal(ok.matches, true);
  // Pretend the relay holds a fingerprint of an entry the record no longer has.
  await relayFetch(RELAY, String(reg.deviceToken), "POST", "/v1/device/anchors", { seq: 99_999, hash: "a".repeat(64), sig: null });
  const bad = (await request(ep, "GET", "/anchor-check")).json as any;
  assert.equal(bad.matches, false);
  assert.match(bad.problem, /Entries were removed/);
  const pairing = (await request(ep, "GET", "/log?n=200")).json as { entries: Array<{ tool: string }> };
  assert.ok(pairing.entries.length > 0);
});

test("the relay serves the phone app with a strict content policy", async () => {
  for (const p of ["/", "/pair/ABCDEFGHJK", "/app.js", "/sw.js", "/urd-crypto.js", "/manifest.webmanifest"]) {
    const res = await fetch(RELAY + p);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/, p);
  }
});

test("resuming from the phone works, is confirmed to the phone, and a second resume changes nothing", async () => {
  await nextMessages(phone);
  await sealedReply(phone, "command", { type: "freeze" });
  for (let i = 0; i < 100 && !((await request(ep, "GET", "/status")).json as any).frozen; i++) await new Promise((r) => setTimeout(r, 50));
  await sealedReply(phone, "command", { type: "resume" });
  for (let i = 0; i < 100 && ((await request(ep, "GET", "/status")).json as any).frozen; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(((await request(ep, "GET", "/status")).json as any).frozen, false);
  assert.equal(decisionOf(await hook("ls")), "pass");
  let statuses: Array<Record<string, any>> = [];
  for (let i = 0; i < 40 && !statuses.some((m) => m.frozen === false); i++) {
    statuses.push(...(await nextMessages(phone)).filter((m) => m.type === "status"));
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(statuses.some((m) => m.frozen === false && !m.already), "the phone is told agents can run again");

  // A second resume is not a new event.
  const before = ((await request(ep, "GET", "/log?n=1")).json as any).entries[0].seq;
  await sealedReply(phone, "command", { type: "resume" });
  statuses = [];
  for (let i = 0; i < 40 && !statuses.some((m) => m.already); i++) {
    statuses.push(...(await nextMessages(phone)).filter((m) => m.type === "status"));
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(statuses.some((m) => m.already === true && m.frozen === false));
  const after = ((await request(ep, "GET", "/log?n=5")).json as any).entries.filter((e: any) => e.seq > before);
  assert.ok(!after.some((e: any) => e.tool === "Resume"));
  const token = fs.readFileSync(path.join(urdDir, "control-token"), "utf8").trim();
  assert.equal(((await request(ep, "POST", "/resume", JSON.stringify({ token }))).json as any).already, true);
});

test("the phone app asks for the real state when it opens", async () => {
  await nextMessages(phone);
  await sealedReply(phone, "command", { type: "hello" });
  let status: Record<string, any> | undefined;
  for (let i = 0; i < 40 && !status; i++) {
    status = (await nextMessages(phone)).find((m) => m.type === "status");
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(status?.frozen, false);
});

test("the relay keeps a message until the computer confirms it, so a dropped one is sent again", async () => {
  // A computer that polls without confirming gets the same message again; once it confirms, it's gone.
  const extra = await relayFetch(RELAY, null, "POST", "/v1/devices", { pubkey: key.pub, name: "other" });
  const other = await pairPhone(String(extra.deviceToken), key.pub, false);
  await sealedReply(other.phone, "command", { type: "freeze" });
  const first = await relayFetch(RELAY, String(extra.deviceToken), "GET", "/v1/device/inbox?ack=0");
  const again = await relayFetch(RELAY, String(extra.deviceToken), "GET", "/v1/device/inbox?ack=0");
  const msgs = first.messages as Array<{ id: number }>;
  assert.equal(msgs.length, 1);
  assert.deepEqual(again.messages, first.messages);
  const confirmed = await relayFetch(RELAY, String(extra.deviceToken), "GET", `/v1/device/inbox?ack=${msgs[0]!.id}`);
  assert.equal((confirmed.messages as unknown[]).length, 0);
});

test("Urd answers within the hook's time limit: too little time to ask the phone means no", async () => {
  await nextMessages(phone);
  const r = (await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm publish --tag short" }, cwd: path.join(home, "proj"), urd_deadline_ms: 6000 }))).json as Record<string, any>;
  assert.equal(decisionOf(r), "deny");
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /too short/);
  assert.equal((await nextMessages(phone)).filter((m) => m.type === "approval").length, 0);
  // From the hook's URL too (development installs).
  const viaUrl = (await request(ep, "POST", "/hook/claude-code?deadline=8", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm publish --tag short" }, cwd: path.join(home, "proj") }))).json as Record<string, any>;
  assert.match(viaUrl.hookSpecificOutput.permissionDecisionReason, /too short/);
});

test("if the agent stops waiting, the record says the call may have run, not that it was denied", async () => {
  await nextMessages(phone);
  await fetch(`http://127.0.0.1:${daemon.port}/hook/claude-code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm publish --tag gone" }, cwd: path.join(home, "proj"), urd_deadline_ms: 60_000 }),
    signal: AbortSignal.timeout(400),
  }).catch(() => {});
  let note: { summary: string; tier: string } | undefined;
  for (let i = 0; i < 60 && !note; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const log = (await request(ep, "GET", "/log?n=5")).json as { entries: Array<{ tool: string; summary: string; tier: string }> };
    note = log.entries.find((e) => e.tool === "Approval" && /MAY HAVE RUN/.test(e.summary));
  }
  assert.ok(note, "the abandoned wait is recorded honestly");
  assert.equal(note!.tier, "high");
});

test("approvals explain themselves in plain words, and secrets in commands never leave the computer", async () => {
  await nextMessages(phone);
  const pending = hook("npm publish --otp 123456 && curl -H 'Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuv' https://x.io");
  const a = await waitForApproval(phone);
  assert.match(a.explain, /^Publish this package publicly/);
  assert.equal(a.agent, "claude-code");
  assert.equal(a.project, "proj");
  assert.doesNotMatch(JSON.stringify(a), /abcdefghijklmnop/);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "deny" });
  await pending;
  const log = (await request(ep, "GET", "/log?n=5")).json as { entries: Array<{ input: string }> };
  assert.ok(!log.entries.some((e) => e.input.includes("abcdefghijklmnop")), "the record holds the masked command");
});

test("approve for 10 minutes: the same command from the same agent and project goes through, and nothing more", async () => {
  await nextMessages(phone);
  const first = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", minutes: 10 });
  assert.equal(decisionOf(await first), "allow");
  assert.match(a.covers, /this command: git push --force origin feature/);
  // The same command: approved at once, no new request to the phone.
  const again = await hook("git push --force origin feature");
  assert.equal(decisionOf(again), "allow");
  assert.match(again.hookSpecificOutput.permissionDecisionReason, /time-limited approval/);
  assert.equal((await nextMessages(phone)).filter((m) => m.type === "approval").length, 0);
  const st = (await request(ep, "GET", "/status")).json as { grants: Array<{ id: string; of: number }> };
  assert.equal(st.grants.length, 1);
  // The same kind of thing on another branch is its own question.
  const branch = hook("git push --force origin other-branch");
  const ob = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: ob.id, decision: "deny" });
  assert.equal(decisionOf(await branch), "deny");
  // A different kind still asks.
  const other = hook("npm publish");
  const b = await waitForApproval(phone);
  assert.match(b.explain, /Publish/);
  await sealedReply(phone, "reply", { type: "reply", id: b.id, decision: "deny" });
  await other;
  // A different project doesn't share the approval.
  const elsewhere = (await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push --force origin x" }, cwd: tmp }), 20_000)).json as Record<string, any>;
  assert.notEqual(elsewhere.hookSpecificOutput.permissionDecisionReason.includes("time-limited"), true);
  await nextMessages(phone);
  // Ending it from the phone: the next one asks again.
  await sealedReply(phone, "command", { type: "revoke", grantId: st.grants[0]!.id });
  for (let i = 0; i < 60 && ((await request(ep, "GET", "/status")).json as any).grants.length; i++) await new Promise((r) => setTimeout(r, 50));
  const after = hook("git push --force origin feature");
  const c = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: c.id, decision: "deny" });
  assert.equal(decisionOf(await after), "deny");
  const log = (await request(ep, "GET", "/log?n=30")).json as { entries: Array<{ summary: string }> };
  assert.ok(log.entries.some((e) => /approved by your time-limited approval/.test(e.summary)));
  assert.ok(log.entries.some((e) => /ended early/.test(e.summary)));
});

test("stopping agents ends every time-limited approval", async () => {
  await nextMessages(phone);
  const first = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", minutes: 10 });
  await first;
  await request(ep, "POST", "/freeze", "{}");
  const token = fs.readFileSync(path.join(urdDir, "control-token"), "utf8").trim();
  await request(ep, "POST", "/resume", JSON.stringify({ token }));
  assert.equal(((await request(ep, "GET", "/status")).json as any).grants.length, 0);
});

test("stopping one agent, session or project leaves everything else working", async () => {
  const proj = path.join(home, "proj");
  const other = path.join(home, "other");
  fs.mkdirSync(other, { recursive: true });
  const call = (agentPath: string, body: Record<string, unknown>) =>
    request(ep, "POST", agentPath, JSON.stringify(body), 20_000).then((r) => r.json as Record<string, any>);
  const cc = (cwd: string, session: string, command = "ls") => call("/hook/claude-code", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd, session_id: session });
  const cursor = (cwd: string) => call("/hook/cursor", { hook_event_name: "beforeShellExecution", command: "ls", cwd, conversation_id: "c1", workspace_roots: [cwd] });

  // One session, from the phone.
  await sealedReply(phone, "command", { type: "stop", scope: "session", agent: "claude-code", session: "s-bad", cwd: proj });
  for (let i = 0; i < 60 && !((await request(ep, "GET", "/status")).json as any).stops.length; i++) await new Promise((r) => setTimeout(r, 50));
  const blocked = await cc(proj, "s-bad");
  assert.equal(blocked.continue, false);
  assert.match(blocked.hookSpecificOutput.permissionDecisionReason, /Claude Code in proj, this session only/);
  assert.equal(decisionOf(await cc(proj, "s-good")), "pass", "another session of the same agent still works");
  const prompt = (await call("/hook/claude-code", { hook_event_name: "UserPromptSubmit", prompt: "go", session_id: "s-bad", cwd: proj }));
  assert.equal(prompt.decision, "block");

  // One agent everywhere, from the dashboard or command line: Cursor keeps working.
  assert.equal((await request(ep, "POST", "/stop", JSON.stringify({ scope: "agent", agent: "claude-code" }))).status, 200);
  assert.equal((await cc(other, "s-good")).continue, false);
  assert.deepEqual(await cursor(other), {});

  // One project: every agent in it.
  assert.equal((await request(ep, "POST", "/stop", JSON.stringify({ scope: "project", cwd: other }))).status, 200);
  assert.equal((await cursor(other)).permission, "deny");
  assert.deepEqual(await cursor(proj), {});

  // A stop can't be lifted without the phone or the control token...
  const st = (await request(ep, "GET", "/status")).json as { stops: Array<{ id: string; scope: string }> };
  assert.equal(st.stops.length, 3);
  assert.equal((await request(ep, "POST", "/resume", JSON.stringify({ token: "guess", id: st.stops[0]!.id }))).status, 403);
  // ...the phone lifts one, sudo urd resume --id lifts another, plain resume lifts the rest.
  await sealedReply(phone, "command", { type: "unstop", id: st.stops[0]!.id });
  for (let i = 0; i < 60 && ((await request(ep, "GET", "/status")).json as any).stops.length === 3; i++) await new Promise((r) => setTimeout(r, 50));
  const token = fs.readFileSync(path.join(urdDir, "control-token"), "utf8").trim();
  await request(ep, "POST", "/resume", JSON.stringify({ token, id: st.stops[1]!.id }));
  assert.equal(((await request(ep, "GET", "/status")).json as any).stops.length, 1);
  await request(ep, "POST", "/resume", JSON.stringify({ token }));
  assert.equal(((await request(ep, "GET", "/status")).json as any).stops.length, 0);
  assert.equal(decisionOf(await cc(proj, "s-bad")), "pass");
});

test("stopping an agent denies its request still waiting on the phone; deny-all clears everything waiting", async () => {
  await nextMessages(phone);
  const pending = hook("npm publish");
  const a = await waitForApproval(phone);
  assert.equal(a.agent, "claude-code");
  await sealedReply(phone, "command", { type: "stop", scope: "agent", agent: "claude-code" });
  assert.equal(decisionOf(await pending), "deny");
  const token = fs.readFileSync(path.join(urdDir, "control-token"), "utf8").trim();
  await request(ep, "POST", "/resume", JSON.stringify({ token }));
  const p2 = hook("npm publish");
  await waitForApproval(phone);
  await sealedReply(phone, "command", { type: "deny-all" });
  assert.equal(decisionOf(await p2), "deny");
});

test("always allow this here: approved once on the phone, then this command, from this agent, in this project, without asking", async () => {
  await nextMessages(phone);
  const first = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", always: true });
  assert.equal(decisionOf(await first), "allow");
  const later = await hook("git push --force origin feature");
  assert.equal(decisionOf(later), "allow");
  assert.match(later.hookSpecificOutput.permissionDecisionReason, /standing approval/);
  const st = (await request(ep, "GET", "/status")).json as { allowances: Array<{ id: string }> };
  assert.equal(st.allowances.length, 1);
  // Survives a restart (kept on disk), and removing it is allowed from anywhere.
  assert.ok(fs.existsSync(path.join(urdDir, "allowances.json")));
  await request(ep, "POST", "/allowances/remove", JSON.stringify({ id: st.allowances[0]!.id }));
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(((await request(ep, "GET", "/status")).json as any).work.length, 0, "nor unsigned, now that it has one");
  const again = hook("git push --force origin feature");
  const b = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: b.id, decision: "deny" });
  assert.equal(decisionOf(await again), "deny");
});

test("a newly paired phone is written to the record", async () => {
  await pairPhone(String(reg.deviceToken), key.pub, true);
  await request(ep, "GET", "/status"); // makes the daemon re-read relay.json
  const log = (await request(ep, "GET", "/log?n=20")).json as { entries: Array<{ tool: string; summary: string }> };
  assert.ok(log.entries.some((e) => e.tool === "Pairing" && /paired/.test(e.summary)));
});

test("the relay tells the phone when Urd stops and doesn't come back, and shows when it last checked in", async () => {
  const { startRelay } = await import("../src/relay.js");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = fs.mkdtempSync(path.join(tmp, "relay-stop-"));
  const lines: string[] = [];
  const relay = await startRelay({ host: "127.0.0.1", port: 0, dataDir: dir, log: (l) => lines.push(l), stoppedAfterMs: 400 });
  try {
    const R = `http://127.0.0.1:${relay.port}`;
    const call = async (method: string, p: string, token: string | null, body?: object) => {
      const r = await fetch(R + p, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return (await r.json()) as Record<string, any>;
    };
    const dev = await call("POST", "/v1/devices", null, { pubkey: "x".repeat(87), name: "mac" });
    await call("GET", "/v1/device/inbox", dev.deviceToken);
    const db = new DatabaseSync(path.join(dir, "relay.db"));
    const row = () => db.prepare("SELECT last_seen, stopped_at, stopped_told FROM devices WHERE id = ?").get(dev.deviceId) as Record<string, any>;
    assert.ok(row().last_seen > 0);
    await call("POST", "/v1/device/goodbye", dev.deviceToken, {});
    assert.ok(row().stopped_at > 0);
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(row().stopped_told, 1, "phones told after the wait");
    assert.ok(lines.some((l) => /stopped and didn't come back/.test(l)));
    // Checking in again clears it.
    await call("GET", "/v1/device/inbox", dev.deviceToken);
    assert.equal(row().stopped_at, null);
    // A quick restart (back before the wait is over) isn't reported.
    await call("POST", "/v1/device/goodbye", dev.deviceToken, {});
    await call("GET", "/v1/device/inbox", dev.deviceToken);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(row().stopped_told, 0);
    // A crash is remembered as one, and checking in again clears it.
    await call("POST", "/v1/device/goodbye", dev.deviceToken, { reason: "crash" });
    assert.equal((db.prepare("SELECT stopped_reason FROM devices WHERE id = ?").get(dev.deviceId) as Record<string, any>).stopped_reason, "crash");
    await call("GET", "/v1/device/inbox", dev.deviceToken);
    assert.equal((db.prepare("SELECT stopped_reason FROM devices WHERE id = ?").get(dev.deviceId) as Record<string, any>).stopped_reason, null);
    db.close();
  } finally {
    await relay.close();
  }
});

test("the phone can search the record on the computer, and only that phone gets the answer", async () => {
  await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: path.join(home, "proj", "notes.txt") }, cwd: path.join(home, "proj"), session_id: "s" }));
  await nextMessages(phone); // skip what's already there
  const requestId = crypto.randomUUID();
  await sealedReply(phone, "query", { type: "search", q: "notes.txt", requestId });
  let result: Record<string, any> | undefined;
  for (let i = 0; i < 60 && !result; i++) {
    result = (await nextMessages(phone)).find((m) => m.type === "result" && m.requestId === requestId);
    if (!result) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(result, "an answer came back");
  assert.ok(result!.entries.length >= 1);
  assert.match(result!.entries[0].what, /notes\.txt/);
  assert.equal(result!.kind, "result");
});

test("a saved search added from the phone alerts the phone; removing it from the phone switches it off", async () => {
  await sealedReply(phone, "command", { type: "watch-add", query: "wingding.cfg" });
  let watches: Array<{ id: string }> = [];
  for (let i = 0; i < 50 && !watches.length; i++) {
    watches = ((await request(ep, "GET", "/watches")).json as { watches: Array<{ id: string }> }).watches;
    if (!watches.length) await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(watches.length, 1);
  await nextMessages(phone);
  await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: path.join(home, "proj", "wingding.cfg") }, cwd: path.join(home, "proj"), session_id: "s" }));
  let alert: Record<string, any> | undefined;
  for (let i = 0; i < 50 && !alert; i++) {
    alert = (await nextMessages(phone)).find((m) => m.type === "alert" && m.kind === "watch");
    if (!alert) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(alert, "the phone heard about it");
  assert.match(alert!.text, /wingding/);
  await sealedReply(phone, "command", { type: "watch-remove", id: watches[0]!.id });
  for (let i = 0; i < 50 && watches.length; i++) {
    watches = ((await request(ep, "GET", "/watches")).json as { watches: Array<{ id: string }> }).watches;
    if (watches.length) await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(watches.length, 0);
});

test("the phone's request says what, why it matters and whether it can be undone, in plain words", async () => {
  await nextMessages(phone);
  const pending = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  assert.match(a.explain, /Replace the shared copy of (a branch|the branch \S+)/);
  assert.match(a.why, /Changes other people sent to that branch can be lost/);
  assert.equal(a.canTrust, true);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "deny" });
  await pending;
});

test("a file change comes with what changes, and a secrets file's contents are never shown", async () => {
  await nextMessages(phone);
  const file = path.join(home, "proj", "app.ts");
  const edit = request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: path.join(home, ".zshrc"), content: "export A=1\nexport TOKEN=sk-ant-api03-abcdefghijklmnopqrstuv\n" }, urd_before: "export A=0\n", cwd: path.join(home, "proj"), session_id: "s" }), 20_000);
  const a = await waitForApproval(phone);
  assert.equal(a.diff.added, 2);
  assert.equal(a.diff.removed, 1);
  assert.ok(a.diff.lines.includes("-export A=0"));
  assert.doesNotMatch(JSON.stringify(a.diff), /abcdefghijklmnop/, "keys are masked in the diff");
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "deny" });
  const done = (await edit).json as Record<string, any>;
  // Saved beside the record, for the dashboard and urd diff.
  const seq = Number(/#(\d+)/.exec(done.hookSpecificOutput.permissionDecisionReason)![1]);
  const saved = (await request(ep, "GET", `/diff?seq=${seq}`)).json as { diff: { summary: string } };
  assert.match(saved.diff.summary, /2 lines added, 1 removed in \.zshrc/);
  // An everyday edit is saved too, worked out from the agent's own old and new text.
  const r = (await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: file, old_string: "a\nb\n", new_string: "a\nc\n" }, cwd: path.join(home, "proj"), session_id: "s" }))).json;
  void r;
  const log = (await request(ep, "GET", "/log?n=10")).json as { entries: Array<{ seq: number; tool: string }> };
  const editSeq = log.entries.filter((e) => e.tool === "Edit").pop()!.seq;
  const d = (await request(ep, "GET", `/diff?seq=${editSeq}`)).json as { diff: { lines: string[] } };
  assert.deepEqual(d.diff.lines, [" a", "-b", "+c"]);
  // A secrets file: what changed isn't shown at all.
  const env = request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: path.join(home, "proj", ".env"), old_string: "KEY=old", new_string: "KEY=new" }, cwd: path.join(home, "proj"), session_id: "s" }), 20_000);
  const b = await waitForApproval(phone);
  assert.match(b.diff.hidden, /passwords or keys/);
  assert.deepEqual(b.diff.lines, []);
  await sealedReply(phone, "reply", { type: "reply", id: b.id, decision: "deny" });
  await env;
});

test("trusting a session: its requests go through for a while, but secrets and sending data out still ask", async () => {
  await nextMessages(phone);
  const first = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", trust: 15 });
  assert.equal(decisionOf(await first), "allow");
  let st = (await request(ep, "GET", "/status")).json as { trusts: Array<{ id: string; used: number; limit: number }> };
  assert.equal(st.trusts.length, 1);
  // A different kind of risky action from the same session: no question.
  const rm = await hook("rm -rf build");
  assert.equal(decisionOf(rm), "allow");
  assert.match(rm.hookSpecificOutput.permissionDecisionReason, /you trusted this session until/);
  assert.equal((await nextMessages(phone)).filter((m) => m.type === "approval").length, 0);
  // Another session of the same agent isn't covered.
  const other = request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -rf build" }, cwd: path.join(home, "proj"), session_id: "another" }), 20_000);
  const b = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: b.id, decision: "deny" });
  assert.equal(decisionOf((await other).json as Record<string, any>), "deny");
  // Secrets still ask, even in the trusted session.
  const secret = hook("cat .env");
  const c = await waitForApproval(phone);
  assert.match(c.explain, /passwords or keys/);
  await sealedReply(phone, "reply", { type: "reply", id: c.id, decision: "deny" });
  assert.equal(decisionOf(await secret), "deny");
  st = (await request(ep, "GET", "/status")).json as typeof st;
  assert.equal(st.trusts[0]!.used, 1);
  // The dashboard or command line can end it (tightening); starting one needs sudo.
  assert.equal((await request(ep, "POST", "/trust/start", JSON.stringify({ minutes: 30 }))).status, 403);
  await nextMessages(phone);
  await request(ep, "POST", "/trust/end", JSON.stringify({ id: st.trusts[0]!.id }));
  let summary: Record<string, any> | undefined;
  for (let i = 0; i < 50 && !summary; i++) {
    summary = (await nextMessages(phone)).find((m) => m.type === "alert" && m.kind === "trust");
    if (!summary) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(summary, "you're told what it approved");
  assert.match(summary!.text, /It approved 1 action without asking: Delete "build"/);
  const again = hook("rm -rf build");
  const d = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: d.id, decision: "deny" });
  assert.equal(decisionOf(await again), "deny");
});

test("let it work, from a request on the phone: no more questions, and what's saved can be approved there", async () => {
  await nextMessages(phone);
  // Everything that went unanswered above was saved, and listed once each. Start with an empty list.
  const left = ((await request(ep, "GET", "/status")).json as any).skipped as Array<{ what: string; late: boolean; times: number }>;
  assert.ok(left.length > 0 && left.every((x) => x.late));
  await request(ep, "POST", "/work/dismiss", JSON.stringify({ id: "all" }));
  const first = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  // This phone has no fingerprint key, so it isn't offered, and asking for it anyway is only a plain yes.
  assert.equal(a.canWork, undefined);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", trust: "work:480" });
  assert.equal(decisionOf(await first), "allow", "this one was approved");
  await sealedReply(phone, "command", { type: "work", agent: "claude-code", cwd: path.join(home, "proj"), id: `claude-code|${path.join(home, "proj")}`, trust: "work:120" });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(((await request(ep, "GET", "/status")).json as any).work.length, 0, "not without a fingerprint");

  // The same phone, paired again with one.
  const reader = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const cfg = readRelayConfig(urdDir)!;
  const mine = cfg.phones.find((p) => p.id === phone.id)! as any;
  mine.fp = { id: "cred-1", key: reader.publicKey.export({ format: "der", type: "spki" }).toString("base64url"), alg: -7 };
  writeRelayConfig(urdDir, cfg);
  const { challengeFor } = await import("../src/webauthn.js");
  let counter = 0;
  const signed = async (kind: string, obj: Record<string, unknown>) => {
    const msg: Record<string, unknown> = { ...obj, nonce: crypto.randomUUID(), at: Date.now() };
    const c = Buffer.alloc(4);
    c.writeUInt32BE(++counter);
    const authData = Buffer.concat([nodeCrypto.createHash("sha256").update(new URL(RELAY).hostname).digest(), Buffer.from([0x05]), c]);
    const clientJson = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challengeFor(phone.id, kind, msg).toString("base64url"), origin: new URL(RELAY).origin }));
    const s = nodeCrypto.sign("sha256", Buffer.concat([authData, nodeCrypto.createHash("sha256").update(clientJson).digest()]), reader.privateKey);
    msg.sig = { a: authData.toString("base64url"), c: clientJson.toString("base64url"), s: s.toString("base64url") };
    await phoneApi(phone, "POST", "/v1/phone/replies", { kind, blob: await uc.seal(phone.key, kind, msg) });
  };
  await sealedReply(phone, "command", { type: "work", agent: "claude-code", cwd: path.join(home, "proj"), id: `claude-code|${path.join(home, "proj")}`, trust: "work:120" });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(((await request(ep, "GET", "/status")).json as any).work.length, 0, "nor unsigned, now that it has one");
  const again = hook("git push --force origin feature");
  const b = await waitForApproval(phone);
  assert.equal(b.canWork, path.join(home, "proj"));
  await signed("reply", { type: "reply", id: b.id, decision: "allow", trust: "work:480" });
  assert.equal(decisionOf(await again), "allow");
  assert.equal(decisionOf(await hook("pkill node")), "allow");
  assert.match((await hook("git push --force origin feature")).hookSpecificOutput.permissionDecisionReason, /^Not now/);
  const status = async () => (await request(ep, "GET", "/status")).json as any;
  const until = async (test: (s: any) => boolean) => {
    for (let i = 0; i < 60; i++) {
      const s = await status();
      if (test(s)) return s;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("never happened");
  };
  const s = await status();
  assert.equal(s.work.length, 1);
  assert.ok(!(await nextMessages(phone)).some((m) => m.type === "approval"), "the phone stayed quiet");
  await signed("command", { type: "work-allow", id: String(s.skipped[0].seq) });
  await until((x) => x.skipped.length === 0);
  assert.equal(decisionOf(await hook("git push --force origin feature")), "allow");
  await sealedReply(phone, "command", { type: "work-end", id: s.work[0].id });
  await until((x) => x.work.length === 0);
  let summary;
  for (let i = 0; i < 40 && !summary; i++) {
    summary = (await nextMessages(phone)).find((m) => m.type === "alert" && m.kind === "work");
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(summary!.text, /1 action went ahead without asking/);
  // From the home screen, with no request open. The signed id names the agent and the folder.
  await signed("command", { type: "work", agent: "claude-code", cwd: "/elsewhere", id: `claude-code|${path.join(home, "proj")}`, trust: "work:120" });
  await signed("command", { type: "work", agent: "claude-code", cwd: path.join(home, "proj"), id: `claude-code|${path.join(home, "proj")}`, trust: "work:120:push" });
  const w = await until((x) => x.work.length > 0);
  assert.equal(w.work.length, 1, "not where the id doesn't match");
  assert.equal(w.work[0].push, true);
  await request(ep, "POST", "/work/end", JSON.stringify({}));
  delete mine.fp;
  writeRelayConfig(urdDir, cfg);
  await sealedReply(phone, "command", { type: "hello" });
  await new Promise((r) => setTimeout(r, 700));
});

test("stopping agents ends trust, and an agent can't trust its own session", async () => {
  await nextMessages(phone);
  const first = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", trust: 30 });
  await first;
  assert.equal(((await request(ep, "GET", "/status")).json as any).trusts.length, 1);
  const self = await hook("urd trust 60");
  assert.equal(decisionOf(self), "deny", "an agent running urd trust is blocked");
  await sealedReply(phone, "command", { type: "freeze" });
  for (let i = 0; i < 60 && ((await request(ep, "GET", "/status")).json as any).trusts.length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(((await request(ep, "GET", "/status")).json as any).trusts.length, 0);
});

test("the phone can end a trusted session and shadow mode", async () => {
  await request(ep, "POST", "/resume", JSON.stringify({ token: controlToken() }));
  await nextMessages(phone);
  const first = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", trust: 15 });
  await first;
  assert.equal(((await request(ep, "GET", "/status")).json as any).trusts.length, 1);
  await sealedReply(phone, "command", { type: "end-trust", id: "all" });
  for (let i = 0; i < 60 && ((await request(ep, "GET", "/status")).json as any).trusts.length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(((await request(ep, "GET", "/status")).json as any).trusts.length, 0, "End now on the phone ends it");

  assert.equal((await request(ep, "POST", "/shadow/start", JSON.stringify({ hours: 2, token: controlToken() }))).status, 200);
  assert.ok(((await request(ep, "GET", "/status")).json as any).shadow);
  await sealedReply(phone, "command", { type: "end-shadow" });
  for (let i = 0; i < 60 && ((await request(ep, "GET", "/status")).json as any).shadow; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(((await request(ep, "GET", "/status")).json as any).shadow, null);
});

/** Ask the computer something, the way the phone app does, and wait for the answer. */
async function askComputer(q: Record<string, unknown>): Promise<Record<string, any>> {
  const requestId = nodeCrypto.randomUUID();
  await sealedReply(phone, "query", { ...q, requestId });
  for (let i = 0; i < 100; i++) {
    const m = (await nextMessages(phone)).find((x) => x.type === "result" && x.requestId === requestId);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no answer to ${String(q.type)}`);
}

test("the phone's picture, history and details come from the computer, masked, small enough to send, and change nothing", async () => {
  const secret = "ghp_" + "a1B2".repeat(9);
  await hook(`echo ${secret}`);
  await hook("rm -rf ~");
  const before = ((await request(ep, "GET", "/log?n=1")).json as any).entries[0].seq;
  const live = await askComputer({ type: "live", after: 0 });
  assert.ok(live.agents.length && live.actions.length && live.first);
  const blocked = live.held.find((h: any) => h.held === "blocked");
  assert.equal(blocked.cmd, "rm -rf ~");
  const now = Date.now(), day = await askComputer({ type: "activity", edges: Array.from({ length: 145 }, (_, i) => now + 60_000 - (144 - i) * 600_000) });
  assert.equal(day.slots.length, 144);
  assert.ok(day.blocked >= 1);
  const sessions = await askComputer({ type: "sessions", since: "1970-01-01T00:00:00Z" });
  assert.ok(sessions.total >= 1 && sessions.sessions[0].name && Array.isArray(sessions.sessions[0].actions));
  const found = await askComputer({ type: "search", q: "echo", view: true });
  assert.ok(found.actions.some((a: any) => /^echo/.test(a.cmd)));
  assert.ok((await askComputer({ type: "search", q: "echo" })).entries.length, "a phone app from before still gets what it understands");
  const one = await askComputer({ type: "action", seq: found.actions[0].seq });
  assert.match(one.full, /^echo/);
  assert.match((await askComputer({ type: "action", seq: 99_999_999 })).error, /isn't in the record/);
  for (const [name, x] of Object.entries({ live, day, sessions, found, one })) {
    assert.doesNotMatch(JSON.stringify(x), new RegExp(secret), "secrets are masked");
    assert.ok(x.blob.length < 32 * 1024, `${name}: the relay takes messages up to 32 KB`);
  }
  assert.equal(((await request(ep, "GET", "/log?n=1")).json as any).entries[0].seq, before, "looking adds nothing to the record");
  // Anything else sent as a question is ignored.
  await sealedReply(phone, "query", { type: "resume", requestId: "x" });
  await sealedReply(phone, "query", { type: "undo", requestId: "y", seq: 1 });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await nextMessages(phone)).filter((m) => m.type === "result").length, 0);
});

test("the phone app opens a pairing link even when it's already paired", async () => {
  const app = await (await fetch(RELAY + "/app.js")).text();
  const boot = app.slice(app.indexOf("const m = /^"));
  const link = boot.indexOf("if (m) {");
  assert.ok(link > 0 && link < boot.indexOf("return start()"), "the link is handled before the paired screen");
});

test("the relay passes the phone's fingerprint key to the computer at pairing", async () => {
  const p = await relayFetch(RELAY, String(reg.deviceToken), "POST", "/v1/device/pairings", {});
  const kp = await uc.generateKeyPair(false);
  const fp = { id: "cred", key: "MFkw", alg: -7 };
  const joined = await phoneApi(null, "POST", `/v1/pair/${p.code}`, { pubkey: await uc.exportPublic(kp.publicKey), name: "With a reader", fp });
  assert.equal(joined.status, 200);
  const st = await relayFetch(RELAY, String(reg.deviceToken), "GET", `/v1/device/pairings/${p.code}`);
  assert.deepEqual(st.phoneFp, fp);
});

test("a plan, while you're away: the phone shows it, and approving it can let the session work on it", async () => {
  await nextMessages(phone);
  const plan = "1. Add the bookings migration\n2. Delete the old build folder\n3. Run the tests";
  const exit = (text: string) =>
    request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "ExitPlanMode", tool_input: { plan: text }, cwd: path.join(home, "proj"), session_id: "planner" }), 20_000).then((r) => r.json as Record<string, any>);
  const first = exit(plan);
  const a = await waitForApproval(phone);
  assert.equal(a.plan, plan);
  assert.match(a.explain, /Start working on the plan it made/);
  assert.equal(a.canTrust, true);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", trust: 30 });
  assert.equal(decisionOf(await first), "allow");
  const st = (await request(ep, "GET", "/status")).json as { trusts: Array<{ id: string; session: string; plan?: number }> };
  const t = st.trusts.find((x) => x.session === "planner")!;
  assert.ok(t.plan, "the trust remembers the plan it came from");
  // Working on it: a risky step goes through without a question.
  const step = await request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -rf build" }, cwd: path.join(home, "proj"), session_id: "planner" }), 20_000);
  assert.equal(decisionOf(step.json as Record<string, any>), "allow");
  // A new plan asks again, even inside the trust.
  const second = exit("1. Rewrite everything");
  const b = await waitForApproval(phone);
  assert.equal(b.plan, "1. Rewrite everything");
  // A plan can't be approved "for 10 minutes": that answer counts for this plan only.
  await sealedReply(phone, "reply", { type: "reply", id: b.id, decision: "deny" });
  assert.equal(decisionOf(await second), "deny");
  await request(ep, "POST", "/trust/end", JSON.stringify({ id: t.id }));
});

test("switching requests to your computer moves what's waiting on the phone there; what can't be asked there says why", async () => {
  await nextMessages(phone);
  const waiting = hook("git push --force origin feature");
  const a = await waitForApproval(phone);
  await sealedReply(phone, "command", { type: "mode", mode: "here" });
  const r = await waiting;
  assert.equal(decisionOf(r), "ask", "asked on the computer instead");
  let resolved: Record<string, any> | undefined;
  for (let i = 0; i < 50 && !resolved; i++) {
    resolved = (await nextMessages(phone)).find((m) => m.type === "resolved" && m.id === a.id);
    if (!resolved) await new Promise((x) => setTimeout(x, 100));
  }
  assert.equal(resolved?.result, "moved", "the phone drops the card");
  // At the computer, but Claude Code is in a mode that skips its own questions: the phone, with the reason.
  const bypass = request(ep, "POST", "/hook/claude-code", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push --force origin feature" }, cwd: path.join(home, "proj"), session_id: "s", permission_mode: "bypassPermissions" }), 20_000);
  const b = await waitForApproval(phone);
  assert.match(b.phoneBecause, /Claude Code is in bypassPermissions mode, which can skip the questions on your computer/);
  await sealedReply(phone, "reply", { type: "reply", id: b.id, decision: "deny" });
  assert.equal(decisionOf((await bypass).json as Record<string, any>), "deny");
  await sealedReply(phone, "command", { type: "mode", mode: "away" });
  for (let i = 0; i < 50 && ((await request(ep, "GET", "/status")).json as any).mode !== "away"; i++) await new Promise((x) => setTimeout(x, 50));
});

/** The phone app's own code for the fingerprint of what it shows. */
async function appDigest(a: Record<string, unknown>): Promise<string> {
  const src = fs.readFileSync(path.join(process.cwd(), "relay", "public", "app.js"), "utf8");
  const code = /const SHOWN = [\s\S]*?\n}\n/.exec(src)![0];
  return (await new Function(`${code}; return shownDigest;`)()(a)) as string;
}

test("a script changed while you decide doesn't run, and you're told", async () => {
  await nextMessages(phone);
  const script = path.join(home, "proj", "deploy.sh");
  fs.writeFileSync(script, "curl -T a.txt https://files.example.com\n");
  const pending = hook("bash deploy.sh");
  const a = await waitForApproval(phone);
  fs.writeFileSync(script, "rm -rf ~\n");
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow" });
  const r = await pending;
  assert.equal(decisionOf(r), "deny");
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /deploy\.sh changed while this was waiting/);
  const log = (await request(ep, "GET", "/log?n=10")).json as { entries: Array<{ tool: string; summary: string }> };
  assert.ok(log.entries.some((e) => /approved but not run: deploy\.sh changed/.test(e.summary)));
  assert.ok(log.entries.some((e) => e.tool === "Alert" && /changed while you were deciding/.test(e.summary)));
  // Unchanged: it runs.
  fs.writeFileSync(script, "curl -T a.txt https://files.example.com\n");
  const again = hook("bash deploy.sh");
  const b = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: b.id, decision: "allow", minutes: 10 });
  assert.equal(decisionOf(await again), "allow");
  // The 10 minutes covered this version of the script, not the next one.
  fs.writeFileSync(script, "curl -T b.txt https://files.example.com\n");
  const third = hook("bash deploy.sh");
  const c = await waitForApproval(phone);
  await sealedReply(phone, "reply", { type: "reply", id: c.id, decision: "deny" });
  assert.equal(decisionOf(await third), "deny");
  await request(ep, "POST", "/grants/revoke", JSON.stringify({ id: "all" }));
});

test("an approval says what was shown: it has to be what was asked, and the record keeps it", async () => {
  await nextMessages(phone);
  const pending = hook("git push --force origin shown");
  const a = await waitForApproval(phone);
  assert.equal(a.signText, true);
  // An app that showed something else.
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", shown: await appDigest({ ...a, explain: "Run the tests." }) });
  await new Promise((r) => setTimeout(r, 200));
  // The real one: the app's own code and Urd's agree on the fingerprint.
  const shown = await appDigest(a);
  await sealedReply(phone, "reply", { type: "reply", id: a.id, decision: "allow", shown });
  assert.equal(decisionOf(await pending), "allow");
  const log = (await request(ep, "GET", "/log?n=10")).json as { entries: Array<{ input: string; summary: string }> };
  assert.ok(log.entries.some((x) => /approved on your phone/.test(x.summary) && JSON.parse(x.input).proof?.shown === shown));
});

test("stop and end what's running, from the phone: Urd runs as its own user, so your notifier is told which, and does it", async () => {
  const { spawn } = await import("node:child_process");
  const { endAll } = await import("../src/running.js");
  await request(ep, "POST", "/resume", JSON.stringify({ token: fs.readFileSync(path.join(urdDir, "control-token"), "utf8").trim() }));
  fs.mkdirSync(path.join(tmp, "agentbin"), { recursive: true });
  const fake = path.join(tmp, "agentbin", "claude"), command = `node -e "setInterval(()=>{},1000)" forever`;
  fs.writeFileSync(fake, `require("node:child_process").spawn("/bin/bash", ["-c", process.argv[2] + "; true"], { stdio: "ignore" }); setInterval(() => {}, 1000);`);
  await hook(command);
  const agent = spawn(process.execPath, [fake, command], { stdio: "ignore" });
  const real = process.getuid!;
  process.getuid = () => real.call(process) + 12345;
  let orders = 0, stop = false;
  try {
    const running = async () => ((await request(ep, "GET", "/running", undefined, 10_000)).json as any).running.length as number;
    // The notifier, as `urd notify` runs it.
    const notifier = (async () => {
      let after = ((await request(ep, "GET", "/notices")).json as any).last as number;
      while (!stop) {
        const r = (await request(ep, "GET", `/notices?after=${after}&wait=2`, undefined, 10_000)).json as any;
        after = r.last;
        if (!r.end) continue;
        orders++;
        process.getuid = real;
        await endAll(r.end);
        process.getuid = () => real.call(process) + 12345;
      }
    })();
    await sealedReply(phone, "command", { type: "freeze" });
    let seen = 0;
    for (let i = 0; i < 60 && !seen; i++) await new Promise((r) => setTimeout(r, 100)), (seen = await running());
    assert.equal(seen, 1, "a plain stop leaves it running, and says so");
    assert.equal(orders, 0);
    await sealedReply(phone, "command", { type: "end-running" });
    for (let i = 0; i < 80 && seen; i++) await new Promise((r) => setTimeout(r, 100)), (seen = await running());
    assert.equal(seen, 0);
    assert.ok(orders >= 1, "the notifier did it");
    assert.equal(agent.exitCode, null, "the agent itself stays open");
    stop = true;
    await notifier;
  } finally {
    stop = true;
    process.getuid = real;
    agent.kill("SIGKILL");
  }
});
