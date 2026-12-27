// Checking, copying and adding up the record happens off the daemon's main thread, and gives the same answers.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-reader-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.URD_HOME, { recursive: true });
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { Ledger } = await import("../src/ledger.js");
const { RecordReader } = await import("../src/daemon/recordReader.js");
const { RecordViews } = await import("../src/daemon/recordViews.js");
const { listBackups } = await import("../src/daemon/backups.js");

function make(name: string, n: number) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "l.db");
  const ledger = new Ledger(file, { keyDir: dir });
  add(ledger, n);
  return { dir, file, ledger, reader: new RecordReader(file, ledger) };
}
function add(l: InstanceType<typeof Ledger>, n: number) {
  for (let i = 0; i < n; i++) l.appendEvent({ agent: i % 3 ? "claude-code" : "cursor", tool: "Bash", input: { command: `rm -rf build-${i}` }, tier: i % 5 ? "low" : "critical", decision: i % 5 ? "allow" : i % 2 ? "ask" : "deny", summary: `delete ${i}`, session_id: `s${i % 4}`, cwd: `/work/p${i % 2}` });
}

/** Rows straight from SQLite have no prototype; ones from a worker do. Compare what's in them. */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;

test("the worker's answers are the same as reading the record directly", async () => {
  const { ledger, reader } = make("same", 120);
  const v = new RecordViews(ledger);
  const edges = Array.from({ length: 7 }, (_, i) => new Date(Date.now() - (6 - i) * 3_600_000 + 60_000).toISOString());
  const old = "1970-01-01T00:00:00Z";
  assert.deepEqual(plain(await reader.ask("summary", old)), plain(v.summary(old)));
  assert.deepEqual(plain(await reader.ask("activity", edges)), plain(v.activity(edges)));
  assert.deepEqual(plain(await reader.ask("activityForPhone", edges)), plain(v.activityForPhone(edges)));
  assert.deepEqual(plain(await reader.ask("sessions", old, undefined, 0, 20, [], true)), plain(v.sessions(old, undefined, 0, 20, [], true)));
  assert.deepEqual(plain(await reader.ask("sessionsForPhone", old, undefined, 0)), plain(v.sessionsForPhone(old, undefined, 0)));
  assert.deepEqual(plain(await reader.ask("page", { q: "build" }, true)), plain(v.page({ q: "build" }, true)));
  assert.deepEqual(plain(await reader.ask("page", { limit: 10 }, false)), plain(v.page({ limit: 10 }, false)));
  assert.deepEqual(plain(await reader.ask("searchForPhone", "delete")), plain(v.searchForPhone("delete")));
  assert.deepEqual(plain(await reader.ask("digestSource", old)), plain(v.digestSource(old)));
  assert.deepEqual(plain(await reader.verify()), plain(ledger.verify()));
  const { generated: _a, ...a } = await reader.export({ q: "build" }, 50);
  const { generated: _b, ...b } = v.export({ q: "build" }, 50);
  assert.deepEqual(a, b);
  // It sees what was written a moment ago.
  add(ledger, 1);
  assert.equal((await reader.ask("summary", old)).last, 121);
  await reader.close();
  ledger.close();
});

test("entries written during a check don't make it fail, and checking doesn't hold up writing", async () => {
  const { ledger, reader } = make("busy", 5000);
  let finished = false;
  const check = reader.verify().then((v) => ((finished = true), v));
  let wrote = 0;
  while (!finished) {
    add(ledger, 1);
    wrote++;
    await new Promise((r) => setImmediate(r));
  }
  const v = await check;
  assert.equal(v.ok, true, v.problems[0]);
  assert.equal(v.signed, v.count);
  assert.ok(wrote > 10, `only ${wrote} written during the check`);
  await reader.close();
  ledger.close();
});

test("a changed entry is found, even by a check asked for while another runs", async () => {
  const { file, ledger, reader } = make("changed", 3000);
  const first = reader.verify();
  const db = new DatabaseSync(file);
  await first;
  const running = reader.verify();
  db.exec("PRAGMA busy_timeout = 5000; DROP TRIGGER entries_no_update; UPDATE entries SET summary = 'nothing to see' WHERE seq = 7");
  const after = reader.verify();
  await running;
  const v = await after;
  assert.equal(v.ok, false);
  assert.match(v.problems[0]!, /Entry 7 was changed/);
  db.close();
  await reader.close();
  ledger.close();
});

test("replacing the record's key while it's checked doesn't look like damage", async () => {
  const { ledger, reader } = make("rotate", 1500);
  const check = reader.verify();
  ledger.rotateKey();
  add(ledger, 3);
  const v = await check;
  assert.equal(v.ok, true, v.problems[0]);
  assert.equal(v.keyId, ledger.keyId());
  await reader.close();
  ledger.close();
});

test("the copy is made and checked, leftovers of a cut-short one go, and the reader can't write", async () => {
  const { dir, file, ledger, reader } = make("copy", 50);
  const left = path.join(dir, "backups", ".record-2026-01-01T00-00-00-000Z.db.tmp");
  fs.mkdirSync(path.dirname(left), { recursive: true });
  fs.writeFileSync(left, "x");
  fs.utimesSync(left, new Date(0), new Date(0));
  const b = await reader.backup(dir, dir);
  assert.equal(b.ok, true);
  assert.equal(b.entries, 50);
  assert.equal(listBackups(dir).length, 1);
  assert.equal(fs.existsSync(left), false);
  const ro = new Ledger(file, { readOnly: ledger.publicKeys() });
  assert.throws(() => add(ro, 1), /readonly/);
  ro.close();
  await reader.close();
  ledger.close();
});

test("a check that can't be done is an error, never an intact record", async () => {
  const { ledger, reader } = make("gone", 5);
  const missing = new RecordReader(path.join(tmp, "nowhere", "l.db"), ledger);
  await assert.rejects(missing.verify());
  await assert.rejects(missing.ask("summary", "1970"));
  const check = reader.verify();
  await reader.close();
  await assert.rejects(check);
  ledger.close();
});
