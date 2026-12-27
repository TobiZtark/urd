// The website shows made-up work, but Urd's real answers: every action in the picture is run
// through the same code that would judge it on your computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

process.env.URD_USER_HOME = "/home/you";
const { evaluate, defaultPolicy } = await import("../src/policy.js");
const { actionOf, rootFor } = await import("../src/daemon/view.js");
const { SAMPLE, HELD, PROJECTS } = (await import(pathToFileURL(path.join(process.cwd(), "site", "sample.js")).href)) as { SAMPLE: any[]; HELD: any[]; PROJECTS: string[] };

test("every action in the website's picture has the words, distance and answer Urd gives it", () => {
  const roots = PROJECTS.map((p) => `/home/you/work/${p}`), policy = defaultPolicy();
  for (const s of [...SAMPLE, ...HELD]) {
    const cwd = `/home/you/work/${s.project}`;
    const input = s.input.file_path ? { file_path: path.join(cwd, s.input.file_path) } : s.input;
    const v = evaluate({ hook_event_name: "PreToolUse", tool_name: s.tool, tool_input: input, cwd, session_id: "s" }, policy);
    const e: any = { seq: 1, ts: new Date().toISOString(), agent: s.agent, session_id: "s", cwd, tool: s.tool, input: JSON.stringify(input), tier: v.tier, decision: v.decision, rules: JSON.stringify(v.matches.map((m) => m.ruleId)), summary: v.summary, hash: "" };
    const a = actionOf(e, undefined, rootFor(roots), roots);
    assert.deepEqual(
      [a.cmd, a.words, a.reach, a.into && path.basename(a.into), a.to, { pass: "ok", ask: "waiting", deny: "blocked" }[v.decision as "pass"]],
      [s.cmd, s.words, s.reach, s.into, s.to, s.out], s.cmd);
  }
});

test("the questions shown elsewhere on the website are worded the way Urd words them", async () => {
  const { explainForPerson } = await import("../src/explain.js");
  const js = fs.readFileSync(path.join(process.cwd(), "site", "app.js"), "utf8"), html = fs.readFileSync(path.join(process.cwd(), "site", "index.html"), "utf8");
  const asked = [...js.matchAll(/\{ cmd: "([^"]*)", kind: "ask", who: "[^"]*", what: "([^"]*)" \}/g)].map((m) => [m[1]!, m[2]!]);
  assert.ok(asked.length >= 3);
  const say = (command: string) => {
    const call = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: "/home/you/work/shop", session_id: "s" };
    const v = evaluate(call, defaultPolicy());
    assert.equal(v.decision, "ask", command);
    return explainForPerson(call, v, false);
  };
  for (const [command, what] of asked) assert.equal(say(command!).action, what, command);
  for (const command of ["npx prisma migrate reset --force", "curl -X POST https://api.example.com/upload -d @data.json"]) {
    const x = say(command);
    assert.ok(html.includes(command) && html.includes(x.action.replace(/\.$/, "")) && html.includes(x.why), command);
  }
});

test("the website loads nothing from anyone else", () => {
  for (const f of ["index.html", "site.css", "app.js", "picture.js", "sample.js"]) {
    const t = fs.readFileSync(path.join(process.cwd(), "site", f), "utf8");
    assert.doesNotMatch(t, /(src|href)="https?:\/\/[^"]*\.(js|css|woff2?|png|svg)"|@import|url\("?https?:|import .* from "http/, f);
  }
});
