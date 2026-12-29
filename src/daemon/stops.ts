/** Tokens for copies, stopping some of the agents, and saved searches. */
import crypto from "node:crypto";
import path from "node:path";
import { agentLabel, explainCall, projectOf, redactSecrets } from "../explain.js";
import type { LedgerEntry } from "../ledger.js";
import type { SnapshotRecord } from "../snapshot.js";
import type { ToolCall, Verdict } from "../types.js";
import { describeCall, noCopyReason, snapshotSummary } from "./calls.js";
import type { Daemon } from "./context.js";
import { lineageKey } from "./lineage.js";
import { who } from "./rules.js";
import type { Stop } from "./state.js";
import { Watches } from "./watches.js";

export function stopsAndWatches(core: Daemon): void {
  /** One-time tokens for snapshot records we asked for: token -> record entry number. */
  const pending = new Map<string, { seq: number; expires: number }>();
  core.pending = pending;

  const TOKEN_TTL_MS = 120_000;
  const issueToken = (seq: number): string => {
    const now = Date.now();
    for (const [t, p] of pending) if (p.expires < now) pending.delete(t);
    const token = crypto.randomBytes(24).toString("hex");
    pending.set(token, { seq, expires: now + TOKEN_TTL_MS });
    return token;
  };
  core.issueToken = issueToken;

  const recordSnapshot = (r: SnapshotRecord): LedgerEntry => {
    const entry = core.ledger.appendEvent({
      agent: "urd",
      tool: "Snapshot",
      input: { ...r },
      tier: "low",
      decision: "recorded",
      summary: snapshotSummary(r),
    });
    core.log(`#${entry.seq} snapshot for #${r.for}: ${entry.summary}`);
    return entry;
  };
  core.recordSnapshot = recordSnapshot;

  /** The copy that was promised couldn't be made: don't run something you were told you could undo. */
  const noCopyAnswer = (r: Record<string, unknown>, why: string): Record<string, unknown> => {
    const out = r.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
    if (out?.permissionDecision === "ask") return { ...r, hookSpecificOutput: { ...out, permissionDecisionReason: `${out.permissionDecisionReason} But Urd couldn't save the copy (${why}), so it can't be undone.` } };
    if (out?.permissionDecision !== "allow") return r;
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: noCopyReason(why) } };
  };
  core.noCopyAnswer = noCopyAnswer;
  /** Reported by the hook too, which reads the scripts as you. */
  const scriptChanged = (of: number, files: string[], session: string | null, cwd: string | null) => {
    const e = core.ledger.appendEvent({ agent: "urd", tool: "Approval", input: { of, answer: "deny", changed: files }, tier: "high", decision: "recorded", summary: `#${of} was approved but not run: ${files.join(", ")} changed while it waited for the answer`, session_id: session, cwd });
    core.log(`#${e.seq} ${e.summary}`);
    core.raise({ kind: "script-changed", agent: core.ledger.get(of)?.agent ?? "", project: projectOf(cwd), text: `${files.join(", ")} changed while you were deciding on #${of}, so Urd didn't run it. If you didn't change it, an agent may have tried to swap what you approved.` }, { cwd, session });
  };
  core.scriptChanged = scriptChanged;

  // --- Partial stops: one session, one agent, or one project ---
  const inside = (cwd: string | null | undefined, root: string) => !!cwd && (cwd === root || cwd.startsWith(root.endsWith("/") ? root : root + "/"));
  /** Does this stop cover a call from this agent, session and folder? */
  const covers = (x: Stop, agent: string, session: string | null | undefined, cwd: string | null | undefined): boolean =>
    (x.scope === "agent" && x.agent === agent) ||
    (x.scope === "company" && (!x.agent || x.agent === agent) && (!x.session || x.session === session)) ||
    (x.scope === "session" && x.agent === agent && !!session && x.session === session) ||
    (x.scope === "project" && !!x.cwd && inside(cwd, x.cwd)) ||
    // A session and every agent it started, including ones it starts after the stop.
    (x.scope === "family" && !!x.agent && !!x.session && !!session && core.lineage.inFamily(lineageKey(x.agent, x.session), lineageKey(agent, session)));
  const stopFor = (agent: string, session: string | null | undefined, cwd: string | null | undefined): Stop | undefined =>
    core.state.stops.find((x) => covers(x, agent, session, cwd));
  core.stopFor = stopFor;
  const stoppedReason = (x: Stop) =>
    `Urd has stopped ${x.label}, so this was not run. Don't try another way. Tell the user; they can let it run again from their phone or with: sudo urd resume`;
  core.stoppedReason = stoppedReason;
  /** What a new stop ends: questions still waiting, and everything that let its agents run without asking. */
  const enactStop = (stop: Stop, why: string): void => {
    // Requests from it that are still waiting on the phone: no.
    for (const w of core.waitingNow.values()) {
      if (covers(stop, w.agent, w.session, w.cwd)) w.cancel.abort();
    }
    core.approvals.endGrants((g) => (stop.scope === "agent" && g.agent === stop.agent) || (stop.scope === "project" && inside(g.cwd, stop.cwd!)) || (stop.scope === "company" && (!stop.agent || g.agent === stop.agent)));
    for (const tr of core.approvals.endTrusts((x) => covers(stop, x.agent, x.session, x.cwd))) core.trustEnded(tr, why);
    for (const p of core.work.end((x) => covers(stop, x.agent, undefined, x.cwd))) core.workEnded(p, why);
    core.work.noLeaving((s) => covers(stop, s.agent, undefined, s.cwd));
  };
  core.enactStop = enactStop;
  const addStop = (scope: Stop["scope"], t: { agent?: string; session?: string; cwd?: string }, by: string): Stop | { error: string } => {
    if (scope === "agent" && !t.agent) return { error: "which agent?" };
    if ((scope === "session" || scope === "family") && (!t.agent || !t.session)) return { error: "which session?" };
    if (scope === "project" && (!t.cwd || !path.isAbsolute(t.cwd))) return { error: "which project folder?" };
    const project = projectOf(t.cwd);
    const name = t.agent ? agentLabel(t.agent) : "";
    const familyProject = scope === "family" ? projectOf(core.lineage.get(t.agent!, t.session)?.cwd ?? t.cwd) : project;
    const label =
      scope === "agent" ? `${name}, everywhere`
      : scope === "session" ? `${name} in ${project}, this session only`
      : scope === "family" ? `${name} in ${familyProject} and every agent it started`
      : `every agent in ${project}`;
    const existing = core.state.stops.find((x) => x.scope === scope && x.agent === t.agent && x.session === t.session && x.cwd === t.cwd);
    if (existing) return existing;
    const stop: Stop = { id: crypto.randomUUID().slice(0, 8), scope, agent: scope === "project" ? undefined : t.agent, session: scope === "session" || scope === "family" ? t.session : undefined, cwd: scope === "agent" ? undefined : t.cwd, label, at: new Date().toISOString(), by };
    core.setState({ stops: [...core.state.stops, stop] });
    enactStop(stop, `${label} was stopped`);
    core.watchRunning();
    const e = core.ledger.appendEvent({ agent: who(by), tool: "Freeze", input: { stop }, tier: "low", decision: "recorded", summary: `Stopped ${label}, by ${by}` });
    core.log(`#${e.seq} ${e.summary}`);
    core.link.notifyStatus(core.state.frozen, core.statusExtra());
    core.anchorSoon();
    return stop;
  };
  core.addStop = addStop;
  const removeStops = (id: string, by: string): number => {
    const gone = core.state.stops.filter((x) => id === "all" || x.id === id);
    if (!gone.length) return 0;
    core.setState({ stops: core.state.stops.filter((x) => !gone.includes(x)) });
    for (const x of gone) {
      const e = core.ledger.appendEvent({ agent: "user", tool: "Resume", input: { stop: x.id }, tier: "low", decision: "recorded", summary: `${x.label} allowed to run again by ${by}` });
      core.log(`#${e.seq} ${e.summary}`);
    }
    core.link.notifyStatus(core.state.frozen, core.statusExtra());
    core.anchorSoon();
    return gone.length;
  };
  core.removeStops = removeStops;

  const removeAllowance = (id: string, by: string) => {
    const gone = core.approvals.removeAllowances(id);
    if (!gone.length) return;
    for (const a of gone) core.ledger.appendEvent({ agent: who(by), tool: "Approval", input: { allowance: a.id, removed: true }, tier: "low", decision: "recorded", summary: `Standing approval removed by ${by}: ${a.explain}` });
    core.link.notifyStatus(core.state.frozen, core.statusExtra());
  };
  core.removeAllowance = removeAllowance;
  // --- Saved searches that alert you ---
  const addWatch = (query: string, by: string): ReturnType<Watches["add"]> => {
    const w = core.watches.add(query, by);
    if ("error" in w) return w;
    const e = core.ledger.appendEvent({ agent: who(by), tool: "Mode", input: { watch: w.id, query: w.query }, tier: "low", decision: "recorded", summary: `Saved search added by ${by}: you'll be alerted about ${w.label}` });
    core.log(`#${e.seq} ${e.summary}`);
    core.link.notifyStatus(core.state.frozen, core.statusExtra());
    return w;
  };
  core.addWatch = addWatch;
  const removeWatch = (id: string, by: string): number => {
    const gone = core.watches.remove(id);
    for (const w of gone) {
      const e = core.ledger.appendEvent({ agent: who(by), tool: "Mode", input: { watch: w.id, removed: true }, tier: "low", decision: "recorded", summary: `Saved search removed by ${by}: ${w.label}` });
      core.log(`#${e.seq} ${e.summary}`);
    }
    if (gone.length) core.link.notifyStatus(core.state.frozen, core.statusExtra());
    return gone.length;
  };
  core.removeWatch = removeWatch;
  /** Check a call just recorded against every saved search. Never allowed to get in the way of the call. */
  const checkWatches = (entry: LedgerEntry, call: ToolCall, verdict: Verdict, agent: string) => {
    for (const w of core.watches.list()) {
      try {
        if (!core.ledger.matches(entry.seq, core.watches.queryOf(w))) continue;
        const { alert, missed } = core.watches.shouldAlert(w);
        if (!alert) continue;
        const what = explainCall(call, verdict) || redactSecrets(describeCall(call));
        core.raise(
          { kind: "watch", agent, project: projectOf(call.cwd), text: `Saved search "${w.label}": ${agentLabel(agent)} in ${projectOf(call.cwd)}: ${what} (#${entry.seq})${missed ? `, and ${missed} more in the last minute` : ""}` },
          { cwd: call.cwd ?? null, session: call.session_id ?? null },
        );
      } catch (e) {
        core.log(`saved search ${w.id}: ${(e as Error).message}`);
      }
    }
  };
  core.checkWatches = checkWatches;
}
