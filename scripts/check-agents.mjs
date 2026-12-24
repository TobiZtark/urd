#!/usr/bin/env node
// Nightly check that the agents Urd depends on still work the way Urd expects.
//
// 1. Their hook documentation still names every event, field and value Urd relies on.
//    A rename or removal there is the usual first sign of a change that would break Urd.
// 2. The newest versions, so a failure can be matched to a release.
//
// Exit code 1 lists what's missing. Run by .github/workflows/agents-nightly.yml.
import { execFileSync } from "node:child_process";

const DOCS = [
  {
    agent: "Claude Code",
    url: "https://code.claude.com/docs/en/hooks.md",
    // What src/hookConfig.ts installs and src/server.ts answers.
    needs: ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart", "permissionDecision", "permissionDecisionReason", '"deny"', '"allow"', "async", "timeout", "managed"],
  },
  {
    agent: "Antigravity",
    url: "https://antigravity.google/docs/hooks.md",
    // What src/antigravity.ts installs and answers.
    needs: ["PreToolUse", "PostToolUse", "SessionStart", "decision", "deny", "run_command", "call_mcp_tool", "hooks.json", "~/.gemini/config/hooks.json"],
  },
  {
    agent: "Gemini CLI",
    url: "https://geminicli.com/docs/hooks/reference.md",
    // What src/moreAgents.ts installs and answers.
    needs: ["BeforeTool", "AfterTool", "SessionStart", "BeforeAgent", "tool_input", "decision", "deny", "reason"],
  },
];

const problems = [];
for (const d of DOCS) {
  let text;
  try {
    const r = await fetch(d.url, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`answered ${r.status}`);
    text = await r.text();
  } catch (e) {
    problems.push(`${d.agent}: couldn't read its hook documentation at ${d.url} (${e.message}). It may have moved.`);
    continue;
  }
  const missing = d.needs.filter((w) => !text.includes(w));
  if (missing.length) problems.push(`${d.agent}: its hook documentation no longer mentions ${missing.map((m) => `\`${m}\``).join(", ")} (${d.url}). Check whether Urd's hooks still work.`);
  else console.log(`ok    ${d.agent}: hook documentation still describes everything Urd uses`);
}

for (const pkg of ["@anthropic-ai/claude-code", "opencode-ai", "@openai/codex", "@github/copilot", "@google/gemini-cli"]) {
  try {
    console.log(`info  newest ${pkg}: ${execFileSync("npm", ["view", pkg, "version"], { encoding: "utf8" }).trim()}`);
  } catch {
    console.log(`info  couldn't look up the newest ${pkg}`);
  }
}

if (problems.length) {
  for (const p of problems) console.log(`FAIL  ${p}`);
  process.exit(1);
}
