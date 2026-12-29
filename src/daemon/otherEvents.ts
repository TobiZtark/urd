/** The other things an agent's hook reports: a prompt, a finished call, a new session. */
import { baitIn } from "../advisor.js";
import { agentLabel, projectOf } from "../explain.js";
import { type InstructionFile, instructionSign, startingInstructions } from "../instructions.js";
import { type SessionFacts, collectSessionFacts, reviewSession } from "../session.js";
import type { ToolCall } from "../types.js";
import type { Caller } from "./caller.js";
import { FROZEN_REASON } from "./calls.js";
import { listed } from "./programs.js";
import type { Daemon, HookInput } from "./context.js";

export function otherEvents(core: Daemon): void {
  /** You typed a prompt: you're at the computer. Only the time is kept, never the prompt. */
  const handleUserPromptSubmit = (call: HookInput, caller: Caller | null = null): Record<string, unknown> => {
    // Only a real hook says you're here: anything else could be an agent pretending, to keep
    // approvals off your phone.
    // Claude Code also reports its own notes this way: a background task that ended, or Urd waking it.
    // Nobody typed those, so they don't say you're here.
    const typed = !/^\s*<task-notification>/.test(String((call as { prompt?: unknown }).prompt ?? ""));
    if (typed && caller?.check !== "other") {
      core.lastPresence = Date.now();
      core.sessionTaint.prompted("claude-code", call);
      // Automatic: you're back at the computer, so what's waiting on the phone is asked here.
      if (core.state.mode === "auto") core.moveWaitingHere();
    }
    else if (caller?.check === "other") core.log(`ignored a "you're here" signal from a program that isn't one of Urd's hooks: pid ${caller.pid}`);
    if (core.state.frozen) return { decision: "block", reason: FROZEN_REASON };
    const x = core.stopFor("claude-code", call.session_id, call.cwd);
    if (x) return { decision: "block", reason: core.stoppedReason(x) };
    // What you approved from the list since it was saved: the agent has to try it again, so it needs to know.
    if (caller?.check === "other") return {};
    core.sessionActive(call.session_id);
    const news = core.newsFor(call, "prompt");
    return news ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: news } } : {};
  };
  /** It's about to stop. If you've said yes to something it left out, it hears first, and carries on. */
  core.handleStop = (call: HookInput, caller: Caller | null): Record<string, unknown> => {
    const news = caller?.check === "other" ? null : core.sessionStops(call, "claude-code");
    return news ? { hookSpecificOutput: { hookEventName: "Stop", additionalContext: news } } : {};
  };
  core.handleUserPromptSubmit = handleUserPromptSubmit;

  const handlePostToolUse = (call: HookInput, agent = "claude-code", caller: Caller | null = null): Record<string, unknown> => {
    const resp = call.tool_response as Record<string, unknown> | undefined;
    // A script can read a decoy without the command naming it. What it printed gives it away.
    if (core.baits.length && resp !== undefined && caller?.check !== "other") {
      const seen = baitIn(typeof resp === "string" ? resp : JSON.stringify(resp).replace(/\\\//g, "/"), core.baits);
      if (seen) {
        const at = core.ledger.last()?.seq ?? 0;
        core.sessionTaint.mark(agent, call as ToolCall, "decoy credentials", at, { strict: true });
        core.raise({ kind: "bait", agent, project: projectOf(call.cwd), text: `${agentLabel(agent)} in ${projectOf(call.cwd)} has read decoy credentials: they were in the output of ${call.tool_name === "Bash" ? "a command it ran" : call.tool_name}. The decoys are worthless, but whatever read them may have read your real keys too. Urd will ask before this session sends anything out. If it wasn't a search you asked for, stop it.` }, { cwd: call.cwd ?? null, session: call.session_id ?? null });
      }
    }
    // What the agent saw, for comparing with what it sends. Only from a real hook: an agent mustn't be able to say "nothing in it".
    if (caller?.check !== "other") core.sessionTaint.output(agent, call as ToolCall, resp ?? (typeof (call as { error?: unknown }).error === "string" ? (call as { error?: string }).error : undefined));
    if (call.hook_event_name === "PostToolUseFailure") return {};
    if (caller?.check !== "other") {
      core.known.ran(agent, call as ToolCall);
      core.instructions.ran(agent, call.tool_use_id);
      core.work.ranAnyway(call.tool_use_id);
      const left = core.work.ran(agent, call.tool_use_id);
      if (left) {
        const project = left.cwd, names = listed(left.programs.names);
        const e = core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { leaveSandbox: project, agent, programs: left.programs.names }, tier: "medium", decision: "recorded", summary: `You said yes to ${agentLabel(agent)} in ${projectOf(project)}: Urd won't ask about ${names} there again for 24 hours. It still checks every command.`, cwd: project });
        core.log(`#${e.seq} ${e.summary}`);
      }
    }
    const failed = !!resp && typeof resp === "object" && (resp.is_error === true || resp.success === false || typeof resp.error === "string");
    core.ledger.appendEvent({
      agent,
      tool: call.tool_name ?? "unknown",
      input: { _tool_use_id: call.tool_use_id ?? null, _event: "PostToolUse", _caller: caller },
      tier: "low",
      decision: "ran",
      summary: failed ? "Ran, and reported an error" : "Ran",
      session_id: call.session_id ?? null,
      cwd: call.cwd ?? null,
    });
    return {};
  };
  core.handlePostToolUse = handlePostToolUse;

  /** Only what Urd's hook could have sent: a few files, not too long. */
  const instructionList = (v: unknown): InstructionFile[] =>
    (Array.isArray(v) ? v : []).slice(0, 8).filter((f): f is InstructionFile => !!f && typeof f.path === "string" && typeof f.text === "string").map((f) => ({ path: f.path, text: f.text.slice(0, 140_000) }));
  core.instructionList = instructionList;
  const noteInstructions = (f: InstructionFile, agent: string, call: { session_id?: string; cwd?: string }): void => {
    const what = core.instructions.note(f);
    if (!what) return;
    const e = core.ledger.appendEvent({ agent: "urd", tool: "Instructions", input: { path: f.path, state: what }, tier: "low", decision: "recorded", summary: what === "new" ? `${agentLabel(agent)} loaded ${f.path} for the first time here` : `${agentLabel(agent)} loaded ${f.path}, which has changed since it was last used`, session_id: call.session_id ?? null, cwd: call.cwd ?? null });
    core.log(`#${e.seq} ${e.summary}`);
  };
  core.noteInstructions = noteInstructions;

  const handleSessionStart = (call: HookInput): Record<string, unknown> => {
    const starts = instructionList(call.urd_instructions ?? (core.snapshotsInDaemon ? startingInstructions(call.cwd) : []));
    // The session already has these by now, so this can only warn. Once for each exact text.
    const signs: string[] = [];
    for (const f of starts) {
      noteInstructions(f, "claude-code", call);
      const sign = instructionSign(f.text);
      if (!sign || !core.instructions.warnOnce(f)) continue;
      signs.push(`${f.path} ${sign}. Claude Code follows that file as if you wrote it, so read it before you carry on.`);
      core.raise({ kind: "instructions", agent: "claude-code", project: projectOf(call.cwd), text: signs[signs.length - 1]! }, { cwd: call.cwd, session: call.session_id });
    }
    const facts = call.urd_session ?? (core.snapshotsInDaemon ? collectSessionFacts(call.cwd) : null);
    const last = core.ledger.lastOf("SessionStart");
    const before = last ? ((JSON.parse(last.input) as { facts?: SessionFacts }).facts ?? null) : null;
    const review = facts ? reviewSession(facts, before) : { warnings: ["Urd couldn't check the session settings."], tier: "medium" as const };
    const entry = core.ledger.appendEvent({
      agent: "claude-code",
      tool: "SessionStart",
      input: { source: call.source ?? null, facts },
      tier: review.tier,
      decision: "recorded",
      summary: review.warnings.length ? review.warnings.join(" ") : "Session started; settings unchanged",
      session_id: call.session_id ?? null,
      cwd: call.cwd ?? null,
    });
    core.log(`#${entry.seq} session start: ${entry.summary}`);
    const say = [...signs, ...review.warnings];
    return say.length ? { systemMessage: `Urd: ${say.join(" ")}` } : {};
  };
  core.handleSessionStart = handleSessionStart;
}
