// sudo urd lock: secrets files the operating system won't let anything change or delete.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-lock-"));
const home = path.join(tmp, "home");
const project = path.join(home, "code", "app");
fs.mkdirSync(path.join(project, "node_modules", "pkg"), { recursive: true });
fs.mkdirSync(path.join(project, "config"), { recursive: true });
fs.writeFileSync(path.join(project, ".env"), "KEY=1\n");
fs.writeFileSync(path.join(project, "config", ".env.production"), "KEY=2\n");
fs.writeFileSync(path.join(project, ".env.example"), "KEY=\n");
fs.writeFileSync(path.join(project, "app.js"), "x\n");
fs.writeFileSync(path.join(project, "node_modules", "pkg", ".env"), "not ours\n");
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = home;
process.env.URD_POLICY = path.join(tmp, "etc", "policy.yaml");
fs.mkdirSync(path.join(tmp, "etc"), { recursive: true });

const { secretsIn, lockFiles, unlockFiles, lockStatus, osLocker } = await import("../src/lock.js");
const { defaultPolicy } = await import("../src/policy.js");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const listFile = path.join(tmp, "etc", "locks.json");

// The real lock needs root and a filesystem that supports it.
let canLock = false;
try {
  const probe = path.join(tmp, "probe");
  fs.writeFileSync(probe, "");
  osLocker.lock(probe);
  osLocker.unlock(probe);
  canLock = true;
} catch {
  canLock = false;
}
after(() => {
  // Leave nothing locked behind.
  try {
    unlockFiles("all", listFile);
  } catch {
    // nothing locked
  }
});

test("the secrets files in a project are found by the policy, skipping examples and dependencies", () => {
  const p = defaultPolicy();
  const found = secretsIn(project, p.secretPaths, p.notSecretPaths, home).map((f) => path.relative(project, f));
  assert.ok(found.includes(".env"));
  assert.ok(found.includes(path.join("config", ".env.production")));
  assert.ok(!found.includes("app.js"));
  assert.ok(!found.some((f) => f.startsWith("node_modules")));
});

test("a locked file can't be changed or deleted until it's unlocked", { skip: !canLock && "needs root and a filesystem with immutable files" }, () => {
  const env = path.join(project, ".env");
  const r = lockFiles([env], listFile);
  assert.deepEqual(r.locked, [env]);
  assert.throws(() => fs.writeFileSync(env, "changed"), /EPERM|EACCES/);
  assert.throws(() => fs.unlinkSync(env), /EPERM|EACCES/);
  assert.equal(fs.readFileSync(env, "utf8"), "KEY=1\n", "it can still be read");
  assert.equal(lockStatus(listFile).find((x) => x.path === env)?.holds, true);
  assert.deepEqual(lockFiles([env], listFile).already, [env]);
  const u = unlockFiles(env, listFile);
  assert.deepEqual(u.unlocked, [env]);
  fs.writeFileSync(env, "KEY=1\n");
  assert.equal(lockStatus(listFile).length, 0);
});

test("sudo urd lock locks a project's secrets, and urd doctor notices a lock that was removed", { skip: !canLock && "needs root and a filesystem with immutable files" }, () => {
  const run = (...a: string[]) => spawnSync(process.execPath, ["--no-warnings", CLI, ...a], { encoding: "utf8", env: process.env, cwd: project });
  const r = run("lock", project);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Locked .*\.env\n/);
  assert.match(r.stdout, /config\/\.env\.production/);
  assert.match(run("lock", "--list").stdout, /locked  .*\.env/);
  // Someone with root removes a lock behind Urd's back.
  execFileSync(process.platform === "darwin" ? "chflags" : "chattr", process.platform === "darwin" ? ["noschg", path.join(project, ".env")] : ["-i", path.join(project, ".env")]);
  assert.match(run("doctor").stdout, /the lock has been removed/);
  const u = run("unlock", project);
  assert.equal(u.status, 0);
  assert.match(u.stdout, /Unlocked .*config\/\.env\.production/);
});
