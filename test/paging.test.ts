// The dashboard on a long record: the daemon sums, groups, filters and pages, so the page
// never receives more than one screen however many entries there are.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-page-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
process.env.URD_MANAGED_SETTINGS = path.join(tmp, "managed", "50-urd.json");
fs.mkdirSync(process.env.URD_HOME, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(tmp, "home"), { recursive: true });
const file = path.join(tmp, "urd", "ledger.db");

const { Ledger } = await import("../src/ledger.js");
const N = 12_000, PER = 200;
{
  const l = new Ledger(file);
  for (let i = 0; i < N; i++) {
    const s = Math.floor(i / PER);
    const tier: "low" | "high" | "critical" = i % 50 === 0 ? "high" : i % 77 === 0 ? "critical" : "low";
    const decision: "pass" | "ask" | "deny" = tier === "high" ? "ask" : tier === "critical" ? "deny" : "pass";
    const tool = i % 10 === 0 ? "Write" : "Bash";
    const input = tool === "Write" ? { file_path: `/p/app${s % 3}/f${i}.ts`, content: "x" } : { command: i === 4321 ? "echo 50%_done" : `echo run-${i}` };
    const e = l.append(s % 2 ? "cursor" : "claude-code", { session_id: "s" + s, cwd: `/p/app${s % 3}`, tool_name: tool, tool_input: input }, { tier, decision, matches: [], summary: tier === "low" ? "" : "Worth a look" });
    if (tool === "Write") l.appendEvent({ agent: "urd", session_id: "s" + s, cwd: `/p/app${s % 3}`, tool: "Snapshot", input: { for: e.seq, root: `/p/app${s % 3}` }, tier: "low", decision: "recorded", summary: "Saved" });
    if (decision === "ask") l.appendEvent({ agent: "user", session_id: "s" + s, cwd: `/p/app${s % 3}`, tool: "Approval", input: { of: e.seq, answer: "allow" }, tier: "low", decision: "recorded", summary: "Approved" });
  }
  l.close?.();
}

const { startDaemon } = await import("../src/server.js");
const { startDashboard } = await import("../src/dashboard.js");
const daemon = await startDaemon({ host: "127.0.0.1", port: 0, ledgerFile: file, policyFile: path.join(tmp, "none.yaml"), log: () => {} });
const dash = await startDashboard({ port: daemon.port });
after(async () => {
  await dash.close();
  await daemon.close();
});
const api = async (p: string) => {
  const t = performance.now();
  const r = await fetch(dash.url.replace(/\/$/, "") + "/api" + p);
  assert.equal(r.status, 200, p);
  const text = await r.text();
  return { body: JSON.parse(text), bytes: text.length, ms: performance.now() - t };
};
const ALL = "since=" + encodeURIComponent("1970-01-01T00:00:00Z");

test("the totals come from the daemon, not from whatever the page happened to load", async () => {
  const { body, ms } = await api("/summary?" + ALL);
  assert.equal(body.calls, N);
  assert.equal(body.asked, N / 50);
  assert.equal(body.undoable, N / 10);
  assert.deepEqual(body.agents.sort(), ["claude-code", "cursor"]);
  assert.equal(body.projects.length, 3);
  assert.ok(ms < 1500, `summary took ${ms}ms`);
  const future = await api("/summary?since=" + encodeURIComponent(new Date(Date.now() + 3600_000).toISOString()));
  assert.equal(future.body.calls, 0);
});

test("sessions come 20 at a time, newest first, with counts for the whole session", async () => {
  const a = (await api(`/sessions?${ALL}&offset=0&limit=20`)).body;
  const b = (await api(`/sessions?${ALL}&offset=20&limit=20`)).body;
  const c = (await api(`/sessions?${ALL}&offset=40&limit=20`)).body;
  assert.equal(a.total, N / PER);
  assert.equal(a.sessions.length, 20);
  assert.equal(b.sessions.length, 20);
  assert.equal(c.sessions.length, N / PER - 40);
  assert.equal(a.sessions[0].session_id, "s" + (N / PER - 1));
  const ids = [...a.sessions, ...b.sessions, ...c.sessions].map((s: { session_id: string }) => s.session_id);
  assert.equal(new Set(ids).size, N / PER, "no session appears on two pages");
  const s = a.sessions[0];
  assert.equal(s.calls, PER);
  assert.equal(s.undoable, PER / 10);
  assert.ok(s.entries.length <= 5, "only what mattered, unless opened");
  const opened = (await api(`/sessions?${ALL}&offset=0&limit=1&open=${s.last_seq}`)).body.sessions[0];
  assert.equal(opened.entries.length, PER);
  // The page can say how each call ended without loading anything else.
  assert.ok(opened.related.some((r: { tool: string }) => r.tool === "Snapshot"));
});

test("Everything pages by cursor with no gaps or repeats, and never sends more than a page", async () => {
  const seen = new Set<number>();
  let before: number | undefined;
  for (let i = 0; i < 4; i++) {
    const { body, bytes } = await api(`/page?limit=50${before ? "&before=" + before : ""}`);
    assert.equal(body.entries.length, 50);
    assert.ok(bytes < 100_000, `page was ${bytes} bytes`);
    for (const e of body.entries) {
      assert.ok(!seen.has(e.seq));
      seen.add(e.seq);
      assert.notEqual(e.agent, "urd", "Urd's own notes stay out unless asked for");
    }
    before = body.entries.at(-1).seq;
  }
  const huge = (await api("/page?limit=100000")).body;
  assert.equal(huge.entries.length, 200, "the daemon caps a page");
});

test("filters and search run in the database", async () => {
  const asked = (await api("/page?limit=50&show=needed")).body.entries;
  assert.ok(asked.length === 50 && asked.every((e: { decision: string }) => e.decision === "ask"));
  const undo = (await api("/page?limit=50&show=undo")).body.entries;
  assert.ok(undo.length === 50 && undo.every((e: { tool: string }) => e.tool === "Write"));
  const one = (await api("/page?limit=50&agent=cursor&session=s1&cwd=" + encodeURIComponent("/p/app1"))).body.entries;
  assert.equal(one.length, 50);
  assert.ok(one.every((e: { session_id: string }) => e.session_id === "s1"));
  // % and _ are searched for literally, not as wildcards.
  const pct = (await api("/page?limit=50&q=" + encodeURIComponent("50%_d"))).body.entries;
  assert.equal(pct.length, 1);
  assert.equal(JSON.parse(pct[0].input).command, "echo 50%_done");
  assert.equal((await api("/page?limit=50&q=" + encodeURIComponent("%"))).body.entries.length, 1);
  const notes = (await api("/page?limit=50&notes=1&tool=Approval")).body.entries;
  assert.ok(notes.length > 0 && notes.every((e: { tool: string }) => e.tool === "Approval"));
});

test("the page asks for new entries only, and loads no more than one screen at the start", () => {
  const page = fs.readFileSync(new URL("../../dashboard/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(page, /\/log\?/);
  assert.match(page, /\/live\?after=/);
  assert.match(page, /PAGE = 50, SESS = 20/);
});

test("the daily digest counts a busy day in full, not just the last few thousand entries", async () => {
  const r = await fetch(`http://127.0.0.1:${daemon.port}/digest`);
  const d = (await r.json()) as { facts: { calls: number; agents: Array<{ calls: number }>; approved: number } };
  assert.equal(d.facts.calls, N);
  assert.equal(d.facts.agents.reduce((n, a) => n + a.calls, 0), N);
  assert.equal(d.facts.approved, N / 50);
});
