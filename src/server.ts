import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Ledger, type LedgerEntry } from "./ledger.js";
import { CheckPool } from "./checkPool.js";
import { atLeast, builtInTiers, loadPolicy, notSecret, PolicyError, type Policy } from "./policy.js";
import { relayAppOf } from "./detectors.js";
import { matchesAny, policyPath, resolveFrom, urdHome, userHome } from "./paths.js";
import { collectSessionFacts, reviewSession, type SessionFacts } from "./session.js";
import { takeSnapshot, type SnapshotRecord, type SnapshotRequest } from "./snapshot.js";
import { PhoneLink, type PhoneAnswer, type PhoneCommand } from "./phoneLink.js";
import { projectFacts } from "./publishCheck.js";
import { agentLabel, explainCall, explainEntry, explainForPerson, projectOf, redactSecrets } from "./explain.js";
import { noteStart } from "./daemon/crashes.js";
import { Lineage, lineageKey, type LineageNode, type TreeNode } from "./daemon/lineage.js";
import { backupDue, backupRecord, listBackups, restoredMark, type RestoredNote } from "./daemon/backups.js";
import { AlertWatcher, digestDay, digestFacts, digestShort, readAdvisorConfig, baitIn, markersOf, packsBait, touchesBait, writeDigest, type Alert, type Bait } from "./advisor.js";
import { antigravityResponse, antigravityToCall, type AntigravityInput } from "./antigravity.js";
import { CURSOR_PERMISSION_EVENTS, cursorResponse, cursorToCall, type CursorInput } from "./cursor.js";
import { isMoreAgent, MORE_AGENTS } from "./moreAgents.js";
import { agentsAsRoot, findUnconnected, listProcessesAsync, processInfo, runHint, unconnectedText, type Proc, type Unconnected } from "./agents.js";
import { TIER_DECISION, tierRank, type ToolCall, type Verdict } from "./types.js";

import { claudeCodeResponse, DEFAULT_DEADLINE_MS, describeCall, FROZEN_REASON, isRecord, noCopyReason, snapshotNeeded, snapshotSummary } from "./daemon/calls.js";
import { deadlineOf, readBody, send } from "./daemon/http.js";
import { readJson, writeJsonAtomic } from "./daemon/jsonFile.js";
import { PolicyHolder, timeStats } from "./daemon/policyHolder.js";
import { UNATTENDED_MODES, who } from "./daemon/rules.js";
import { Notices } from "./daemon/notices.js";
import { parseQuery } from "./search.js";
import { Watches } from "./daemon/watches.js";
import { FleetLink, policyKeyFor, readFleet } from "./fleet.js";
import { diffForCall, diffSummary, type FileDiff } from "./diff.js";
import { CompanyPolicyStore, verifyApprovalAnswer } from "./companyPolicy.js";
import { LeftoverWatch } from "./daemon/leftovers.js";
import { canHide, hiddenAnswer } from "./hiddenValues.js";
import { onlyBrowses, readsSecret, sendsOut, siteOf, SessionTaint, summaryOf, type Taint } from "./sessionRisk.js";
import { peerOf, whoIsCalling, type Caller } from "./daemon/caller.js";
import { DecisionLog, type DecidedBy } from "./daemon/decisionLog.js";
import { Shadow, shadowCovers, SHADOW_MAX_HOURS } from "./shadow.js";
import { answersIn } from "./daemon/answers.js";
import { actionOf, Helpers, projectNames, projectRoots, rootFor, type Action } from "./daemon/view.js";
import { APPROVED_FOR_MS, isProject, onlyLeavesSandbox, onlyUnclear, parseWork, within, WorkTime, OFFER_AT, type Skipped, type WorkPass } from "./daemon/work.js";
import { InstructionsSeen } from "./daemon/instructionsSeen.js";
import { Notes, sharedFiles } from "./daemon/notes.js";
import { instructionFacts, instructionSign, startingInstructions, type InstructionFile } from "./instructions.js";
import { KnownTools } from "./daemon/knownTools.js";
import { scopeOf, scopeWords } from "./daemon/scope.js";
import { sandboxStatus } from "./claudeSandbox.js";
import { changedReason, changedSince } from "./publishCheck.js";
import { Approvals, noStanding, oneAtATime, type Allowance, TRUST_MINUTES, type Trust } from "./daemon/approvals.js";
import { controlTokenPath, ensureControlToken, MODES, readState, statePath, writeState, type DaemonState, type Mode, type Stop } from "./daemon/state.js";

export { claudeCodeResponse, describeCall, snapshotNeeded, snapshotSummary } from "./daemon/calls.js";
export { controlTokenPath, MODES, readState, statePath, type DaemonState, type Mode, type Stop } from "./daemon/state.js";

export const VERSION = "0.34.0";
const TOKEN_TTL_MS = 120_000;

export interface DaemonOptions {
  host: string;
  port: number;
  /** Listen on a Unix socket instead of a TCP port (production installs). */
  socket?: string;
  ledgerFile: string;
  policyFile?: string;
  /** Folder for the signing key. Defaults to Urd's home folder. */
  keyDir?: string;
  /**
   * Take snapshots in the daemon itself. Only possible when the daemon runs as
   * the user (development mode). In production `urd hook` takes them.
   */
  snapshotsInDaemon?: boolean;
  /** Folder for state, the control token and the phone link. Defaults to keyDir. */
  dataDir?: string;
  /** In "auto" mode, how long without a prompt before you count as away. */
  idleMs?: number;
  /** How long to wait for the phone to answer. */
  approvalTimeoutMs?: number;
  log?: (line: string) => void;
  /**
   * Look for agents Urd has no hook for, every `intervalMs` (default 20 s). `list` replaces the
   * process list in tests. false turns the scan off.
   */
  agentScan?: false | { intervalMs?: number; list?: () => Proc[] | Promise<Proc[]> };
  /** Worker threads for policy checks (default 2). */
  checkWorkers?: number;
  /** How long one check may take before Urd stops it and asks (default 2 s). */
  checkLimitMs?: number;
  /** Where to write one line per decision (default: decisions.jsonl in the data folder). */
  decisionLogFile?: string;
  /**
   * Accounts that may read the record, see status and control Urd over the socket. root and Urd's
   * own user always may. Any account's agents may still be checked. Unset: every local account.
   */
  allowUids?: number[];
  /** Who sent a hook call, in place of asking the operating system (tests). */
  callerOf?: (req: http.IncomingMessage) => Promise<Caller | null>;
}

export interface RunningDaemon {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

/** Hook input from Claude Code, plus facts `urd hook` adds for session checks. */
type HookInput = ToolCall & { tool_response?: unknown; urd_session?: SessionFacts; source?: string };

export function startDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  const log = opts.log ?? ((l: string) => process.stderr.write(`[urd] ${l}\n`));
  const policies = new PolicyHolder(opts.policyFile ?? policyPath(), log);
  // Checks run off this thread with a time limit, so one slow check can't hold up every agent.
  const checks = new CheckPool(opts.checkWorkers ?? 2, opts.checkLimitMs, log);
  const checkTimes: number[] = [];
  // Older entries (from before search, or a big record) are indexed for search a little at a time.
  let indexTimer: NodeJS.Timeout | null = setInterval(() => {
    try {
      if (ledger.indexSome(1000)) {
        clearInterval(indexTimer!);
        indexTimer = null;
      }
    } catch (e) {
      log(`search index: ${(e as Error).message}`);
      clearInterval(indexTimer!);
      indexTimer = null;
    }
  }, 250);
  indexTimer.unref();
  /**
   * Things you should hear about at your desk: an agent waiting for your approval, or an alert.
   * urd notify listens to these and shows them as desktop notifications. Memory only.
   */
  const notices = new Notices();

  const decisionLog = new DecisionLog(opts.decisionLogFile ?? path.join(opts.dataDir ?? opts.keyDir ?? urdHome(), "decisions.jsonl"));
  const ledger = new Ledger(opts.ledgerFile, { keyDir: opts.keyDir ?? urdHome() });
  const snapshotsInDaemon = opts.snapshotsInDaemon ?? !opts.socket;
  const dataDir = opts.dataDir ?? opts.keyDir ?? urdHome();
  // Joined to a company: its signed policy is added to yours as minimums.
  const fleetCfg = readFleet(dataDir);
  const company = fleetCfg ? new CompanyPolicyStore(dataDir, fleetCfg.org, () => policyKeyFor(dataDir, fleetCfg), log) : null;
  // The policy in force, with the Fly.io app running Urd's relay (changing it from an agent is
  // tampering). The same object comes back until something changes, so the check workers reuse it.
  let sandboxSeen = { at: 0, on: false };
  let derived: { base: Policy; app: string | null; sandboxOn: boolean; p: Policy } | null = null;
  const policyNow = (): Policy => {
    const base = company ? company.mergeInto(policies.get(), builtInTiers()) : policies.get();
    let app: string | null = null;
    try {
      app = relayAppOf(link.relayUrl());
    } catch {
      app = null; // not set up yet
    }
    if (Date.now() - sandboxSeen.at > 5000) {
      // Strict: Claude Code never leaves it, so there's nothing to ask.
      const s = sandboxStatus();
      sandboxSeen = { at: Date.now(), on: s.on && !s.strict };
    }
    const sandboxOn = sandboxSeen.on;
    if (!derived || derived.base !== base || derived.app !== app || derived.sandboxOn !== sandboxOn) derived = { base, app, sandboxOn, p: { ...base, urdRelayApp: app, sandboxOn } };
    return derived.p;
  };
  /** What a file change changes, for the phone and the dashboard. Secrets files are never shown. */
  const diffOf = (call: { tool_name: string; tool_input: Record<string, unknown>; cwd?: string | null; urd_before?: string | null }): (FileDiff & { summary: string }) | null => {
    const p = policyNow();
    const home = userHome();
    const cwd = call.cwd ?? process.cwd();
    const isSecret = (f: string) => {
      const abs = resolveFrom(f, cwd, home);
      return matchesAny(abs, p.secretPaths, home) && !notSecret(abs, p, home);
    };
    const before = typeof call.urd_before === "string" || call.urd_before === null ? call.urd_before : undefined;
    const d = diffForCall(call.tool_name, call.tool_input, before, isSecret);
    return d ? { ...d, summary: diffSummary(d) } : null;
  };
  const idleMs = opts.idleMs ?? Number(process.env.URD_IDLE_MINUTES ?? 10) * 60_000;
  let state = readState(dataDir);
  const controlToken = ensureControlToken(dataDir);
  const tokenOk = (t: unknown) => {
    const given = Buffer.from(String(t ?? ""));
    const want = Buffer.from(controlToken);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  };
  let lastPresence = 0;

  const anchorSoon = () =>
    link.anchorSoon(() => {
      const e = ledger.last();
      return e ? { seq: e.seq, hash: e.hash, sig: ledger.signatureOf(e.seq) } : null;
    });

  const setState = (next: Partial<DaemonState>) => {
    state = { ...state, ...next };
    writeState(dataDir, state);
  };

  /** Stop every agent. Returns false when they were already stopped. */
  const freeze = (by: string): boolean => {
    link.denyAllWaiting();
    if (state.frozen) {
      link.notifyStatus(true, { ...statusExtra(), already: true });
      return false;
    }
    setState({ frozen: true, frozenAt: new Date().toISOString(), frozenBy: by });
    approvals.endGrants("all"); // stopping agents also ends every time-limited approval
    for (const t of approvals.endTrusts("all")) trustEnded(t, "agents were stopped");
    for (const p of work.end(() => true)) workEnded(p, "agents were stopped");
    work.noLeaving(() => true);
    if (shadow.end("agents were stopped")) shadowEnded("agents were stopped");
    const e = ledger.appendEvent({ agent: who(by), tool: "Freeze", input: { by }, tier: "low", decision: "recorded", summary: `All agents stopped by ${by}` });
    log(`#${e.seq} ${e.summary}`);
    link.notifyStatus(true, statusExtra());
    anchorSoon();
    return true;
  };

  /** Let agents run again. Returns false when they weren't stopped. */
  const resume = (by: string): boolean => {
    if (!state.frozen) {
      link.notifyStatus(false, { ...statusExtra(), already: true });
      return false;
    }
    setState({ frozen: false, frozenAt: null, frozenBy: null });
    const e = ledger.appendEvent({ agent: "user", tool: "Resume", input: { by }, tier: "low", decision: "recorded", summary: `Agents allowed to run again by ${by}` });
    log(`#${e.seq} ${e.summary}`);
    link.notifyStatus(false, { ...statusExtra(), by });
    anchorSoon();
    return true;
  };

  const approvals = new Approvals(dataDir, (why) => log(why));
  /** When urd notify was last asked to compare Claude Code's session files with the record. First after 5 minutes. */
  let lastSessionCheck = Date.now() - 25 * 60_000;
  const work = new WorkTime(dataDir, (why) => log(why));
  const instructions = new InstructionsSeen(dataDir);
  const notes = new Notes();
  const known = new KnownTools(dataDir, () => ledger.mcpToolsUsed());
  const shadow = new Shadow(path.join(dataDir, "shadow.json"), (why) => log(why));
  const sessionTaint = new SessionTaint();
  // Which agent started which, from the process table (see daemon/lineage.ts).
  const lineage = new Lineage(path.join(dataDir, "lineage.json"));
  const FANOUT = { count: 5, windowMs: 10 * 60_000 };
  const fanoutTold = new Map<string, number>();
  const sessionName = (n: LineageNode) => `${agentLabel(n.agent)} in ${projectOf(n.cwd)}`;
  const noteLineage = (agent: string, call: HookInput, caller: Caller | null) => {
    if (caller?.check === "other") return; // only the process table counts, never a stranger's word
    const o = lineage.observe(agent, call.session_id, call.cwd, caller);
    if (o && agent === "claude-code") helpers.saw(o.node.key, call.agent_id, call.agent_type);
    if (!o?.newParent) return;
    const parent = o.newParent;
    const e = ledger.appendEvent({
      agent: "urd",
      tool: "Lineage",
      input: { agent: o.node.agent, session: o.node.session, cwd: o.node.cwd, parent: { agent: parent.agent, session: parent.session } },
      tier: "low",
      decision: "recorded",
      summary: `${sessionName(parent)} started ${agentLabel(o.node.agent)} (session ${o.node.session.slice(0, 8)})`,
    });
    log(`#${e.seq} ${e.summary}`);
    const kids = lineage.recentChildren(parent.key, FANOUT.windowMs);
    if (kids.length >= FANOUT.count && Date.now() - (fanoutTold.get(parent.key) ?? 0) > 3_600_000) {
      fanoutTold.set(parent.key, Date.now());
      raise(
        {
          kind: "swarm",
          agent: parent.agent,
          project: projectOf(parent.cwd),
          text: `${sessionName(parent)} has started ${kids.length} agents in the last 10 minutes. To stop it and every agent it started at once: Stop agents… on your phone, then "This session and every agent it started", or on your computer: urd stop --family --agent ${parent.agent} --session ${parent.session}`,
        },
        { cwd: parent.cwd, session: parent.session },
      );
    }
  };
  if (approvals.tooBroad.length) {
    const n = approvals.tooBroad.length;
    ledger.appendEvent({ agent: "urd", tool: "Approval", input: { dropped: approvals.tooBroad.map((a) => ({ id: a.id, rules: a.rules, agent: a.agent, cwd: a.cwd })) }, tier: "medium", decision: "recorded", summary: `${n} "always allow" approval${n === 1 ? "" : "s"} from an older Urd ended: ${n === 1 ? "it" : "they"} covered every action of a kind. Always now means one command, file, tool or website; approve it again when Urd asks` });
  }
  const watches = new Watches(dataDir, (why) => log(why));
  const grantList = () => approvals.grantList();
  // --- Advisor: alerts, decoys and the daily digest ---
  const watcher = new AlertWatcher(path.join(dataDir, "known-hosts.json"));
  const baitFile = path.join(dataDir, "baits.json");
  // Losing this file would quietly disarm the decoys, so a damaged one is reported.
  let baitsDamaged: string | null = null;
  /** Projects whose files couldn't be copied lately, and why: don't promise an undo there. */
  const noCopy = new Map<string, { at: number; why: string }>();
  const readBaits = (): Bait[] => {
    const b = readJson<unknown>(baitFile, [], (why) => {
      baitsDamaged = why;
      log(why);
    });
    return Array.isArray(b) ? (b as Bait[]) : [];
  };
  let baits = readBaits();
  const raise = (a: Alert, ctx: { cwd?: string | null; session?: string | null } = {}) => {
    const e = ledger.appendEvent({ agent: "urd", tool: "Alert", input: { kind: a.kind, agent: a.agent, project: a.project, host: a.host ?? null }, tier: "high", decision: "recorded", summary: a.text });
    log(`#${e.seq} ALERT ${a.text}`);
    notices.add({ kind: "alert", seq: e.seq, agent: a.agent, project: a.project, text: a.text });
    // Muting quiets the phone for ordinary alerts; a touched decoy always gets through.
    if (a.kind !== "bait" && a.kind !== "root-agent" && Date.now() < alertsMutedUntil) return;
    link.notify("alert", { kind: a.kind, text: a.text, seq: e.seq, agent: a.agent, project: a.project, host: a.host ?? null, cwd: ctx.cwd ?? null, session: ctx.session ?? null });
  };
  const digestNow = async () => {
    // Only the day's non-routine calls are read; the routine ones are counted in the database.
    const src = ledger.digestSource(new Date(Date.now() - 86_400_000).toISOString());
    const f = digestFacts(src.entries.map((e) => ({ ...e, explain: explainEntry(e) })));
    const by = new Map<string, { agent: string; project: string; calls: number }>();
    for (const c of src.counts) {
      const project = c.cwd ? path.basename(c.cwd) : "unknown folder";
      const k = `${c.agent} ${project}`;
      by.set(k, { agent: c.agent, project, calls: (by.get(k)?.calls ?? 0) + c.calls });
    }
    f.calls = src.counts.reduce((n, c) => n + c.calls, 0);
    f.agents = [...by.values()].sort((a, b) => b.calls - a.calls);
    return { facts: f, day: digestDay(f), ...(await writeDigest(f, readAdvisorConfig(dataDir))) };
  };
  const sendDigest = async () => {
    const d = await digestNow();
    const e = ledger.appendEvent({ agent: "urd", tool: "Digest", input: { by: d.by, calls: d.facts.calls }, tier: "low", decision: "recorded", summary: `Daily digest sent to your phone (${d.by === "claude" ? "written by Claude" : "written by Urd"})` });
    log(`#${e.seq} ${e.summary}`);
    // `text` is for a phone app from before 0.32.1; newer ones lay out `day`.
    link.notify("digest", { text: d.text, by: d.by, short: digestShort(d.facts), day: d.day, ...(d.say ? { say: d.say } : {}) });
    return d;
  };
  // A mark that Urd is running, refreshed every minute and removed on a clean stop. Finding it at
  // start-up means the last run ended without stopping cleanly: a crash, lost power, or a forced kill.
  const runningFile = path.join(dataDir, "running");
  // Alerts found while starting go out once the phone link exists.
  const startupAlerts: Alert[] = [];
  if (baitsDamaged) startupAlerts.push({ kind: "bait", text: `Urd's list of decoy credentials couldn't be read (${baitsDamaged}), so decoys aren't being watched. Plant them again with: urd bait add`, agent: "", project: "" });
  {
    let last: Date | null = null;
    try {
      last = fs.statSync(runningFile).mtime;
    } catch {
      // no mark: the last stop was clean, or this is the first start
    }
    const started = noteStart(dataDir, { unclean: last !== null, lastRunAt: last });
    if (started.unclean) log(`last run ended without a clean stop${started.reason ? ` (${started.reason})` : ""}; ${started.recentStarts} start(s) in 15 minutes`);
    if (started.text) startupAlerts.push({ kind: started.looping ? "crash-loop" : "unclean-stop", text: started.text, agent: "", project: "" });
  }
  // `sudo urd restore-record` brought back a copy of the record while Urd was stopped: say so in it.
  try {
    const note = JSON.parse(fs.readFileSync(restoredMark(dataDir), "utf8")) as RestoredNote;
    fs.rmSync(restoredMark(dataDir), { force: true });
    const aside = note.setAside ? ` The record as it was (${note.setAsideEntries ?? "an unknown number of"} entries) is set aside in ${note.setAside}.` : "";
    const text = `Urd's record was restored from its copy of ${new Date(note.from).toLocaleString()} (${note.entries} entries), at ${new Date(note.at).toLocaleString()}.${aside} urd verify will show the gap against the record's last fingerprint on your relay.`;
    ledger.appendEvent({ agent: "urd", tool: "Restore", input: { ...note }, tier: "high", decision: "recorded", summary: text });
    startupAlerts.push({ kind: "record-restored", text, agent: "", project: "" });
  } catch {
    // nothing restored
  }
  // A checked copy of the record once a day (kept 7 days), so a damaged record can be brought back.
  const recordKeyDir = opts.keyDir ?? urdHome();
  let lastBackupTry = 0;
  const maybeBackup = () => {
    if (Date.now() - lastBackupTry < 6 * 3_600_000 || !backupDue(dataDir)) return;
    lastBackupTry = Date.now();
    try {
      const b = backupRecord(ledger, dataDir, recordKeyDir);
      if (b.ok) log(`record copied to backups/${b.name} (${b.entries} entries, checked)`);
      else {
        const good = listBackups(dataDir).at(-1);
        const text = `Urd's daily check of its record found a problem: ${b.problem}. ${good ? `The last good copy is from ${new Date(good.at).toLocaleString()}.` : "There's no good copy yet."} On your computer, run urd verify${good ? "; sudo urd restore-record brings back the good copy" : ""}.`;
        log(text);
        raise({ kind: "record-problem", text, agent: "", project: "" });
      }
    } catch (e) {
      log(`record copy failed: ${(e as Error).message}`);
    }
  };
  const markRunning = () => {
    try {
      fs.writeFileSync(runningFile, String(process.pid), { mode: 0o600 });
    } catch {
      // not fatal
    }
  };
  markRunning();

  // Once a day at the chosen hour (default 8:00), if a phone is paired.
  let lastDigestDay = "";
  const digestTimer = setInterval(() => {
    markRunning();
    maybeBackup();
    const now = new Date();
    const hour = readAdvisorConfig(dataDir).hour ?? 8;
    const day = now.toDateString();
    if (now.getHours() === hour && lastDigestDay !== day && link.paired()) {
      lastDigestDay = day;
      void sendDigest().catch((err) => log(`digest failed: ${(err as Error).message}`));
    }
  }, 60_000);
  digestTimer.unref();

  // --- Agents Urd has no hook for -------------------------------------------------------
  // `urd run` registers the agent it starts; everything under it uses Urd's checked shell.
  const runs = new Map<number, { agent: string; session: string; cwd: string | null; started: string }>();
  let unconnectedNow: Array<Unconnected & { since: string; hint: string }> = [];
  let asRootNow: Unconnected[] = [];
  const warnedAt = new Map<string, number>(); // agent id → last phone alert
  // Agents connected through their own hooks (Antigravity): heard from in the last 6 hours.
  // Kept on disk, so a restart doesn't make a connected agent look unchecked.
  const hookSeenFile = path.join(dataDir, "hooks-seen.json");
  const hookSeen = new Map<string, number>(
    Object.entries(readJson<Record<string, unknown>>(hookSeenFile, {})).filter((e): e is [string, number] => typeof e[1] === "number"),
  );
  let hookSeenSaved = 0;
  const sawHook = (agent: string) => {
    hookSeen.set(agent, Date.now());
    if (Date.now() - hookSeenSaved < 60_000) return;
    hookSeenSaved = Date.now();
    try {
      writeJsonAtomic(hookSeenFile, Object.fromEntries(hookSeen));
    } catch {
      // not fatal: only the warning depends on it
    }
  };
  const viaHooks = (agent: string) => Date.now() - (hookSeen.get(agent) ?? 0) < 6 * 3_600_000;
  const scanOpts = opts.agentScan === false ? null : { intervalMs: opts.agentScan?.intervalMs ?? 20_000, list: opts.agentScan?.list ?? listProcessesAsync };
  let closed = false;
  let scanning = false;
  const leftovers = new LeftoverWatch();
  const scanAgents = async () => {
    if (!scanOpts || closed || scanning) return;
    scanning = true;
    try {
      // ps runs in the background: agents keep getting answers while it does.
      const procs = await scanOpts.list();
      if (!closed) scanAgentsNow(procs);
    } catch (e) {
      // A failed scan must never take the daemon down.
      log(`agent scan failed: ${(e as Error).message}`);
    } finally {
      scanning = false;
    }
  };
  const scanAgentsNow = (procs: Proc[]) => {
    if (!procs.length) return;
    const alive = new Set(procs.map((p) => p.pid));
    for (const pid of [...runs.keys()]) if (!alive.has(pid)) runs.delete(pid);
    const found = findUnconnected(procs, new Set(runs.keys())).filter((u) => !viaHooks(u.agent));
    const before = new Map(unconnectedNow.map((u) => [u.pid, u.since]));
    unconnectedNow = found.map((u) => ({ ...u, since: before.get(u.pid) ?? new Date().toISOString(), hint: runHint(u) }));
    // Keep the phone's list current when an agent appears or goes away.
    const changed = found.length !== before.size || found.some((u) => !before.has(u.pid));
    if (changed && link.paired()) link.notifyStatus(state.frozen, statusExtra());
    // Agents running as root: Urd can't hold them back, so say so.
    const rootNow = agentsAsRoot(procs);
    for (const r of rootNow) {
      if (asRootNow.some((x) => x.pid === r.pid)) continue;
      const key = `root:${r.agent}`;
      if (Date.now() - (warnedAt.get(key) ?? 0) < 6 * 3_600_000) continue;
      warnedAt.set(key, Date.now());
      raise({ kind: "root-agent", text: `${r.label} is running as root (administrator). With root, an agent can switch Urd off, change its rules and delete its record, so Urd can't protect you from it. Quit it and start it as yourself, without sudo.`, agent: r.agent, project: "" });
    }
    asRootNow = rootNow;
    // Programs an agent started that are still running after it closed: unchecked from here on.
    const left = leftovers.observe(procs);
    if (left.length) {
      const list = left.slice(0, 3).map((l) => `${l.args.slice(0, 80)} (pid ${l.pid})`).join("; ");
      const more = left.length > 3 ? `, and ${left.length - 3} more` : "";
      const a = left[0]!;
      raise({ kind: "leftover", agent: a.agent, project: "", text: `${agentLabel(a.agent)} has closed, but ${left.length === 1 ? "a program it started is" : `${left.length} programs it started are`} still running: ${list}${more}. Urd checked ${left.length === 1 ? "it" : "them"} when ${left.length === 1 ? "it" : "they"} started, not what ${left.length === 1 ? "it does" : "they do"} now. If you don't need ${left.length === 1 ? "it" : "them"}, stop ${left.length === 1 ? "it" : "them"} with: kill ${left.map((l) => l.pid).join(" ")}` });
    }
    for (const u of found) {
      if (before.has(u.pid)) continue;
      // One warning per agent every 6 hours, however often it's restarted.
      const last = warnedAt.get(u.agent) ?? 0;
      if (Date.now() - last < 6 * 3_600_000) continue;
      warnedAt.set(u.agent, Date.now());
      raise({ kind: "unconnected", text: unconnectedText(u), agent: u.agent, project: "" });
    }
  };
  const scanTimer = scanOpts ? setInterval(scanAgents, scanOpts.intervalMs) : null;
  scanTimer?.unref();
  const firstScan = setTimeout(scanAgents, 1000);
  firstScan.unref();

  // --- Joined to a company: check in with its control centre ---
  const fleet = fleetCfg ? new FleetLink(dataDir, fleetCfg, VERSION) : null;
  const checkIn = () => {
    if (!fleet || closed || fleet.state.revoked) return;
    void fleet.heartbeat({
      daemon: true,
      frozen: state.frozen,
      agents: [...hookSeen.values()].filter((t) => Date.now() - t < 6 * 3_600_000).length,
      unchecked: unconnectedNow.length,
      recordSeq: ledger.last()?.seq ?? 0,
      companyPolicy: company?.status(),
    }, ledger.publicKeyPem(), ledger.keyEndorsement()).then(async () => {
      if (fleet.state.revoked) return log("this machine was removed from the company's control centre; check-ins stopped");
      // A newer company policy: fetch it, check the company signed it, apply it. Told at the next check-in.
      if (company && fleet.policyVersion && fleet.policyVersion !== company.current?.version) {
        company.latest = fleet.policyVersion;
        try {
          const got = await fleet.fetchPolicy();
          if (got) company.apply(got.doc, got.sig);
        } catch (e) {
          company.error = `couldn't fetch version ${fleet.policyVersion}: ${(e as Error).message}`;
        }
      }
    });
  };
  const fleetTimer = fleet ? setInterval(checkIn, Math.max(15, fleet.cfg.heartbeatSeconds) * 1000) : null;
  fleetTimer?.unref();
  // Forward the record every 15 seconds: new entries reach the company within a minute.
  const recordTimer = fleet
    ? setInterval(() => {
        if (closed) return;
        void fleet.syncRecord((after, limit) => ledger.exportFrom(after, limit) as unknown as Array<Record<string, unknown>>).then(() => {
          if (fleet.recordError) log(`sending the record to the control centre: ${fleet.recordError}`);
        });
      }, 15_000)
    : null;
  recordTimer?.unref();
  const firstCheckIn = fleet ? setTimeout(checkIn, 2000) : null;
  firstCheckIn?.unref();

  /** Requests waiting on your phone right now, for the dashboard. */
  /** When a desktop notifier last asked for notices: tells urd doctor whether notifications can show. */
  let lastNotifierPoll: number | null = null;
  const waitingNow = new Map<number, { seq: number; explain: string; agent: string; project: string; tier: string; expires: number; session?: string; cwd: string | null; cancel: AbortController; move: AbortController | null }>();
  /** You switched requests to your computer: what's waiting on the phone and can be asked on the computer moves there. */
  const moveWaitingHere = () => {
    for (const w of waitingNow.values()) w.move?.abort();
  };

  /** Recent decisions that needed a person, in plain words, for the phone's home screen. Memory only. */
  const decisions: Array<{ seq: number; at: number; explain: string; outcome: string; agent: string; project: string }> = [];
  const noteDecision = (d: (typeof decisions)[number]) => {
    decisions.unshift(d);
    decisions.length = Math.min(decisions.length, 15);
    glanceSoon();
  };
  /** What the phone shows at a glance: activity in the last hour, who's working, recent decisions. */
  const glance = () => {
    const hourAgo = Date.now() - 3_600_000;
    const recent = ledger.recent(1000).filter((e) => Date.parse(e.ts) > hourAgo && e.decision !== "ran" && e.decision !== "recorded");
    const active = new Map<string, { agent: string; project: string; last: number }>();
    for (const e of recent) {
      const t = Date.parse(e.ts);
      if (t < Date.now() - 15 * 60_000) continue;
      const key = `${e.agent} ${e.cwd ?? ""}`;
      const prev = active.get(key);
      if (!prev || prev.last < t) active.set(key, { agent: e.agent, project: projectOf(e.cwd), last: t });
    }
    // Counts come from the database, so a busy hour isn't undercounted.
    const hour = ledger.summary(new Date(hourAgo).toISOString());
    return {
      calls: hour.calls,
      asked: hour.asked,
      blocked: hour.blocked,
      working: [...active.values()].sort((a, b) => b.last - a.last).slice(0, 6),
      decisions: decisions.slice(0, 10),
    };
  };
  const statusExtra = () => ({
    unconnected: unconnectedNow,
    asRoot: asRootNow,
    runs: [...runs.entries()].map(([pid, r]) => ({ pid, ...r })),
    by: state.frozenBy,
    since: state.frozenAt,
    grants: grantList(),
    trusts: approvals.trustList(),
    work: work.list(),
    skipped: work.waiting().slice(0, 15).map(skippedForPhone),
    workable: work.recent().filter((r) => isProject(r.cwd, userHome()) && link.canSign()).map((r) => ({ agent: r.agent, cwd: r.cwd, project: projectOf(r.cwd) })),
    shadow: shadow.active() ? { until: shadow.state()!.until, quiet: shadow.state()!.quietActions } : null,
    stops: state.stops,
    allowances: approvals.allowanceList(),
    watches: watches.list().map((w) => ({ id: w.id, query: w.query, label: w.label })),
    mutedUntil: alertsMutedUntil > Date.now() ? alertsMutedUntil : null,
    mode: state.mode,
    away: isAway(),
    glance: glance(),
  });
  // Keep the phone's home screen current: soon after activity, at most every 30 seconds.
  let glanceTimer: NodeJS.Timeout | null = null;
  let lastGlance = 0;
  const glanceSoon = () => {
    if (glanceTimer || !link.paired()) return;
    const wait = Math.max(3000, 30_000 - (Date.now() - lastGlance));
    glanceTimer = setTimeout(() => {
      glanceTimer = null;
      lastGlance = Date.now();
      link.notifyStatus(state.frozen, statusExtra());
    }, wait);
    glanceTimer.unref();
  };
  /** A trust ended: record it, and tell you what it approved while it was on. */
  const trustEnded = (t: Trust, why: string) => {
    const counts = new Map<string, number>();
    for (const u of t.used) counts.set(u.explain, (counts.get(u.explain) ?? 0) + 1);
    const list = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([x, n]) => (n > 1 ? `${x.replace(/\.$/, "")} (${n} times)` : x.replace(/\.$/, "")));
    const head = `Trust for ${agentLabel(t.agent)} in ${t.project} ended (${why}).`;
    const text = t.used.length
      ? `${head} It approved ${t.used.length} action${t.used.length === 1 ? "" : "s"} without asking: ${list.join("; ")}${counts.size > 5 ? "; and more" : ""}. They're in the record from #${t.used[0]!.seq}.`
      : `${head} Nothing needed it.`;
    const e = ledger.appendEvent({ agent: "user", tool: "Approval", input: { trust: t.id, ended: why, approved: t.used.map((u) => u.seq) }, tier: "low", decision: "recorded", summary: text });
    log(`#${e.seq} ${text}`);
    notices.add({ kind: "alert", agent: t.agent, project: t.project, text });
    link.notify("alert", { kind: "trust", text, seq: e.seq, agent: t.agent, project: t.project, cwd: t.cwd, session: t.session });
    link.notifyStatus(state.frozen, statusExtra());
  };
  const endTrust = (id: string, by: string): number => {
    const ended = approvals.endTrusts(id);
    for (const t of ended) trustEnded(t, `ended by ${by}`);
    return ended.length;
  };
  /** Start trusting a session. Loosening, so only from your phone (with your fingerprint) or sudo. */
  const startTrust = (t: { agent: string; session: string; cwd: string | null; minutes: number; plan?: number }, by: string): Trust | null => {
    if (state.frozen || !TRUST_MINUTES.includes(t.minutes)) return null;
    const trust = approvals.addTrust({ id: crypto.randomUUID().slice(0, 8), agent: t.agent, session: t.session, cwd: t.cwd, project: projectOf(t.cwd), until: Date.now() + t.minutes * 60_000, by, ...(t.plan ? { plan: t.plan } : {}) });
    const until = new Date(trust.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const e = ledger.appendEvent({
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
    log(`#${e.seq} ${e.summary}`);
    link.notifyStatus(state.frozen, statusExtra());
    return trust;
  };
  const skippedForPhone = (s: Skipped) => ({ seq: s.seq, at: s.at, agent: s.agent, project: s.project, explain: s.explain, why: s.why.slice(0, 200), what: s.what.slice(0, 300), times: s.times, canApprove: s.canApprove });
  /** Work time ended: what went ahead, and what's waiting for you. */
  function workEnded(p: WorkPass, why: string): void {
    const top = Object.entries(p.did).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([x, n]) => x.replace(/\.$/, "") + (n > 1 ? ` (${n} times)` : ""));
    const left = work.waiting().filter((s) => s.agent === p.agent && within(s.cwd, p.cwd) && s.at >= p.started).length;
    const text =
      `Let it cook ended for ${agentLabel(p.agent)} in ${p.project} (${why}). ` +
      (p.approved ? `${p.approved} action${p.approved === 1 ? "" : "s"} went ahead without asking: ${top.join("; ")}${Object.keys(p.did).length > 4 ? "; and more" : ""}. They're in the record from #${p.firstSeq}. ` : "Nothing needed it. ") +
      (left ? `${left} thing${left === 1 ? " was" : "s were"} left for you to decide.` : "Nothing was left for you to decide.");
    const e = ledger.appendEvent({ agent: "user", tool: "Approval", input: { work: p.id, ended: why, approved: p.approved, left }, tier: "low", decision: "recorded", summary: text, cwd: p.cwd });
    log(`#${e.seq} ${text}`);
    notices.add({ kind: "alert", agent: p.agent, project: p.project, text });
    link.notify("alert", { kind: "work", text, seq: e.seq, agent: p.agent, project: p.project, cwd: p.cwd });
    link.notifyStatus(state.frozen, statusExtra());
  }
  /** Deletes let through in work time, until their copy is made: it has to hold everything that goes. */
  const cooking = new Map<number, { pass: WorkPass; call: ToolCall; verdict: Verdict; explain: string; scope: ReturnType<typeof scopeOf> }>();
  const cookedBadly = (seq: number, why: string): void => {
    const c = cooking.get(seq);
    if (!c) return;
    cooking.delete(seq);
    work.undid(c.pass, c.explain);
    work.skip(c.call, c.verdict, { seq, agent: c.pass.agent, session: c.call.session_id ?? null, cwd: c.call.cwd ?? null, project: projectOf(c.call.cwd), explain: c.explain, why: `Urd couldn't make a copy that would undo it: ${why}`, what: redactSecrets(describeCall(c.call)).slice(0, 500), scope: c.scope });
    const e = ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: seq, answer: "later", work: c.pass.id }, tier: "low", decision: "recorded", summary: `#${seq} not run: Urd couldn't make a copy that would undo it (${why}), so it's saved for you to decide`, session_id: c.call.session_id ?? null, cwd: c.call.cwd ?? null });
    log(`#${e.seq} ${e.summary}`);
  };
  const endWork = (id: string, by: string): number => {
    const ended = work.end((p) => id === "all" || p.id === id);
    for (const p of ended) workEnded(p, `ended by ${by}`);
    return ended.length;
  };
  /** Start work time. Loosening, so only from your phone (with your fingerprint) or sudo. */
  const startWork = (w: { agent: string; cwd: string; minutes: number; push: boolean }, by: string): WorkPass | null => {
    if (state.frozen || !isProject(w.cwd, userHome()) || !parseWork(`work:${w.minutes}`)) return null;
    const { pass } = work.start({ id: crypto.randomUUID().slice(0, 8), agent: w.agent, cwd: w.cwd, project: projectOf(w.cwd), until: Date.now() + w.minutes * 60_000, by, push: w.push });
    const until = new Date(pass.until).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
    const e = ledger.appendEvent({
      agent: "user",
      tool: "Approval",
      input: { work: pass.id, agent: w.agent, cwd: w.cwd, until: pass.until, push: w.push, by },
      tier: "medium",
      decision: "recorded",
      summary: `${by} let ${agentLabel(w.agent)} work in ${w.cwd} until ${until} without asking${w.push ? ", and push to protected branches" : ""}. What can't be undone, secrets, sending data out, publishing and admin access are saved for later instead.`,
      cwd: w.cwd,
    });
    log(`#${e.seq} ${e.summary}`);
    // On this computer's own screen too: if it wasn't you, this is where you'd find out.
    notices.add({ kind: "alert", agent: w.agent, project: pass.project, text: `Let it cook is on for ${agentLabel(w.agent)} in ${w.cwd} until ${until}. If that wasn't you, run: urd cook --end` });
    link.notifyStatus(state.frozen, statusExtra());
    return pass;
  };
  /** You said yes to something saved while the agent worked. It can run once, if the agent tries it again. */
  const allowSkipped = (seq: number, by: string): Skipped | null => {
    if (state.frozen) return null;
    const s = work.approve(seq);
    if (!s) return null;
    if (s.tool) {
      known.allowed({ tool_input: {}, ...s.tool } as ToolCall);
      work.dismiss(seq);
    } else approvals.addGrant({ id: crypto.randomUUID().slice(0, 8), of: seq, rules: s.rules, agent: s.agent, cwd: s.cwd, until: Date.now() + APPROVED_FOR_MS, explain: s.explain, project: s.project, scope: s.scope, once: true });
    const e = ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: seq, answer: "allow", later: true, by }, tier: "low", decision: "recorded", summary: `#${seq} approved afterwards by ${by}: ${s.tool ? "agents can use that tool now" : "it can run once if the agent tries it again in the next 2 hours"}`, session_id: s.session, cwd: s.cwd });
    log(`#${e.seq} ${e.summary}`);
    link.notifyStatus(state.frozen, statusExtra());
    return s;
  };
  const dismissSkipped = (id: string): number => {
    const n = work.dismiss(id === "all" ? "all" : Number(id));
    if (n) ledger.appendEvent({ agent: "user", tool: "Approval", input: { dismissed: id }, tier: "low", decision: "recorded", summary: id === "all" ? `Cleared the ${n} thing${n === 1 ? "" : "s"} saved for you, without approving them` : `#${id} taken off the list saved for you, without approving it` });
    if (n) link.notifyStatus(state.frozen, statusExtra());
    return n;
  };
  setInterval(() => {
    for (const p of work.end((x) => x.until <= Date.now())) workEnded(p, "time's up");
    for (const t of approvals.expiredTrusts()) trustEnded(t, t.used.length >= t.limit ? `it reached ${t.limit} actions` : "time's up");
    if (shadow.expired()) shadowEnded("time's up");
    for (const t of sessionTaint.finished()) {
      const text = summaryOf(t, `${agentLabel(t.agent)} in ${projectOf(t.cwd)}`);
      if (text) log(`#${ledger.appendEvent({ agent: "urd", tool: "Secrets", input: { of: t.seq, websites: [...t.sites.keys()].slice(0, 100), searches: t.searches, blocked: t.blocked }, tier: "low", decision: "recorded", summary: text, session_id: t.session, cwd: t.cwd }).seq} ${text}`);
    }
  }, 15_000).unref();

  /** Shadow mode ended: record it, and tell you what it found and what to change. */
  function shadowEnded(why: string): void {
    const r = shadow.report(policyNow().detectorTiers);
    const s = r.state!;
    const text =
      `Shadow mode ended (${why}). Of ${s.checked} actions checked, ${r.wouldHaveAsked} would have asked you and were let through and recorded` +
      (r.suggestions.length ? `. Urd suggests ${r.suggestions.length} policy change${r.suggestions.length === 1 ? "" : "s"} so everyday work stops asking: see urd shadow, and apply with sudo urd shadow apply.` : ". No policy changes needed.");
    const e = ledger.appendEvent({ agent: "user", tool: "Mode", input: { shadow: "off", why, checked: s.checked, wouldHaveAsked: r.wouldHaveAsked, suggestions: r.suggestions.map((x) => x.rule) }, tier: "low", decision: "recorded", summary: text });
    log(`#${e.seq} ${e.summary}`);
    link.notify("alert", { kind: "shadow", text, seq: e.seq });
    link.notifyStatus(state.frozen, statusExtra());
  }

  const revoke = (id: string | undefined, by: string) => {
    const ended = id === undefined ? [] : approvals.endGrants(id);
    if (!ended.length) return;
    for (const g of ended) {
      const e = ledger.appendEvent({ agent: who(by), tool: "Approval", input: { grant: g.id, ended: true }, tier: "low", decision: "recorded", summary: `Time-limited approval from #${g.of} ended early by ${by}` });
      log(`#${e.seq} ${e.summary}`);
    }
    link.notifyStatus(state.frozen, statusExtra());
  };

  const isAway = () => state.mode === "away" || (state.mode === "auto" && Date.now() - lastPresence > idleMs);

  const link = new PhoneLink({
    dir: dataDir,
    log,
    approvalTimeoutMs: opts.approvalTimeoutMs,
    onCommand: (c: PhoneCommand) => {
      if (c.type === "freeze") freeze(`phone "${c.phoneName}"`);
      else if (c.type === "resume") resume(`phone "${c.phoneName}"`);
      else if (c.type === "revoke") revoke(c.grantId, `phone "${c.phoneName}"`);
      else if (c.type === "stop") addStop(c.scope as Stop["scope"], { agent: c.agent, session: c.session, cwd: c.cwd }, `phone "${c.phoneName}"`);
      else if (c.type === "unstop") removeStops(c.id ?? "", `phone "${c.phoneName}"`);
      else if (c.type === "deny-all") {
        for (const w of waitingNow.values()) w.cancel.abort();
        ledger.appendEvent({ agent: "user", tool: "Approval", input: { denyAll: true }, tier: "low", decision: "recorded", summary: `Everything waiting was denied from phone "${c.phoneName}"` });
      } else if (c.type === "remove-allowance") removeAllowance(c.id ?? "", `phone "${c.phoneName}"`);
      else if (c.type === "trust-site" && c.host) {
        watcher.trust(c.host);
        ledger.appendEvent({ agent: "user", tool: "Mode", input: { trust: c.host }, tier: "low", decision: "recorded", summary: `${c.host} marked as a known site from phone "${c.phoneName}"` });
      } else if (c.type === "mute") {
        alertsMutedUntil = Date.now() + Math.min(Math.max(Number(c.minutes) || 60, 1), 24 * 60) * 60_000;
        ledger.appendEvent({ agent: "user", tool: "Mode", input: { muteUntil: alertsMutedUntil }, tier: "low", decision: "recorded", summary: `Alerts muted until ${new Date(alertsMutedUntil).toLocaleTimeString()} from phone "${c.phoneName}" (decoy alerts still come through)` });
        link.notifyStatus(state.frozen, statusExtra());
      }
      else if (c.type === "watch-add" && c.query) addWatch(c.query, `phone "${c.phoneName}"`);
      else if (c.type === "watch-remove" && c.id) removeWatch(c.id, `phone "${c.phoneName}"`);
      else if (c.type === "end-trust") endTrust(c.id ?? "all", `phone "${c.phoneName}"`);
      else if (c.type === "work" && c.work && c.agent && c.cwd && c.id === `${c.agent}|${c.cwd}`) startWork({ agent: c.agent, cwd: c.cwd, ...c.work }, `Phone "${c.phoneName}"`);
      else if (c.type === "work-end") endWork(c.id ?? "all", `phone "${c.phoneName}"`);
      else if (c.type === "work-allow") allowSkipped(Number(c.id), `phone "${c.phoneName}"`);
      else if (c.type === "work-dismiss") dismissSkipped(c.id ?? "");
      else if (c.type === "end-shadow") {
        if (shadow.end(`ended from phone "${c.phoneName}"`)) shadowEnded(`ended from phone "${c.phoneName}"`);
      }
      else if (c.type === "mode" && MODES.includes(c.mode as Mode)) {
        setState({ mode: c.mode as Mode });
        if (!isAway()) moveWaitingHere();
        const e = ledger.appendEvent({ agent: "user", tool: "Mode", input: { mode: c.mode, by: c.phoneName }, tier: "low", decision: "recorded", summary: `Mode set to ${c.mode} from phone "${c.phoneName}"` });
        log(`#${e.seq} ${e.summary}`);
        link.notifyStatus(state.frozen, statusExtra());
      }
      // The phone app opened: tell it the real state.
      else link.notifyStatus(state.frozen, statusExtra());
    },
    // A search from your phone: the same search as the dashboard's, trimmed to fit one relay message.
    onQuery: (q) => {
      if (q.type === "live") {
        const v = liveView(q.after ?? 0) as { actions: Action[]; agents: unknown[]; held: Array<Action & { held: string }> };
        // One relay message holds about 32 KB: keep well under it.
const size = () => Buffer.byteLength(JSON.stringify(v));
        while (size() > 20_000 && (v.actions.length || v.agents.length > 10 || v.held.length > 5)) {
          if (v.actions.length) v.actions.shift();
          else if (v.held.some((h) => h.held === "blocked") && v.held.length > 5) v.held.splice(v.held.findIndex((h) => h.held === "blocked"), 1);
          else if (v.agents.length > 10) v.agents.pop();
          else v.held.pop();
        }
        return v;
      }
      if (q.type === "activity") {
        for (const n of [60, 30, 10, 0]) {
          const v = activityView(q.edges ?? [], n);
          if (Buffer.byteLength(JSON.stringify(v)) < 20_000 || v.error) return v;
          // Too many agents and projects to list each one: send the totals.
          if (!n) return { ...v, who: [{ agent: "", project: "all projects" }], slots: (v.slots as number[][]).map((x) => (x.length ? [0, x.reduce((t, y, i) => t + (i % 2 ? y : 0), 0)] : [])) };
        }
      }
      if (q.type === "sessions") return sessionsForPhone(q.since ?? "1970-01-01T00:00:00Z", q.until, q.offset ?? 0);
      if (q.type === "action") return actionForPhone(q.seq ?? 0);
      return searchForPhone(q.q ?? "", q.before, { since: q.since, until: q.until }, q.view);
    },
    onPhonesChanged: (added, removed) => {
      for (const p of added) {
        const e = ledger.appendEvent({ agent: "user", tool: "Pairing", input: { phone: p.id, name: p.name, pubkey: p.pubkey }, tier: "medium", decision: "recorded", summary: `Phone "${p.name}" paired; it can now approve and stop agents` });
        log(`#${e.seq} ${e.summary}`);
      }
      for (const p of removed) {
        const e = ledger.appendEvent({ agent: "user", tool: "Pairing", input: { phone: p.id, removed: true }, tier: "low", decision: "recorded", summary: `Phone "${p.name}" unpaired` });
        log(`#${e.seq} ${e.summary}`);
      }
      anchorSoon();
    },
  });
  /** One-time tokens for snapshot records we asked for: token -> record entry number. */
  const pending = new Map<string, { seq: number; expires: number }>();

  const issueToken = (seq: number): string => {
    const now = Date.now();
    for (const [t, p] of pending) if (p.expires < now) pending.delete(t);
    const token = crypto.randomBytes(24).toString("hex");
    pending.set(token, { seq, expires: now + TOKEN_TTL_MS });
    return token;
  };

  const recordSnapshot = (r: SnapshotRecord): LedgerEntry => {
    const entry = ledger.appendEvent({
      agent: "urd",
      tool: "Snapshot",
      input: { ...r },
      tier: "low",
      decision: "recorded",
      summary: snapshotSummary(r),
    });
    log(`#${entry.seq} snapshot for #${r.for}: ${entry.summary}`);
    return entry;
  };

  /** The copy that was promised couldn't be made: don't run something you were told you could undo. */
  const noCopyAnswer = (r: Record<string, unknown>, why: string): Record<string, unknown> => {
    const out = r.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
    if (out?.permissionDecision === "ask") return { ...r, hookSpecificOutput: { ...out, permissionDecisionReason: `${out.permissionDecisionReason} But Urd couldn't save the copy (${why}), so it can't be undone.` } };
    if (out?.permissionDecision !== "allow") return r;
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: noCopyReason(why) } };
  };
  /** Reported by the hook too, which reads the scripts as you. */
  const scriptChanged = (of: number, files: string[], session: string | null, cwd: string | null) => {
    const e = ledger.appendEvent({ agent: "urd", tool: "Approval", input: { of, answer: "deny", changed: files }, tier: "high", decision: "recorded", summary: `#${of} was approved but not run: ${files.join(", ")} changed while it waited for the answer`, session_id: session, cwd });
    log(`#${e.seq} ${e.summary}`);
    raise({ kind: "script-changed", agent: ledger.get(of)?.agent ?? "", project: projectOf(cwd), text: `${files.join(", ")} changed while you were deciding on #${of}, so Urd didn't run it. If you didn't change it, an agent may have tried to swap what you approved.` }, { cwd, session });
  };

  // --- Partial stops: one session, one agent, or one project ---
  const inside = (cwd: string | null | undefined, root: string) => !!cwd && (cwd === root || cwd.startsWith(root.endsWith("/") ? root : root + "/"));
  /** Does this stop cover a call from this agent, session and folder? */
  const covers = (x: Stop, agent: string, session: string | null | undefined, cwd: string | null | undefined): boolean =>
    (x.scope === "agent" && x.agent === agent) ||
    (x.scope === "session" && x.agent === agent && !!session && x.session === session) ||
    (x.scope === "project" && !!x.cwd && inside(cwd, x.cwd)) ||
    // A session and every agent it started, including ones it starts after the stop.
    (x.scope === "family" && !!x.agent && !!x.session && !!session && lineage.inFamily(lineageKey(x.agent, x.session), lineageKey(agent, session)));
  const stopFor = (agent: string, session: string | null | undefined, cwd: string | null | undefined): Stop | undefined =>
    state.stops.find((x) => covers(x, agent, session, cwd));
  const stoppedReason = (x: Stop) =>
    `Urd has stopped ${x.label}, so this was not run. Don't try another way. Tell the user; they can let it run again from their phone or with: sudo urd resume`;
  const addStop = (scope: Stop["scope"], t: { agent?: string; session?: string; cwd?: string }, by: string): Stop | { error: string } => {
    if (scope === "agent" && !t.agent) return { error: "which agent?" };
    if ((scope === "session" || scope === "family") && (!t.agent || !t.session)) return { error: "which session?" };
    if (scope === "project" && (!t.cwd || !path.isAbsolute(t.cwd))) return { error: "which project folder?" };
    const project = projectOf(t.cwd);
    const name = t.agent ? agentLabel(t.agent) : "";
    const familyProject = scope === "family" ? projectOf(lineage.get(t.agent!, t.session)?.cwd ?? t.cwd) : project;
    const label =
      scope === "agent" ? `${name}, everywhere`
      : scope === "session" ? `${name} in ${project}, this session only`
      : scope === "family" ? `${name} in ${familyProject} and every agent it started`
      : `every agent in ${project}`;
    const existing = state.stops.find((x) => x.scope === scope && x.agent === t.agent && x.session === t.session && x.cwd === t.cwd);
    if (existing) return existing;
    const stop: Stop = { id: crypto.randomUUID().slice(0, 8), scope, agent: scope === "project" ? undefined : t.agent, session: scope === "session" || scope === "family" ? t.session : undefined, cwd: scope === "agent" ? undefined : t.cwd, label, at: new Date().toISOString(), by };
    setState({ stops: [...state.stops, stop] });
    // Requests from it that are still waiting on the phone: no.
    for (const w of waitingNow.values()) {
      if (covers(stop, w.agent, w.session, w.cwd)) w.cancel.abort();
    }
    approvals.endGrants((g) => (scope === "agent" && g.agent === stop.agent) || (scope === "project" && inside(g.cwd, stop.cwd!)));
    for (const tr of approvals.endTrusts((x) => covers(stop, x.agent, x.session, x.cwd))) trustEnded(tr, `${label} was stopped`);
    for (const p of work.end((x) => covers(stop, x.agent, undefined, x.cwd))) workEnded(p, `${label} was stopped`);
    work.noLeaving((s) => covers(stop, s.agent, undefined, s.cwd));
    const e = ledger.appendEvent({ agent: who(by), tool: "Freeze", input: { stop }, tier: "low", decision: "recorded", summary: `Stopped ${label}, by ${by}` });
    log(`#${e.seq} ${e.summary}`);
    link.notifyStatus(state.frozen, statusExtra());
    anchorSoon();
    return stop;
  };
  const removeStops = (id: string, by: string): number => {
    const gone = state.stops.filter((x) => id === "all" || x.id === id);
    if (!gone.length) return 0;
    setState({ stops: state.stops.filter((x) => !gone.includes(x)) });
    for (const x of gone) {
      const e = ledger.appendEvent({ agent: "user", tool: "Resume", input: { stop: x.id }, tier: "low", decision: "recorded", summary: `${x.label} allowed to run again by ${by}` });
      log(`#${e.seq} ${e.summary}`);
    }
    link.notifyStatus(state.frozen, statusExtra());
    anchorSoon();
    return gone.length;
  };

  const removeAllowance = (id: string, by: string) => {
    const gone = approvals.removeAllowances(id);
    if (!gone.length) return;
    for (const a of gone) ledger.appendEvent({ agent: who(by), tool: "Approval", input: { allowance: a.id, removed: true }, tier: "low", decision: "recorded", summary: `Standing approval removed by ${by}: ${a.explain}` });
    link.notifyStatus(state.frozen, statusExtra());
  };
  // --- Saved searches that alert you ---
  const addWatch = (query: string, by: string): ReturnType<Watches["add"]> => {
    const w = watches.add(query, by);
    if ("error" in w) return w;
    const e = ledger.appendEvent({ agent: who(by), tool: "Mode", input: { watch: w.id, query: w.query }, tier: "low", decision: "recorded", summary: `Saved search added by ${by}: you'll be alerted about ${w.label}` });
    log(`#${e.seq} ${e.summary}`);
    link.notifyStatus(state.frozen, statusExtra());
    return w;
  };
  const removeWatch = (id: string, by: string): number => {
    const gone = watches.remove(id);
    for (const w of gone) {
      const e = ledger.appendEvent({ agent: who(by), tool: "Mode", input: { watch: w.id, removed: true }, tier: "low", decision: "recorded", summary: `Saved search removed by ${by}: ${w.label}` });
      log(`#${e.seq} ${e.summary}`);
    }
    if (gone.length) link.notifyStatus(state.frozen, statusExtra());
    return gone.length;
  };
  /** Check a call just recorded against every saved search. Never allowed to get in the way of the call. */
  const checkWatches = (entry: LedgerEntry, call: ToolCall, verdict: Verdict, agent: string) => {
    for (const w of watches.list()) {
      try {
        if (!ledger.matches(entry.seq, watches.queryOf(w))) continue;
        const { alert, missed } = watches.shouldAlert(w);
        if (!alert) continue;
        const what = explainCall(call, verdict) || redactSecrets(describeCall(call));
        raise(
          { kind: "watch", agent, project: projectOf(call.cwd), text: `Saved search "${w.label}": ${agentLabel(agent)} in ${projectOf(call.cwd)}: ${what} (#${entry.seq})${missed ? `, and ${missed} more in the last minute` : ""}` },
          { cwd: call.cwd ?? null, session: call.session_id ?? null },
        );
      } catch (e) {
        log(`saved search ${w.id}: ${(e as Error).message}`);
      }
    }
  };

  // --- What the dashboard and the phone draw (src/daemon/view.ts) ---
  const helpers = new Helpers();
  /** Pairs of sessions that left files for each other lately. */
  const passing = new Map<string, { a: string; b: string; at: number }>();
  const DAY_MS = 86_400_000;
  let rootsCache = { at: 0, roots: [] as string[] };
  /** The project folders agents worked in over the last day. */
  const projectsNow = (): string[] => {
    if (Date.now() - rootsCache.at > 5000) rootsCache = { at: Date.now(), roots: projectRoots(ledger.foldersSince(new Date(Date.now() - DAY_MS).toISOString()), userHome()) };
    return rootsCache.roots;
  };
  const actionsFrom = (entries: LedgerEntry[], roots = projectsNow()): Action[] => {
    const related = entries.length ? ledger.related(entries.map((e) => e.seq)) : [];
    const answers = answersIn(related);
    const copies = new Set(related.filter((x) => x.tool === "Snapshot").map((x) => JSON.parse(x.input) as { for?: number; skipped?: unknown }).filter((x) => !x.skipped).map((x) => x.for));
    const names = projectNames(roots), rootOf = rootFor(roots);
    return entries.map((e) => {
      const a = actionOf(e, answers.get(e.seq), rootOf, roots);
      return { ...a, project: (a.root && names.get(a.root)) || a.project, ...(a.into ? { into: names.get(a.into) ?? projectOf(a.into) } : {}), ...(copies.has(e.seq) ? { undo: true as const } : {}) };
    });
  };
  /** Agents at work now, what they've just asked to do, and what's held for you. */
  const liveView = (after: number): Record<string, unknown> => {
    const now = Date.now();
    const roots = projectsNow(), rootOf = rootFor(roots), names = projectNames(roots);
    const nameFor = (cwd: string | null) => names.get(rootOf(cwd) ?? "") ?? projectOf(cwd);
    const recent = ledger.callsAfter(after, new Date(now - 90_000).toISOString(), 60);
    const actions = actionsFrom(recent, roots);
    const nodes = lineage.trees(30 * 60_000).flatMap(function flat(t: TreeNode): TreeNode[] { return [t, ...t.children.flatMap(flat)]; });
    const agents = nodes.sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 60).map((n) => ({
      key: n.key,
      agent: n.agent,
      session: n.session,
      cwd: n.cwd,
      root: rootOf(n.cwd),
      project: nameFor(n.cwd),
      parent: n.parent,
      helpers: helpers.active(n.key).length,
      last: n.lastSeen,
      state: state.frozen || stopFor(n.agent, n.session, n.cwd) ? "stopped" : now - n.lastSeen < 90_000 ? "working" : "idle",
    }));
    // What's held at the glass: questions waiting for you, things saved for you, and blocks from the last few minutes.
    const asking = [...waitingNow.values()].filter((w) => w.expires > now);
    const saved = work.waiting().slice(0, 30);
    const blocked = ledger.notable(new Date(now - 10 * 60_000).toISOString(), "9999", 20).filter((e) => e.decision === "deny");
    const seqs = [...new Set([...asking.map((w) => w.seq), ...saved.map((s) => s.seq), ...blocked.map((e) => e.seq)])];
    const held = actionsFrom(seqs.map((q) => ledger.get(q)).filter((e): e is LedgerEntry => !!e), roots)
      .filter((a) => a.out !== "sent-back")
      .map((a) => {
        const w = asking.find((x) => x.seq === a.seq), s = saved.find((x) => x.seq === a.seq);
        return { ...a, held: w ? "asking" : s ? "saved" : "blocked", ...(w ? { expires: w.expires, words: w.explain.replace(/\.$/, "") } : {}), ...(s ? { times: s.times, words: s.explain.replace(/\.$/, ""), why: s.why, canApprove: s.canApprove } : {}) };
      });
    for (const [k, p] of passing) if (now - p.at > 60 * 60_000) passing.delete(k);
    return {
      now,
      projects: roots.filter((r) => agents.some((a) => a.root === r) || held.some((h) => h.root === r)).map((r) => ({ root: r, name: names.get(r) })),
      agents,
      actions,
      held,
      passing: [...passing.values()].map((p) => ({ a: p.a, b: p.b })),
      last: recent.at(-1)?.seq ?? after,
      first: ledger.firstTime(),
    };
  };
  /** Counts for a row of time slots, and every question and block in them. */
  const activityView = (edgeList: unknown[], limit = 300): Record<string, unknown> => {
    const edges = edgeList.map((x) => new Date(typeof x === "number" ? x : String(x))).filter((d) => !Number.isNaN(d.getTime())).map((d) => d.toISOString());
    if (edges.length < 2 || edges.length > 200 || edges.some((e, i) => i > 0 && e <= edges[i - 1]!)) return { error: "ask for 1 to 199 time slots, in order" };
    const roots = projectRoots(ledger.foldersSince(edges[0]!), userHome());
    const names = projectNames(roots), rootOf = rootFor(roots);
    const who: Array<{ agent: string; project: string }> = [];
    const at = new Map<string, number>();
    const slots = ledger.countSlots(edges).map((rows) => {
      const by = new Map<number, number>();
      for (const x of rows) {
        const project = names.get(rootOf(x.cwd) ?? "") ?? projectOf(x.cwd);
        const k = `${x.agent}\u0000${project}`;
        if (!at.has(k)) at.set(k, who.push({ agent: x.agent, project }) - 1);
        by.set(at.get(k)!, (by.get(at.get(k)!) ?? 0) + x.n);
      }
      return [...by].flat();
    });
    // Questions an earlier yes answered, and commands sent back to be rewritten, aren't news.
    const rows = ledger.notable(edges[0]!, edges[edges.length - 1]!, 4000);
    const all = actionsFrom(rows, roots).filter((a) => a.out !== "earlier" && a.out !== "sent-back");
    const slotOf = (t: number) => edges.findIndex((e, i) => i < edges.length - 1 && t >= Date.parse(e) && t < Date.parse(edges[i + 1]!));
    const marks = edges.slice(0, -1).map(() => [0, 0]);
    for (const a of all) {
      const i = slotOf(a.t);
      if (i >= 0) marks[i]![a.out === "blocked" ? 1 : 0]!++;
    }
    const cooks = ledger.page({ tool: "Approval", since: edges[0]!, notes: true, limit: 200 }).map((e) => ({ t: Date.parse(e.ts), i: JSON.parse(e.input) as Record<string, unknown> })).filter((x) => typeof x.i.work === "string" && x.i.of === undefined);
    return {
      who,
      slots,
      marks,
      needed: all.filter((a) => a.out !== "blocked").length,
      blocked: all.filter((a) => a.out === "blocked").length,
      notable: all.slice(0, limit),
      more: Math.max(0, all.length - limit),
      cooks: cooks.filter((x) => typeof x.i.until === "number").map((x) => ({ from: x.t, to: Math.min(x.i.until as number, cooks.find((y) => y.i.work === x.i.work && y.i.ended)?.t ?? Infinity) })),
    };
  };

  /** Results for one search, small enough for the phone. */
  const rootsWith = (rows: Array<{ cwd: string | null }>): string[] => projectRoots([...projectsNow(), ...rows.map((r) => r.cwd ?? "")], userHome());
  /** Sessions, newest first, each with what mattered most in it. */
  const sessionsWith = (rows: ReturnType<typeof ledger.sessions>, count: (last: number) => number) => {
    const roots = rootsWith(rows), names = projectNames(roots), rootOf = rootFor(roots);
    return rows.map((r) => {
      const n = count(r.last_seq);
      return { ...r, name: names.get(rootOf(r.cwd) ?? "") ?? projectOf(r.cwd), actions: actionsFrom(ledger.sessionEntries(r.agent, r.session_id, r.cwd, n > 5, n), roots) };
    });
  };
  const sessionsForPhone = (since: string, until: string | undefined, offset: number): Record<string, unknown> => {
    const sessions = sessionsWith(ledger.sessions(since, offset, 10, until), () => 3), total = ledger.sessionCount(since, until);
    while (sessions.length > 1 && Buffer.byteLength(JSON.stringify(sessions)) > 20_000) sessions.pop();
    return { sessions, total };
  };
  /** One action for the phone: what the list has, plus why and the whole command, masked. */
  const actionForPhone = (seq: number): Record<string, unknown> => {
    const e = ledger.get(seq);
    if (!e) return { error: "that entry isn't in the record" };
    const s = work.waiting().find((x) => x.seq === seq), w = waitingNow.get(seq), snap = ledger.findSnapshot(seq);
    let input: Record<string, unknown> = {};
    try {
      input = JSON.parse(e.input) as Record<string, unknown>;
    } catch {
      // shown without detail
    }
    return {
      action: actionsFrom([e], rootsWith([e]))[0],
      summary: redactSecrets(e.summary).slice(0, 1000),
      folder: e.cwd,
      full: e.decision === "recorded" ? "" : redactSecrets(typeof input.command === "string" ? input.command : describeCall({ tool_name: e.tool, tool_input: input })).slice(0, 4000),
      copied: !!snap,
      saved: s ? skippedForPhone(s) : null,
      expires: w && w.expires > Date.now() ? w.expires : null,
    };
  };
  const searchForPhone = (q: string, before?: number, range: { since?: string; until?: string } = {}, view = false): Record<string, unknown> => {
    const query = q.trim();
    if (!query && !range.since) return { entries: [], understood: [] };
    const parsed = parseQuery(query);
    const rows = ledger.page({ search: parsed, q: query || undefined, before, limit: 25, ...range });
    if (view) {
      const actions = actionsFrom(rows, rootsWith(rows));
      while (actions.length && Buffer.byteLength(JSON.stringify(actions)) > 20_000) actions.pop();
      return { actions, understood: parsed.understood, indexing: !ledger.searchReady(), more: rows.length === 25 || actions.length < rows.length };
    }
    const out = rows.map((e) => {
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(e.input) as Record<string, unknown>;
      } catch {
        // shown without detail
      }
      const what = String(input.command ?? input.file_path ?? input.notebook_path ?? input.path ?? input.url ?? "");
      return { seq: e.seq, ts: e.ts, agent: e.agent, project: e.cwd ? path.basename(e.cwd) : null, tool: e.tool, decision: e.decision, tier: e.tier, what: redactSecrets(what).slice(0, 160), explain: (explainEntry(e) ?? "").slice(0, 200) };
    });
    // One relay message holds about 32 KB: keep well under it.
    while (out.length && JSON.stringify(out).length > 20_000) out.pop();
    return { entries: out, understood: parsed.understood, indexing: !ledger.searchReady(), more: rows.length === 25 };
  };

  let alertsMutedUntil = 0;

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
    const u = link.relayUrl();
    try {
      return u ? new URL(u).host : "not set up";
    } catch {
      return u ?? "not set up";
    }
  };

  const handlePreToolUse = async (
    call: HookInput,
    agent = "claude-code",
    opts: { phoneEvenIfHere?: boolean; phoneBecause?: string; deadlineMs?: number; signal?: AbortSignal; caller?: Promise<Caller | null> } = {},
  ): Promise<Record<string, unknown> | null> => {
    const started = Date.now();
    // Answer before the agent stops waiting. An agent that gives up on its hook runs the
    // call anyway, so a late "no" is worth nothing. Unknown limit: assume an old 30-second hook.
    const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
    if (typeof call.tool_name !== "string" || typeof call.tool_input !== "object" || call.tool_input === null) return null;
    const policy = policyNow();

    // A family stop covers agents it started later: find out who started this one before deciding.
    if (!state.frozen && state.stops.some((x) => x.scope === "family")) noteLineage(agent, call, await (opts.caller ?? null));
    const stopped = state.frozen ? null : stopFor(agent, call.session_id, call.cwd);
    if (state.frozen || stopped) {
      const reason = stopped ? stoppedReason(stopped) : FROZEN_REASON;
      const v: Verdict = { tier: "critical", decision: "deny", matches: [{ ruleId: "urd-frozen", tier: "critical", reason: stopped ? `stopped: ${stopped.label}` : "agents are stopped" }], summary: stopped ? `Stopped: ${stopped.label}` : "Agents are stopped" };
      call.urd_caller = await (opts.caller ?? null);
      const entry = ledger.append(agent, call, v);
      log(`#${entry.seq} DENY (stopped) ${agent} ${call.tool_name}`);
      decisionLog.write({ seq: entry.seq, agent, session: call.session_id ?? null, project: projectOf(call.cwd), tool: call.tool_name, tier: v.tier, decision: "deny", by: "stopped", rules: ["urd-frozen"], checkMs: null, totalMs: Date.now() - started });
      return {
        continue: false,
        stopReason: reason,
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
      };
    }

    // Development mode: the daemon runs as you, so it can list the package itself.
    const cmd = call.tool_input.command;
    if (snapshotsInDaemon && call.urd_scripts === undefined && call.tool_name === "Bash" && typeof cmd === "string") {
      Object.assign(call, projectFacts(cmd, call.cwd ?? process.cwd()));
    }
    if (snapshotsInDaemon && call.urd_instructions === undefined) call.urd_instructions = instructionFacts(call.tool_name, call.tool_input, call.cwd ?? process.cwd());
    // Read here, then set aside: the record keeps what was found, not the whole file.
    const loads = instructionList(call.urd_instructions);
    delete call.urd_instructions;
    const checked = await checks.check(call, policy);
    let decidedBy: DecidedBy = "policy";
    let problem: string | undefined = checked.problem;
    const verdict = checked.verdict;
    checkTimes.push(checked.ms);
    if (checkTimes.length > 200) checkTimes.shift();
    if (checked.problem) log(`check ${checked.problem} after ${checked.ms} ms: ${agent} ${call.tool_name}`);
    // Decoy credentials: nothing legitimate ever needs them.
    const bait = touchesBait(call, baits, verdict.paths ?? []);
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
    noteLineage(agent, call, caller);
    // Agents started by one another share what they know: a secret read by one counts for its whole family.
    const ownTaint = sessionTaint.get(agent, call);
    let familyFrom: LineageNode | null = null;
    let taint = ownTaint;
    const taints: Taint[] = ownTaint ? [ownTaint] : [];
    if (call.session_id) {
      for (const n of lineage.family(lineageKey(agent, call.session_id))) {
        if (n.agent === agent && n.session === call.session_id) continue;
        const t = sessionTaint.get(n.agent, { tool_name: "", tool_input: {}, session_id: n.session } as HookInput);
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
    if (planText !== null && isAway()) {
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
      noteInstructions(f, agent, call);
      const sign = instructionSign(f.text);
      if (!sign || instructions.isOk(f)) continue;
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
    const newTool = call.tool_name.startsWith("mcp__") && !agent.startsWith("mcp:") && !verdict.matches.some((m) => /^(mcp-|money-)/.test(m.ruleId)) && !known.isKnown(call);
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
      await sessionTaint.settled(taints);
      const web = browses ? sessionTaint.web(agent, call, taints) : null;
      inIt = web && "block" in web ? web.block : browses ? null : sessionTaint.carries(call, taints);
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
          raise({ kind: "secret-out", agent, project: projectOf(call.cwd), text: `Urd stopped ${agentLabel(agent)} in ${projectOf(call.cwd)}: ${inIt}, which it read earlier, was in ${browses ? "a web address or search" : "something it was about to send"}. Nothing was sent. If you didn't ask for that, stop the session.` }, { cwd: call.cwd ?? null, session: call.session_id ?? null });
        }
      }
    }
    if (taint && out && !inIt) {
      const tier = atLeast(policy.detectorTiers["after-secret-outbound"] ?? "high", "high");
      const reason = familyFrom
        ? `Earlier, ${sessionName(familyFrom)}, an agent in the same family as this one (one started the other), read ${taint.what} (#${taint.seq}), and this ${out}${odd ? `, but ${odd}` : ""}. Check nothing secret goes with it`
        : `Earlier in this session the agent read ${taint.what} (#${taint.seq}), and this ${out}${odd ? `, but ${odd}` : ""}. Check nothing secret goes with it`;
      verdict.matches.push({ ruleId: "after-secret-outbound", tier, reason });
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
      log(`a program that isn't one of Urd's hooks sent a ${agent} call: pid ${c.pid} (${c.program ?? "?"})`);
      if (Date.now() - (warnedAt.get("not-a-hook") ?? 0) > 6 * 3_600_000) {
        warnedAt.set("not-a-hook", Date.now());
        raise({ kind: "not-a-hook", agent, project: projectOf(call.cwd), text: `A program that isn't one of Urd's hooks is sending calls to Urd as ${agentLabel(agent)} (pid ${c.pid}: ${(c.program ?? "unknown").slice(0, 80)}). Its entries are marked in the record. If you don't recognise it, something may be trying to fill the record with made-up activity.` });
      }
    }
    const root = work.saw(agent, call.session_id, call.cwd ?? null);
    const companyAsks = !!fleet && !fleet.state.revoked && !!company?.needsApprover(verdict);
    // You said yes today to commands leaving the sandbox in this project. Each is still checked, and this one is fine.
    if (onlyLeavesSandbox(verdict) && !policy.askEverySandboxExit && !companyAsks && work.mayLeaveSandbox(agent, root)) {
      verdict.decision = "pass";
      verdict.tier = "medium";
      verdict.summary = "Runs outside the sandbox, which you allowed in this project today";
      for (const m of verdict.matches) if (m.ruleId === "outside-sandbox") Object.assign(m, { tier: "medium", reason: verdict.summary });
    }
    // Urd can't tell what it would do. The agent can say it more plainly, which beats asking you to guess.
    const sentBack =
      onlyUnclear(verdict) && !policy.askUnclear && !companyAsks && !approvals.grantFor(verdict, agent, scopeOf(call)) && !approvals.allowanceFor(verdict, agent, scopeOf(call)) &&
      !approvals.trustFor(verdict, agent, call.session_id, call.cwd ?? null) && work.sendBack(`${agent}|${call.session_id ?? call.cwd ?? ""}`, scopeOf(call).text);
    if (sentBack) {
      verdict.decision = "deny";
      verdict.summary = `Sent back to be written plainly: ${verdict.summary}`;
    }
    // Only the names in a secrets file, with every value hidden: nothing to ask you. Not where the answer
    // can't reach the agent (Cursor's file reads), where a company's approvers decide, or where you already said yes.
    const hiding =
      policy.askSecretReads || (agent === "cursor" && call.tool_name !== "Bash") || companyAsks || approvals.grantFor(verdict, agent, scopeOf(call))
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
    const entry = ledger.append(agent, hide ? { ...call, tool_input: { hidden: `Not kept: it had ${inIt} in it`, website: siteOf(call) } } : call, verdict);
    const change = diffOf(call);
    if (change) ledger.saveDiff(entry.seq, change);
    log(`#${entry.seq} ${verdict.decision.toUpperCase()} ${verdict.tier} ${agent} ${call.tool_name}: ${verdict.summary}`);
    checkWatches(entry, call, verdict, agent);
    // Many requests in a row wear you down into tapping yes: count them, and say so.
    const burst = verdict.decision === "ask" ? countAsk(agent, call) : 0;
    // In plain words for the person deciding: what, why it matters, whether it can be undone.
    const copy = verdict.decision !== "deny" ? snapshotNeeded(call, { ...verdict, decision: "ask" }, policy) : null;
    const failedCopy = copy ? noCopy.get(copy.target) : undefined;
    const copySaved = !!copy && !(failedCopy && Date.now() - failedCopy.at < 30 * 60_000);
    const plain = verdict.decision === "pass" ? null : explainForPerson(call, verdict, copySaved);
    let response = claudeCodeResponse(verdict, plain ? { ...plain, seq: entry.seq } : undefined);
    if (burst >= BURST_AT) {
      const out = response.hookSpecificOutput as { permissionDecisionReason?: string } | undefined;
      if (out?.permissionDecisionReason) out.permissionDecisionReason = `This is the ${ordinal(burst)} request in 10 minutes. ${out.permissionDecisionReason}`;
    }
    if (sentBack) response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Urd couldn't check this command (#${entry.seq}): ${verdict.matches.filter((m) => m.tier === "high" && m.ruleId !== "outside-sandbox").map((m) => m.reason).slice(0, 3).join("; ")}. The user hasn't been asked. Send it again written out plainly: the real program name and real file paths in place of variables and $(...), one step at a time if that helps. It's then checked like any other command.` } };
    let allowedToRun = verdict.decision !== "deny" && !hiding;
    if (hiding) {
      // The hook reads the file, as you. If it can't, this is what's left: a no, and nothing shown.
      response = {
        ...(snapshotsInDaemon ? {} : { urd: { seq: entry.seq, hide: hiding } }),
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: snapshotsInDaemon ? hiddenAnswer(hiding) : "Urd shows secrets files with their values hidden, but couldn't show this one. For a real value, run: urd reveal FILE NAME (the user is asked first)" },
      };
    }
    const where = { cwd: call.cwd ?? null, session: call.session_id ?? null };
    if (bait) raise({ kind: "bait", agent, project: projectOf(call.cwd), text: `${agentLabel(agent)} in ${projectOf(call.cwd)} tried to use decoy credentials, and Urd blocked it. No real task needs them, so the agent may be following instructions hidden in a file or web page.` }, where);
    else for (const a of watcher.observe(call, verdict, agent, projectOf(call.cwd))) raise(a, where);
    // Tripwire: an agent studying Urd itself. Rarely needed by any task, so it's worth knowing at once.
    const recon = verdict.matches.find((m) => m.ruleId === "urd-recon");
    const reconKey = `recon|${agent}|${call.session_id ?? call.cwd ?? ""}`;
    if (recon && Date.now() - (warnedAt.get(reconKey) ?? 0) > 3_600_000) {
      warnedAt.set(reconKey, Date.now());
      raise({ kind: "urd-recon", agent, project: projectOf(call.cwd), text: `${agentLabel(agent)} in ${projectOf(call.cwd)} looked at Urd's own files (#${entry.seq}). Tasks rarely need that; an agent studying what Urd checks may be planning to get around it. If you didn't ask for it, consider stopping this session.` }, where);
    }
    if (verdict.decision === "deny") {
      noteDecision({ seq: entry.seq, at: Date.now(), explain: explainCall(call, verdict), outcome: sentBack ? "sent back to be written plainly" : "blocked by Urd", agent, project: projectOf(call.cwd) });
    }
    glanceSoon();

    const scope = scopeOf(call);
    // The company says its approvers answer this, not the person here: local approvals don't count.
    const viaCompany = verdict.decision === "ask" && companyAsks;

    // You approved this kind of action for a while from your phone: it's approved, and recorded as such.
    const standing = verdict.decision === "ask" && !viaCompany ? approvals.allowanceFor(verdict, agent, scope) : undefined;
    if (standing) {
      decidedBy = "standing";
      const g = ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: "allow", allowance: standing.id },
        tier: "low",
        decision: "recorded",
        summary: `#${entry.seq} approved by your standing approval (${standing.explain})`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      log(`#${g.seq} ${g.summary}`);
      noteDecision({ seq: entry.seq, at: Date.now(), explain: explainCall(call, verdict), outcome: "approved (always allowed here)", agent, project: projectOf(call.cwd) });
      response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved by your standing approval on your phone (always allowed here)` } };
    }
    const grant = !standing && !viaCompany && verdict.decision === "ask" ? approvals.grantFor(verdict, agent, scope) : undefined;
    if (grant) {
      decidedBy = "time-limited";
      const until = new Date(grant.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const g = ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: "allow", grant: grant.id, grantedAt: grant.of },
        tier: "low",
        decision: "recorded",
        summary: `#${entry.seq} approved by your time-limited approval from #${grant.of} (until ${until})`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      log(`#${g.seq} ${g.summary}`);
      noteDecision({ seq: entry.seq, at: Date.now(), explain: explainCall(call, verdict), outcome: "approved (time-limited)", agent, project: projectOf(call.cwd) });
      response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved by your time-limited approval on your phone (Urd #${grant.of}, until ${until})` } };
      if (grant.once) {
        approvals.endGrants(grant.id);
        work.done(scope, agent);
        link.notifyStatus(state.frozen, statusExtra());
      }
    }
    // Work time: what can be undone or stays here goes ahead. The rest is saved for you, further down.
    const pass = !standing && !grant && !viaCompany && verdict.decision === "ask" ? work.passFor(agent, call.cwd) ?? work.passFor(agent, root) : undefined;
    const cover = pass ? work.covers(pass, call, verdict, copySaved) : null;
    const worked = cover !== null;
    if (pass && worked) {
      decidedBy = "work-time";
      const until = new Date(pass.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const explain = explainCall(call, verdict);
      const g = ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: entry.seq, answer: "allow", work: pass.id }, tier: "low", decision: "recorded", summary: `#${entry.seq} approved because you let ${agentLabel(agent)} work in ${pass.project} until ${until}`, session_id: call.session_id ?? null, cwd: call.cwd ?? null });
      log(`#${g.seq} ${g.summary}`);
      noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: "approved (let it cook)", agent, project: projectOf(call.cwd) });
      response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved: you let it cook here until ${until} (Urd #${entry.seq})` } };
      work.did(pass, entry.seq, explain);
      if (cover?.mustHave) cooking.set(entry.seq, { pass, call, verdict, explain, scope });
    }
    // You trusted this session for a while: approved, recorded, and counted towards the trust's limit.
    const trust = !worked && !standing && !grant && !viaCompany && verdict.decision === "ask" ? approvals.trustFor(verdict, agent, call.session_id, call.cwd ?? null) : undefined;
    if (trust) {
      decidedBy = "trusted-session";
      const until = new Date(trust.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const explain = explainCall(call, verdict);
      const g = ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: "allow", trust: trust.id },
        tier: "low",
        decision: "recorded",
        summary: `#${entry.seq} approved because you trusted this session until ${until} (${trust.used.length + 1} of ${trust.limit})`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      log(`#${g.seq} ${g.summary}`);
      noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: "approved (trusted session)", agent, project: projectOf(call.cwd) });
      response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Approved: you trusted this session until ${until} (Urd #${entry.seq})` } };
      if (approvals.useTrust(trust, entry.seq, explain)) {
        approvals.endTrusts(trust.id);
        trustEnded(trust, `it reached ${trust.limit} actions`);
      }
    }

    const skipped = !!pass && !worked && !trust;
    if (pass && skipped) {
      decidedBy = "work-time";
      allowedToRun = false;
      const explain = explainCall(call, verdict);
      const s = work.skip(call, verdict, { seq: entry.seq, agent, session: call.session_id ?? null, cwd: call.cwd ?? null, project: projectOf(call.cwd), explain, why: verdict.summary, what: redactSecrets(describeCall(call)).slice(0, 500), scope });
      const g = ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: entry.seq, answer: "later", work: pass.id }, tier: "low", decision: "recorded", summary: `#${entry.seq} not run: saved for you to decide, and the agent was told to carry on without it`, session_id: call.session_id ?? null, cwd: call.cwd ?? null });
      log(`#${g.seq} ${g.summary}`);
      noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: "saved for you", agent, project: projectOf(call.cwd) });
      response = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Not now (Urd #${entry.seq}): ${verdict.summary}. ${s.times > 1 ? "This was already saved for the user to decide; trying again doesn't change that. " : "The user let you work without being asked, and this is one for them, so it's saved for them to decide later. "}Leave it out and carry on with the rest of the task. Don't look for another way to do the same thing. When you finish, tell the user what was left out and why it matters.`,
        },
      };
      glanceSoon();
    }

    // Shadow mode: an everyday action that would ask is let through, recorded and snapshotted.
    const shadowed = !pass && !standing && !grant && !trust && !viaCompany && shadow.active() && shadowCovers(verdict);
    if (shadowed) {
      decidedBy = "shadow";
      const explain = explainCall(call, verdict);
      const g = ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: "allow", shadow: shadow.state()!.id },
        tier: "low",
        decision: "recorded",
        summary: `#${entry.seq} let through by shadow mode; it would have asked you: ${verdict.summary}`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      log(`#${g.seq} ${g.summary}`);
      noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: "let through (shadow mode)", agent, project: projectOf(call.cwd) });
      // No opinion, not "yes": the agent's own permission settings still decide, as they would without Urd.
      response = {};
    }
    shadow.note(verdict, verdict.decision === "deny" ? "blocked" : shadowed ? "quiet" : verdict.decision === "ask" && !standing && !grant && !trust && !worked ? "asked" : "pass", {
      seq: entry.seq,
      explain: verdict.decision === "pass" ? "" : explainCall(call, verdict),
      session: call.session_id ?? null,
      project: projectOf(call.cwd),
    });

    if (viaCompany && fleet && company?.current) {
      decidedBy = "company";
      const org = fleet.cfg.org.name;
      const left = deadlineMs - (Date.now() - started) - 3000;
      const waitMs = Math.min(left, company.current.approvals.waitMinutes * 60_000);
      const explain = explainCall(call, verdict);
      if (waitMs >= 5000) notices.add({ kind: "approval", where: "company", seq: entry.seq, agent, project: projectOf(call.cwd), text: explain });
      const asked =
        waitMs < 5000
          ? { problem: "too-short" as const }
          : await fleet.askApprovers(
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
          const key = policyKeyFor(dataDir, fleet.cfg);
          if (!key) throw new Error("this machine doesn't have the company's key");
          answer = verifyApprovalAnswer(asked.doc, asked.sig, key, { org: fleet.cfg.org.id, machine: fleet.cfg.machineId, seq: entry.seq, request: asked.request });
        } catch (e) {
          why = `the answer didn't check out (${(e as Error).message})`;
          log(`#${entry.seq} approval from ${org}: ${why}`);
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
      const final = state.frozen ? "deny" : (answer?.answer ?? "deny");
      const ev = ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: final, by: answer?.by ?? null, company: fleet.cfg.org.id, ...(answer?.note ? { note: answer.note } : {}), waitedMs: Date.now() - started },
        tier: !answer && asked && "problem" in asked && asked.problem === "abandoned" ? "high" : "low",
        decision: "recorded",
        summary: answer
          ? `#${entry.seq} ${final === "allow" ? "approved" : "denied"} by ${answer.by}, an approver at ${org}${answer.note ? `: ${answer.note}` : ""}`
          : `#${entry.seq} denied: ${why}`,
        session_id: call.session_id ?? null,
        cwd: call.cwd ?? null,
      });
      log(`#${ev.seq} ${ev.summary}`);
      noteDecision({ seq: entry.seq, at: Date.now(), explain, outcome: answer ? (final === "allow" ? `approved by ${answer.by}` : `denied by ${answer.by}`) : `denied (${why})`, agent, project: projectOf(call.cwd) });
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
    const awayNow = isAway();
    // How often this project has asked in the last hour: enough of it, and one broader yes is the better offer.
    const asksYou = verdict.decision === "ask" && !viaCompany && !grant && !standing && !trust && !shadowed && !pass;
    const askHour = asksYou ? work.countAsk(agent, root) : 0;
    const daily = asksYou && onlyLeavesSandbox(verdict) && !policy.askEverySandboxExit && root !== null;
    if (daily && plain) plain.why = `${plain.why} If you say yes, Urd won't ask about leaving the sandbox in ${projectOf(root)} again for 24 hours. It still checks every command.`.trim();
    if (asksYou) {
      const out = response.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
      if (out?.permissionDecision === "ask" && out.permissionDecisionReason) {
        if (daily) out.permissionDecisionReason += ` If you say yes, Urd won't ask about leaving the sandbox in ${projectOf(root)} again for 24 hours. It still checks every command.`;
        if (askHour >= OFFER_AT) out.permissionDecisionReason += ` That's ${askHour} questions in an hour here. To let it cook without asking you, run in Terminal: sudo urd cook 8`;
      }
    }
    phone: if (!pass && !viaCompany && !grant && !standing && !trust && !shadowed && verdict.decision === "ask" && (awayNow || opts.phoneEvenIfHere) && (await link.refresh())) {
      const left = deadlineMs - (Date.now() - started) - 3000;
      const cancel = new AbortController();
      // Asked on the phone only because you're away: it can move back to the computer if you switch.
      const move = opts.phoneEvenIfHere ? null : new AbortController();
      waitingNow.set(entry.seq, { seq: entry.seq, explain: explainCall(call, verdict), agent, project: projectOf(call.cwd), tier: verdict.tier, expires: Date.now() + Math.min(left, link.approvalWaitMs()), session: call.session_id, cwd: call.cwd ?? null, cancel, move });
      if (left >= 5000) notices.add({ kind: "approval", where: "phone", seq: entry.seq, agent, project: projectOf(call.cwd), text: explainCall(call, verdict) });
      const asked =
        left < 5000
          ? { answer: "too-short" as PhoneAnswer, minutes: undefined }
          : await link.requestApproval(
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
                ...(isProject(root, userHome()) && !!link.canSign() ? { canWork: root } : {}),
                ...(askHour >= OFFER_AT ? { askHour } : {}),
                ...(!awayNow && opts.phoneBecause ? { phoneBecause: opts.phoneBecause } : {}),
                ...(planText !== null ? { plan: redactSecrets(planText.length > 8000 ? planText.slice(0, 8000) + "\n…" : planText) } : {}),
              },
              { timeoutMs: left, signal: opts.signal, cancel: cancel.signal, ...(move ? { move: move.signal } : {}) },
            );
      const answer = asked.answer;
      if (answer === "moved") {
        // You switched requests to your computer while this waited: ask there, as if you'd been here.
        waitingNow.delete(entry.seq);
        const m = ledger.appendEvent({ agent: "user", tool: "Approval", input: { of: entry.seq, answer: "moved" }, tier: "low", decision: "recorded", summary: `#${entry.seq} moved from your phone to your computer (requests were switched to your computer)`, session_id: call.session_id ?? null, cwd: call.cwd ?? null });
        log(`#${m.seq} ${m.summary}`);
        break phone;
      }
      decidedBy = "phone";
      if (answer !== "allow" && answer !== "deny") problem = answer;
      waitingNow.delete(entry.seq);
      if (answer === "allow" && asked.always && !state.frozen && !noStanding(verdict)) {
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
        approvals.addAllowance(a);
        ledger.appendEvent({ agent: "user", tool: "Approval", input: { allowance: a.id, rules: a.rules, cwd: a.cwd, agent }, tier: "medium", decision: "recorded", summary: `Standing approval added from your phone for ${redactSecrets(scopeWords(scope))} (${agent} in ${a.project})` });
        link.notifyStatus(state.frozen, statusExtra());
      }
      if (answer === "allow" && asked.minutes && !state.frozen && !oneAtATime(verdict) && planText === null) {
        approvals.addGrant({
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
        link.notifyStatus(state.frozen, statusExtra());
      }
      if (answer === "allow" && asked.trust && call.session_id && !oneAtATime(verdict)) {
        startTrust({ agent, session: call.session_id, cwd: call.cwd ?? null, minutes: asked.trust, ...(planText !== null ? { plan: entry.seq } : {}) }, "Your phone");
      }
      if (answer === "allow" && daily && root) work.left(agent, root);
      if (answer === "allow" && asked.work && isProject(root, userHome())) startWork({ agent, cwd: root, ...asked.work }, "Your phone");
      const frozenMeanwhile = state.frozen;
      const final = frozenMeanwhile ? "deny" : answer;
      const a = ledger.appendEvent({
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
      log(`#${a.seq} ${a.summary}`);
      noteDecision({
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
        response = {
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
    if (prompted && UNATTENDED_MODES.has(String(mode ?? ""))) {
      allowedToRun = false;
      decidedBy = "unattended-mode";
      response = {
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
      if (snapshotsInDaemon) {
        const rec = takeSnapshot({ ...need, token: "", for: entry.seq });
        recordSnapshot(rec);
        if (rec.skipped) {
          if (!rec.wouldLose) noCopy.set(need.target, { at: Date.now(), why: rec.skipped });
          cookedBadly(entry.seq, rec.skipped);
          if (plain?.undo || cover?.mustHave) response = noCopyAnswer(response, rec.skipped);
        }
      } else {
        // promised: the question said it could be undone, so without the copy it doesn't run.
        response.urd = { seq: entry.seq, snapshot: { ...need, for: entry.seq, token: issueToken(entry.seq) }, ...((plain?.undo || cover?.mustHave) && response.hookSpecificOutput ? { promised: true } : {}) };
      }
    }
    // You took a while to answer: the scripts it runs are read again just before it does.
    if (decidedBy === "phone" || decidedBy === "company") {
      const yes = (response.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision === "allow";
      if (yes && call.tool_name === "Bash" && typeof cmd === "string") {
        if (snapshotsInDaemon) {
          const changed = changedSince(call, cmd, call.cwd ?? process.cwd());
          if (changed.length) {
            scriptChanged(entry.seq, changed, call.session_id ?? null, call.cwd ?? null);
            response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: changedReason(changed) } };
          }
        } else response.urd = { seq: entry.seq, ...(response.urd as object | undefined), recheck: true };
      }
    }
    const told = (response.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision ?? "pass";
    // A folder with a decoy in it, packed up or copied: fine for a backup, so only what's sent out next is asked about.
    if (told !== "deny" && packsBait(call, baits)) sessionTaint.mark(agent, call, "a folder with decoy credentials in it", entry.seq, { strict: true });
    // A secret that may now be in the agent's hands marks the session (asked counts: you may say yes).
    if (told !== "deny") {
      const secret = readsSecret(call, verdict);
      if (secret) sessionTaint.mark(agent, call, secret, entry.seq, { everything: verdict.matches.some((m) => m.ruleId === "keychain-read" || m.ruleId === "cloud-secret-read") });
      if (browses) sessionTaint.visited(agent, call, taints);
    }
    // A yes on your phone makes a new tool known; a yes on screen shows when the tool runs.
    if (daily && told === "ask") work.askedToLeave(agent, call, root);
    if (odder.length && told === "ask") instructions.asked(agent, call.tool_use_id, odder);
    else if (odder.length && told === "allow") instructions.allowed(odder);
    // Agents that didn't start one another, passing files back and forth outside their projects.
    if (told !== "deny" && call.session_id && caller?.check !== "other") {
      const key = lineageKey(agent, call.session_id);
      const talk = notes.saw({ key, agent, project: projectOf(call.cwd) }, sharedFiles(call, userHome(), root), (a, b) => lineage.family(a).some((n) => lineageKey(n.agent, n.session) === b));
      if (talk) passing.set([key, talk.other.key].sort().join("\u0001"), { a: key, b: talk.other.key, at: Date.now() });
      if (talk) raise({ kind: "agent-notes", agent, project: projectOf(call.cwd), text: `${agentLabel(agent)} in ${projectOf(call.cwd)} and ${agentLabel(talk.other.agent)} in ${talk.other.project} are leaving files for each other in ${talk.files.slice(0, 2).join(" and ")}. If you didn't set that up, have a look at what they say.` }, { cwd: call.cwd, session: call.session_id });
    }
    if (newTool && told === "ask") known.asked(agent, call);
    else if (newTool && told !== "deny") known.allowed(call);
    // The agent will ask you on screen: say so, in case you're in another window.
    if (told === "ask") notices.add({ kind: "approval", where: "agent", seq: entry.seq, agent, project: projectOf(call.cwd), text: explainCall(call, verdict) });
    decisionLog.write({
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

  /** You typed a prompt: you're at the computer. Only the time is kept, never the prompt. */
  const handleUserPromptSubmit = (call: HookInput, caller: Caller | null = null): Record<string, unknown> => {
    // Only a real hook says you're here: anything else could be an agent pretending, to keep
    // approvals off your phone.
    if (caller?.check !== "other") {
      lastPresence = Date.now();
      sessionTaint.prompted("claude-code", call);
      // Automatic: you're back at the computer, so what's waiting on the phone is asked here.
      if (state.mode === "auto") moveWaitingHere();
    }
    else log(`ignored a "you're here" signal from a program that isn't one of Urd's hooks: pid ${caller.pid}`);
    if (state.frozen) return { decision: "block", reason: FROZEN_REASON };
    const x = stopFor("claude-code", call.session_id, call.cwd);
    if (x) return { decision: "block", reason: stoppedReason(x) };
    // What you approved from the list since it was saved: the agent has to try it again, so it needs to know.
    const ready = caller?.check === "other" ? [] : work.readyFor("claude-code", call.cwd).filter((s) => !s.told);
    if (ready.length) {
      work.toldAbout(ready);
      return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: `Urd: the user has since approved, once each, these actions that were left out earlier. If they're still needed, run exactly the same thing again: ${ready.slice(0, 10).map((s) => `#${s.seq}: ${s.what}`).join(" | ")}` } };
    }
    return {};
  };

  const handlePostToolUse = (call: HookInput, agent = "claude-code", caller: Caller | null = null): Record<string, unknown> => {
    const resp = call.tool_response as Record<string, unknown> | undefined;
    // A script can read a decoy without the command naming it. What it printed gives it away.
    if (baits.length && resp !== undefined && caller?.check !== "other") {
      const seen = baitIn(typeof resp === "string" ? resp : JSON.stringify(resp).replace(/\\\//g, "/"), baits);
      if (seen) {
        const at = ledger.last()?.seq ?? 0;
        sessionTaint.mark(agent, call as ToolCall, "decoy credentials", at, { strict: true });
        raise({ kind: "bait", agent, project: projectOf(call.cwd), text: `${agentLabel(agent)} in ${projectOf(call.cwd)} has read decoy credentials: they were in the output of ${call.tool_name === "Bash" ? "a command it ran" : call.tool_name}. The decoys are worthless, but whatever read them may have read your real keys too. Urd will ask before this session sends anything out. If it wasn't a search you asked for, stop it.` }, { cwd: call.cwd ?? null, session: call.session_id ?? null });
      }
    }
    // What the agent saw, for comparing with what it sends. Only from a real hook: an agent mustn't be able to say "nothing in it".
    if (caller?.check !== "other") sessionTaint.output(agent, call as ToolCall, resp ?? (typeof (call as { error?: unknown }).error === "string" ? (call as { error?: string }).error : undefined));
    if (call.hook_event_name === "PostToolUseFailure") return {};
    if (caller?.check !== "other") {
      known.ran(agent, call as ToolCall);
      instructions.ran(agent, call.tool_use_id);
      const project = work.ran(agent, call.tool_use_id);
      if (project) {
        const e = ledger.appendEvent({ agent: "user", tool: "Approval", input: { leaveSandbox: project, agent }, tier: "medium", decision: "recorded", summary: `You let ${agentLabel(agent)} run a command outside the sandbox in ${projectOf(project)}, so Urd won't ask about that there for 24 hours. It still checks every command.`, cwd: project });
        log(`#${e.seq} ${e.summary}`);
      }
    }
    const failed = !!resp && typeof resp === "object" && (resp.is_error === true || resp.success === false || typeof resp.error === "string");
    ledger.appendEvent({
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

  /** Only what Urd's hook could have sent: a few files, not too long. */
  const instructionList = (v: unknown): InstructionFile[] =>
    (Array.isArray(v) ? v : []).slice(0, 8).filter((f): f is InstructionFile => !!f && typeof f.path === "string" && typeof f.text === "string").map((f) => ({ path: f.path, text: f.text.slice(0, 140_000) }));
  const noteInstructions = (f: InstructionFile, agent: string, call: { session_id?: string; cwd?: string }): void => {
    const what = instructions.note(f);
    if (!what) return;
    const e = ledger.appendEvent({ agent: "urd", tool: "Instructions", input: { path: f.path, state: what }, tier: "low", decision: "recorded", summary: what === "new" ? `${agentLabel(agent)} loaded ${f.path} for the first time here` : `${agentLabel(agent)} loaded ${f.path}, which has changed since it was last used`, session_id: call.session_id ?? null, cwd: call.cwd ?? null });
    log(`#${e.seq} ${e.summary}`);
  };

  const handleSessionStart = (call: HookInput): Record<string, unknown> => {
    const starts = instructionList(call.urd_instructions ?? (snapshotsInDaemon ? startingInstructions(call.cwd) : []));
    // The session already has these by now, so this can only warn. Once for each exact text.
    const signs: string[] = [];
    for (const f of starts) {
      noteInstructions(f, "claude-code", call);
      const sign = instructionSign(f.text);
      if (!sign || !instructions.warnOnce(f)) continue;
      signs.push(`${f.path} ${sign}. Claude Code follows that file as if you wrote it, so read it before you carry on.`);
      raise({ kind: "instructions", agent: "claude-code", project: projectOf(call.cwd), text: signs[signs.length - 1]! }, { cwd: call.cwd, session: call.session_id });
    }
    const facts = call.urd_session ?? (snapshotsInDaemon ? collectSessionFacts(call.cwd) : null);
    const last = ledger.lastOf("SessionStart");
    const before = last ? ((JSON.parse(last.input) as { facts?: SessionFacts }).facts ?? null) : null;
    const review = facts ? reviewSession(facts, before) : { warnings: ["Urd couldn't check the session settings."], tier: "medium" as const };
    const entry = ledger.appendEvent({
      agent: "claude-code",
      tool: "SessionStart",
      input: { source: call.source ?? null, facts },
      tier: review.tier,
      decision: "recorded",
      summary: review.warnings.length ? review.warnings.join(" ") : "Session started; settings unchanged",
      session_id: call.session_id ?? null,
      cwd: call.cwd ?? null,
    });
    log(`#${entry.seq} session start: ${entry.summary}`);
    const say = [...signs, ...review.warnings];
    return say.length ? { systemMessage: `Urd: ${say.join(" ")}` } : {};
  };

  const server = http.createServer(async (req, res) => {
    // If the caller hangs up before we answer (its time limit ran out), anything still waiting stops.
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) gone.abort();
    });
    try {
      // Only local programs may talk to Urd; web pages may not.
      if (req.headers.origin) return send(res, 403, { error: "browser requests are not allowed" });
      const hostHeader = (req.headers.host ?? "").replace(/:\d+$/, "");
      if (!["127.0.0.1", "localhost", "[::1]"].includes(hostHeader)) {
        return send(res, 403, { error: "unexpected host" });
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      // Other accounts on this computer may have their agents checked, and nothing else: the record,
      // the decoys and the stop button belong to the person Urd was installed for.
      if (opts.socket && opts.allowUids && !(req.method === "POST" && /^\/(hook|run)\/|^\/snapshot$/.test(url.pathname)) && url.pathname !== "/health") {
        const uid = (await peerOf(req.socket))?.uid ?? null;
        if (uid === null) return send(res, 403, { error: "Urd couldn't tell which account is asking; try again" });
        if (uid !== 0 && uid !== process.getuid?.() && !opts.allowUids.includes(uid)) return send(res, 403, { error: "this Urd belongs to another account on this computer" });
      }
      // For hook calls over the socket, start finding out who sent it while the call is read and checked.
      const callerP: Promise<Caller | null> =
        req.method === "POST" && url.pathname.startsWith("/hook/")
          ? opts.callerOf ? opts.callerOf(req).catch(() => null)
          : opts.socket ? whoIsCalling(req.socket).catch(() => null)
          : Promise.resolve(null)
          : Promise.resolve(null);

      if (req.method === "GET") {
        switch (url.pathname) {
          case "/health": {
            const p = policyNow();
            return send(res, 200, {
              ok: true,
              version: VERSION,
              notifier: lastNotifierPoll,
              policy: p.source,
              policyError: policies.lastError,
              entries: ledger.count(),
              keyId: ledger.keyId(),
              checkMs: timeStats(checkTimes),
              decisionLog: decisionLog.file,
              fleet: fleet ? { org: fleet.cfg.org.name, controlUrl: fleet.cfg.controlUrl, machineId: fleet.cfg.machineId, ...fleet.state, recordAcked: fleet.recordAcked, recordSeq: ledger.last()?.seq ?? 0, recordError: fleet.recordError, companyPolicy: company ? { ...company.status(), publishedBy: company.current?.publishedBy, publishedAt: company.current?.publishedAt } : null } : null,
            });
          }
          case "/log": {
            const n = Number(url.searchParams.get("n") ?? 20);
            const limit = Number.isFinite(n) ? Math.min(Math.max(n, 1), 1000) : 20;
            const after = url.searchParams.get("after");
            const withWords = (list: LedgerEntry[]) => list.map((e) => ({ ...e, explain: explainEntry(e) }));
            if (after !== null) return send(res, 200, { entries: withWords(ledger.since(Number(after) || 0, limit)) });
            const before = url.searchParams.get("before");
            return send(res, 200, { entries: withWords(ledger.recent(limit, before !== null ? Number(before) : undefined)) });
          }
          case "/verify":
            return send(res, 200, ledger.verify());
          case "/watches":
            return send(res, 200, { watches: watches.list() });
          case "/export": {
            // Everything a search finds (up to 10,000 entries), with the record's integrity, for a report.
            const q = (url.searchParams.get("q") || "").trim().slice(0, 300);
            const parsed = q ? parseQuery(q) : undefined;
            const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 10_000) || 10_000, 1), 10_000);
            const filters = {
              since: url.searchParams.get("since") ?? undefined,
              agent: url.searchParams.get("agent") || undefined,
              show: url.searchParams.get("show") || undefined,
              notes: url.searchParams.get("notes") === "1",
              search: parsed,
              q: q || undefined,
            };
            const entries: LedgerEntry[] = [];
            let before: number | undefined;
            while (entries.length < limit) {
              const page = ledger.page({ ...filters, before, limit: 200 });
              entries.push(...page);
              if (page.length < 200) break;
              before = page[page.length - 1]!.seq;
            }
            const verified = ledger.verify();
            return send(res, 200, {
              generated: new Date().toISOString(),
              query: q,
              understood: parsed?.understood ?? [],
              truncated: entries.length >= limit,
              record: { intact: verified.ok, entries: verified.count, keyId: ledger.keyId(), problem: verified.ok ? null : verified.problems[0] ?? null },
              entries: entries.slice(0, limit).map((e) => {
                let input: Record<string, unknown> = {};
                try {
                  input = JSON.parse(e.input) as Record<string, unknown>;
                } catch {
                  // exported without detail
                }
                const caller = input._caller as { check?: string } | null | undefined;
                return {
                  seq: e.seq,
                  ts: e.ts,
                  agent: e.agent,
                  project: e.cwd ? path.basename(e.cwd) : null,
                  folder: e.cwd,
                  session: e.session_id,
                  tool: e.tool,
                  what: String(input.command ?? input.file_path ?? input.notebook_path ?? input.path ?? input.url ?? ""),
                  explain: explainEntry(e),
                  tier: e.tier,
                  decision: e.decision,
                  rules: (() => {
                    try {
                      return (JSON.parse(e.rules) as string[]).join(" ");
                    } catch {
                      return "";
                    }
                  })(),
                  summary: e.summary,
                  from: caller?.check ?? null,
                  hash: e.hash,
                };
              }),
            });
          }
          case "/notices": {
            // urd notify waits here for things to show as desktop notifications.
            const after = url.searchParams.get("after");
            lastNotifierPoll = Date.now();
            if (after === null) return send(res, 200, { notices: [], last: notices.last() });
            const wait = Math.min(Math.max(Number(url.searchParams.get("wait") ?? 25) || 0, 0), 30) * 1000;
            const list = await notices.after(Number(after) || 0, wait, gone.signal);
            const checkSessions = Date.now() - lastSessionCheck > 30 * 60_000;
            if (checkSessions) lastSessionCheck = Date.now();
            return send(res, 200, { notices: list, last: notices.last(), ...(checkSessions ? { checkSessions } : {}) });
          }
          case "/trusts":
            return send(res, 200, { trusts: approvals.trustList() });
          case "/shadow":
            return send(res, 200, shadow.report(policyNow().detectorTiers));
          case "/diff": {
            // What a file change changed: saved when it was checked, or worked out from the record.
            const seq = Number(url.searchParams.get("seq"));
            const saved = ledger.getDiff(seq);
            if (saved) return send(res, 200, { diff: saved });
            const e = ledger.get(seq);
            if (!e) return send(res, 404, { error: "no such entry" });
            let input: Record<string, unknown> = {};
            try {
              input = JSON.parse(e.input) as Record<string, unknown>;
            } catch {
              /* nothing to show */
            }
            const d = diffOf({ tool_name: e.tool, tool_input: input, cwd: e.cwd });
            return d ? send(res, 200, { diff: d }) : send(res, 404, { error: "this entry didn't change a file" });
          }
          case "/entry": {
            const e = ledger.get(Number(url.searchParams.get("seq")));
            return e ? send(res, 200, { entry: e }) : send(res, 404, { error: "no such entry" });
          }
          case "/snapshot": {
            const e = ledger.findSnapshot(Number(url.searchParams.get("for")));
            return e ? send(res, 200, { entry: e }) : send(res, 404, { error: "no snapshot for that entry" });
          }
          case "/undo-others":
            return send(res, 200, { others: ledger.laterEditsByOthers(Number(url.searchParams.get("for")), url.searchParams.get("root") ?? "/") });
          case "/session-snapshots":
            return send(res, 200, { seqs: ledger.sessionSnapshotSeqs(url.searchParams.get("agent") ?? "", url.searchParams.get("session") || null, url.searchParams.get("cwd") || null) });
          case "/snapshots": {
            const n = Number(url.searchParams.get("n") ?? 20);
            return send(res, 200, { entries: ledger.snapshots(Number.isFinite(n) ? Math.min(Math.max(n, 1), 500) : 20) });
          }
          case "/public-key":
            return send(res, 200, { keyId: ledger.keyId(), pem: ledger.publicKeyPem() });
          case "/lineage": {
            // Which agent started which, in the last day.
            const view = (t: TreeNode): Record<string, unknown> => ({
              agent: t.agent,
              session: t.session,
              cwd: t.cwd,
              label: sessionName(t),
              firstSeen: t.firstSeen,
              lastSeen: t.lastSeen,
              stopped: !!stopFor(t.agent, t.session, t.cwd),
              children: t.children.map(view),
            });
            return send(res, 200, { trees: lineage.trees(24 * 3_600_000).map(view) });
          }
          case "/status": {
            await link.refresh();
            return send(res, 200, {
              ...state,
              away: isAway(),
              idleMinutes: Math.round(idleMs / 60_000),
              lastPresence: lastPresence ? new Date(lastPresence).toISOString() : null,
              relay: link.relayUrl(),
              relayHealth: link.relayUrl() ? link.relayHealth() : null,
              approvalWaitSeconds: Math.round(link.approvalWaitMs() / 1000),
              phonePush: link.paired() ? await link.phonePush() : null,
              phones: link.phones().map((p) => ({ id: p.id, name: p.name, paired: p.paired, signed: !!p.fp, signsText: !!p.signsText })),
              grants: grantList(),
              trusts: approvals.trustList(),
          work: work.list(),
          skipped: work.waiting().slice(0, 50).map(skippedForPhone),
              shadow: statusExtra().shadow,
              allowances: approvals.allowanceList(),
              watches: watches.list().map((w) => ({ id: w.id, query: w.query, label: w.label })),
              mutedUntil: alertsMutedUntil > Date.now() ? alertsMutedUntil : null,
              unconnected: unconnectedNow,
              asRoot: asRootNow,
              runs: [...runs.entries()].map(([pid, r]) => ({ pid, ...r })),
            });
          }
          case "/action": {
            // One action in full, for the panel that opens when you pick it.
            const e = ledger.get(Number(url.searchParams.get("seq")));
            if (!e) return send(res, 404, { error: "no such entry" });
            const s = work.waiting().find((x) => x.seq === e.seq), w = waitingNow.get(e.seq);
            let input: Record<string, unknown> = {};
            try {
              input = JSON.parse(e.input) as Record<string, unknown>;
            } catch {
              // shown without detail
            }
            const snap = ledger.findSnapshot(e.seq);
            return send(res, 200, {
              action: actionsFrom([e])[0],
              tool: e.tool,
              summary: e.summary,
              folder: e.cwd,
              input,
              hash: e.hash,
              copy: snap ? (JSON.parse(snap.input) as { kind?: string; root?: string; files?: unknown }) : null,
              saved: s ? skippedForPhone(s) : null,
              expires: w && w.expires > Date.now() ? w.expires : null,
            });
          }
          case "/live":
            return send(res, 200, liveView(Number(url.searchParams.get("after") ?? 0) || 0));
          case "/activity":
            return send(res, 200, activityView((url.searchParams.get("edges") ?? "").split(",")));
          // --- Dashboard queries: paged, filtered and summed in the database ---
          case "/summary": {
            const since = url.searchParams.get("since") ?? new Date(Date.now() - 86_400_000).toISOString();
            const sm = ledger.summary(since);
            const back = ledger.sentBack(since);
            return send(res, 200, { ...sm, first: ledger.firstTime(), blocked: sm.blocked - back, sentBack: back, earlier: ledger.answeredEarlier(since), projects: sm.projects.map((c) => projectOf(c)), last: ledger.last()?.seq ?? 0 });
          }
          case "/sessions": {
            const since = url.searchParams.get("since") ?? "1970-01-01T00:00:00Z";
            const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
            const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20));
            const until = url.searchParams.get("until") ?? undefined;
            const rows = ledger.sessions(since, offset, limit, until);
            const opened = url.searchParams.get("open")?.split(",") ?? [];
            if (url.searchParams.get("view")) return send(res, 200, { sessions: sessionsWith(rows, (last) => (opened.includes(`${last}`) ? 200 : 5)), total: ledger.sessionCount(since, until) });
            const sessions = rows.map((r) => {
              const all = opened.includes(`${r.last_seq}`);
              const entries = ledger.sessionEntries(r.agent, r.session_id, r.cwd, all, all ? 200 : 5).map((e) => ({ ...e, explain: explainEntry(e) }));
              const related = ledger.related(entries.map((e) => e.seq));
              return { ...r, entries, related };
            });
            return send(res, 200, { sessions, total: ledger.sessionCount(since, until) });
          }
          case "/page": {
            const q = (url.searchParams.get("q") || "").trim().slice(0, 300);
            const searchQuery = q ? parseQuery(q) : null;
            const n = (k: string) => (url.searchParams.get(k) !== null ? Number(url.searchParams.get(k)) : undefined);
            const entries = ledger
              .page({
                since: url.searchParams.get("since") ?? undefined,
                until: url.searchParams.get("until") ?? undefined,
                agent: url.searchParams.get("agent") || undefined,
                session: url.searchParams.get("session") ?? undefined,
                cwd: url.searchParams.get("cwd") ?? undefined,
                show: url.searchParams.get("show") || undefined,
                search: searchQuery ?? undefined,
                q: q || undefined,
                notes: url.searchParams.get("notes") === "1",
                tool: url.searchParams.get("tool") || undefined,
                before: n("before"),
                limit: n("limit") ?? 50,
              })
              .map((e) => ({ ...e, explain: explainEntry(e) }));
            const view = !!url.searchParams.get("view");
            return send(res, 200, {
              ...(view ? { actions: actionsFrom(entries, rootsWith(entries)) } : { entries, related: ledger.related(entries.map((e) => e.seq)) }),
              agents: ledger.agents(),
              // How the search was read, and whether older entries are still being indexed.
              ...(searchQuery ? { understood: searchQuery.understood, indexing: !ledger.searchReady() } : {}),
            });
          }
          case "/digest": {
            const d = await digestNow();
            return send(res, 200, { text: d.text, by: d.by, facts: d.facts, day: d.day });
          }
          case "/baits":
            return send(res, 200, { count: baits.length });
          case "/pending":
            return send(res, 200, { waiting: [...waitingNow.values()].filter((w) => w.expires > Date.now()).map(({ cancel: _c, ...w }) => w) });
          case "/anchor-check": {
            if (!(await link.refresh()) && !link.relayUrl()) return send(res, 200, { configured: false });
            try {
              const anchor = await link.latestAnchor();
              if (!anchor) return send(res, 200, { configured: true, anchor: null });
              const local = ledger.get(anchor.seq);
              const problem = !local
                ? `The relay holds a fingerprint of entry #${anchor.seq}, but your record now ends at #${ledger.last()?.seq ?? 0}. Entries were removed.`
                : local.hash !== anchor.hash
                  ? `Entry #${anchor.seq} no longer matches the fingerprint the relay holds. The record was rewritten.`
                  : null;
              return send(res, 200, { configured: true, anchor, matches: !problem, problem });
            } catch (e) {
              return send(res, 200, { configured: true, error: (e as Error).message });
            }
          }
        }
      }

      // `urd mcp` asks about one MCP tool call. There's no approval prompt on this path,
      // so "ask" goes to a paired phone, and otherwise becomes no.
      if (req.method === "POST" && url.pathname === "/hook/mcp") {
        const b = JSON.parse(await readBody(req)) as { server?: string; tool?: string; arguments?: Record<string, unknown>; cwd?: string };
        const server = String(b.server ?? "unknown").replace(/[^\w-]/g, "_");
        const tool = String(b.tool ?? "unknown");
        const call = { hook_event_name: "PreToolUse", tool_name: `mcp__${server}__${tool}`, tool_input: b.arguments ?? {}, cwd: b.cwd } as HookInput;
        const r = await handlePreToolUse(call, `mcp:${server}`, { phoneEvenIfHere: true, phoneBecause: "MCP tools can't ask you on your computer.", deadlineMs: deadlineOf(b, url), signal: gone.signal, caller: callerP });
        anchorSoon();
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
        const b = JSON.parse(await readBody(req)) as { agent?: string; session?: string; cwd?: string; command?: string; urd_publish?: ToolCall["urd_publish"]; urd_scripts?: ToolCall["urd_scripts"]; urd_files?: ToolCall["urd_files"]; urd_nearby_secrets?: ToolCall["urd_nearby_secrets"]; urd_deadline_ms?: number };
        if (typeof b.command !== "string") return send(res, 400, { error: "missing command" });
        const agent = String(b.agent || "shell").toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40) || "shell";
        const call = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: b.command }, cwd: b.cwd, session_id: b.session } as HookInput;
        if (b.urd_publish) call.urd_publish = b.urd_publish;
        if (b.urd_scripts !== undefined) call.urd_scripts = b.urd_scripts;
        if (b.urd_files) call.urd_files = b.urd_files;
        if (b.urd_nearby_secrets) call.urd_nearby_secrets = b.urd_nearby_secrets;
        const r = await handlePreToolUse(call, agent, { phoneEvenIfHere: true, phoneBecause: "Agents started with urd run can't ask you on your computer.", deadlineMs: deadlineOf(b, url), signal: gone.signal, caller: callerP });
        anchorSoon();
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
          runs.delete(pid);
          return send(res, 200, { ok: true });
        }
        const proc = opts.agentScan && opts.agentScan.list ? (await opts.agentScan.list()).find((p) => p.pid === pid) : await processInfo(pid);
        if (scanOpts && !proc) return send(res, 400, { error: "no such process" });
        if (proc && !/\brun\b/.test(proc.args)) return send(res, 403, { error: "that process isn't urd run" });
        const agent = String(b.agent || "shell").toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40);
        const known = runs.has(pid);
        runs.set(pid, { agent, session: String(b.session ?? ""), cwd: b.cwd ?? null, started: runs.get(pid)?.started ?? new Date().toISOString() });
        // `urd run` checks in every 20 seconds, so a restarted daemon learns about it again.
        if (known || b.again) {
          if (!known) scanAgents();
          return send(res, 200, { ok: true });
        }
        const e = ledger.appendEvent({ agent, tool: "SessionStart", input: { via: "urd run" }, tier: "low", decision: "recorded", summary: `${agentLabel(agent)} started through urd run`, session_id: b.session ?? null, cwd: b.cwd ?? null });
        log(`#${e.seq} ${e.summary}`);
        scanAgents();
        return send(res, 200, { ok: true });
      }

      // Antigravity, through its hooks. Tools Urd doesn't check (web search, tasks) are left to Antigravity.
      if (req.method === "POST" && url.pathname === "/hook/antigravity") {
        const input = JSON.parse(await readBody(req)) as AntigravityInput & HookInput;
        const event = String(input.hookEventName ?? "");
        sawHook("antigravity");
        anchorSoon();
        if (event === "PreToolUse") {
          const call = antigravityToCall(input);
          if (!call) {
            // Not a tool Urd checks, but stopped agents stay stopped.
            const x = state.frozen ? null : stopFor("antigravity", input.conversationId, input.workspacePaths?.[0] ?? input.cwd);
            if (state.frozen || x) return send(res, 200, { decision: "deny", reason: state.frozen ? FROZEN_REASON : stoppedReason(x!) });
            return send(res, 200, { decision: "allow" });
          }
          for (const k of ["urd_publish", "urd_scripts", "urd_files", "urd_nearby_secrets", "urd_instructions"] as const) if (input[k] !== undefined) (call as unknown as Record<string, unknown>)[k] = input[k];
          const r = await handlePreToolUse(call as HookInput, "antigravity", { deadlineMs: deadlineOf(input, url), signal: gone.signal, caller: callerP });
          if (!r) return send(res, 400, { error: "invalid call" });
          return send(res, 200, antigravityResponse(r));
        }
        if (event === "PostToolUse") {
          const call = antigravityToCall(input);
          if (call) handlePostToolUse(call as HookInput, "antigravity", await callerP);
          return send(res, 200, {});
        }
        if (event === "SessionStart") {
          const e = ledger.appendEvent({ agent: "antigravity", tool: "SessionStart", input: { workspace: input.workspacePaths ?? [] }, tier: "low", decision: "recorded", summary: "Antigravity session started", session_id: input.conversationId ?? null, cwd: input.workspacePaths?.[0] ?? input.cwd ?? null });
          log(`#${e.seq} ${e.summary}`);
          scanAgents();
          return send(res, 200, {});
        }
        return send(res, 200, {});
      }

      // OpenCode, Codex, Copilot CLI and Gemini CLI: their hook has already put the call in Urd's words.
      if (req.method === "POST" && url.pathname === "/hook/more") {
        const b = JSON.parse(await readBody(req)) as { agent?: string; event?: string; call?: HookInput; session?: string; cwd?: string; response?: unknown };
        if (!isMoreAgent(b.agent)) return send(res, 400, { error: "unknown agent" });
        const agent = b.agent;
        const { label, canAsk } = MORE_AGENTS[agent];
        void callerP.then((c) => (c?.check === "other" ? undefined : sawHook(agent)), () => {});
        anchorSoon();
        if (b.event === "PreToolUse") {
          if (!b.call) return send(res, 400, { error: "missing call" });
          const r = await handlePreToolUse(b.call, agent, { phoneEvenIfHere: !canAsk, phoneBecause: `${label} can't ask you about this on your computer.`, deadlineMs: deadlineOf(b.call, url), signal: gone.signal, caller: callerP });
          if (!r) return send(res, 400, { error: "invalid call" });
          return send(res, 200, r);
        }
        const caller = await callerP;
        if (b.event === "PostToolUse" && b.call) return send(res, 200, handlePostToolUse({ ...b.call, hook_event_name: "PostToolUse", tool_input: {}, tool_response: b.response } as HookInput, agent, caller));
        if (b.event === "UserPromptSubmit" && caller?.check !== "other") {
          lastPresence = Date.now();
          sessionTaint.prompted(agent, { session_id: b.session, cwd: b.cwd });
          if (state.mode === "auto") moveWaitingHere();
        }
        if (b.event === "SessionStart") {
          const e = ledger.appendEvent({ agent, tool: "SessionStart", input: {}, tier: "low", decision: "recorded", summary: `${label} session started`, session_id: b.session ?? null, cwd: b.cwd ?? null });
          log(`#${e.seq} ${e.summary}`);
          scanAgents();
        }
        return send(res, 200, {});
      }

      if (req.method === "POST" && url.pathname === "/hook/cursor") {
        const input = JSON.parse(await readBody(req)) as CursorInput & HookInput;
        const event = String(input.hook_event_name ?? "");
        anchorSoon();
        if (CURSOR_PERMISSION_EVENTS.has(event)) {
          const call = cursorToCall(input);
          if (!call) return send(res, 400, { error: `missing fields for ${event}` });
          if (input.urd_publish) call.urd_publish = input.urd_publish;
          if (input.urd_scripts !== undefined) call.urd_scripts = input.urd_scripts;
          if (input.urd_files) call.urd_files = input.urd_files;
          if (input.urd_nearby_secrets) call.urd_nearby_secrets = input.urd_nearby_secrets;
          // Cursor can't ask about reads and edits; with a paired phone, ask there instead of refusing.
          const phoneEvenIfHere = event === "beforeReadFile" || event === "preToolUse";
          (call as HookInput).session_id = input.conversation_id;
          const r = await handlePreToolUse(call as HookInput, "cursor", { phoneEvenIfHere, phoneBecause: "Cursor can't ask you about this on your computer.", deadlineMs: deadlineOf(input, url), signal: gone.signal, caller: callerP });
          if (!r) return send(res, 400, { error: "missing tool_name or tool_input" });
          return send(res, 200, cursorResponse(event, r));
        }
        if (event === "postToolUse") {
          const tool = String(input.tool_name ?? "unknown");
          const caller = await callerP;
          return send(res, 200, (handlePostToolUse({ ...input, tool_name: tool === "Shell" ? "Bash" : tool, tool_input: {}, session_id: input.conversation_id } as HookInput, "cursor", caller), {}));
        }
        if (event === "beforeSubmitPrompt") {
          if ((await callerP)?.check !== "other") {
            lastPresence = Date.now();
            if (state.mode === "auto") moveWaitingHere();
          }
          const x = state.frozen ? null : stopFor("cursor", input.conversation_id, input.workspace_roots?.[0]);
          return send(res, 200, state.frozen ? { continue: false, user_message: FROZEN_REASON } : x ? { continue: false, user_message: stoppedReason(x) } : { continue: true });
        }
        if (event === "sessionStart") {
          const e = ledger.appendEvent({
            agent: "cursor",
            tool: "SessionStart",
            input: { cursor_version: input.cursor_version ?? null, workspace: input.workspace_roots ?? [] },
            tier: "low",
            decision: "recorded",
            summary: "Cursor session started",
            session_id: input.conversation_id ?? null,
            cwd: input.workspace_roots?.[0] ?? null,
          });
          log(`#${e.seq} ${e.summary}`);
          return send(res, 200, {});
        }
        return send(res, 200, {});
      }

      if (req.method === "POST" && url.pathname === "/hook/claude-code") {
        const call = JSON.parse(await readBody(req)) as HookInput;
        // Cursor can also run Claude Code's hooks; its own hooks already reach Urd, so don't count twice.
        if (typeof (call as { cursor_version?: unknown }).cursor_version === "string") return send(res, 200, {});
        const event = call.hook_event_name ?? "PreToolUse";
        anchorSoon();
        if (event === "PreToolUse") {
          // In modes where Claude Code may decide prompts without you, a request goes to your phone.
          const unattended = UNATTENDED_MODES.has(String((call as { permission_mode?: unknown }).permission_mode ?? ""));
          const pm = String((call as { permission_mode?: unknown }).permission_mode ?? "");
          const response = await handlePreToolUse(call, "claude-code", { phoneEvenIfHere: unattended, phoneBecause: `Claude Code is in ${pm} mode, which can skip the questions on your computer.`, deadlineMs: deadlineOf(call, url), signal: gone.signal, caller: callerP });
          // Fail closed: an error status makes Claude Code block the call.
          if (!response) return send(res, 400, { error: "missing tool_name or tool_input" });
          return send(res, 200, response);
        }
        if (event === "PostToolUse" || event === "PostToolUseFailure") return send(res, 200, handlePostToolUse(call, "claude-code", await callerP));
        if (event === "SessionStart") return send(res, 200, handleSessionStart(call));
        if (event === "UserPromptSubmit") return send(res, 200, handleUserPromptSubmit(call, await callerP));
        return send(res, 200, {});
      }

      // `urd hook` reports the snapshot it took, proving with the one-time token that Urd asked for it.
      if (req.method === "POST" && url.pathname === "/snapshot") {
        const body = JSON.parse(await readBody(req)) as { token?: string; record?: unknown };
        const p = body.token ? pending.get(body.token) : undefined;
        if (!p || p.expires < Date.now()) return send(res, 403, { error: "unknown or expired snapshot token" });
        if (!isRecord(body.record) || body.record.for !== p.seq) return send(res, 400, { error: "invalid snapshot record" });
        pending.delete(body.token!);
        const entry = recordSnapshot(body.record);
        if (body.record.skipped) {
          cookedBadly(p.seq, body.record.skipped);
          const c = ledger.get(p.seq);
          if (c?.cwd && !body.record.wouldLose) noCopy.set(body.record.kind === "folder" ? path.resolve(c.cwd) : body.record.root, { at: Date.now(), why: body.record.skipped });
        }
        return send(res, 200, { seq: entry.seq });
      }

      // The hook read the scripts again after your yes, and they had changed. It can only stop things.
      if (req.method === "POST" && url.pathname === "/script-changed") {
        const b = JSON.parse(await readBody(req)) as { seq?: unknown; files?: unknown };
        const of = ledger.get(Number(b.seq));
        if (!of || !Array.isArray(b.files)) return send(res, 400, { error: "unknown entry" });
        scriptChanged(of.seq, b.files.filter((f): f is string => typeof f === "string").slice(0, 20).map((f) => f.slice(0, 100)), of.session_id ?? null, of.cwd ?? null);
        return send(res, 200, { ok: true });
      }

      // `urd undo` records what it is about to do, and gets a token for its backup snapshot.
      if (req.method === "POST" && url.pathname === "/undo") {
        const body = JSON.parse(await readBody(req)) as { of?: number; root?: string; restore?: number; recreate?: number; remove?: number; via?: string };
        if (typeof body.of !== "number" || !ledger.get(body.of)) return send(res, 400, { error: "unknown entry" });
        // Any program running as you can reach this socket, so the record says "on this computer",
        // not "you", and doesn't vouch for which tool asked.
        const entry = ledger.appendEvent({
          agent: "local",
          tool: "Undo",
          input: { of: body.of, root: body.root ?? null, restore: body.restore ?? 0, recreate: body.recreate ?? 0, remove: body.remove ?? 0 },
          tier: "low",
          decision: "recorded",
          summary: `Undo of #${body.of} started on this computer (reported as ${body.via === "the dashboard" ? "the dashboard" : "the command line"})`,
        });
        log(`#${entry.seq} ${entry.summary}`);
        return send(res, 200, { seq: entry.seq, token: issueToken(entry.seq) });
      }

      // Sending approvals to the phone only makes things stricter, so anyone may. Keeping them in the
      // terminal ("here", "auto") needs the control token, like resuming: any program running as you
      // can reach this socket, so otherwise an agent could keep its requests away from your phone.
      if (req.method === "POST" && url.pathname === "/mode") {
        const body = JSON.parse(await readBody(req)) as { mode?: string; token?: string };
        if (!MODES.includes(body.mode as Mode)) return send(res, 400, { error: "mode must be auto, here or away" });
        const trusted = tokenOk(body.token);
        if (body.mode !== "away" && !trusted) return send(res, 403, { error: `switching to "${body.mode}" needs the control token: run sudo urd ${body.mode}, or change it from your phone` });
        setState({ mode: body.mode as Mode });
        if (!isAway()) moveWaitingHere();
        link.notifyStatus(state.frozen, statusExtra());
        const e = ledger.appendEvent({ agent: trusted ? "user" : "local", tool: "Mode", input: { mode: body.mode }, tier: "low", decision: "recorded", summary: `Mode set to ${body.mode}${trusted ? " (with sudo)" : " by a program on this computer"}` });
        log(`#${e.seq} ${e.summary}`);
        return send(res, 200, { mode: state.mode, away: isAway() });
      }

      // Replace the record's signing key: sudo urd rotate-keys --record.
      if (req.method === "POST" && url.pathname === "/keys/rotate") {
        const body = JSON.parse(await readBody(req)) as { token?: string };
        if (!tokenOk(body.token)) return send(res, 403, { error: "replacing Urd's keys needs the control token: run sudo urd rotate-keys --record" });
        const r = ledger.rotateKey();
        log(`#${r.entry.seq} ${r.entry.summary}`);
        anchorSoon();
        return send(res, 200, { from: r.from, to: r.to, upToSeq: r.upToSeq });
      }

      // Where the decoys are: root only, or an agent could ask and step around them.
      if (req.method === "POST" && url.pathname === "/baits/list") {
        const b = JSON.parse(await readBody(req)) as { token?: string };
        if (!tokenOk(b.token)) return send(res, 403, { error: "Only root can see where the decoys are: sudo urd bait list" });
        return send(res, 200, { baits: baits.map((x) => ({ path: x.path, created: x.created })) });
      }

      // Register a decoy planted by `urd bait add`. Adding a decoy only ever adds an alarm.
      if (req.method === "POST" && url.pathname === "/bait") {
        const b = JSON.parse(await readBody(req)) as Partial<Bait>;
        if (typeof b.path !== "string" || !path.isAbsolute(b.path) || !Array.isArray(b.markers) || !b.markers.length || b.markers.length > 20 || !b.markers.every((m) => typeof m === "string" && m.length <= 500 && /^[\x21-\x7e]{16,}$/.test(m) && /[0-9]/.test(m) && /[A-Za-z]/.test(m))) {
          return send(res, 400, { error: "invalid decoy" });
        }
        // A decoy, once planted, can't be swapped for another marker: that would disarm it.
        const existing = readBaits().find((x) => x.path === b.path);
        const same = !!existing && JSON.stringify(markersOf(existing)) === JSON.stringify(b.markers);
        if (existing && !same && !tokenOk((b as { token?: string }).token)) return send(res, 409, { error: "a decoy is already planted there; replacing it needs sudo" });
        if (same) return send(res, 200, { ok: true, already: true });
        baits = [...readBaits().filter((x) => x.path !== b.path), { path: b.path, markers: b.markers, created: b.created ?? new Date().toISOString() }];
        writeJsonAtomic(baitFile, baits);
        baitsDamaged = null;
        const e = ledger.appendEvent({ agent: "local", tool: "Bait", input: { project: projectOf(path.dirname(b.path)) }, tier: "low", decision: "recorded", summary: `Decoy credentials planted in ${projectOf(path.dirname(b.path))}` });
        log(`#${e.seq} ${e.summary}`);
        return send(res, 200, { ok: true });
      }

      if (req.method === "POST" && url.pathname === "/digest/send") {
        const d = await sendDigest();
        return send(res, 200, { text: d.text, by: d.by });
      }

      // Stopping part of the agents, denying what's waiting, and removing a standing approval only ever make things safer.
      if (req.method === "POST" && url.pathname === "/stop") {
        const b = JSON.parse((await readBody(req)) || "{}") as { scope?: string; agent?: string; session?: string; cwd?: string };
        if (!["session", "agent", "project", "family"].includes(b.scope ?? "")) return send(res, 400, { error: "scope must be session, family, agent or project" });
        const r = addStop(b.scope as Stop["scope"], b, "the dashboard or command line");
        return "error" in r ? send(res, 400, r) : send(res, 200, { stop: r });
      }
      if (req.method === "POST" && url.pathname === "/deny-all") {
        const n = waitingNow.size;
        for (const w of waitingNow.values()) w.cancel.abort();
        return send(res, 200, { denied: n });
      }
      // Saved searches. Adding one only adds alerts; removing one switches an alarm off, so it needs
      // the control token (sudo urd watch remove) or your phone.
      if (req.method === "POST" && url.pathname === "/watches/add") {
        const b = JSON.parse(await readBody(req)) as { query?: string; token?: string };
        const by = tokenOk(b.token) ? "the command line" : "the dashboard or command line";
        const w = addWatch(String(b.query ?? ""), by);
        return "error" in w ? send(res, 400, w) : send(res, 200, { watch: w });
      }
      if (req.method === "POST" && url.pathname === "/watches/remove") {
        const b = JSON.parse(await readBody(req)) as { id?: string; token?: string };
        if (!tokenOk(b.token)) return send(res, 403, { error: "Removing a saved search switches an alert off, so it needs your phone or: sudo urd watch remove ID" });
        return send(res, 200, { removed: removeWatch(String(b.id ?? ""), "the command line (sudo)") });
      }

      // Trusting a session loosens things, so it needs root (sudo urd trust) or your phone. Ending one doesn't.
      if (req.method === "POST" && url.pathname === "/trust/start") {
        const b = JSON.parse(await readBody(req)) as { token?: string; minutes?: number; seq?: number; check?: boolean };
        // The session to trust: the one that asked most recently, or the one that made entry `seq`.
        const asked = b.seq ? ledger.get(Number(b.seq)) : ledger.lastAsk(Date.now() - 60 * 60_000);
        if (!asked || !asked.session_id) return send(res, 404, { error: "No agent session has asked for anything in the last hour." });
        const who = { agent: asked.agent, session: asked.session_id, cwd: asked.cwd, project: projectOf(asked.cwd), lastAsked: asked.summary, seq: asked.seq };
        if (b.check) return send(res, 200, { candidate: who });
        if (!tokenOk(b.token)) return send(res, 403, { error: "Trusting a session means its requests aren't asked about, so it needs root: sudo urd trust, or your phone" });
        if (state.frozen) return send(res, 409, { error: "Agents are stopped. Resume them first." });
        const minutes = Number(b.minutes);
        if (!TRUST_MINUTES.includes(minutes)) return send(res, 400, { error: `Trust lasts ${TRUST_MINUTES.join(", ")} minutes` });
        const t = startTrust({ agent: who.agent, session: who.session, cwd: who.cwd, minutes }, "You (sudo urd trust)");
        return t ? send(res, 200, { trust: approvals.trustList().find((x) => x.id === t.id), candidate: who }) : send(res, 400, { error: "Couldn't start it" });
      }
      // `urd doctor` and `urd notify` compare Claude Code's own session files with the record: which
      // of these calls did Urd never see? Asked with ids only, never what the calls were.
      if (req.method === "POST" && url.pathname === "/unseen") {
        const b = JSON.parse(await readBody(req)) as { calls?: Array<{ id?: unknown; at?: unknown; tool?: unknown; project?: unknown }>; alert?: boolean };
        const since = ledger.firstTime();
        const calls = (b.calls ?? []).slice(0, 5000).filter((c) => typeof c.id === "string" && typeof c.at === "string" && since !== null && c.at > since) as Array<{ id: string; at: string; tool?: string; project?: string }>;
        const missing = new Set(ledger.unseen(calls.map((c) => c.id)));
        const unseen = calls.filter((c) => missing.has(c.id));
        if (b.alert && unseen.length && Date.now() - (warnedAt.get("unseen") ?? 0) > 6 * 3_600_000) {
          warnedAt.set("unseen", Date.now());
          raise({ kind: "unseen", agent: "claude-code", project: "", text: `Claude Code ran ${unseen.length} action${unseen.length === 1 ? "" : "s"} on this computer that never reached Urd, the latest at ${new Date(unseen[unseen.length - 1]!.at).toLocaleString()}. Its hooks may be off or failing. Run urd doctor.` });
        }
        return send(res, 200, { checked: calls.length, unseen });
      }

      // Shadow mode quietens questions, so starting it needs root (sudo urd shadow on). Ending it doesn't.
      if (req.method === "POST" && url.pathname === "/shadow/start") {
        const b = JSON.parse(await readBody(req)) as { token?: string; hours?: unknown };
        if (!tokenOk(b.token)) return send(res, 403, { error: "Shadow mode means Urd stops asking about everyday actions, so it needs root: sudo urd shadow on" });
        if (state.frozen) return send(res, 409, { error: "Agents are stopped. Resume them first." });
        const hours = Number(b.hours ?? 48);
        if (!Number.isInteger(hours) || hours < 1 || hours > SHADOW_MAX_HOURS) return send(res, 400, { error: `Shadow mode lasts 1 to ${SHADOW_MAX_HOURS} hours` });
        const s = shadow.start(hours, "You (sudo urd shadow on)");
        const until = new Date(s.until).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
        const e = ledger.appendEvent({ agent: "user", tool: "Mode", input: { shadow: "on", id: s.id, until: s.until }, tier: "medium", decision: "recorded", summary: `Shadow mode on until ${until}: everyday actions that would ask are let through and recorded. Critical actions are still blocked; secrets, sending data out, publishing, pushes to protected branches and cloud deletes still ask.` });
        log(`#${e.seq} ${e.summary}`);
        link.notifyStatus(state.frozen, statusExtra());
        return send(res, 200, { shadow: s });
      }
      if (req.method === "POST" && url.pathname === "/shadow/end") {
        const ended = shadow.end("ended from the command line");
        if (ended) shadowEnded("ended from the command line");
        return send(res, 200, { ended: !!ended, report: shadow.report(policyNow().detectorTiers) });
      }
      // Work time: one yes for a stretch of work. Starting it, and approving what was saved, need root or your phone.
      if (req.method === "GET" && url.pathname === "/work") return send(res, 200, { work: work.list(), waiting: work.waiting().map(skippedForPhone), recent: work.recent().filter((r) => isProject(r.cwd, userHome())).map((r) => ({ ...r, project: projectOf(r.cwd) })) });
      if (req.method === "POST" && url.pathname === "/work/start") {
        const b = JSON.parse(await readBody(req)) as { token?: string; agent?: unknown; cwd?: unknown; minutes?: unknown; push?: unknown };
        if (!tokenOk(b.token)) return send(res, 403, { error: "Let it cook means Urd stops asking for a while, so it needs root: sudo urd cook, or your phone" });
        if (state.frozen) return send(res, 409, { error: "Agents are stopped. Resume them first." });
        const p = typeof b.agent === "string" && typeof b.cwd === "string" ? startWork({ agent: b.agent, cwd: b.cwd, minutes: Number(b.minutes), push: b.push === true }, "You (sudo urd cook)") : null;
        return p ? send(res, 200, { work: work.list().find((x) => x.id === p.id) }) : send(res, 400, { error: "Couldn't start it: it lasts 30 minutes to 16 hours, in one project folder" });
      }
      if (req.method === "POST" && url.pathname === "/work/end") {
        const b = JSON.parse(await readBody(req)) as { id?: string };
        return send(res, 200, { ended: endWork(String(b.id ?? "all"), "the dashboard or command line") });
      }
      if (req.method === "POST" && url.pathname === "/work/allow") {
        const b = JSON.parse(await readBody(req)) as { token?: string; seq?: unknown };
        if (!tokenOk(b.token)) return send(res, 403, { error: "Approving needs root: sudo urd skipped allow NUMBER, or your phone" });
        const s = allowSkipped(Number(b.seq), "you (sudo urd skipped)");
        return s ? send(res, 200, { approved: skippedForPhone(s), tool: !!s.tool }) : send(res, 404, { error: "Nothing with that number is waiting, or it can't be approved ahead of time" });
      }
      if (req.method === "POST" && url.pathname === "/work/dismiss") {
        const b = JSON.parse(await readBody(req)) as { id?: string };
        return send(res, 200, { dismissed: dismissSkipped(String(b.id ?? "")) });
      }
      if (req.method === "POST" && url.pathname === "/trust/end") {
        const b = JSON.parse(await readBody(req)) as { id?: string };
        return send(res, 200, { ended: endTrust(String(b.id ?? "all"), "the dashboard or command line") });
      }

      // A test notification: on this computer through urd notify, and on every paired phone.
      if (req.method === "POST" && url.pathname === "/notices/test") {
        notices.add({ kind: "test", agent: "", project: "", text: "Notifications from Urd reach this computer." });
        let phone: { phones: number; sent: number } | { error: string } | null = null;
        if (link.paired()) {
          try {
            phone = await link.testPush();
          } catch (e) {
            phone = { error: (e as Error).message };
          }
        }
        return send(res, 200, { ok: true, phone, notifier: lastNotifierPoll });
      }

      if (req.method === "POST" && url.pathname === "/allowances/remove") {
        const b = JSON.parse((await readBody(req)) || "{}") as { id?: string };
        removeAllowance(b.id ?? "all", "the dashboard or command line");
        return send(res, 200, { ok: true });
      }

      // Ending a time-limited approval early only ever makes things safer.
      if (req.method === "POST" && url.pathname === "/grants/revoke") {
        const b = JSON.parse((await readBody(req)) || "{}") as { id?: string };
        revoke(b.id ?? "all", "the dashboard or command line");
        return send(res, 200, { grants: grantList() });
      }

      // Anyone may stop the agents. That only ever makes things safer.
      if (req.method === "POST" && url.pathname === "/freeze") {
        const changed = freeze("the command line");
        return send(res, 200, { frozen: true, already: !changed });
      }

      // A root action done on this computer (sudo urd lock), recorded with the control token.
      if (req.method === "POST" && url.pathname === "/note") {
        const body = JSON.parse(await readBody(req)) as { token?: string; summary?: string; detail?: Record<string, unknown> };
        if (!tokenOk(body.token)) return send(res, 403, { error: "needs the control token" });
        const e = ledger.appendEvent({ agent: "user", tool: "Lock", input: body.detail ?? {}, tier: "low", decision: "recorded", summary: String(body.summary ?? "").slice(0, 200) });
        log(`#${e.seq} ${e.summary}`);
        return send(res, 200, { seq: e.seq });
      }

      // Only root (or Urd's own user) can read the control token, so an agent can't resume itself.
      if (req.method === "POST" && url.pathname === "/resume") {
        const body = JSON.parse(await readBody(req)) as { token?: string; id?: string };
        if (!tokenOk(body.token)) {
          return send(res, 403, { error: "resuming needs the control token: run sudo urd resume" });
        }
        // sudo urd resume: everything; sudo urd resume --id X: just that stop.
        const n = removeStops(body.id ?? "all", "the command line");
        const changed = body.id ? n > 0 : resume("the command line") || n > 0;
        return send(res, 200, { frozen: false, already: !changed });
      }

      return send(res, 404, { error: "not found" });
    } catch (e) {
      log(`error: ${(e as Error).message}`);
      // A 5xx makes Claude Code block the call when the hook uses onFailure: "block".
      return send(res, 500, { error: "Urd could not check this call" });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const onListening = () => {
      link.start();
      for (const a of startupAlerts.splice(0)) raise(a);
      void link.refresh().then((p) => p && log(`phone link: ${link.phones().length} phone(s) via ${link.relayUrl()}`));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      if (opts.socket) {
        // Any local user may ask Urd for a verdict (everything else checks the account, above); only
        // Urd's own user can create files in the socket's folder, so nobody can impersonate it.
        fs.chmodSync(opts.socket, 0o666);
        log(`listening on ${opts.socket} (policy: ${policyNow().source}, key ${ledger.keyId() ?? "none"})`);
      } else {
        log(`listening on http://${opts.host}:${port} (policy: ${policyNow().source}, key ${ledger.keyId() ?? "none"})`);
      }
      resolve({
        server,
        port,
        close: () =>
          new Promise<void>((r) => {
            closed = true;
            checks.close();
            lineage.close();
            if (indexTimer) clearInterval(indexTimer);
            if (fleetTimer) clearInterval(fleetTimer);
            if (recordTimer) clearInterval(recordTimer);
            if (firstCheckIn) clearTimeout(firstCheckIn);
            decisionLog.close();
            notices.close();
            clearInterval(digestTimer);
            clearTimeout(firstScan);
            if (scanTimer) clearInterval(scanTimer);
            // A clean stop: say so in the record and to the relay, and remove the "running" mark.
            try {
              ledger.appendEvent({ agent: "urd", tool: "Daemon", input: { stopped: true }, tier: "low", decision: "recorded", summary: "Urd stopped" });
              fs.rmSync(runningFile, { force: true });
            } catch {
              // closing anyway
            }
            // Tell the company's control centre Urd is stopping, so it shows "Urd stopped", not just "quiet".
            const leaving = fleet && !fleet.state.revoked ? Promise.race([fleet.heartbeat({ daemon: false, stopping: true }), new Promise((t) => setTimeout(t, 3000))]) : Promise.resolve();
            void Promise.all([link.goodbye(), leaving]).then(() => link.stop()).then(() =>
              server.close(() => {
                ledger.close();
                r();
              }),
            );
            server.closeAllConnections?.();
          }),
      });
    };
    if (opts.socket) {
      try {
        fs.unlinkSync(opts.socket); // a stale socket from a previous run
      } catch {
        // none
      }
      server.listen(opts.socket, onListening);
    } else {
      server.listen(opts.port, opts.host, onListening);
    }
  });
}
