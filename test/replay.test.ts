// A sealed message from the phone works once. Replaying it is ignored, even after Urd restarts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-replay-"));
const urdDir = path.join(tmp, "urd");
fs.mkdirSync(urdDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(tmp, "phone"), { recursive: true });
const { PhoneLink, loadE2EKey, writeRelayConfig } = await import("../src/phoneLink.js");
const uc = await import("../src/urd-crypto.js");

test("a replayed phone command is ignored after a restart", async () => {
  const mine = await loadE2EKey(urdDir, true);
  const phone = await loadE2EKey(path.join(tmp, "phone"), true);
  writeRelayConfig(urdDir, { relay: "http://127.0.0.1:9", deviceId: "d", deviceToken: "t", phones: [{ id: "phone-1", pubkey: phone!.pub, name: "Pixel", paired: new Date().toISOString() }] });
  const key = await uc.sessionKey(phone!.privateKey, mine!.pub);
  const blob = await uc.seal(key, "command", { type: "resume", at: Date.now(), nonce: "n-123" });
  const commands: string[] = [];
  const first = new PhoneLink({ dir: urdDir, log: () => {}, onCommand: (c) => commands.push(c.type) });
  await first.refresh();
  assert.doesNotMatch(await first.handleMessage({ phone_id: "phone-1", kind: "command", blob }), /^ignored/);
  assert.equal(await first.handleMessage({ phone_id: "phone-1", kind: "command", blob }), "ignored: replayed");
  // Urd restarts: a new link, same folder.
  const second = new PhoneLink({ dir: urdDir, log: () => {}, onCommand: (c) => commands.push(c.type) });
  await second.refresh();
  assert.equal(await second.handleMessage({ phone_id: "phone-1", kind: "command", blob }), "ignored: replayed");
  assert.deepEqual(commands, ["resume"]);
  assert.equal(fs.statSync(path.join(urdDir, "phone-nonces.json")).mode & 0o777, 0o600);
});
