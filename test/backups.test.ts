// Daily checked copies of the record, bringing one back, and replacing the record's key.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
import { DatabaseSync } from "node:sqlite";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-backups-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });

const { Ledger } = await import("../src/ledger.js");
const { backupDue, backupRecord, listBackups, KEEP } = await import("../src/daemon/backups.js");

const ev = (l: InstanceType<typeof Ledger>, n: number) => {
  for (let i = 0; i < n; i++) l.appendEvent({ agent: "test", tool: "Note", input: { i }, tier: "low", decision: "recorded", summary: `note ${i}` });
};

test("a copy is made, checked, and only the newest 7 are kept", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "a-"));
  const l = new Ledger(path.join(dir, "ledger.db"), { keyDir: dir });
  ev(l, 5);
  assert.equal(backupDue(dir), true);
  const b = backupRecord(l, dir, dir);
  assert.equal(b.ok, true);
  assert.equal(b.entries, 5);
  assert.equal(fs.statSync(b.file).mode & 0o777, 0o600);
  assert.equal(backupDue(dir), false);
  const t0 = Date.now();
  for (let i = 1; i <= KEEP + 2; i++) backupRecord(l, dir, dir, new Date(t0 + i * 86_400_000));
  const list = listBackups(dir);
  assert.equal(list.length, KEEP);
  assert.equal(fs.readdirSync(path.join(dir, "backups")).filter((f) => f.endsWith(".db")).length, KEEP);
  assert.equal(fs.readdirSync(path.join(dir, "backups")).filter((f) => f.startsWith("keys-") || f.startsWith("check-")).length, 0, "no scratch files left behind");
  l.close();
});

test("a damaged record isn't copied over good copies", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "b-"));
  const file = path.join(dir, "ledger.db");
  const l = new Ledger(file, { keyDir: dir });
  ev(l, 3);
  assert.equal(backupRecord(l, dir, dir).ok, true);
  // Damage it behind Urd's back.
  const raw = new DatabaseSync(file);
  raw.exec("DROP TRIGGER entries_no_update");
  raw.exec("UPDATE entries SET summary = 'changed' WHERE seq = 2");
  raw.close();
  const b = backupRecord(l, dir, dir, new Date(Date.now() + 86_400_000));
  assert.equal(b.ok, false);
  assert.match(b.problem!, /Entry 2/);
  assert.equal(listBackups(dir).length, 1, "the good copy is still the only one");
  l.close();
});

test("replacing the record key keeps every signature checkable, and the old key vouches for the new one", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "c-"));
  const file = path.join(dir, "ledger.db");
  const l = new Ledger(file, { keyDir: dir });
  ev(l, 4);
  const oldPem = l.publicKeyPem()!;
  const r = l.rotateKey();
  assert.equal(r.upToSeq, 4);
  assert.notEqual(r.from, r.to);
  ev(l, 3);
  const v = l.verify();
  assert.equal(v.ok, true, v.problems.join("; "));
  assert.equal(v.signed, 8);
  const e = l.keyEndorsement()!;
  assert.equal(e.upToSeq, 4);
  assert.ok(crypto.verify(null, Buffer.from(l.publicKeyPem()!), crypto.createPublicKey(oldPem), Buffer.from(e.sig, "base64")));
  l.close();
  // Checked as the user, with the public keys only.
  const pubOnly = fs.mkdtempSync(path.join(tmp, "pub-"));
  for (const f of ["signing-key.pub.pem", "signing-keys-retired.json"]) fs.copyFileSync(path.join(dir, f), path.join(pubOnly, f));
  fs.writeFileSync(path.join(pubOnly, "signing-key.pem"), "unreadable");
  const u = new Ledger(file, { keyDir: pubOnly });
  assert.equal(u.verify().ok, true);
  u.close();
});

test("an entry written after the change but signed with the old key doesn't check out", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "d-"));
  const file = path.join(dir, "ledger.db");
  const l = new Ledger(file, { keyDir: dir });
  ev(l, 2);
  const oldPriv = crypto.createPrivateKey(fs.readFileSync(path.join(dir, "signing-key.pem")));
  l.rotateKey();
  ev(l, 1);
  l.close();
  const raw = new DatabaseSync(file);
  const last = raw.prepare("SELECT seq, hash FROM entries ORDER BY seq DESC LIMIT 1").get() as { seq: number; hash: string };
  raw.exec("DROP TRIGGER signatures_no_update");
  raw.prepare("UPDATE signatures SET sig = ? WHERE seq = ?").run(crypto.sign(null, Buffer.from(last.hash, "hex"), oldPriv).toString("base64"), last.seq);
  raw.close();
  const again = new Ledger(file, { keyDir: dir });
  const v = again.verify();
  assert.equal(v.ok, false);
  assert.match(v.problems.join(" "), new RegExp(`Entry ${last.seq} has a signature`));
  again.close();
});

test("urd restore-record brings back a copy and sets the damaged record aside; Urd notes it when it starts", async () => {
  const home = process.env.URD_HOME!;
  const ledgerFile = path.join(home, "ledger.db");
  const l = new Ledger(ledgerFile, { keyDir: home });
  ev(l, 6);
  backupRecord(l, home, home);
  ev(l, 2);
  l.close();
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "src", "cli.js");
  const env = { ...process.env, URD_LEDGER: ledgerFile };
  const listed = execFileSync(process.execPath, ["--no-warnings", cli, "restore-record"], { env, encoding: "utf8" });
  assert.match(listed, /6 entries/);
  // Not an installed service here: it has to be told Urd is stopped.
  let refused = "";
  try {
    execFileSync(process.execPath, ["--no-warnings", cli, "restore-record", "latest", "--yes"], { env, encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    refused = String((e as { stderr?: string }).stderr);
  }
  assert.match(refused, /--stopped/);
  const out = execFileSync(process.execPath, ["--no-warnings", cli, "restore-record", "latest", "--yes", "--stopped"], { env, encoding: "utf8" });
  assert.match(out, /Restored/);
  const aside = fs.readdirSync(home).find((f) => /^record-set-aside-.*\.db$/.test(f));
  assert.ok(aside, "the old record is set aside");
  const { startDaemon } = await import("../src/server.js");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile, policyFile: path.join(tmp, "none.yaml"), log: () => {} });
  await d.close();
  const after = new Ledger(ledgerFile, { keyDir: home });
  const restore = after.recent(20).find((e) => e.tool === "Restore");
  assert.ok(restore, "the restore is in the record");
  assert.match(restore!.summary, /restored from its copy .* \(6 entries\).*8 entries.*set aside/);
  assert.equal(after.verify().ok, true);
  after.close();
  assert.equal(fs.existsSync(path.join(home, "restored.json")), false);
});

test("sudo urd rotate-keys: --record goes through the daemon, --phone removes the phone-link key and unpairs", async () => {
  const home = process.env.URD_HOME!;
  const ledgerFile = path.join(home, "rotate.db");
  const { startDaemon } = await import("../src/server.js");
  const { writeRelayConfig, loadE2EKey, relayConfigPath, e2eKeyPath } = await import("../src/phoneLink.js");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile, policyFile: path.join(tmp, "none.yaml"), log: () => {} });
  try {
    const cli = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "src", "cli.js");
    const env = { ...process.env, URD_LEDGER: ledgerFile };
    // Without the control token, the daemon refuses.
    const r = await fetch(`http://127.0.0.1:${d.port}/keys/rotate`, { method: "POST", body: JSON.stringify({ token: "nope" }) });
    assert.equal(r.status, 403);
    const before = new Ledger(ledgerFile, { keyDir: home }).keyId();
    const { stdout: out } = await run(process.execPath, ["--no-warnings", cli, "rotate-keys", "--record", "--port", String(d.port)], { env, encoding: "utf8" });
    assert.match(out, /signed with a new key/);
    const after = new Ledger(ledgerFile, { keyDir: home });
    assert.notEqual(after.keyId(), before);
    assert.equal(after.verify().ok, true);
    assert.ok(after.recent(5).some((e) => e.tool === "Keys"));
    after.close();
    await loadE2EKey(home, true);
    writeRelayConfig(home, { relay: "https://relay.example", deviceId: "d", deviceToken: "t", phones: [{ id: "p1", pubkey: "x", name: "Pixel", paired: new Date().toISOString() }] });
    const out2 = execFileSync(process.execPath, ["--no-warnings", cli, "rotate-keys", "--phone", "--yes"], { env, encoding: "utf8" });
    assert.match(out2, /sudo urd pair --relay https:\/\/relay\.example/);
    assert.equal(fs.existsSync(relayConfigPath(home)), false);
    assert.equal(fs.existsSync(e2eKeyPath(home)), false);
  } finally {
    await d.close();
  }
});
