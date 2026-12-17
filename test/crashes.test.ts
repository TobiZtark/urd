// Crashes: you hear why, and a crash loop is reported once an hour, not on every restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crashReason, noteStart, recordCrash } from "../src/daemon/crashes.js";

const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), "urd-crash-"));

test("a clean start says nothing", () => {
  const dir = fresh();
  const r = noteStart(dir, { unclean: false });
  assert.equal(r.text, null);
  assert.equal(r.recentStarts, 1);
});

test("a crash is reported with its error, once", () => {
  const dir = fresh();
  recordCrash(dir, new Error("database disk image is malformed\n    at Ledger.open"));
  const r = noteStart(dir, { unclean: true, lastRunAt: new Date() });
  assert.match(r.text!, /Urd crashed.*database disk image is malformed/);
  assert.doesNotMatch(r.text!, /at Ledger/);
  assert.equal(fs.existsSync(path.join(dir, "last-crash.json")), false, "the crash note is used up");
  assert.equal(fs.statSync(path.join(dir, "starts.json")).mode & 0o777, 0o600);
});

test("an unclean stop without a caught error keeps the old wording", () => {
  const r = noteStart(fresh(), { unclean: true });
  assert.match(r.text!, /stopped without shutting down properly/);
});

test("repeated crashes become one crash-loop alert an hour", () => {
  const dir = fresh();
  const t0 = Date.now();
  noteStart(dir, { unclean: false, now: t0 });
  recordCrash(dir, new Error("boom"), t0 + 1000);
  const a = noteStart(dir, { unclean: true, now: t0 + 5000 });
  assert.equal(a.looping, false);
  recordCrash(dir, new Error("boom"), t0 + 6000);
  const b = noteStart(dir, { unclean: true, now: t0 + 10_000 });
  assert.equal(b.looping, true);
  assert.match(b.text!, /keeps crashing: it has started 3 times.*blocked.*Last error: boom/);
  const c = noteStart(dir, { unclean: true, now: t0 + 20_000 });
  assert.equal(c.looping, true);
  assert.equal(c.text, null, "not again within the hour");
  // Starts older than 15 minutes don't count.
  const d = noteStart(dir, { unclean: true, now: t0 + 16 * 60_000 });
  assert.equal(d.looping, false);
  assert.match(d.text!, /stopped without shutting down/);
});

test("a long error is cut short", () => {
  assert.equal(crashReason(new Error("x".repeat(500))).length, 200);
  assert.equal(crashReason("plain"), "plain");
});
