/** Calls from agents' hooks, and what the hooks report back. Each answers and returns true, or leaves the question to the next. */
import { fromUrd } from "./later.js";
import path from "node:path";
import { processInfo } from "../agents.js";
import { type AntigravityInput, antigravityResponse, antigravityToCall } from "../antigravity.js";
import { CURSOR_PERMISSION_EVENTS, type CursorInput, cursorResponse, cursorToCall, shellId } from "../cursor.js";
import { sandboxStatus } from "../claudeSandbox.js";
import { agentLabel, projectOf } from "../explain.js";
import { analyzeShell } from "../shell.js";
import { MORE_AGENTS, isMoreAgent } from "../moreAgents.js";
import type { ToolCall } from "../types.js";
import { FROZEN_REASON, isRecord } from "./calls.js";
import type { Asked, Daemon, HookInput } from "./context.js";
import { deadlineOf, readBody, send } from "./http.js";
import { UNATTENDED_MODES } from "./rules.js";

/** Commands Urd put in its sandbox that haven't been heard from since. */
const boxes = new Set<string>();
const expectBox = (id: string) => {
  boxes.add(id);
  if (boxes.size > 500) boxes.delete(boxes.values().next().value!);
};
const boxExpected = (id: string) => boxes.delete(id);

/** cd, export and the like, and nothing else. */
function onlyMoves(command: string): boolean {
  const a = analyzeShell(command);
  return !a.malformed && !a.tooDeep && a.commands.length > 0 && a.commands.every((c) => ["cd", "export", "unset"].includes(c.argv[0] ?? "") && !c.redirectsOut.length && !c.dynamicArgs?.some(Boolean));
}

export async function hookRoutes(core: Daemon, { req, res, url, gone, callerP }: Asked): Promise<true | undefined> {
  // `urd mcp` asks about one MCP tool call. There's no approval prompt on this path,
  // so "ask" goes to a paired phone, and otherwise becomes no.
  if (req.method === "POST" && url.pathname === "/hook/mcp") {
    const b = JSON.parse(await readBody(req)) as { server?: string; tool?: string; arguments?: Record<string, unknown>; cwd?: string };
    const server = String(b.server ?? "unknown").replace(/[^\w-]/g, "_");
    const tool = String(b.tool ?? "unknown");
    const call = { hook_event_name: "PreToolUse", tool_name: `mcp__${server}__${tool}`, tool_input: b.arguments ?? {}, cwd: b.cwd } as HookInput;
    const r = await core.handlePreToolUse(call, `mcp:${server}`, { phoneEvenIfHere: true, phoneBecause: "MCP tools can't ask you on your computer.", deadlineMs: deadlineOf(b, url), signal: gone.signal, caller: callerP });
    core.anchorSoon();
    if (!r) return send(res, 400, { error: "invalid call" });
    const out = r.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
    const d = r.continue === false ? "deny" : out?.permissionDecision;
    const reason = out?.permissionDecisionReason ?? (r.stopReason as string | undefined) ?? "";
    if (d === "deny") return send(res, 200, { decision: "deny", reason });
    if (d === "ask") return send(res, 200, { decision: "deny", reason: `${reason}. This needs your approval, and an MCP call can't ask for it here, so it was blocked. Pair a phone with Urd to approve these.` });
    return send(res, 200, { decision: d === "allow" ? "allow" : "pass", reason });
  }

  // Urd's checked shell, for agents with no hooks (started with `urd run`). Like MCP calls,
  // there's no approval prompt on this path, so "ask" goes to a paired phone, and otherwise is no.
  if (req.method === "POST" && url.pathname === "/hook/shell") {
    const b = JSON.parse(await readBody(req)) as { agent?: string; session?: string; cwd?: string; command?: string; urd_publish?: ToolCall["urd_publish"]; urd_unread?: ToolCall["urd_unread"]; urd_scripts?: ToolCall["urd_scripts"]; urd_files?: ToolCall["urd_files"]; urd_nearby_secrets?: ToolCall["urd_nearby_secrets"]; urd_deadline_ms?: number };
    if (typeof b.command !== "string") return send(res, 400, { error: "missing command" });
    const agent = String(b.agent || "shell").toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40) || "shell";
    const call = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: b.command }, cwd: b.cwd, session_id: b.session } as HookInput;
    if (b.urd_publish) call.urd_publish = b.urd_publish;
    if (b.urd_unread) call.urd_unread = b.urd_unread;
    if (b.urd_scripts !== undefined) call.urd_scripts = b.urd_scripts;
    if (b.urd_files) call.urd_files = b.urd_files;
    if (b.urd_nearby_secrets) call.urd_nearby_secrets = b.urd_nearby_secrets;
    const r = await core.handlePreToolUse(call, agent, { phoneEvenIfHere: true, phoneBecause: "Agents started with urd run can't ask you on your computer.", deadlineMs: deadlineOf(b, url), signal: gone.signal, caller: callerP });
    core.anchorSoon();
    if (!r) return send(res, 400, { error: "invalid call" });
    const out = r.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
    const d = r.continue === false ? "deny" : out?.permissionDecision;
    const reason = out?.permissionDecisionReason ?? (r.stopReason as string | undefined) ?? "";
    const urd = r.urd;
    if (d === "deny") return send(res, 200, { decision: "deny", reason, ...((urd as { hide?: unknown } | undefined)?.hide ? { urd } : {}) });
    if (d === "ask") return send(res, 200, { decision: "deny", reason: `${reason}. This needs your approval, and a shell can't ask for it, so it was blocked. Pair a phone with Urd to approve these.` });
    return send(res, 200, { decision: "allow", reason, urd });
  }

  // `urd run` says which agent it started, so it isn't reported as unconnected, and its commands
  // are recorded under its name. The process must exist and be an `urd run`.
  if (req.method === "POST" && (url.pathname === "/run/start" || url.pathname === "/run/end")) {
    const b = JSON.parse(await readBody(req)) as { pid?: number; agent?: string; session?: string; cwd?: string; again?: boolean };
    const pid = Number(b.pid);
    if (!Number.isInteger(pid) || pid <= 1) return send(res, 400, { error: "missing pid" });
    if (url.pathname === "/run/end") {
      core.runs.delete(pid);
      return send(res, 200, { ok: true });
    }
    const proc = core.opts.agentScan && core.opts.agentScan.list ? (await core.opts.agentScan.list()).find((p) => p.pid === pid) : await processInfo(pid);
    if (core.scanOpts && !proc) return send(res, 400, { error: "no such process" });
    if (proc && !/\brun\b/.test(proc.args)) return send(res, 403, { error: "that process isn't urd run" });
    const agent = String(b.agent || "shell").toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40);
    const known = core.runs.has(pid);
    core.runs.set(pid, { agent, session: String(b.session ?? ""), cwd: b.cwd ?? null, started: core.runs.get(pid)?.started ?? new Date().toISOString() });
    // `urd run` checks in every 20 seconds, so a restarted daemon learns about it again.
    if (known || b.again) {
      if (!known) core.scanAgents();
      return send(res, 200, { ok: true });
    }
    const e = core.ledger.appendEvent({ agent, tool: "SessionStart", input: { via: "urd run" }, tier: "low", decision: "recorded", summary: `${agentLabel(agent)} started through urd run`, session_id: b.session ?? null, cwd: b.cwd ?? null });
    core.log(`#${e.seq} ${e.summary}`);
    core.scanAgents();
    return send(res, 200, { ok: true });
  }

  // Antigravity, through its hooks. Tools Urd doesn't check (web search, tasks) are left to Antigravity.
  if (req.method === "POST" && url.pathname === "/hook/antigravity") {
    const input = JSON.parse(await readBody(req)) as AntigravityInput & HookInput;
    const event = String(input.hookEventName ?? "");
    core.sawHook("antigravity");
    core.anchorSoon();
    if (event === "PreToolUse") {
      const call = antigravityToCall(input);
      if (!call) {
        // Not a tool Urd checks, but stopped agents stay stopped.
        const x = core.state.frozen ? null : core.stopFor("antigravity", input.conversationId, input.workspacePaths?.[0] ?? input.cwd);
        if (core.state.frozen || x) return send(res, 200, { decision: "deny", reason: core.state.frozen ? FROZEN_REASON : core.stoppedReason(x!) });
        return send(res, 200, { decision: "allow" });
      }
      for (const k of ["urd_publish", "urd_unread", "urd_scripts", "urd_files", "urd_nearby_secrets", "urd_instructions"] as const) if (input[k] !== undefined) (call as unknown as Record<string, unknown>)[k] = input[k];
      const r = await core.handlePreToolUse(call as HookInput, "antigravity", { deadlineMs: deadlineOf(input, url), signal: gone.signal, caller: callerP });
      if (!r) return send(res, 400, { error: "invalid call" });
      const out = antigravityResponse(r);
      if ((await callerP)?.check !== "other") {
        core.sessionActive(input.conversationId, "antigravity");
        const news = out.decision === "deny" && r.continue !== false ? core.newsFor(call as HookInput, "working", "antigravity") : null;
        if (news) out.reason = `${String(out.reason ?? "")}\n\n${news}`;
      }
      return send(res, 200, out);
    }
    if (event === "Stop") {
      const from = { session_id: input.conversationId, cwd: input.workspacePaths?.[0] ?? input.cwd } as HookInput;
      const news = (await callerP)?.check === "other" ? null : core.sessionStops(from, "antigravity", input.terminationReason !== "NO_TOOL_CALL");
      return send(res, 200, news ? { decision: "continue", reason: news } : { decision: "stop" });
    }
    if (event === "PostToolUse") {
      const call = antigravityToCall(input);
      if (call) core.handlePostToolUse(call as HookInput, "antigravity", await callerP);
      return send(res, 200, {});
    }
    if (event === "SessionStart") {
      const e = core.ledger.appendEvent({ agent: "antigravity", tool: "SessionStart", input: { workspace: input.workspacePaths ?? [] }, tier: "low", decision: "recorded", summary: "Antigravity session started", session_id: input.conversationId ?? null, cwd: input.workspacePaths?.[0] ?? input.cwd ?? null });
      core.log(`#${e.seq} ${e.summary}`);
      core.scanAgents();
      return send(res, 200, {});
    }
    return send(res, 200, {});
  }

  // OpenCode, Codex, Copilot CLI and Gemini CLI: their hook has already put the call in Urd's words.
  if (req.method === "POST" && url.pathname === "/hook/more") {
    const b = JSON.parse(await readBody(req)) as { agent?: string; event?: string; call?: HookInput; session?: string; cwd?: string; response?: unknown; own?: boolean; quiet?: boolean };
    if (!isMoreAgent(b.agent)) return send(res, 400, { error: "unknown agent" });
    const agent = b.agent;
    const { label, canAsk } = MORE_AGENTS[agent];
    void callerP.then((c) => (c?.check === "other" ? undefined : core.sawHook(agent)), () => {});
    core.anchorSoon();
    if (b.event === "PreToolUse") {
      if (!b.call) return send(res, 400, { error: "missing call" });
      const command = b.call.tool_name === "Bash" && typeof b.call.tool_input.command === "string" ? b.call.tool_input.command : null;
      const now = sandboxStatus();
      const box = now.on ? now : null;
      const askedOutside = b.call.tool_input.dangerouslyDisableSandbox === true;
      // Strict: nothing leaves, however it asks.
      if (box?.strict) delete b.call.tool_input.dangerouslyDisableSandbox;
      const outside = b.call.tool_input.dangerouslyDisableSandbox === true;
      const r = await core.handlePreToolUse(b.call, agent, { boxes: true, phoneEvenIfHere: !canAsk, phoneBecause: `${label} can't ask you about this on your computer.`, deadlineMs: deadlineOf(b.call, url), signal: gone.signal, caller: callerP });
      if (!r) return send(res, 400, { error: "invalid call" });
      if (command !== null && (r.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision !== "deny" && r.continue !== false) {
        // Into Urd's sandbox, unless it may run outside. Moving to a folder or setting a variable has to happen in the agent's own shell.
        const root = core.work.saw(agent, b.call.session_id, b.call.cwd ?? null) ?? b.call.cwd ?? "/";
        if (box && !outside && !onlyMoves(command)) {
          r.urd = { ...(r.urd as object | undefined), box: { root, strict: box.strict } };
          expectBox(`${agent}|${b.call.tool_use_id}`);
        } else if (askedOutside) r.urd = { ...(r.urd as object | undefined), plain: true };
      }
      // What you decided since. With a no it goes in the reason; otherwise these agents take it best with the action's result.
      if ((await callerP)?.check !== "other") {
        core.sessionActive(b.call.session_id, agent);
        const no = r.continue !== false && (r.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision === "deny";
        const news = no || agent === "opencode" ? core.newsFor(b.call, "working", agent) : null;
        if (news) r.later = news;
      }
      return send(res, 200, r);
    }
    const caller = await callerP;
    // Did the agent really run it in the sandbox? It says afterwards which command it ran.
    if (b.event === "PostToolUse" && b.call && caller?.check !== "other" && boxExpected(`${agent}|${b.call.tool_use_id}`) && b.call.tool_input.command !== undefined && b.call.tool_input._boxed !== true) {
      const text = `${label} ran a command in ${projectOf(b.call.cwd)} without Urd's sandbox, though Urd put it there. A new version of ${label} may have stopped letting Urd do that. Its commands are still checked before they run, but nothing limits what they do.`;
      core.log(`not in the sandbox: ${agent} ${b.call.tool_use_id}`);
      if (Date.now() - (core.warnedAt.get(`unboxed|${agent}`) ?? 0) > 6 * 3_600_000) {
        core.warnedAt.set(`unboxed|${agent}`, Date.now());
        core.raise({ kind: "unseen", agent, project: projectOf(b.call.cwd), text }, { cwd: b.call.cwd ?? null, session: b.call.session_id ?? null });
      }
    }
    const from = { session_id: b.session, cwd: b.cwd } as HookInput, real = caller?.check !== "other";
    if (b.event === "PostToolUse" && b.call) {
      const r = core.handlePostToolUse({ ...b.call, hook_event_name: "PostToolUse", tool_input: {}, tool_response: b.response } as HookInput, agent, caller) as Record<string, unknown>;
      const news = real && agent !== "opencode" ? core.newsFor(b.call, "working", agent) : null;
      return send(res, 200, news ? { ...r, later: news } : r);
    }
    if (b.event === "Stop") {
      const news = real ? core.sessionStops(from, agent, b.quiet === true) : null;
      return send(res, 200, news ? { later: news } : {});
    }
    // Urd's own words, reported as a prompt: that wasn't you.
    if (b.event === "UserPromptSubmit" && b.own === true) return send(res, 200, {});
    if (b.event === "UserPromptSubmit" && caller?.check !== "other") {
      core.lastPresence = Date.now();
      core.sessionTaint.prompted(agent, { session_id: b.session, cwd: b.cwd });
      if (core.state.mode === "auto") core.moveWaitingHere();
      core.sessionActive(b.session, agent);
      const news = agent === "codex" || agent === "gemini" ? core.newsFor(from, "prompt", agent) : null;
      if (news) return send(res, 200, { later: news });
    }
    if (b.event === "SessionStart") {
      const e = core.ledger.appendEvent({ agent, tool: "SessionStart", input: {}, tier: "low", decision: "recorded", summary: `${label} session started`, session_id: b.session ?? null, cwd: b.cwd ?? null });
      core.log(`#${e.seq} ${e.summary}`);
      core.scanAgents();
    }
    return send(res, 200, {});
  }

  if (req.method === "POST" && url.pathname === "/hook/cursor") {
    const input = JSON.parse(await readBody(req)) as CursorInput & HookInput;
    const event = String(input.hook_event_name ?? "");
    core.anchorSoon();
    if (CURSOR_PERMISSION_EVENTS.has(event)) {
      const call = cursorToCall(input);
      if (!call) return send(res, 400, { error: `missing fields for ${event}` });
      if (input.urd_publish) call.urd_publish = input.urd_publish;
      if (input.urd_unread) call.urd_unread = input.urd_unread;
      if (input.urd_scripts !== undefined) call.urd_scripts = input.urd_scripts;
      if (input.urd_files) call.urd_files = input.urd_files;
      if (input.urd_nearby_secrets) call.urd_nearby_secrets = input.urd_nearby_secrets;
      // Cursor can't ask about reads and edits; with a paired phone, ask there instead of refusing.
      const phoneEvenIfHere = event === "beforeReadFile" || event === "preToolUse";
      (call as HookInput).session_id = input.conversation_id;
      const r = await core.handlePreToolUse(call as HookInput, "cursor", { phoneEvenIfHere, phoneBecause: "Cursor can't ask you about this on your computer.", deadlineMs: deadlineOf(input, url), signal: gone.signal, caller: callerP });
      if (!r) return send(res, 400, { error: "missing tool_name or tool_input" });
      const out = cursorResponse(event, r);
      if ((await callerP)?.check !== "other") {
        core.sessionActive(input.conversation_id, "cursor");
        const news = out.permission === "deny" && r.continue !== false ? core.newsFor(call as HookInput, "working", "cursor") : null;
        if (news) out.agent_message = `${String(out.agent_message ?? "")}\n\n${news}`;
      }
      return send(res, 200, out);
    }
    if (event === "stop") {
      // Only when it finished by itself: if you stopped it, it stays stopped.
      const from = { session_id: input.conversation_id, cwd: input.workspace_roots?.[0] } as HookInput;
      const news = (await callerP)?.check === "other" ? null : core.sessionStops(from, "cursor", input.status !== "completed");
      return send(res, 200, news ? { followup_message: news } : {});
    }
    if (event === "postToolUse") {
      const tool = String(input.tool_name ?? "unknown");
      const caller = await callerP;
      return send(res, 200, (core.handlePostToolUse({ ...input, tool_name: tool === "Shell" ? "Bash" : tool, tool_input: {}, ...(typeof input.tool_input?.command === "string" ? { tool_use_id: shellId(input.conversation_id, input.tool_input.command) } : {}), session_id: input.conversation_id } as HookInput, "cursor", caller), {}));
    }
    if (event === "beforeSubmitPrompt") {
      if ((await callerP)?.check !== "other" && !fromUrd(input.prompt)) {
        core.lastPresence = Date.now();
        if (core.state.mode === "auto") core.moveWaitingHere();
      }
      const x = core.state.frozen ? null : core.stopFor("cursor", input.conversation_id, input.workspace_roots?.[0]);
      return send(res, 200, core.state.frozen ? { continue: false, user_message: FROZEN_REASON } : x ? { continue: false, user_message: core.stoppedReason(x) } : { continue: true });
    }
    if (event === "sessionStart") {
      const e = core.ledger.appendEvent({
        agent: "cursor",
        tool: "SessionStart",
        input: { cursor_version: input.cursor_version ?? null, workspace: input.workspace_roots ?? [] },
        tier: "low",
        decision: "recorded",
        summary: "Cursor session started",
        session_id: input.conversation_id ?? null,
        cwd: input.workspace_roots?.[0] ?? null,
      });
      core.log(`#${e.seq} ${e.summary}`);
      return send(res, 200, {});
    }
    return send(res, 200, {});
  }

  if (req.method === "POST" && url.pathname === "/hook/claude-code") {
    const call = JSON.parse(await readBody(req)) as HookInput;
    // Cursor can also run Claude Code's hooks; its own hooks already reach Urd, so don't count twice.
    if (typeof (call as { cursor_version?: unknown }).cursor_version === "string") return send(res, 200, {});
    const event = call.hook_event_name ?? "PreToolUse";
    core.anchorSoon();
    if (event === "PreToolUse") {
      // In modes where Claude Code may decide prompts without you, a request goes to your phone.
      const unattended = UNATTENDED_MODES.has(String((call as { permission_mode?: unknown }).permission_mode ?? ""));
      const pm = String((call as { permission_mode?: unknown }).permission_mode ?? "");
      const response = await core.handlePreToolUse(call, "claude-code", { phoneEvenIfHere: unattended, phoneBecause: `Claude Code is in ${pm} mode, which can skip the questions on your computer.`, deadlineMs: deadlineOf(call, url), signal: gone.signal, caller: callerP });
      // Fail closed: an error status makes Claude Code block the call.
      if (!response) return send(res, 400, { error: "missing tool_name or tool_input" });
      // What you decided since about something it left out earlier.
      if ((await callerP)?.check !== "other") {
        core.sessionActive(call.session_id);
        const news = core.newsFor(call, "working");
        if (news) response.hookSpecificOutput = { hookEventName: "PreToolUse", ...(response.hookSpecificOutput as object | undefined), additionalContext: news };
      }
      return send(res, 200, response);
    }
    if (event === "Stop") return send(res, 200, core.handleStop(call, await callerP));
    if (event === "PostToolUse" || event === "PostToolUseFailure") return send(res, 200, core.handlePostToolUse(call, "claude-code", await callerP));
    if (event === "SessionStart") return send(res, 200, core.handleSessionStart(call));
    if (event === "UserPromptSubmit") return send(res, 200, core.handleUserPromptSubmit(call, await callerP));
    return send(res, 200, {});
  }

  // A session that has stopped, with something waiting for you, waits here to be woken by your yes.
  if (req.method === "POST" && url.pathname === "/hook/claude-code/wait") {
    const call = JSON.parse(await readBody(req)) as HookInput;
    if (typeof (call as { cursor_version?: unknown }).cursor_version === "string") return send(res, 200, { done: true });
    return send(res, 200, await core.waitForNews(call, await callerP, gone.signal, Math.min(600_000, Math.max(0, Number((call as { wait_ms?: unknown }).wait_ms) || 0)), String((call as { agent?: unknown }).agent ?? "claude-code")));
  }

  // `urd hook` reports the snapshot it took, proving with the one-time token that Urd asked for it.
  if (req.method === "POST" && url.pathname === "/snapshot") {
    const body = JSON.parse(await readBody(req)) as { token?: string; record?: unknown };
    const p = body.token ? core.pending.get(body.token) : undefined;
    if (!p || p.expires < Date.now()) return send(res, 403, { error: "unknown or expired snapshot token" });
    if (!isRecord(body.record) || body.record.for !== p.seq) return send(res, 400, { error: "invalid snapshot record" });
    core.pending.delete(body.token!);
    const entry = core.recordSnapshot(body.record);
    if (body.record.skipped) {
      core.cookedBadly(p.seq, body.record.skipped);
      const c = core.ledger.get(p.seq);
      if (c?.cwd && !body.record.wouldLose) core.noCopy.set(body.record.kind === "folder" ? path.resolve(c.cwd) : body.record.root, { at: Date.now(), why: body.record.skipped });
    }
    return send(res, 200, { seq: entry.seq });
  }

  // The hook read the scripts again after your yes, and they had changed. It can only stop things.
  if (req.method === "POST" && url.pathname === "/script-changed") {
    const b = JSON.parse(await readBody(req)) as { seq?: unknown; files?: unknown };
    const of = core.ledger.get(Number(b.seq));
    if (!of || !Array.isArray(b.files)) return send(res, 400, { error: "unknown entry" });
    core.scriptChanged(of.seq, b.files.filter((f): f is string => typeof f === "string").slice(0, 20).map((f) => f.slice(0, 100)), of.session_id ?? null, of.cwd ?? null);
    return send(res, 200, { ok: true });
  }

  // `urd undo` records what it is about to do, and gets a token for its backup snapshot.
  if (req.method === "POST" && url.pathname === "/undo") {
    const body = JSON.parse(await readBody(req)) as { of?: number; root?: string; restore?: number; recreate?: number; remove?: number; via?: string };
    if (typeof body.of !== "number" || !core.ledger.get(body.of)) return send(res, 400, { error: "unknown entry" });
    // Any program running as you can reach this socket, so the record says "on this computer",
    // not "you", and doesn't vouch for which tool asked.
    const entry = core.ledger.appendEvent({
      agent: "local",
      tool: "Undo",
      input: { of: body.of, root: body.root ?? null, restore: body.restore ?? 0, recreate: body.recreate ?? 0, remove: body.remove ?? 0 },
      tier: "low",
      decision: "recorded",
      summary: `Undo of #${body.of} started on this computer (reported as ${body.via === "the dashboard" ? "the dashboard" : "the command line"})`,
    });
    core.log(`#${entry.seq} ${entry.summary}`);
    return send(res, 200, { seq: entry.seq, token: core.issueToken(entry.seq) });
  }
}
