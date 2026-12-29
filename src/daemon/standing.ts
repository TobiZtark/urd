/** What is waiting for you, and every kind of standing yes: trust, Let it cook, saved commands, shadow mode. */
import crypto from "node:crypto";
import { agentLabel, projectOf, redactSecrets } from "../explain.js";
import { userHome } from "../paths.js";
import { summaryOf } from "../sessionRisk.js";
import type { ToolCall, Verdict } from "../types.js";
import { TRUST_MINUTES, type Trust } from "./approvals.js";
import { describeCall } from "./calls.js";
import type { Daemon } from "./context.js";
import { who } from "./rules.js";
import { HEARS } from "./later.js";
import { exactOf, scopeOf } from "./scope.js";
import { APPROVED_FOR_MS, type Skipped, type WorkPass, isProject, parseWork, within } from "./work.js";

export function standingYes(core: Daemon): void {
  /** Requests waiting on your phone right now, for the dashboard. */
  /** When a desktop notifier last asked for notices: tells urd doctor whether notifications can show. */
  core.lastNotifierPoll = null;
  const waitingNow = new Map<number, { seq: number; explain: string; agent: string; project: string; tier: string; expires: number; session?: string; cwd: string | null; cancel: AbortController; move: AbortController | null }>();
  core.waitingNow = waitingNow;
  /** You switched requests to your computer: what's waiting on the phone and can be asked on the computer moves there. */
  const moveWaitingHere = () => {
    for (const w of waitingNow.values()) w.move?.abort();
  };
  core.moveWaitingHere = moveWaitingHere;

  /** Recent decisions that needed a person, in plain words, for the phone's home screen. Memory only. */
  const decisions: Array<{ seq: number; at: number; explain: string; outcome: string; agent: string; project: string }> = [];
  const noteDecision = (d: (typeof decisions)[number]) => {
    decisions.unshift(d);
    decisions.length = Math.min(decisions.length, 15);
    glanceSoon();
  };
  core.noteDecision = noteDecision;
  /** What the phone shows at a glance: activity in the last hour, who's working, recent decisions. */
  const glance = () => {
    const hourAgo = Date.now() - 3_600_000;
    const recent = core.ledger.recent(1000).filter((e) => Date.parse(e.ts) > hourAgo && e.decision !== "ran" && e.decision !== "recorded");
    const active = new Map<string, { agent: string; project: string; last: number }>();
    for (const e of recent) {
      const t = Date.parse(e.ts);
      if (t < Date.now() - 15 * 60_000) continue;
      const key = `${e.agent} ${e.cwd ?? ""}`;
      const prev = active.get(key);
      if (!prev || prev.last < t) active.set(key, { agent: e.agent, project: projectOf(e.cwd), last: t });
    }
    // Counts come from the database, so a busy hour isn't undercounted.
    const hour = core.ledger.summary(new Date(hourAgo).toISOString());
    return {
      calls: hour.calls,
      asked: hour.asked,
      blocked: hour.blocked,
      working: [...active.values()].sort((a, b) => b.last - a.last).slice(0, 6),
      decisions: decisions.slice(0, 10),
    };
  };
  const statusExtra = () => ({
    unconnected: core.unconnectedNow,
    asRoot: core.asRootNow,
    lookout: core.lookout.status(),
    runs: [...core.runs.entries()].map(([pid, r]) => ({ pid, ...r })),
    by: core.state.frozenBy,
    since: core.state.frozenAt,
    grants: core.grantList(),
    trusts: core.approvals.trustList(),
    work: core.work.list(),
    skipped: core.work.waiting().slice(0, 15).map(skippedForPhone),
    workable: core.work.recent().filter((r) => isProject(r.cwd, userHome()) && core.link.canSign()).map((r) => ({ agent: r.agent, cwd: r.cwd, project: projectOf(r.cwd) })),
    shadow: core.shadow.active() ? { until: core.shadow.state()!.until, quiet: core.shadow.state()!.quietActions } : null,
    stops: core.state.stops,
    company: core.companyStatus?.() ?? null,
    allowances: core.approvals.allowanceList(),
    watches: core.watches.list().map((w) => ({ id: w.id, query: w.query, label: w.label })),
    mutedUntil: core.alertsMutedUntil > Date.now() ? core.alertsMutedUntil : null,
    mode: core.state.mode,
    away: isAway(),
    glance: glance(),
  });
  core.statusExtra = statusExtra;
  // Keep the phone's home screen current: soon after activity, at most every 30 seconds.
  let glanceTimer: NodeJS.Timeout | null = null;
  let lastGlance = 0;
  const glanceSoon = () => {
    if (glanceTimer || !core.link.paired()) return;
    const wait = Math.max(3000, 30_000 - (Date.now() - lastGlance));
    glanceTimer = setTimeout(() => {
      glanceTimer = null;
      if (core.closed) return;
      lastGlance = Date.now();
      core.link.notifyStatus(core.state.frozen, statusExtra());
    }, wait);
    glanceTimer.unref();
  };
  core.glanceSoon = glanceSoon;
  /** A trust ended: record it, and tell you what it approved while it was on. */
  const trustEnded = (t: Trust, why: string) => {
    const counts = new Map<string, number>();
    for (const u of t.used) counts.set(u.explain, (counts.get(u.explain) ?? 0) + 1);
    const list = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([x, n]) => (n > 1 ? `${x.replace(/\.$/, "")} (${n} times)` : x.replace(/\.$/, "")));
    const head = `Trust for ${agentLabel(t.agent)} in ${t.project} ended (${why}).`;
    const text = t.used.length
      ? `${head} It approved ${t.used.length} action${t.used.length === 1 ? "" : "s"} without asking: ${list.join("; ")}${counts.size > 5 ? "; and more" : ""}. They're in the record from #${t.used[0]!.seq}.`
      : `${head} Nothing needed it.`;
    const e = core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { trust: t.id, ended: why, approved: t.used.map((u) => u.seq) }, tier: "low", decision: "recorded", summary: text });
    core.log(`#${e.seq} ${text}`);
    core.notices.add({ kind: "alert", agent: t.agent, project: t.project, text });
    core.link.notify("alert", { kind: "trust", text, seq: e.seq, agent: t.agent, project: t.project, cwd: t.cwd, session: t.session });
    core.link.notifyStatus(core.state.frozen, statusExtra());
  };
  core.trustEnded = trustEnded;
  const endTrust = (id: string, by: string): number => {
    const ended = core.approvals.endTrusts(id);
    for (const t of ended) trustEnded(t, `ended by ${by}`);
    return ended.length;
  };
  core.endTrust = endTrust;
  /** Start trusting a session. Loosening, so only from your phone (with your fingerprint) or sudo. */
  const startTrust = (t: { agent: string; session: string; cwd: string | null; minutes: number; plan?: number }, by: string): Trust | null => {
    if (core.state.frozen || core.stopFor(t.agent, t.session, t.cwd) || !TRUST_MINUTES.includes(t.minutes)) return null;
    const trust = core.approvals.addTrust({ id: crypto.randomUUID().slice(0, 8), agent: t.agent, session: t.session, cwd: t.cwd, project: projectOf(t.cwd), until: Date.now() + t.minutes * 60_000, by, ...(t.plan ? { plan: t.plan } : {}) });
    const until = new Date(trust.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const e = core.ledger.appendEvent({
      agent: "user",
      tool: "Approval",
      input: { trust: trust.id, agent: t.agent, session: t.session, cwd: t.cwd, until: trust.until, limit: trust.limit, by, ...(t.plan ? { plan: t.plan } : {}) },
      tier: "medium",
      decision: "recorded",
      summary: t.plan
        ? `${by} approved the plan in #${t.plan} and let this ${agentLabel(t.agent)} session in ${trust.project} work on it until ${until} (up to ${trust.limit} actions). Secrets, sending data out, publishing, admin access and a new plan still ask.`
        : `${by} trusted this ${agentLabel(t.agent)} session in ${trust.project} until ${until} (up to ${trust.limit} actions). Secrets, sending data out, publishing and admin access still ask.`,
      session_id: t.session,
      cwd: t.cwd,
    });
    core.log(`#${e.seq} ${e.summary}`);
    core.link.notifyStatus(core.state.frozen, statusExtra());
    return trust;
  };
  core.startTrust = startTrust;
  const skippedForPhone = (s: Skipped) => ({ seq: s.seq, at: s.at, agent: s.agent, project: s.project, explain: s.explain, why: s.why.slice(0, 200), what: s.what.slice(0, 300), times: s.times, canApprove: s.canApprove, late: !!s.late, hears: HEARS.has(s.agent) && !!s.session });
  core.skippedForPhone = skippedForPhone;
  /** Work time ended: what went ahead, and what's waiting for you. */
  function workEnded(p: WorkPass, why: string): void {
    const top = Object.entries(p.did).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([x, n]) => x.replace(/\.$/, "") + (n > 1 ? ` (${n} times)` : ""));
    const left = core.work.waiting().filter((s) => s.agent === p.agent && within(s.cwd, p.cwd) && s.at >= p.started).length;
    const text =
      `Let it cook ended for ${agentLabel(p.agent)} in ${p.project} (${why}). ` +
      (p.approved ? `${p.approved} action${p.approved === 1 ? "" : "s"} went ahead without asking: ${top.join("; ")}${Object.keys(p.did).length > 4 ? "; and more" : ""}. They're in the record from #${p.firstSeq}. ` : "Nothing needed it. ") +
      (left ? `${left} thing${left === 1 ? " was" : "s were"} left for you to decide.` : "Nothing was left for you to decide.");
    const e = core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { work: p.id, ended: why, approved: p.approved, left }, tier: "low", decision: "recorded", summary: text, cwd: p.cwd });
    core.log(`#${e.seq} ${text}`);
    core.notices.add({ kind: "alert", agent: p.agent, project: p.project, text });
    core.link.notify("alert", { kind: "work", text, seq: e.seq, agent: p.agent, project: p.project, cwd: p.cwd });
    core.link.notifyStatus(core.state.frozen, statusExtra());
  }
  core.workEnded = workEnded;
  /** Deletes let through in work time, until their copy is made: it has to hold everything that goes. */
  const cooking = new Map<number, { pass: WorkPass; call: ToolCall; verdict: Verdict; explain: string; scope: ReturnType<typeof scopeOf> }>();
  core.cooking = cooking;
  const cookedBadly = (seq: number, why: string): void => {
    const c = cooking.get(seq);
    if (!c) return;
    cooking.delete(seq);
    core.work.undid(c.pass, c.explain);
    core.work.skip(c.call, c.verdict, { seq, agent: c.pass.agent, session: c.call.session_id ?? null, cwd: c.call.cwd ?? null, project: projectOf(c.call.cwd), explain: c.explain, why: `Urd couldn't make a copy that would undo it: ${why}`, what: redactSecrets(describeCall(c.call)).slice(0, 500), scope: c.scope, exact: exactOf(c.call) });
    const e = core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: seq, answer: "later", work: c.pass.id }, tier: "low", decision: "recorded", summary: `#${seq} not run: Urd couldn't make a copy that would undo it (${why}), so it's saved for you to decide`, session_id: c.call.session_id ?? null, cwd: c.call.cwd ?? null });
    core.log(`#${e.seq} ${e.summary}`);
  };
  core.cookedBadly = cookedBadly;
  const endWork = (id: string, by: string): number => {
    const ended = core.work.end((p) => id === "all" || p.id === id);
    for (const p of ended) workEnded(p, `ended by ${by}`);
    return ended.length;
  };
  core.endWork = endWork;
  /** Start work time. Loosening, so only from your phone (with your fingerprint) or sudo. */
  const startWork = (w: { agent: string; cwd: string; minutes: number; push: boolean }, by: string): WorkPass | null => {
    if (core.state.frozen || core.stopFor(w.agent, undefined, w.cwd) || !isProject(w.cwd, userHome()) || !parseWork(`work:${w.minutes}`)) return null;
    // The company's limit is the most it can last here.
    const cook = core.companyStatus()?.cook ?? true;
    if (cook === false) return null;
    if (typeof cook === "number") w = { ...w, minutes: Math.min(w.minutes, Math.floor(cook * 60)) };
    const { pass } = core.work.start({ id: crypto.randomUUID().slice(0, 8), agent: w.agent, cwd: w.cwd, project: projectOf(w.cwd), until: Date.now() + w.minutes * 60_000, by, push: w.push });
    const until = new Date(pass.until).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
    const e = core.ledger.appendEvent({
      agent: "user",
      tool: "Approval",
      input: { work: pass.id, agent: w.agent, cwd: w.cwd, until: pass.until, push: w.push, by },
      tier: "medium",
      decision: "recorded",
      summary: `${by} let ${agentLabel(w.agent)} work in ${w.cwd} until ${until} without asking${w.push ? ", and push to protected branches" : ""}. What can't be undone, secrets, sending data out, publishing and admin access are saved for later instead.`,
      cwd: w.cwd,
    });
    core.log(`#${e.seq} ${e.summary}`);
    // On this computer's own screen too: if it wasn't you, this is where you'd find out.
    core.notices.add({ kind: "alert", agent: w.agent, project: pass.project, text: `Let it cook is on for ${agentLabel(w.agent)} in ${w.cwd} until ${until}. If that wasn't you, run: urd cook --end` });
    core.link.notifyStatus(core.state.frozen, statusExtra());
    return pass;
  };
  core.startWork = startWork;
  /** You said yes to something saved while the agent worked. It can run once, if the agent tries it again. */
  const allowSkipped = (seq: number, by: string): Skipped | null => {
    if (core.state.frozen) return null;
    const s = core.work.approve(seq);
    if (!s) return null;
    if (s.tool) {
      core.known.allowed({ tool_input: {}, ...s.tool } as ToolCall);
    } else core.approvals.addGrant({ id: crypto.randomUUID().slice(0, 8), of: seq, rules: s.rules, agent: s.agent, cwd: s.cwd, until: Date.now() + APPROVED_FOR_MS, explain: s.explain, project: s.project, scope: s.scope, once: true, ...(s.exact ? { exact: s.exact } : {}) });
    const e = core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: seq, answer: "allow", later: true, by }, tier: "low", decision: "recorded", summary: `#${seq} approved afterwards by ${by}: ${s.tool ? "agents can use that tool now" : "it can run once if the agent tries it again in the next 2 hours"}`, session_id: s.session, cwd: s.cwd });
    core.log(`#${e.seq} ${e.summary}`);
    core.link.notifyStatus(core.state.frozen, statusExtra());
    core.lastAnswer = Date.now();
    core.somethingDecided();
    return s;
  };
  core.allowSkipped = allowSkipped;
  const dismissSkipped = (id: string): number => {
    const n = core.work.dismiss(id === "all" ? "all" : Number(id));
    if (n) core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { dismissed: id }, tier: "low", decision: "recorded", summary: id === "all" ? `Cleared the ${n} thing${n === 1 ? "" : "s"} saved for you, without approving them` : `#${id} taken off the list saved for you, without approving it` });
    if (n) {
      core.link.notifyStatus(core.state.frozen, statusExtra());
      core.somethingDecided();
    }
    return n;
  };
  core.dismissSkipped = dismissSkipped;
  setInterval(() => {
    if (core.closed) return;
    for (const p of core.work.end((x) => x.until <= Date.now())) workEnded(p, "time's up");
    for (const t of core.approvals.expiredTrusts()) trustEnded(t, t.used.length >= t.limit ? `it reached ${t.limit} actions` : "time's up");
    if (core.shadow.expired()) shadowEnded("time's up");
    for (const t of core.sessionTaint.finished()) {
      const text = summaryOf(t, `${agentLabel(t.agent)} in ${projectOf(t.cwd)}`);
      if (text) core.log(`#${core.ledger.appendEvent({ agent: "urd", tool: "Secrets", input: { of: t.seq, websites: [...t.sites.keys()].slice(0, 100), searches: t.searches, blocked: t.blocked }, tier: "low", decision: "recorded", summary: text, session_id: t.session, cwd: t.cwd }).seq} ${text}`);
    }
  }, 15_000).unref();

  /** Shadow mode ended: record it, and tell you what it found and what to change. */
  function shadowEnded(why: string): void {
    const r = core.shadow.report(core.policyNow().detectorTiers);
    const s = r.state!;
    const text =
      `Shadow mode ended (${why}). Of ${s.checked} actions checked, ${r.wouldHaveAsked} would have asked you and were let through and recorded` +
      (r.suggestions.length ? `. Urd suggests ${r.suggestions.length} policy change${r.suggestions.length === 1 ? "" : "s"} so everyday work stops asking: see urd shadow, and apply with sudo urd shadow apply.` : ". No policy changes needed.");
    const e = core.ledger.appendEvent({ agent: "user", tool: "Mode", input: { shadow: "off", why, checked: s.checked, wouldHaveAsked: r.wouldHaveAsked, suggestions: r.suggestions.map((x) => x.rule) }, tier: "low", decision: "recorded", summary: text });
    core.log(`#${e.seq} ${e.summary}`);
    core.link.notify("alert", { kind: "shadow", text, seq: e.seq });
    core.link.notifyStatus(core.state.frozen, statusExtra());
  }
  core.shadowEnded = shadowEnded;

  const revoke = (id: string | undefined, by: string) => {
    const ended = id === undefined ? [] : core.approvals.endGrants(id);
    if (!ended.length) return;
    for (const g of ended) {
      const e = core.ledger.appendEvent({ agent: who(by), tool: "Approval", input: { grant: g.id, ended: true }, tier: "low", decision: "recorded", summary: `Time-limited approval from #${g.of} ended early by ${by}` });
      core.log(`#${e.seq} ${e.summary}`);
    }
    core.link.notifyStatus(core.state.frozen, statusExtra());
  };
  core.revoke = revoke;

  const isAway = () => core.state.mode === "away" || (core.state.mode === "auto" && Date.now() - core.lastPresence > core.idleMs);
  core.isAway = isAway;
}
