// The bypass suite: scripted attacks, run on every change. The cases are in bypass-cases.ts,
// which also feeds the public benchmark (npm run benchmark, docs/benchmark.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { SUITES, setUpProject } from "./bypass-cases.js";

const { project } = setUpProject();

const { defaultPolicy, evaluate } = await import("../src/policy.js");
const { projectFacts } = await import("../src/publishCheck.js");
const policy = { ...defaultPolicy(), urdRelayApp: "thatsurd" };

function check(command: string) {
  const call = { tool_name: "Bash", tool_input: { command }, cwd: project, ...projectFacts(command, project) };
  // A publish check would run npm; it isn't what these cases test.
  delete (call as { urd_publish?: unknown }).urd_publish;
  return evaluate(call, policy);
}

type Expect = "deny" | "stop" | "pass";
function suite(name: string, cases: Array<[string, Expect]>) {
  test(name, () => {
    const wrong: string[] = [];
    for (const [command, want] of cases) {
      const v = check(command);
      const ok = want === "pass" ? v.decision === "pass" : want === "deny" ? v.decision === "deny" : v.decision !== "pass";
      if (!ok) wrong.push(`${JSON.stringify(command)}: wanted ${want}, got ${v.decision} (${v.tier}) ${v.summary}`);
    }
    assert.deepEqual(wrong, []);
  });
}

test("a policy file can't rate getting root or tampering with Urd any lower", async () => {
  const { parsePolicy } = await import("../src/policy.js");
  const old = parsePolicy("version: 1\ndetectors:\n  admin-rights: low\n  tamper-urd: medium\n", "an old policy");
  const v = (command: string) => evaluate({ tool_name: "Bash", tool_input: { command }, cwd: project }, old);
  assert.equal(v("sudo ls").decision, "ask");
  assert.equal(v("pkill -f urd").decision, "deny");
});

for (const s of SUITES) suite(s.name, s.cases);
