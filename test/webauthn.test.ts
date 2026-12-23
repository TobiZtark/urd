// Fingerprint-signed answers: a phone paired with a fingerprint key must sign every Approve and
// every loosening command, and Urd checks the signature on the computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-webauthn-"));
const urdDir = path.join(tmp, "urd");
fs.mkdirSync(urdDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(tmp, "phone"), { recursive: true });
const { PhoneLink, loadE2EKey, writeRelayConfig, readRelayConfig } = await import("../src/phoneLink.js");
const uc = await import("../src/urd-crypto.js");
const { challengeFor, shownDigest, verifyAssertion, parseFingerprintKey } = await import("../src/webauthn.js");

const RELAY = "https://thatsurd.fly.dev";
// A stand-in for the phone's fingerprint reader.
const reader = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const fp = { id: "cred-1", key: reader.publicKey.export({ format: "der", type: "spki" }).toString("base64url"), alg: -7 };
let counter = 0;
function sign(challenge: Buffer, opts: { origin?: string; rpId?: string; flags?: number; count?: number; key?: crypto.KeyObject } = {}) {
  const rpHash = crypto.createHash("sha256").update(opts.rpId ?? "thatsurd.fly.dev").digest();
  const c = Buffer.alloc(4);
  c.writeUInt32BE(opts.count ?? ++counter);
  const authData = Buffer.concat([rpHash, Buffer.from([opts.flags ?? 0x05]), c]);
  const clientJson = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challenge.toString("base64url"), origin: opts.origin ?? RELAY }));
  const s = crypto.sign("sha256", Buffer.concat([authData, crypto.createHash("sha256").update(clientJson).digest()]), opts.key ?? reader.privateKey);
  return { a: authData.toString("base64url"), c: clientJson.toString("base64url"), s: s.toString("base64url") };
}

test("checking a signature", () => {
  const msg = { type: "resume", nonce: "n1" };
  const ch = challengeFor("phone-1", "command", msg);
  const key = parseFingerprintKey(fp)!;
  assert.equal(verifyAssertion(key, sign(ch), ch, RELAY).ok, true);
  assert.match(String((verifyAssertion(key, undefined, ch, RELAY) as { why: string }).why), /no fingerprint signature/);
  assert.match(String((verifyAssertion(key, sign(ch, { flags: 0x01 }), ch, RELAY) as { why: string }).why), /wasn't checked/);
  assert.match(String((verifyAssertion(key, sign(ch, { origin: "https://evil.example" }), ch, RELAY) as { why: string }).why), /signed on/);
  assert.match(String((verifyAssertion(key, sign(ch, { rpId: "evil.example" }), ch, RELAY) as { why: string }).why), /another site/);
  const other = challengeFor("phone-1", "command", { type: "resume", nonce: "n2" });
  assert.match(String((verifyAssertion(key, sign(ch), other, RELAY) as { why: string }).why), /different message/);
  const stranger = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  assert.match(String((verifyAssertion(key, sign(ch, { key: stranger.privateKey }), ch, RELAY) as { why: string }).why), /doesn't match/);
  assert.match(String((verifyAssertion({ ...key, count: 50 }, sign(ch, { count: 10 }), ch, RELAY) as { why: string }).why), /went backwards/);
  assert.equal(parseFingerprintKey({ id: "x", key: "not a key", alg: -7 }), null);
});

test("the pairing code covers the fingerprint key", async () => {
  const a = await uc.verificationCode("A", "B", "");
  assert.equal(a, await uc.verificationCode("A", "B"), "phones without one get the same code as before");
  assert.notEqual(await uc.verificationCode("A", "B", fp.key), a);
  assert.notEqual(await uc.verificationCode("A", "B", fp.key), await uc.verificationCode("A", "B", "swapped"));
});

test("a phone with a fingerprint key can't approve or resume without signing", async () => {
  const mine = await loadE2EKey(urdDir, true);
  const phone = await loadE2EKey(path.join(tmp, "phone"), true);
  writeRelayConfig(urdDir, { relay: RELAY, deviceId: "d", deviceToken: "t", phones: [{ id: "phone-1", pubkey: phone!.pub, name: "Pixel", paired: new Date().toISOString(), fp }] });
  const key = await uc.sessionKey(phone!.privateKey, mine!.pub);
  const commands: string[] = [];
  const link = new PhoneLink({ dir: urdDir, log: () => {}, onCommand: (c) => commands.push(c.type) });
  await link.refresh();
  const send = async (msg: Record<string, unknown>, withSig: boolean) => {
    const full = { ...msg, at: Date.now() };
    if (withSig) (full as Record<string, unknown>).sig = sign(challengeFor("phone-1", "command", full));
    return link.handleMessage({ phone_id: "phone-1", kind: "command", blob: await uc.seal(key, "command", full) });
  };
  assert.match(await send({ type: "resume", nonce: "a1" }, false), /ignored: no fingerprint signature/);
  assert.doesNotMatch(await send({ type: "resume", nonce: "a2" }, true), /^ignored/);
  assert.doesNotMatch(await send({ type: "freeze", nonce: "a3" }, false), /^ignored/, "stopping agents never needs a fingerprint");
  // A signature made for one message doesn't work on another.
  const signed = { type: "resume", nonce: "a4", at: Date.now() } as Record<string, unknown>;
  const sig = sign(challengeFor("phone-1", "command", signed));
  const moved = { type: "unstop", nonce: "a5", at: Date.now(), sig };
  assert.match(await link.handleMessage({ phone_id: "phone-1", kind: "command", blob: await uc.seal(key, "command", moved) }), /different message/);
  assert.deepEqual(commands, ["resume", "freeze"]);
  assert.ok((readRelayConfig(urdDir)!.phones[0]!.fp!.count ?? 0) > 0, "the counter is remembered");
});

test("the signature covers what was shown, and once a phone signs that, it always has to", async () => {
  const mine = await loadE2EKey(urdDir, true);
  const phone = await loadE2EKey(path.join(tmp, "phone"), true);
  writeRelayConfig(urdDir, { relay: RELAY, deviceId: "d", deviceToken: "t", phones: [{ id: "phone-1", pubkey: phone!.pub, name: "Pixel", paired: new Date().toISOString(), fp: { ...fp } }] });
  const key = await uc.sessionKey(phone!.privateKey, mine!.pub);
  const link = new PhoneLink({ dir: urdDir, log: () => {}, onCommand: () => {} });
  await link.refresh();
  let n = 0;
  // Put a request in the waiting list, as requestApproval does once it's sent.
  const wait = (request: Record<string, unknown>) => {
    const l = link as unknown as { shown: Map<string, string>; waiting: Map<string, (a: string) => void> };
    l.shown.set(String(request.id), shownDigest(request));
    l.waiting.set(String(request.id), () => {});
  };
  const send = async (id: string, extra: Record<string, unknown>, sigOver?: Record<string, unknown>) => {
    const msg = { type: "reply", id, decision: "allow", nonce: `s${++n}`, at: Date.now(), ...extra } as Record<string, unknown>;
    msg.sig = sign(challengeFor("phone-1", "reply", { ...msg, ...sigOver }));
    return link.handleMessage({ phone_id: "phone-1", kind: "reply", blob: await uc.seal(key, "reply", msg) });
  };
  const a = { id: "r1", what: "rm -rf build", explain: "Delete build." };
  wait(a);
  assert.equal(await send("r1", {}), "answer: allow", "an older phone app still works");
  assert.match(await send("r1", { shown: shownDigest({ ...a, what: "ls" }) }), /showing a different request/);
  assert.match(await send("r1", { shown: shownDigest(a) }, { shown: "something else" }), /different message/, "the signature is over it too");
  assert.equal(await send("r1", { shown: shownDigest(a) }), "answer: allow");
  assert.match(await send("r1", {}), /doesn't say what was shown/, "no going back");
  assert.equal(readRelayConfig(urdDir)!.phones[0]!.signsText, true);
});
