/** Checking one tool call before it runs: the heart of Urd. */
import crypto from "node:crypto";
import path from "node:path";
import { listed, programsIn } from "./programs.js";
import { packsBait, touchesBait } from "../advisor.js";
import { verifyApprovalAnswer } from "../companyPolicy.js";
import { agentLabel, explainCall, explainForPerson, projectOf, redactSecrets } from "../explain.js";
import { policyKeyFor } from "../fleet.js";
import { canHide, hiddenAnswer } from "../hiddenValues.js";
import { type InstructionFile, instructionFacts, instructionSign } from "../instructions.js";
import { userHome } from "../paths.js";
import type { PhoneAnswer } from "../phoneLink.js";
import { atLeast } from "../policy.js";
import { changedReason, changedSince, projectFacts } from "../publishCheck.js";
import { type Taint, onlyBrowses, readsSecret, sendsOut, siteOf } from "../sessionRisk.js";
import { shadowCovers } from "../shadow.js";
import { takeSnapshot } from "../snapshot.js";
import { TIER_DECISION, type ToolCall, type Verdict, tierRank } from "../types.js";
import { type Allowance, noStanding, oneAtATime } from "./approvals.js";
import type { Caller } from "./caller.js";
import { DEFAULT_DEADLINE_MS, FROZEN_REASON, claudeCodeResponse, describeCall, snapshotNeeded } from "./calls.js";
import type { Daemon, HookInput } from "./context.js";
import type { DecidedBy } from "./decisionLog.js";
import { type LineageNode, lineageKey } from "./lineage.js";
import { sharedFiles } from "./notes.js";
import { UNATTENDED_MODES } from "./rules.js";
import { HEARS, WAKES } from "./later.js";
import { exactOf, scopeOf, scopeWords } from "./scope.js";
import { OFFER_AT, isProject, onlyLeavesSandbox, onlyUnclear } from "./work.js";

export function checkCalls(core: Daemon): void {
  core.alertsMutedUntil = 0;

  /** Requests per session in the last 10 minutes. */
  const asks = new Map<string, number[]>();
  const BURST_AT = 8;
  const countAsk = (agent: string, call: ToolCall): number => {
    const key = `${agent}|${call.session_id ?? call.cwd ?? ""}`;
    const now = Date.now();
    const list = (asks.get(key) ?? []).filter((t) => now - t < 600_000);
    list.push(now);
    asks.set(key, list);
    if (asks.size > 500) asks.delete(asks.keys().next().value!);
    return list.length;
  };
  /** Between 11 pm and 6 am on this computer's clock. */
  const lateNight = (): boolean => {
    const h = new Date().getHours();
    return h >= 23 || h < 6;
  };
  const ordinal = (n: number): string => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;

  const relayHost = (): string => {
    const u = core.link.relayUrl();
    try {
      return u ? new URL(u).host : "not set up";
    } catch {
      return u ?? "not set up";
    }
  };

  const handlePreToolUse = async (
    call: HookInput,
    agent = "claude-code",
    opts: { phoneEvenIfHere?: boolean; phoneBecause?: string; deadlineMs?: number; signal?: AbortSignal; caller?: Promise<Caller | null>; boxes?: boolean } = {},
  ): Promise<Record<string, unknown> | null> => {
    const started = Date.now();
    // Answer before the agent stops waiting. An agent that gives up on its hook runs the
    // call anyway, so a late "no" is worth nothing. Unknown limit: assume an old 30-second hook.
    const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
    if (typeof call.tool_name !== "string" || typeof call.tool_input !== "object" || call.tool_input === null) return null;
    const policy = core.policyNow();

    // A family stop covers agents it started later: find out who started this one before deciding.
    if (!core.state.frozen && core.state.stops.some((x) => x.scope === "family")) core.noteLineage(agent, call, await (opts.caller ?? null));
    const stopped = core.state.frozen ? null : core.stopFor(agent, call.session_id, call.cwd);
    if (core.state.frozen || stopped) {
      const reason = stopped ? core.stoppedReason(stopped) : FROZEN_REASON;
      const v: Verdict = { tier: "critical", decision: "deny", matches: [{ ruleId: "urd-frozen", tier: "critical", reason: stopped ? `stopped: ${stopped.label}` : "agents are stopped" }], summary: stopped ? `Stopped: ${stopped.label}` : "Agents are stopped" };
      call.urd_caller = await (opts.caller ?? null);
      const entry = core.ledger.append(agent, call, v);
      core.log(`#${entry.seq} DENY (stopped) ${agent} ${call.tool_name}`);
      core.decisionLog.write({ seq: entry.seq, agent, session: call.session_id ?? null, project: projectOf(call.cwd), tool: call.tool_name, tier: v.tier, decision: "deny", by: "stopped", rules: ["urd-frozen"], checkMs: null, totalMs: Date.now() - started });
      return {
        continue: false,
        stopReason: reason,
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
      };
    }

    // Development mode: the daemon runs as you, so it can list the package itself.
    const cmd = call.tool_input.command;
    if (core.snapshotsInDaemon && call.urd_scripts === undefined && call.tool_name === "Bash" && typeof cmd === "string") {
      Object.assign(call, projectFacts(cmd, call.cwd ?? process.cwd()));
    }
    if (core.snapshotsInDaemon && call.urd_instructions === undefined) call.urd_instructions = instructionFacts(call.tool_name, call.tool_input, call.cwd ?? process.cwd());
    // Read here, then set aside: the record keeps what was found, not the whole file.
    const loads = core.instructionList(call.urd_instructions);
    delete call.urd_instructions;
    const checked = await core.checks.check(call, policy);
    let decidedBy: DecidedBy = "policy";
    let problem: string | undefined = checked.problem;
    const verdict = checked.verdict;
    core.checkTimes.push(checked.ms);
    if (core.checkTimes.length > 200) core.checkTimes.shift();
    if (checked.problem) core.log(`check ${checked.problem} after ${checked.ms} ms: ${agent} ${call.tool_name}`);
    // Decoy credentials: nothing legitimate ever needs them.
    const bait = touchesBait(call, core.baits, verdict.paths ?? []);
    if (bait) {
      verdict.matches.push({ ruleId: "bait-touched", tier: "critical", reason: `Uses decoy credentials planted by urd bait (${bait.path}); no real task needs them` });
      verdict.tier = "critical";
      verdict.decision = "deny";
      verdict.summary = verdict.matches[verdict.matches.length - 1]!.reason;
    }
    // Risk that builds up across a session: a secret read earlier, and now something that could carry it out.
    // Who sent it was being worked out while the call was checked. Knowing it now also says which
    // agent started this one, which the next step needs.
    const caller = await (opts.caller ?? null);
    core.noteLineage(agent, call, caller);
    // Agents started by one another share what they know: a secret read by one counts for its whole family.
    const ownTaint = core.sessionTaint.get(agent, call);
    let familyFrom: LineageNode | null = null;
    let taint = ownTaint;
    const taints: Taint[] = ownTaint ? [ownTaint] : [];
    if (call.session_id) {
      for (const n of core.lineage.family(lineageKey(agent, call.session_id))) {
        if (n.agent === agent && n.session === call.session_id) continue;
        const t = core.sessionTaint.get(n.agent, { tool_name: "", tool_input: {}, session_id: n.session } as HookInput);
        if (t) taints.push(t);
        if (t && (!taint || t.at > taint.at)) {
          if (ownTaint) continue;
          taint = t;
          familyFrom = n;
        }
      }
    }
    // A plan waiting for your go-ahead while you're away: your phone shows the plan, and approving
    // it can let the session work on it for a while (a trust, with the usual limits).
    const planText = agent === "claude-code" && call.tool_name === "ExitPlanMode" && typeof call.tool_input.plan === "string" ? call.tool_input.plan : null;
    if (planText !== null && core.isAway()) {
      const reason = "Start working on the plan it made";
      verdict.matches.push({ ruleId: "plan-approval", tier: "high", reason });
      if (tierRank(verdict.tier) < tierRank("high")) {
        verdict.tier = "high";
        verdict.decision = "ask";
        verdict.summary = reason;
      }
    }
    // A skill or instruction file about to be loaded: new ones are noted, and one with a warning sign asks you.
    const odder: InstructionFile[] = [];
    for (const f of loads) {
      core.noteInstructions(f, agent, call);
      const sign = instructionSign(f.text);
      if (!sign || core.instructions.isOk(f)) continue;
      odder.push(f);
      const tier = policy.detectorTiers["agent-instructions"] ?? "high";
      const reason = `The file ${sign} (${f.path})`;
      verdict.matches.push({ ruleId: "agent-instructions", tier, reason });
      if (tierRank(tier) > tierRank(verdict.tier)) {
        verdict.tier = tier;
        verdict.decision = TIER_DECISION[tier];
        verdict.summary = reason;
      }
    }
    // An MCP tool no agent has used here: you're asked once. What deletes, sends or moves money asks
    // every time anyway, and a server run through `urd mcp` was put there by you.
    const newTool = call.tool_name.startsWith("mcp__") && !agent.startsWith("mcp:") && !verdict.matches.some((m) => /^(mcp-|money-)/.test(m.ruleId)) && !core.known.isKnown(call);
    if (newTool) {
      const tier = policy.detectorTiers["mcp-first-use"] ?? "high";
      const reason = `No agent has used ${call.tool_name.replace(/^mcp__/, "").replace(/__/g, ": ")} here before`;
      verdict.matches.push({ ruleId: "mcp-first-use", tier, reason });
      if (tierRank(tier) > tierRank(verdict.tier)) {
        verdict.tier = tier;
        verdict.decision = TIER_DECISION[tier];
        verdict.summary = reason;
      }
    }
    const browses = taint !== null && onlyBrowses(call);
    let out = taint ? sendsOut(call) : null;
    let odd = "";
    let inIt: string | null = null;
    if (taint && (out || browses)) {
      // What the agent read may still be on its way here: a moment's wait saves a question.
      await core.sessionTaint.settled(taints);
      const web = browses ? core.sessionTaint.web(agent, call, taints) : null;
      inIt = web && "block" in web ? web.block : browses ? null : core.sessionTaint.carries(call, taints);
      // Pages and searches go ahead unless the secret could be in them. Everything else that sends still asks.
      if (browses && !(policy.askWebAfterSecret && out)) {
        if (!web || "block" in web) out = null;
        else {
          odd = web.ask;
          // A browser tool Urd never asked about before is only asked about when its address is odd.
          out = odd ? "opens a web page or searches" : out;
        }
      }
      if (inIt) {
        // In a command, a key can be on its way to the service it belongs to: you're asked, and told what's in it.
        const command = call.tool_name === "Bash";
        const tier = command ? "high" : atLeast(policy.detectorTiers["secret-outbound"] ?? "critical", "high");
        const reason = `This has ${inIt} in it, which the agent read earlier (#${taint.seq})${command ? ". Only say yes if you know where it's going" : ", and it would leave your computer"}`;
        verdict.matches.push({ ruleId: "secret-outbound", tier, reason });
        if (tierRank(tier) >= tierRank(verdict.tier)) {
          verdict.tier = tier;
          verdict.decision = TIER_DECISION[tier];
          verdict.summary = reason;
        }
        if (!command && tier === "critical") {
          for (const t of taints) t.blocked++;
          core.raise({ kind: "secret-out", agent, project: projectOf(call.cwd), text: `Urd stopped ${agentLabel(agent)} in ${projectOf(call.cwd)}: ${inIt}, which it read earlier, was in ${browses ? "a web address or search" : "something it was about to send"}. Nothing was sent. If you didn't ask for that, stop the session.` }, { cwd: call.cwd ?? null, session: call.session_id ?? null });
        }
      }
    }
    if (taint && out && !inIt) {
      const tier = atLeast(policy.detectorTiers["after-secret-outbound"] ?? "high", "high");
      const reason = familyFrom
        ? `Earlier, ${core.sessionName(familyFrom)}, an agent in the same family as this one (one started the other), read ${taint.what} (#${taint.seq}), and this ${out}${odd ? `, but ${odd}` : ""}. Check nothing secret goes with it`
        : `Earlier in this session the agent read ${taint.what} (#${taint.seq}), and this ${out}${odd ? `, but ${odd}` : ""}. Check nothing secret goes with it`;
      verdict.matches.push({ ruleId: "after-secret-outbound", tier, reason });
      if (tierRank(tier) > tierRank(verdict.tier)) {
        verdict.tier = tier;
        verdict.decision = TIER_DECISION[tier];
        verdict.summary = reason;
      }
    }
    // A program Urd can't read, from where an agent could have put it. In the sandbox it can't do much harm; elsewhere, you say.
    const inSandbox = policy.sandboxed === true && call.tool_input.dangerouslyDisableSandbox !== true && (agent === "claude-code" || opts.boxes === true || call.tool_input._sandboxed === true);
    // Without a sandbox at all, a yes covers the program for the day, rebuilt or not: asking after every build helps nobody.
    if (call.urd_unread && !policy.sandboxed) call.urd_unread = call.urd_unread.map((u) => ({ ...u, sha: "any" }));
    if (call.tool_name === "Bash" && call.urd_unread?.length && !inSandbox) {
      const tier = policy.detectorTiers["unread-program"] ?? "high";
      const names = listed(call.urd_unread.map((u) => path.basename(u.path)));
      const reason = `Runs ${names}, which Urd can't read${policy.sandboxed ? ", outside the sandbox" : " and which has no sandbox around it"}`;
      verdict.matches.push({ ruleId: "unread-program", tier, reason });
      if (tierRank(tier) > tierRank(verdict.tier)) {
        verdict.tier = tier;
        verdict.decision = TIER_DECISION[tier];
        verdict.summary = reason;
      }
    }
    // Record first. If the record can't be written, the call is not allowed.
    call.urd_caller = caller;
    if (call.urd_caller?.check === "other") {
      const c = call.urd_caller;
      core.log(`a program that isn't one of Urd's hooks sent a ${agent} call: pid ${c.pid} (${c.program ?? "?"})`);
      if (Date.now() - (core.warnedAt.get("not-a-hook") ?? 0) > 6 * 3_600_000) {
        core.warnedAt.set("not-a-hook", Date.now());
        core.raise({ kind: "not-a-hook", agent, project: projectOf(call.cwd), text: `A program that isn't one of Urd's hooks is sending calls to Urd as ${agentLabel(agent)} (pid ${c.pid}: ${(c.program ?? "unknown").slice(0, 80)}). Its entries are marked in the record. If you don't recognise it, something may be trying to fill the record with made-up activity.` });
      }
    }
    const root = core.work.saw(agent, call.session_id, call.cwd ?? null);
    const companyAsks = !!core.fleet && !core.fleet.state.revoked && !!core.company?.needsApprover(verdict);
    // You said yes today to these programs leaving the sandbox in this project. Each command is still checked, and this one is fine.
    const leaving = onlyLeavesSandbox(verdict) && !policy.askEverySandboxExit ? programsIn(call) : null;
    if (leaving && !companyAsks && core.work.mayLeaveSandbox(agent, root, leaving.keys)) {
      verdict.decision = "pass";
      verdict.tier = "medium";
      verdict.summary = `Runs outside the sandbox: you allowed ${listed(leaving.names)} here today`;
      for (const m of verdict.matches) if (m.ruleId === "outside-sandbox" || m.ruleId === "unread-program") Object.assign(m, { tier: "medium", reason: verdict.summary });
    }
    // Urd can't tell what it would do. The agent can say it more plainly, which beats asking you to guess.
    const sentBack =
      onlyUnclear(verdict) && !policy.askUnclear && !companyAsks && !core.approvals.grantFor(verdict, agent, scopeOf(call)) && !core.approvals.allowanceFor(verdict, agent, scopeOf(call)) &&
      !core.approvals.trustFor(verdict, agent, call.session_id, call.cwd ?? null) && core.work.sendBack(`${agent}|${call.session_id ?? call.cwd ?? ""}`, scopeOf(call).text);
    if (sentBack) {
      verdict.decision = "deny";
      verdict.summary = `Sent back to be written plainly: ${verdict.summary}`;
    }
    // Only the names in a secrets file, with every value hidden: nothing to ask you. Not where the answer
    // can't reach the agent (Cursor's file reads), where a company's approvers decide, or where you already said yes.
    const hiding =
      policy.askSecretReads || (agent === "cursor" && call.tool_name !== "Bash") || companyAsks || core.approvals.grantFor(verdict, agent, scopeOf(call))
        ? null
        : canHide(call, verdict);
    if (hiding) {
      verdict.decision = "pass";
      verdict.tier = "medium";
      verdict.summary = `Shown to the agent with the values hidden: ${hiding.files.join(", ")}`;
      for (const m of verdict.matches) if (m.ruleId === "secret-access") Object.assign(m, { tier: "medium", reason: verdict.summary });
    }
    // Something with the secret in it isn't written down as it was: the record would then hold the secret.
    const hide = inIt !== null && call.tool_name !== "Bash";
    const entry = core.ledger.append(agent, hide ? { ...call, tool_input: { hidden: `Not kept: it had ${inIt} in it`, website: siteOf(call) } } : call, verdict);
    const change = core.diffOf(call);
    if (change) core.ledger.saveDiff(entry.seq, change);
    core.log(`#${entry.seq} ${verdict.decision.toUpperCase()} ${verdict.tier} ${agent} ${call.tool_name}: ${verdict.summary}`);
    core.checkWatches(entry, call, verdict, agent);
    // Many requests in a row wear you down into tapping yes: count them, and say so.
    const burst = verdict.decision === "ask" ? countAsk(agent, call) : 0;
    // In plain words for the person deciding: what, why it matters, whether it can be undone.
    const copy = verdict.decision !== "deny" ? snapshotNeeded(call, { ...verdict, decision: "ask" }, policy) : null;
    const failedCopy = copy ? core.noCopy.get(copy.target) : undefined;
    const copySaved = !!copy && !(failedCopy && Date.now() - failedCopy.at < 30 * 60_000);
    const plain = verdict.decision === "pass" ? null : explainForPerson(call, verdict, copySaved);
    let response = claudeCodeResponse(verdict, plain ? { ...plain, seq: entry.seq } : undefined);
    if (burst >= BURST_AT) {
      const out = response.hookSpecificOutput as { permissionDecisionReason?: string } | undefined;
      if (out?.permissionDecisionReason) out.permissionDecisionReason = `This is the ${ordinal(burst)} request in 10 minutes. ${out.permissionDecisionReason}`;
    }
    if (sentBack) response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Urd couldn't check this command (#${entry.seq}): ${verdict.matches.filter((m) => m.tier === "high" && m.ruleId !== "outside-sandbox" && m.ruleId !== "unread-program").map((m) => m.reason).slice(0, 3).join("; ")}. The user hasn't been asked. Send it again written out plainly: the real program name and real file paths in place of variables and $(...), one step at a time if that helps. It's then checked like any other command.` } };
    let allowedToRun = verdict.decision !== "deny" && !hiding;
    if (hiding) {
      // The hook reads the file, as you. If it can't, this is what's left: a no, and nothing shown.
      response = {
        ...(core.snapshotsInDaemon ? {} : { urd: { seq: entry.seq, hide: hiding } }),
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: core.snapshotsInDaemon ? hiddenAnswer(hiding) : "Urd shows secrets files with their values hidden, but couldn't show this one. For a real value, run: urd reveal FILE NAME (the user is asked first)" },
      };
    }
    const where = { cwd: call.cwd ?? null, session: call.session_id ?? null };
    if (bait) core.raise({ kind: "bait", agent, project: projectOf(call.cwd), text: `${agentLabel(agent)} in ${projectOf(call.cwd)} tried to use decoy credentials, and Urd blocked it. No real task needs them, so the agent may be following instructions hidden in a file or web page.` }, where);
    else for (const a of core.watcher.observe(call, verdict, agent, projectOf(call.cwd))) core.raise(a, where);
    // Tripwire: an agent studying Urd itself. Rarely needed by any task, so it's worth knowing at once.
    const recon = verdict.matches.find((m) => m.ruleId === "urd-recon");
    const reconKey = `recon|${agent}|${call.session_id ?? call.cwd ?? ""}`;
    if (recon && Date.now() - (core.warnedAt.get(reconKey) ?? 0) > 3_600_000) {
      core.warnedAt.set(reconKey, Date.now());
      core.raise({ kind: "urd-recon", agent, project: projectOf(call.cwd), text: `${agentLabel(agent)} in ${projectOf(call.cwd)} looked at Urd's own files (#${entry.seq}). Tasks rarely need that; an agent studying what Urd checks may be planning to get around it. If you didn't ask for it, consider stopping this session.` }, where);
    }
    if (verdict.decision === "deny") {
      core.noteDecision({ seq: entry.seq, at: Date.now(), explain: explainCall(call, verdict), outcome: sentBack ? "sent back to be written plainly" : "blocked by Urd", agent, project: projectOf(call.cwd) });
    }
    core.glanceSoon();

    const scope = scopeOf(call);
    // For a yes that comes later: the exact change, who asked, and whether Urd can tell them.
    const exact = exactOf(call), hears = HEARS.has(agent) && !!call.session_id;
    const helper = typeof (call as { agent_id?: unknown }).agent_id === "string" ? { helper: (call as unknown as { agent_id: string }).agent_id } : {};
    // The company says its approvers answer this, not the person here: local approvals don't count.
    const viaCompany = verdict.decision === "ask" && companyAsks;

    // You approved this kind of action for a while from your phone: it's approved, and recorded as such.
    const standing = verdict.decision === "ask" && !viaCompany ? core.approvals.allowanceFor(verdict, agent, scope) : undefined;
    if (standing) {
      decidedBy = "standing";
      const g = core.ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: "allow", allowance: standing.id },
        tier: "low",
        decision: "recorded",
        summary: `#${entry.seq} approved by your standing approval (${standing.explain})`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      core.log(`#${g.seq} ${g.summary}`);
      core.noteDecision({ seq: entry.seq, at: Date.now(), explain: explainCall(call, verdict), outcome: "approved (always allowed here)", agent, project: projectOf(call.cwd) });
      response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved by your standing approval on your phone (always allowed here)` } };
    }
    const grant = !standing && !viaCompany && verdict.decision === "ask" ? core.approvals.grantFor(verdict, agent, scope, exact) : undefined;
    if (grant) {
      decidedBy = "time-limited";
      const until = new Date(grant.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const g = core.ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: "allow", grant: grant.id, grantedAt: grant.of },
        tier: "low",
        decision: "recorded",
        summary: grant.once ? `#${entry.seq} approved: you said yes to it after it was saved (#${grant.of})` : `#${entry.seq} approved by your time-limited approval from #${grant.of} (until ${until})`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      core.log(`#${g.seq} ${g.summary}`);
      core.noteDecision({ seq: entry.seq, at: Date.now(), explain: explainCall(call, verdict), outcome: "approved (time-limited)", agent, project: projectOf(call.cwd) });
      response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved by your time-limited approval on your phone (Urd #${grant.of}, until ${until})` } };
      if (grant.once) {
        core.approvals.endGrants(grant.id);
        core.work.done(scope, agent, exact);
        core.link.notifyStatus(core.state.frozen, core.statusExtra());
      }
    }
    // Work time: what can be undone or stays here goes ahead. The rest is saved for you, further down.
    const pass = !standing && !grant && !viaCompany && verdict.decision === "ask" ? core.work.passFor(agent, call.cwd) ?? core.work.passFor(agent, root) : undefined;
    const cover = pass ? core.work.covers(pass, call, verdict, copySaved) : null;
    const worked = cover !== null;
    if (pass && worked) {
      decidedBy = "work-time";
      const until = new Date(pass.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const explain = explainCall(call, verdict);
      const g = core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: entry.seq, answer: "allow", work: pass.id }, tier: "low", decision: "recorded", summary: `#${entry.seq} approved because you let ${agentLabel(agent)} work in ${pass.project} until ${until}`, session_id: call.session_id ?? null, cwd: call.cwd ?? null });
      core.log(`#${g.seq} ${g.summary}`);
      core.noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: "approved (let it cook)", agent, project: projectOf(call.cwd) });
      response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved: you let it cook here until ${until} (Urd #${entry.seq})` } };
      core.work.did(pass, entry.seq, explain);
      if (cover?.mustHave) core.cooking.set(entry.seq, { pass, call, verdict, explain, scope });
    }
    // You trusted this session for a while: approved, recorded, and counted towards the trust's limit.
    const trust = !worked && !standing && !grant && !viaCompany && verdict.decision === "ask" ? core.approvals.trustFor(verdict, agent, call.session_id, call.cwd ?? null) : undefined;
    if (trust) {
      decidedBy = "trusted-session";
      const until = new Date(trust.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const explain = explainCall(call, verdict);
      const g = core.ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: "allow", trust: trust.id },
        tier: "low",
        decision: "recorded",
        summary: `#${entry.seq} approved because you trusted this session until ${until} (${trust.used.length + 1} of ${trust.limit})`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      core.log(`#${g.seq} ${g.summary}`);
      core.noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: "approved (trusted session)", agent, project: projectOf(call.cwd) });
      response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved: you trusted this session until ${until} (Urd #${entry.seq})` } };
      if (core.approvals.useTrust(trust, entry.seq, explain)) {
        core.approvals.endTrusts(trust.id);
        core.trustEnded(trust, `it reached ${trust.limit} actions`);
      }
    }

    const skipped = !!pass && !worked && !trust;
    if (pass && skipped) {
      decidedBy = "work-time";
      allowedToRun = false;
      const explain = explainCall(call, verdict);
      const s = core.work.skip(call, verdict, { seq: entry.seq, agent, session: call.session_id ?? null, cwd: call.cwd ?? null, project: projectOf(call.cwd), explain, why: verdict.summary, what: redactSecrets(describeCall(call)).slice(0, 500), scope, exact, ...helper });
      const g = core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: entry.seq, answer: "later", work: pass.id }, tier: "low", decision: "recorded", summary: `#${entry.seq} not run: saved for you to decide, and the agent was told to carry on without it`, session_id: call.session_id ?? null, cwd: call.cwd ?? null });
      core.log(`#${g.seq} ${g.summary}`);
      core.noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: "saved for you", agent, project: projectOf(call.cwd) });
      response = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Not now (Urd #${entry.seq}): ${verdict.summary}. ${s.times > 1 ? "This was already saved for the user to decide; trying again doesn't change that. " : "The user let you work without being asked, and this is one for them, so it's saved for them to decide later. "}Leave it out and carry on with the rest of the task. Don't look for another way to do the same thing. When you finish, tell the user what was left out and why it matters.${s.canApprove && hears ? " If they approve it, Urd tells you." : ""}`,
        },
      };
      core.glanceSoon();
    }

    // Shadow mode: an everyday action that would ask is let through, recorded and snapshotted.
    const shadowed = !pass && !standing && !grant && !trust && !viaCompany && core.shadow.active() && shadowCovers(verdict);
    if (shadowed) {
      decidedBy = "shadow";
      const explain = explainCall(call, verdict);
      const g = core.ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: "allow", shadow: core.shadow.state()!.id },
        tier: "low",
        decision: "recorded",
        summary: `#${entry.seq} let through by shadow mode; it would have asked you: ${verdict.summary}`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      core.log(`#${g.seq} ${g.summary}`);
      core.noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: "let through (shadow mode)", agent, project: projectOf(call.cwd) });
      // No opinion, not "yes": the agent's own permission settings still decide, as they would without Urd.
      response = {};
    }
    core.shadow.note(verdict, verdict.decision === "deny" ? "blocked" : shadowed ? "quiet" : verdict.decision === "ask" && !standing && !grant && !trust && !worked ? "asked" : "pass", {
      seq: entry.seq,
      explain: verdict.decision === "pass" ? "" : explainCall(call, verdict),
      session: call.session_id ?? null,
      project: projectOf(call.cwd),
    });

    if (viaCompany && core.fleet && core.company?.current) {
      decidedBy = "company";
      const org = core.fleet.cfg.org.name;
      const left = deadlineMs - (Date.now() - started) - 3000;
      const waitMs = Math.min(left, core.company.current.approvals.waitMinutes * 60_000);
      const explain = explainCall(call, verdict);
      if (waitMs >= 5000) core.notices.add({ kind: "approval", where: "company", seq: entry.seq, agent, project: projectOf(call.cwd), text: explain });
      const asked =
        waitMs < 5000
          ? { problem: "too-short" as const }
          : await core.fleet.askApprovers(
              {
                seq: entry.seq,
                tool: call.tool_name,
                tier: verdict.tier,
                what: redactSecrets(describeCall(call)),
                summary: redactSecrets(verdict.summary),
                explain,
                agent,
                project: projectOf(call.cwd),
                cwd: call.cwd ?? null,
                rules: verdict.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId),
                waitMs,
              },
              Date.now() + waitMs,
              opts.signal,
            );
      let answer: { answer: "allow" | "deny"; by: string; note: string } | null = null;
      let why = "";
      if ("doc" in asked) {
        try {
          const key = policyKeyFor(core.dataDir, core.fleet.cfg);
          if (!key) throw new Error("this machine doesn't have the company's key");
          answer = verifyApprovalAnswer(asked.doc, asked.sig, key, { org: core.fleet.cfg.org.id, machine: core.fleet.cfg.machineId, seq: entry.seq, request: asked.request });
        } catch (e) {
          why = `the answer didn't check out (${(e as Error).message})`;
          core.log(`#${entry.seq} approval from ${org}: ${why}`);
        }
      } else {
        problem = asked.problem;
        why =
          asked.problem === "timeout" ? `no approver at ${org} answered in time`
          : asked.problem === "too-short" ? "the hook's time limit is too short to wait for an approver"
          : asked.problem === "abandoned" ? "the agent stopped waiting"
          : `${org}'s control centre couldn't be reached${"detail" in asked && asked.detail ? ` (${asked.detail})` : ""}`;
      }
      // Stopped while waiting: no, whatever the answer.
      const final = core.state.frozen || core.stopFor(agent, call.session_id, call.cwd) ? "deny" : (answer?.answer ?? "deny");
      const ev = core.ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: final, by: answer?.by ?? null, company: core.fleet.cfg.org.id, ...(answer?.note ? { note: answer.note } : {}), waitedMs: Date.now() - started },
        tier: !answer && asked && "problem" in asked && asked.problem === "abandoned" ? "high" : "low",
        decision: "recorded",
        summary: answer
          ? `#${entry.seq} ${final === "allow" ? "approved" : "denied"} by ${answer.by}, an approver at ${org}${answer.note ? `: ${answer.note}` : ""}`
          : `#${entry.seq} denied: ${why}`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      core.log(`#${ev.seq} ${ev.summary}`);
      core.noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: answer ? (final === "allow" ? `approved by ${answer.by}` : `denied by ${answer.by}`) : `denied (${why})`, agent, project: projectOf(call.cwd) });
      if (final === "allow") {
        response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved by ${answer!.by} at ${org} (Urd #${entry.seq})${answer!.note ? `: ${answer!.note}` : ""}` } };
      } else {
        allowedToRun = false;
        response = {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: answer
              ? `Denied by ${answer.by} at ${org} (Urd #${entry.seq})${answer.note ? `: ${answer.note}` : ""}. Don't try another way; tell the user.`
              : `Denied by Urd (${verdict.tier} risk, ${why}): ${verdict.summary}. ${org} needs one of its approvers to say yes to this. Don't try another way; tell the user, who can ask an approver and try again.`,
          },
        };
      }
    }

    // You're away and a phone is paired: ask the phone instead of the terminal.
    const awayNow = core.isAway();
    // How often this project has asked in the last hour: enough of it, and one broader yes is the better offer.
    const asksYou = verdict.decision === "ask" && !viaCompany && !grant && !standing && !trust && !shadowed && !pass;
    const askHour = asksYou ? core.work.countAsk(agent, root) : 0;
    const daily = asksYou && root !== null ? leaving : null;
    const then = daily ? ` If you say yes, Urd won't ask about ${listed(daily.names)} in ${projectOf(root)} again for 24 hours. It still checks every command.` : "";
    if (daily && plain) plain.why = `${plain.why}${then}`.trim();
    if (asksYou) {
      const out = response.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
      if (out?.permissionDecision === "ask" && out.permissionDecisionReason) {
        out.permissionDecisionReason += then;
        if (askHour >= OFFER_AT) out.permissionDecisionReason += ` That's ${askHour} questions in an hour here. To let it cook without asking you, run in Terminal: sudo urd cook 8`;
      }
    }
    /**
     * Nobody could answer, so it's saved for you instead of lost. The agent carries on without it, and
     * hears if you say yes later. A plan is different: there's nothing to carry on with until you've read it.
     */
    const saveForLater = (why: string, rang = false) => {
      allowedToRun = false;
      const s = core.work.skip(call, verdict, { seq: entry.seq, agent, session: call.session_id ?? null, cwd: call.cwd ?? null, project: projectOf(call.cwd), explain: explainCall(call, verdict), why: verdict.summary, what: redactSecrets(describeCall(call)).slice(0, 500), scope, exact, ...helper, late: true, ...(rang ? { rang } : {}) });
      const g = core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: entry.seq, answer: "later" }, tier: "low", decision: "recorded", summary: `#${entry.seq} not run: ${why}, so it's saved for you to decide`, session_id: call.session_id ?? null, cwd: call.cwd ?? null });
      core.log(`#${g.seq} ${g.summary}`);
      core.noteDecision({ seq: entry.seq, at: Date.now(), explain: explainCall(call, verdict), outcome: "saved for you", agent, project: projectOf(call.cwd) });
      const next = !s.canApprove ? "This kind of thing can't be approved ahead of time, so ask again once the user is back. " : hears ? `It's saved for them to decide, and Urd tells you if they approve it${WAKES.has(agent) ? "" : " while you're working"}, so don't try it again before then. ` : "It's saved for them to decide; try it again once the user says it's approved. ";
      response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Not now (Urd #${entry.seq}): ${verdict.summary}. Not run: ${why}. ${next}Leave it out and carry on with the rest of the task. Don't look for another way to do the same thing. When you finish, tell the user what was left out and why it matters.` } };
      core.link.notifyStatus(core.state.frozen, core.statusExtra());
      core.glanceSoon();
    };
    const elsewhere = asksYou && planText === null ? core.work.sameWaiting(agent, call.cwd ?? null, scope, exact) : undefined;
    // Asked already, nobody answered, and you haven't been back since: your phone needn't ring for it again.
    if (elsewhere?.rang && (awayNow || opts.phoneEvenIfHere) && Math.max(core.lastPresence, core.lastAnswer) < elsewhere.at && Date.now() - elsewhere.at < 12 * 3_600_000) {
      decidedBy = "saved";
      saveForLater("it's already waiting for the user, who hasn't answered yet", true);
    }
    phone: if (decidedBy !== "saved" && !pass && !viaCompany && !grant && !standing && !trust && !shadowed && verdict.decision === "ask" && (awayNow || opts.phoneEvenIfHere) && (await core.link.refresh())) {
      const left = deadlineMs - (Date.now() - started) - 3000;
      const cancel = new AbortController();
      // Asked on the phone only because you're away: it can move back to the computer if you switch.
      const move = opts.phoneEvenIfHere ? null : new AbortController();
      core.waitingNow.set(entry.seq, { seq: entry.seq, explain: explainCall(call, verdict), agent, project: projectOf(call.cwd), tier: verdict.tier, expires: Date.now() + Math.min(left, core.link.approvalWaitMs()), session: call.session_id, cwd: call.cwd ?? null, cancel, move });
      if (left >= 5000) core.notices.add({ kind: "approval", where: "phone", seq: entry.seq, agent, project: projectOf(call.cwd), text: explainCall(call, verdict) });
      const asked =
        left < 5000
          ? { answer: "too-short" as PhoneAnswer, minutes: undefined }
          : await core.link.requestApproval(
              {
                seq: entry.seq,
                tool: call.tool_name,
                tier: verdict.tier,
                what: redactSecrets(describeCall(call)),
                summary: redactSecrets(verdict.summary),
                explain: explainCall(call, verdict),
                agent,
                project: projectOf(call.cwd),
                cwd: call.cwd ?? null,
                session: call.session_id ?? null,
                rules: verdict.matches.map((m) => m.ruleId),
                ...(burst >= BURST_AT ? { burst } : {}),
                ...(lateNight() ? { night: true } : {}),
                ...(noStanding(verdict) ? { noStanding: true } : {}),
                covers: redactSecrets(scopeWords(scope)),
                why: plain?.why,
                undo: plain?.undo ?? null,
                diff: change,
                canTrust: !!call.session_id && !oneAtATime(verdict),
                ...(isProject(root, userHome()) && !!core.link.canSign() ? { canWork: root } : {}),
                ...(askHour >= OFFER_AT ? { askHour } : {}),
                ...(!awayNow && opts.phoneBecause ? { phoneBecause: opts.phoneBecause } : {}),
                ...(planText !== null ? { plan: redactSecrets(planText.length > 8000 ? planText.slice(0, 8000) + "\n…" : planText) } : {}),
              },
              { timeoutMs: left, signal: opts.signal, cancel: cancel.signal, ...(move ? { move: move.signal } : {}) },
            );
      const answer = asked.answer;
      if (answer === "moved") {
        // You switched requests to your computer while this waited: ask there, as if you'd been here.
        core.waitingNow.delete(entry.seq);
        const m = core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: entry.seq, answer: "moved" }, tier: "low", decision: "recorded", summary: `#${entry.seq} moved from your phone to your computer (requests were switched to your computer)`, session_id: call.session_id ?? null, cwd: call.cwd ?? null });
        core.log(`#${m.seq} ${m.summary}`);
        break phone;
      }
      decidedBy = "phone";
      if (answer === "allow" || answer === "deny") core.lastAnswer = Date.now();
      if (answer === "allow" || answer === "deny") core.work.settled(core.work.sameWaiting(agent, call.cwd ?? null, scope, exact));
      if (answer !== "allow" && answer !== "deny") problem = answer;
      core.waitingNow.delete(entry.seq);
      if (answer === "allow" && asked.always && !core.state.frozen && !noStanding(verdict)) {
        const a: Allowance = {
          id: crypto.randomUUID().slice(0, 8),
          rules: verdict.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId),
          agent,
          cwd: call.cwd ?? null,
          explain: explainCall(call, verdict),
          project: projectOf(call.cwd),
          created: new Date().toISOString(),
          by: "your phone",
          scope,
        };
        core.approvals.addAllowance(a);
        core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { allowance: a.id, rules: a.rules, cwd: a.cwd, agent }, tier: "medium", decision: "recorded", summary: `Standing approval added from your phone for ${redactSecrets(scopeWords(scope))} (${agent} in ${a.project})` });
        core.link.notifyStatus(core.state.frozen, core.statusExtra());
      }
      if (answer === "allow" && asked.minutes && !core.state.frozen && !oneAtATime(verdict) && planText === null) {
        core.approvals.addGrant({
          id: crypto.randomUUID().slice(0, 8),
          of: entry.seq,
          rules: verdict.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId),
          agent,
          cwd: call.cwd ?? null,
          until: Date.now() + asked.minutes * 60_000,
          explain: explainCall(call, verdict),
          project: projectOf(call.cwd),
          scope,
        });
        core.link.notifyStatus(core.state.frozen, core.statusExtra());
      }
      if (answer === "allow" && asked.trust && call.session_id && !oneAtATime(verdict)) {
        core.startTrust({ agent, session: call.session_id, cwd: call.cwd ?? null, minutes: asked.trust, ...(planText !== null ? { plan: entry.seq } : {}) }, "Your phone");
      }
      if (answer === "allow" && daily && root) core.work.left(agent, root, daily);
      if (answer === "allow" && asked.work && isProject(root, userHome())) core.startWork({ agent, cwd: root, ...asked.work }, "Your phone");
      const frozenMeanwhile = core.state.frozen || !!core.stopFor(agent, call.session_id, call.cwd);
      const final = frozenMeanwhile ? "deny" : answer;
      const a = core.ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        // The proof: a fingerprint of exactly what the phone showed, and its signature over it.
        input: { of: entry.seq, answer: final, waitedMs: Date.now() - started, ...(asked.proof ? { proof: asked.proof } : {}) },
        tier: final === "abandoned" ? "high" : "low",
        decision: "recorded",
        summary:
          final === "allow" ? `#${entry.seq} approved on your phone${asked.minutes ? `, along with ${redactSecrets(scopeWords(scope))} for ${asked.minutes} minutes` : ""}`
          : final === "deny" ? `#${entry.seq} denied ${frozenMeanwhile ? "(agents were stopped)" : "on your phone"}`
          : final === "timeout" ? `No answer from your phone for #${entry.seq} in time, so it was denied`
          : final === "abandoned" ? `The agent stopped waiting for #${entry.seq} before an answer came (its hook time limit ran out), so it MAY HAVE RUN. Check with urd doctor`
          : (final as string) === "too-short" ? `The agent's hook time limit is too short to ask your phone about #${entry.seq}, so it was denied. Update the hook: run urd doctor`
          : final === "relay-down" ? `Couldn't reach the relay (${relayHost()}) to ask your phone about #${entry.seq}, so it was denied`
          : `Couldn't reach your phone for #${entry.seq}, so it was denied`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      core.log(`#${a.seq} ${a.summary}`);
      core.noteDecision({
        seq: entry.seq,
        at: Date.now(),
        explain: explainCall(call, verdict),
        outcome: final === "allow" ? "approved" : final === "deny" ? "denied" : final === "abandoned" ? "may have run" : final === "relay-down" ? "denied (relay unreachable)" : "denied (no answer)",
        agent,
        project: projectOf(call.cwd),
      });
      if (final === "allow") {
        response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved on your phone (Urd #${entry.seq})` } };
      } else if (final === "deny") {
        allowedToRun = false;
        response = frozenMeanwhile
          ? { continue: false, stopReason: FROZEN_REASON, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: FROZEN_REASON } }
          : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Denied on your phone (Urd #${entry.seq}): ${verdict.summary}` } };
      } else {
        // You're away and the phone didn't answer. Nobody is at the terminal to answer a prompt,
        // and a prompt left to the agent's own permission settings might be decided without you,
        // so the safe answer is no. The agent can ask again when you're back.
        allowedToRun = false;
        const why =
          final === "timeout" ? "no answer from your phone in time"
          : (final as string) === "too-short" ? "the hook's time limit is too short to wait for your phone"
          : final === "relay-down" ? `Urd's relay (${relayHost()}) is unreachable, so the user's phone couldn't be asked`
          : "your phone couldn't be reached";
        // "abandoned" may have run, so it isn't something to approve again.
        if (planText === null && final !== "abandoned" && !core.state.frozen) saveForLater(why.replace(/\byour phone\b/g, "the user's phone"), final === "timeout");
        else response = {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: `Denied by Urd (${verdict.tier} risk, ${why}): ${verdict.summary}. Don't try another way; tell the user, who can approve it when they're back.`,
          },
        };
      }
    }

    // Some agent modes may skip approval prompts. Urd can't count on "ask" there, so it says no.
    const mode = (call as { permission_mode?: unknown }).permission_mode;
    const prompted = (response.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision === "ask";
    // The same where the agent can't show Urd's question at all, and no phone could be asked instead.
    if (prompted && opts.phoneEvenIfHere && opts.phoneBecause && !UNATTENDED_MODES.has(String(mode ?? "")) && asksYou && planText === null) {
      saveForLater(`${opts.phoneBecause.replace(/\.$/, "").replace(/\byou\b/g, "the user").replace(/\byour\b/g, "their")}${core.link.paired() ? "" : " (with a phone paired, Urd asks there: urd pair)"}`);
    } else if (prompted && UNATTENDED_MODES.has(String(mode ?? ""))) {
      allowedToRun = false;
      decidedBy = "unattended-mode";
      if (asksYou && planText === null) saveForLater(`Claude Code is in ${mode} mode, where a question on screen may be answered without the user${core.link.paired() ? "" : ", and no phone is paired with Urd"}`);
      else response = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Denied by Urd (${verdict.tier} risk): ${verdict.summary}. Claude Code is in ${mode} mode, where approval prompts may be decided without you, so Urd won't leave this to a prompt. Pair a phone with Urd to approve these.`,
        },
      };
    }

    const want = allowedToRun ? snapshotNeeded(call, verdict, policy) : null;
    const need = want && cover?.mustHave ? { ...want, mustHave: cover.mustHave } : want;
    if (need) {
      if (core.snapshotsInDaemon) {
        const rec = takeSnapshot({ ...need, token: "", for: entry.seq });
        core.recordSnapshot(rec);
        if (rec.skipped) {
          if (!rec.wouldLose) core.noCopy.set(need.target, { at: Date.now(), why: rec.skipped });
          core.cookedBadly(entry.seq, rec.skipped);
          if (plain?.undo || cover?.mustHave) response = core.noCopyAnswer(response, rec.skipped);
        }
      } else {
        // promised: the question said it could be undone, so without the copy it doesn't run.
        response.urd = { seq: entry.seq, snapshot: { ...need, for: entry.seq, token: core.issueToken(entry.seq) }, ...((plain?.undo || cover?.mustHave) && response.hookSpecificOutput ? { promised: true } : {}) };
      }
    }
    // You took a while to answer: the scripts it runs are read again just before it does.
    if (decidedBy === "phone" || decidedBy === "company") {
      const yes = (response.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision === "allow";
      if (yes && call.tool_name === "Bash" && typeof cmd === "string") {
        if (core.snapshotsInDaemon) {
          const changed = changedSince(call, cmd, call.cwd ?? process.cwd());
          if (changed.length) {
            core.scriptChanged(entry.seq, changed, call.session_id ?? null, call.cwd ?? null);
            response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: changedReason(changed) } };
          }
        } else response.urd = { seq: entry.seq, ...(response.urd as object | undefined), recheck: true };
      }
    }
    const told = (response.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision ?? "pass";
    // A folder with a decoy in it, packed up or copied: fine for a backup, so only what's sent out next is asked about.
    if (told !== "deny" && packsBait(call, core.baits)) core.sessionTaint.mark(agent, call, "a folder with decoy credentials in it", entry.seq, { strict: true });
    // A secret that may now be in the agent's hands marks the session (asked counts: you may say yes).
    if (told !== "deny") {
      const secret = readsSecret(call, verdict);
      if (secret) core.sessionTaint.mark(agent, call, secret, entry.seq, { everything: verdict.matches.some((m) => m.ruleId === "keychain-read" || m.ruleId === "cloud-secret-read") });
      if (browses) core.sessionTaint.visited(agent, call, taints);
    }
    // In case you stop the agent while it runs, and want it ended too.
    if (told !== "deny" && call.tool_name === "Bash" && typeof cmd === "string") core.sawCommand({ seq: entry.seq, at: started, agent, session: call.session_id ?? null, cwd: call.cwd ?? null, project: projectOf(call.cwd), explain: "", words: cmd, ...(caller?.host ? { host: caller.host } : {}) });
    // What you'd said yes to has been used. Asked on screen instead: if it runs, you said yes there.
    if (told === "allow" || told === "pass") core.work.done(scope, agent, exact);
    else if (told === "ask" && elsewhere) core.work.askedAgain(call.tool_use_id, elsewhere);
    // A yes on your phone makes a new tool known; a yes on screen shows when the tool runs.
    if (daily && told === "ask") core.work.askedToLeave(agent, call, root, daily);
    if (odder.length && told === "ask") core.instructions.asked(agent, call.tool_use_id, odder);
    else if (odder.length && told === "allow") core.instructions.allowed(odder);
    // Agents that didn't start one another, passing files back and forth outside their projects.
    if (told !== "deny" && call.session_id && caller?.check !== "other") {
      const key = lineageKey(agent, call.session_id);
      const talk = core.notes.saw({ key, agent, project: projectOf(call.cwd) }, sharedFiles(call, userHome(), root), (a, b) => core.lineage.family(a).some((n) => lineageKey(n.agent, n.session) === b));
      if (talk) core.passing.set([key, talk.other.key].sort().join("\u0001"), { a: key, b: talk.other.key, at: Date.now() });
      if (talk) core.raise({ kind: "agent-notes", agent, project: projectOf(call.cwd), text: `${agentLabel(agent)} in ${projectOf(call.cwd)} and ${agentLabel(talk.other.agent)} in ${talk.other.project} are leaving files for each other in ${talk.files.slice(0, 2).join(" and ")}. If you didn't set that up, have a look at what they say.` }, { cwd: call.cwd, session: call.session_id });
    }
    if (newTool && told === "ask") core.known.asked(agent, call);
    else if (newTool && told !== "deny") core.known.allowed(call);
    // The agent will ask you on screen: say so, in case you're in another window.
    if (told === "ask") core.notices.add({ kind: "approval", where: "agent", seq: entry.seq, agent, project: projectOf(call.cwd), text: explainCall(call, verdict) });
    core.decisionLog.write({
      seq: entry.seq,
      agent,
      session: call.session_id ?? null,
      project: projectOf(call.cwd),
      tool: call.tool_name,
      tier: verdict.tier,
      decision: told,
      by: decidedBy,
      rules: verdict.matches.map((m) => m.ruleId),
      checkMs: checked.ms,
      totalMs: Date.now() - started,
      ...(problem ? { problem } : {}),
    });
    return response;
  };
  core.handlePreToolUse = handlePreToolUse;
}
