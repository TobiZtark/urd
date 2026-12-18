// Notifications: you hear about an agent waiting for your approval without watching a window.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-notify-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.URD_USER_HOME, { recursive: true });
fs.mkdirSync(process.env.URD_HOME, { recursive: true });

const { startDaemon } = await import("../src/server.js");
const { startRelay } = await import("../src/relay.js");
const { relayFetch } = await import("../src/phoneLink.js");
const { Notices } = await import("../src/daemon/notices.js");

test("a listener waiting for notices wakes as soon as one arrives", async () => {
  const n = new Notices();
  const t = Date.now();
  setTimeout(() => n.add({ kind: "alert", agent: "a", project: "p", text: "x" }), 100);
  const got = await n.after(0, 5000);
  assert.equal(got.length, 1);
  assert.ok(Date.now() - t < 1000);
  assert.deepEqual(await n.after(1, 0), []);
});

test("an agent asking you for approval becomes a notice; ordinary calls don't", async () => {
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "l.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false });
  const base = `http://127.0.0.1:${d.port}`;
  const hook = (command: string) =>
    fetch(`${base}/hook/claude-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", cwd: path.join(tmp, "shop-api"), tool_name: "Bash", tool_input: { command } }),
    }).then((r) => r.json());
  try {
    const start = (await (await fetch(`${base}/notices`)).json()) as { last: number };
    const waiting = fetch(`${base}/notices?after=${start.last}&wait=10`).then((r) => r.json()) as Promise<{ notices: any[] }>;
    await hook("ls");
    const out = (await hook("sudo whoami")) as any;
    assert.equal(out.hookSpecificOutput.permissionDecision, "ask");
    const got = await waiting;
    assert.equal(got.notices.length, 1);
    assert.equal(got.notices[0].kind, "approval");
    assert.equal(got.notices[0].where, "agent");
    assert.equal(got.notices[0].project, "shop-api");
    assert.match(got.notices[0].text, /root|admin/i);

    const t = (await (await fetch(`${base}/notices/test`, { method: "POST", body: "{}" })).json()) as any;
    assert.equal(t.phone, null, "no phone paired");
  } finally {
    await d.close();
  }
});

test("the relay tells a computer which phones can be notified, and limits test notifications", async () => {
  const relay = await startRelay({ host: "127.0.0.1", port: 0, dataDir: path.join(tmp, "relay"), log: () => {} });
  try {
    const R = `http://127.0.0.1:${relay.port}`;
    const reg = (await relayFetch(R, null, "POST", "/v1/devices", { pubkey: "x", name: "mac" })) as { deviceToken: string };
    assert.deepEqual(await relayFetch(R, reg.deviceToken, "GET", "/v1/device/phones"), { phones: [] });
    assert.deepEqual(await relayFetch(R, reg.deviceToken, "POST", "/v1/device/test-push", {}), { phones: 0, sent: 0 });
    await assert.rejects(relayFetch(R, reg.deviceToken, "POST", "/v1/device/test-push", {}), /less than a minute/);
    await assert.rejects(relayFetch(R, "wrong", "GET", "/v1/device/phones"));
  } finally {
    await relay.close();
  }
});

test("the Mac notifier app's one-shot check prints new notices one per line, and urd doctor can tell it's running", async () => {
  const { execFile } = await import("node:child_process");
  const d = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: path.join(tmp, "l3.db"), policyFile: path.join(tmp, "none.yaml"), log: () => {}, agentScan: false });
  const cli = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "src", "cli.js");
  const run = (...args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile(process.execPath, ["--no-warnings", cli, "notify", "--once", "--port", String(d.port), ...args], { env: process.env }, (e, out) => (e ? reject(e) : resolve(out))),
    );
  try {
    const last = Number((await run("--after", "-1")).trim());
    assert.ok(Number.isInteger(last));
    const pending = run("--after", String(last));
    await new Promise((r) => setTimeout(r, 300));
    await fetch(`http://127.0.0.1:${d.port}/hook/claude-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", cwd: path.join(tmp, "shop-api"), tool_name: "Bash", tool_input: { command: "git push --force origin main" } }),
    });
    const lines = (await pending).trim().split("\n");
    assert.ok(Number(lines[0]) > last, "the number to ask from next time");
    const [title, who, text] = lines[1]!.split("\t");
    assert.equal(title, "Urd: an agent needs your approval");
    assert.equal(who, "Claude Code in shop-api");
    assert.match(text!, /Replace the shared copy of (a branch|the branch \S+)/);
    const h = (await (await fetch(`http://127.0.0.1:${d.port}/health`)).json()) as { notifier: number };
    assert.ok(Date.now() - h.notifier < 30_000, "the daemon saw a notifier ask");
  } finally {
    await d.close();
  }
});
