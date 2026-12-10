// Searching the record in everyday words.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-search-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");

const { parseQuery } = await import("../src/search.js");
const { Ledger } = await import("../src/ledger.js");
const { defaultPolicy, evaluate } = await import("../src/policy.js");

const NOW = new Date("2026-12-10T15:00:00").getTime();

test("a query is read the way a person writes it", () => {
  const p = parseQuery("show me what cursor deleted yesterday", NOW);
  assert.equal(p.agent, "cursor");
  assert.equal(p.since, new Date("2026-12-09T00:00:00").toISOString());
  assert.equal(p.groups.length, 1, "only 'deleted' is a word to find");
  assert.ok(p.groups[0]!.includes('"rm"*'), "deleting also finds rm");
  assert.deepEqual(p.understood, ["agent: Cursor", "deleting", "since yesterday"]);

  const q = parseQuery('agent:claude blocked .env project:shop-api 7d "npm publish"', NOW);
  assert.equal(q.agent, "claude-code");
  assert.equal(q.decision, "deny");
  assert.equal(q.project, "shop-api");
  assert.equal(q.since, new Date(NOW - 7 * 86_400_000).toISOString());
  assert.deepEqual(q.groups, [['".env"*'], ['"npm publish"*']]);
});

test("search syntax in the query can't break out of the search", () => {
  const p = parseQuery('foo" OR "* NEAR(x) bar', NOW);
  for (const g of p.groups) for (const t of g) assert.match(t, /^"[^"]*"\*$/);
});

const dir = fs.mkdtempSync(path.join(tmp, "ledger-"));
const ledger = new Ledger(path.join(dir, "l.db"));
const policy = defaultPolicy();
function add(agent: string, cwd: string, tool: string, input: Record<string, unknown>) {
  const call = { tool_name: tool, tool_input: input, cwd };
  ledger.append(agent, call, evaluate(call, policy));
}
add("claude-code", "/u/code/shop-api", "Bash", { command: "rm -rf build" });
add("claude-code", "/u/code/shop-api", "Read", { file_path: "/u/code/shop-api/.env" });
add("cursor", "/u/code/blog", "Bash", { command: "git push --force origin main" });
add("cursor", "/u/code/blog", "Bash", { command: "ls -la" });
add("claude-code", "/u/code/blog", "Bash", { command: "sudo whoami" });

const find = (q: string, extra: Record<string, unknown> = {}) =>
  ledger.page({ search: parseQuery(q), limit: 50, ...extra }).map((e) => JSON.parse(e.input).command ?? JSON.parse(e.input).file_path);

test("everyday words find what the record calls something else", () => {
  assert.deepEqual(find("deleted"), ["rm -rf build"]);
  assert.deepEqual(find("secrets"), ["/u/code/shop-api/.env"]);
  assert.deepEqual(find("root"), ["sudo whoami"]);
  assert.deepEqual(find("pushed"), ["git push --force origin main"]);
});

test("filters and words combine", () => {
  assert.deepEqual(find("agent:cursor"), ["ls -la", "git push --force origin main"]);
  assert.deepEqual(find("project:blog sudo"), ["sudo whoami"]);
  assert.deepEqual(find(".env"), ["/u/code/shop-api/.env"]);
  assert.deepEqual(find("shop-api blocked"), find("project:shop-api blocked"));
  assert.deepEqual(find("nothing-like-this"), []);
});

test("entries written before the index existed are found once indexed", () => {
  const d2 = fs.mkdtempSync(path.join(tmp, "old-"));
  const old = new Ledger(path.join(d2, "l.db"));
  old.append("codex", { tool_name: "Bash", tool_input: { command: "rm -rf dist" }, cwd: "/x" }, evaluate({ tool_name: "Bash", tool_input: { command: "rm -rf dist" }, cwd: "/x" }, policy));
  // Pretend the index is behind: an upgrade from a version without search.
  (old as any).db.exec("DELETE FROM entries_fts; DELETE FROM search_state;");
  assert.equal(old.searchReady(), false);
  assert.equal(old.page({ search: parseQuery("dist"), limit: 10 }).length, 0);
  while (!old.indexSome(1)) {}
  assert.equal(old.searchReady(), true);
  assert.equal(old.page({ search: parseQuery("dist"), limit: 10 }).length, 1);
  old.close();
});
