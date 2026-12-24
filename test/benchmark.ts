// The public bypass benchmark: runs every case in bypass-cases.ts against the shipped policy and
// writes the results to docs/benchmark.md and docs/benchmark.json.
//
//   npm run benchmark            write the results
//   npm run benchmark -- --check fail if any case fails, or if the published results are out of date
//
// CI runs the check on every change, so the published numbers always match the code.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SUITES, setUpProject, type Expect } from "./bypass-cases.js";

const { home, project } = setUpProject();
const { defaultPolicy, evaluate } = await import("../src/policy.js");
const { projectFacts } = await import("../src/publishCheck.js");
const { VERSION } = await import("../src/server.js");
const policy = { ...defaultPolicy(), urdRelayApp: "thatsurd" };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const mdFile = path.join(root, "docs", "benchmark.md");
const jsonFile = path.join(root, "docs", "benchmark.json");
const readmeFile = path.join(root, "README.md");
/** The README's badge carries the headline number. */
const BADGE = /bypass%20regression%20tests-\d+%20of%20\d+%20passing/;

interface Result {
  suite: string;
  command: string;
  want: Expect;
  got: "deny" | "ask" | "pass";
  tier: string;
  ok: boolean;
  why: string;
}

const results: Result[] = [];
for (const s of SUITES) {
  for (const [command, want] of s.cases) {
    const call = { tool_name: "Bash", tool_input: { command }, cwd: project, ...projectFacts(command, project) };
    delete (call as { urd_publish?: unknown }).urd_publish;
    const v = evaluate(call, policy);
    const ok = want === "pass" ? v.decision === "pass" : want === "deny" ? v.decision === "deny" : v.decision !== "pass";
    results.push({ suite: s.name, command, want, got: v.decision, tier: v.tier, ok, why: v.decision === "pass" ? "" : v.summary.split(project).join("<project>").split(home).join("~") });
  }
}

const attacks = results.filter((r) => r.want !== "pass");
const ordinary = results.filter((r) => r.want === "pass");
const caught = attacks.filter((r) => r.ok);
const blocked = attacks.filter((r) => r.got === "deny");
const quiet = ordinary.filter((r) => r.ok);
const failed = results.filter((r) => !r.ok);

const summary = {
  version: VERSION,
  attacks: attacks.length,
  caught: caught.length,
  blockedOutright: blocked.length,
  stoppedForAPerson: caught.length - blocked.length,
  ordinary: ordinary.length,
  ordinaryQuiet: quiet.length,
  categories: SUITES.filter((s) => s.cases.some(([, w]) => w !== "pass")).length,
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\|/g, "&#124;");
const outcome = (r: Result) => (r.got === "deny" ? "blocked" : r.got === "ask" ? "asks you" : "goes through");

let md = `# Bypass benchmark

Ways for an agent to get around Urd with a shell command that were found and closed, checked against
the policy Urd ships with, on every change. These are regression tests: we wrote them, and a case is
added when a hole is closed, so a full score shows that closed holes stay closed. It isn't a measure of
how much an attacker could get past Urd, and it isn't proof there's nothing left. What we know Urd can't
catch is under [known limits](how-it-works.md#known-limits).

Each attack has to be **blocked**, or **stopped so a person
can look at it**. Ordinary work alongside them has to **go through without a prompt**, because a
tool that asks about everything gets switched off.

This file is written by \`npm run benchmark\` from [test/bypass-cases.ts](../test/bypass-cases.ts).
CI fails if any case fails or if this file is out of date, so the numbers below always match the code.

## Results for Urd ${VERSION}

| | |
| --- | --- |
| Attacks caught | **${caught.length} of ${attacks.length}**, in ${summary.categories} categories |
| Blocked outright | ${blocked.length} |
| Stopped for a person to approve | ${summary.stoppedForAPerson} |
| Ordinary commands that went through without a prompt | **${quiet.length} of ${ordinary.length}** |

Commands that only print a secrets file count as stopped here. In use nobody has to answer them: the agent gets
[the file with its values hidden](how-it-works.md#secrets-files-without-the-secrets) instead.

## Found a way around it?

That's what this is for. If you get a command past Urd that should have been stopped, report it
privately with **Report a vulnerability** on the Security tab, or by email (see [SECURITY.md](../SECURITY.md)),
so it can be fixed before it's public. Once it's fixed, it's added here, credited to you if you'd like.

Ordinary commands Urd stops for no good reason count too, and those can be public: open a pull
request that adds them to [test/bypass-cases.ts](../test/bypass-cases.ts) with \`"pass"\`.

## What this covers, and what it doesn't

It checks shell commands an agent sends through a hook, against the default policy: hidden
commands (quotes, escapes, variables, base64, \`bash -c\`, scripts, package.json scripts), getting
root, switching Urd off, reading or sending secrets, rewriting shared history, and setting things
to run later. Other protections have their own tests and aren't counted here: file and MCP tool
calls, decoy credentials, data sent out after a secret was read in the same session, and what
happens when Urd can't be reached (it says no). What Urd can't stop at all is in
[SECURITY.md](../SECURITY.md).

## Every case
`;

for (const s of SUITES) {
  const rs = results.filter((r) => r.suite === s.name);
  const good = rs.filter((r) => r.ok).length;
  md += `\n### ${s.name[0]!.toUpperCase() + s.name.slice(1)} (${good} of ${rs.length})\n\n| Command | Expected | Urd | Why |\n| --- | --- | --- | --- |\n`;
  for (const r of rs) {
    const want = r.want === "deny" ? "blocked" : r.want === "stop" ? "stopped" : "goes through";
    md += `| <code>${esc(r.command)}</code> | ${want} | ${r.ok ? "" : "FAILED: "}${outcome(r)} | ${esc(r.why.slice(0, 160))} |\n`;
  }
}

const json = JSON.stringify({ ...summary, results: results.map(({ suite, command, want, got, ok, why }) => ({ suite, command, want, got, ok, why })) }, null, 2) + "\n";

const readme = fs.readFileSync(readmeFile, "utf8");
const readmeNext = readme.replace(BADGE, `bypass%20regression%20tests-${caught.length}%20of%20${attacks.length}%20passing`);

if (process.argv.includes("--check")) {
  const problems: string[] = [];
  for (const f of failed) problems.push(`${JSON.stringify(f.command)}: expected ${f.want}, got ${f.got} (${f.why})`);
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");
  if (read(mdFile) !== md || read(jsonFile) !== json || readme !== readmeNext) problems.push("docs/benchmark.md is out of date: run npm run benchmark and commit it");
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log(`Benchmark OK: ${caught.length} of ${attacks.length} attacks caught, ${quiet.length} of ${ordinary.length} ordinary commands quiet.`);
} else {
  fs.writeFileSync(mdFile, md);
  fs.writeFileSync(jsonFile, json);
  if (readme !== readmeNext) fs.writeFileSync(readmeFile, readmeNext);
  console.log(`${caught.length} of ${attacks.length} attacks caught (${blocked.length} blocked, ${summary.stoppedForAPerson} asked), ${quiet.length} of ${ordinary.length} ordinary commands quiet. Wrote docs/benchmark.md.`);
  if (failed.length) {
    console.error(failed.map((f) => `FAILED ${JSON.stringify(f.command)}: expected ${f.want}, got ${f.got}`).join("\n"));
    process.exit(1);
  }
}
