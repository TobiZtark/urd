import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AlertWatcher } from "./advisor.js";
import { CheckPool } from "./checkPool.js";
import { sandboxStatus } from "./claudeSandbox.js";
import { CompanyPolicyStore } from "./companyPolicy.js";
import { companyControl } from "./daemon/company.js";
import { startAlerts } from "./daemon/alerts.js";
import { Approvals } from "./daemon/approvals.js";
import { type Caller, peerOf, whoIsCalling } from "./daemon/caller.js";
import type { Asked, Daemon, DaemonOptions, HookInput, RunningDaemon } from "./daemon/context.js";
import { DecisionLog } from "./daemon/decisionLog.js";
import { send } from "./daemon/http.js";
import { InstructionsSeen } from "./daemon/instructionsSeen.js";
import { KnownTools } from "./daemon/knownTools.js";
import { Lineage, type LineageNode } from "./daemon/lineage.js";
import { liveViews } from "./daemon/liveView.js";
import { Notes } from "./daemon/notes.js";
import { Notices } from "./daemon/notices.js";
import { startLookout } from "./daemon/lookout.js";
import { watchOtherAgents } from "./daemon/otherAgents.js";
import { ending } from "./daemon/ending.js";
import { laterControl } from "./daemon/later.js";
import { otherEvents } from "./daemon/otherEvents.js";
import { connectPhone } from "./daemon/phoneCommands.js";
import { PolicyHolder } from "./daemon/policyHolder.js";
import { checkCalls } from "./daemon/preToolUse.js";
import { RecordReader } from "./daemon/recordReader.js";
import { RecordViews } from "./daemon/recordViews.js";
import { controlRoutes } from "./daemon/routesControl.js";
import { hookRoutes } from "./daemon/routesHooks.js";
import { readRoutes } from "./daemon/routesRead.js";
import { who } from "./daemon/rules.js";
import { standingYes } from "./daemon/standing.js";
import { type DaemonState, ensureControlToken, readState, writeState } from "./daemon/state.js";
import { stopsAndWatches } from "./daemon/stops.js";
import { Watches } from "./daemon/watches.js";
import { WorkTime } from "./daemon/work.js";
import { relayAppOf } from "./detectors.js";
import { type FileDiff, diffForCall, diffSummary } from "./diff.js";
import { agentLabel, projectOf } from "./explain.js";
import { policyKeyFor, readFleet } from "./fleet.js";
import { Ledger } from "./ledger.js";
import { matchesAny, policyPath, resolveFrom, urdHome, userHome } from "./paths.js";
import { type Policy, builtInTiers, notSecret } from "./policy.js";
import { SessionTaint } from "./sessionRisk.js";
import { Shadow } from "./shadow.js";

export { claudeCodeResponse, describeCall, snapshotNeeded, snapshotSummary } from "./daemon/calls.js";
export { controlTokenPath, MODES, readState, statePath, type DaemonState, type Mode, type Stop } from "./daemon/state.js";
export type { DaemonOptions, RunningDaemon } from "./daemon/context.js";
export { VERSION } from "./version.js";

export function startDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  // What the parts below share. Each adds its own to it, in this order.
  const core = { opts } as Daemon;
  const log = opts.log ?? ((l: string) => process.stderr.write(`[urd] ${l}\n`));
  core.log = log;
  const policies = new PolicyHolder(opts.policyFile ?? policyPath(), log);
  core.policies = policies;
  // Checks run off this thread with a time limit, so one slow check can't hold up every agent.
  const checks = new CheckPool(opts.checkWorkers ?? 2, opts.checkLimitMs, log);
  core.checks = checks;
  const checkTimes: number[] = [];
  core.checkTimes = checkTimes;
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
  core.notices = notices;

  const decisionLog = new DecisionLog(opts.decisionLogFile ?? path.join(opts.dataDir ?? opts.keyDir ?? urdHome(), "decisions.jsonl"));
  core.decisionLog = decisionLog;
  const ledger = new Ledger(opts.ledgerFile, { keyDir: opts.keyDir ?? urdHome() });
  core.ledger = ledger;
  // What the dashboard and phone show from the record: small looks here, long ones in a worker.
  const views = new RecordViews(ledger);
  core.views = views;
  const record = new RecordReader(opts.ledgerFile, ledger, log);
  core.record = record;
  const snapshotsInDaemon = opts.snapshotsInDaemon ?? !opts.socket;
  core.snapshotsInDaemon = snapshotsInDaemon;
  const dataDir = opts.dataDir ?? opts.keyDir ?? urdHome();
  core.dataDir = dataDir;
  // Joined to a company: its signed policy is added to yours as minimums.
  const fleetCfg = readFleet(dataDir);
  core.fleetCfg = fleetCfg;
  const company = fleetCfg ? new CompanyPolicyStore(dataDir, fleetCfg.org, () => policyKeyFor(dataDir, fleetCfg), log) : null;
  core.company = company;
  // The policy in force, with the Fly.io app running Urd's relay (changing it from an agent is
  // tampering). The same object comes back until something changes, so the check workers reuse it.
  let sandboxSeen = { at: 0, on: false, any: false };
  let derived: { base: Policy; app: string | null; sandboxOn: boolean; sandboxed: boolean; p: Policy } | null = null;
  const policyNow = (): Policy => {
    const base = company ? company.mergeInto(policies.get(), builtInTiers()) : policies.get();
    let app: string | null = null;
    try {
      app = relayAppOf(core.link.relayUrl());
    } catch {
      app = null; // not set up yet
    }
    if (Date.now() - sandboxSeen.at > 5000) {
      // Strict: Claude Code never leaves it, so there's nothing to ask.
      const s = sandboxStatus();
      sandboxSeen = { at: Date.now(), on: s.on && !s.strict, any: s.on };
    }
    const sandboxOn = sandboxSeen.on, sandboxed = sandboxSeen.any;
    if (!derived || derived.base !== base || derived.app !== app || derived.sandboxOn !== sandboxOn || derived.sandboxed !== sandboxed) derived = { base, app, sandboxOn, sandboxed, p: { ...base, urdRelayApp: app, sandboxOn, sandboxed } };
    return derived.p;
  };
  core.policyNow = policyNow;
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
  core.diffOf = diffOf;
  const idleMs = opts.idleMs ?? Number(process.env.URD_IDLE_MINUTES ?? 10) * 60_000;
  core.idleMs = idleMs;
  core.state = readState(dataDir);
  const controlToken = ensureControlToken(dataDir);
  const tokenOk = (t: unknown) => {
    const given = Buffer.from(String(t ?? ""));
    const want = Buffer.from(controlToken);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  };
  core.tokenOk = tokenOk;
  core.lastPresence = 0;
  core.lastAnswer = 0;

  const anchorSoon = () =>
    core.link.anchorSoon(() => {
      const e = ledger.last();
      return e ? { seq: e.seq, hash: e.hash, sig: ledger.signatureOf(e.seq) } : null;
    });
  core.anchorSoon = anchorSoon;

  const setState = (next: Partial<DaemonState>) => {
    core.state = { ...core.state, ...next };
    writeState(dataDir, core.state);
  };
  core.setState = setState;

  /** Stop every agent. Returns false when they were already stopped. */
  const freeze = (by: string): boolean => {
    core.link.denyAllWaiting();
    if (core.state.frozen) {
      core.link.notifyStatus(true, { ...core.statusExtra(), already: true });
      return false;
    }
    setState({ frozen: true, frozenAt: new Date().toISOString(), frozenBy: by });
    approvals.endGrants("all"); // stopping agents also ends every time-limited approval
    for (const t of approvals.endTrusts("all")) core.trustEnded(t, "agents were stopped");
    for (const p of work.end(() => true)) core.workEnded(p, "agents were stopped");
    work.noLeaving(() => true);
    if (shadow.end("agents were stopped")) core.shadowEnded("agents were stopped");
    const e = ledger.appendEvent({ agent: who(by), tool: "Freeze", input: { by }, tier: "low", decision: "recorded", summary: `All agents stopped by ${by}` });
    log(`#${e.seq} ${e.summary}`);
    core.link.notifyStatus(true, core.statusExtra());
    core.watchRunning();
    anchorSoon();
    return true;
  };
  core.freeze = freeze;

  /** Let agents run again. Returns false when they weren't stopped. */
  const resume = (by: string): boolean => {
    if (!core.state.frozen) {
      core.link.notifyStatus(false, { ...core.statusExtra(), already: true });
      return false;
    }
    setState({ frozen: false, frozenAt: null, frozenBy: null });
    const e = ledger.appendEvent({ agent: "user", tool: "Resume", input: { by }, tier: "low", decision: "recorded", summary: `Agents allowed to run again by ${by}` });
    log(`#${e.seq} ${e.summary}`);
    core.link.notifyStatus(false, { ...core.statusExtra(), by });
    anchorSoon();
    return true;
  };
  core.resume = resume;

  const approvals = new Approvals(dataDir, (why) => log(why));
  core.approvals = approvals;
  /** When urd notify was last asked to compare Claude Code's session files with the record. First after 5 minutes. */
  core.lastSessionCheck = Date.now() - 25 * 60_000;
  const work = new WorkTime(dataDir, (why) => log(why));
  core.work = work;
  const instructions = new InstructionsSeen(dataDir);
  core.instructions = instructions;
  const notes = new Notes();
  core.notes = notes;
  const known = new KnownTools(dataDir, () => ledger.mcpToolsUsed());
  core.known = known;
  const shadow = new Shadow(path.join(dataDir, "shadow.json"), (why) => log(why));
  core.shadow = shadow;
  const sessionTaint = new SessionTaint();
  core.sessionTaint = sessionTaint;
  // Which agent started which, from the process table (see daemon/lineage.ts).
  const lineage = new Lineage(path.join(dataDir, "lineage.json"));
  core.lineage = lineage;
  const FANOUT = { count: 5, windowMs: 10 * 60_000 };
  const fanoutTold = new Map<string, number>();
  const sessionName = (n: LineageNode) => `${agentLabel(n.agent)} in ${projectOf(n.cwd)}`;
  core.sessionName = sessionName;
  const noteLineage = (agent: string, call: HookInput, caller: Caller | null) => {
    if (caller?.check === "other") return; // only the process table counts, never a stranger's word
    const o = lineage.observe(agent, call.session_id, call.cwd, caller);
    if (o && agent === "claude-code") core.helpers.saw(o.node.key, call.agent_id, call.agent_type);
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
      core.raise(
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
  core.noteLineage = noteLineage;
  if (approvals.tooBroad.length) {
    const n = approvals.tooBroad.length;
    ledger.appendEvent({ agent: "urd", tool: "Approval", input: { dropped: approvals.tooBroad.map((a) => ({ id: a.id, rules: a.rules, agent: a.agent, cwd: a.cwd })) }, tier: "medium", decision: "recorded", summary: `${n} "always allow" approval${n === 1 ? "" : "s"} from an older Urd ended: ${n === 1 ? "it" : "they"} covered every action of a kind. Always now means one command, file, tool or website; approve it again when Urd asks` });
  }
  const watches = new Watches(dataDir, (why) => log(why));
  core.watches = watches;
  const grantList = () => approvals.grantList();
  core.grantList = grantList;
  // --- Advisor: alerts, decoys and the daily digest ---
  const watcher = new AlertWatcher(path.join(dataDir, "known-hosts.json"));
  core.watcher = watcher;
  startAlerts(core);
  watchOtherAgents(core);
  startLookout(core);
  standingYes(core);
  connectPhone(core);
  stopsAndWatches(core);
  companyControl(core);
  liveViews(core);
  checkCalls(core);
  laterControl(core);
  ending(core);
  otherEvents(core);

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
      const asked: Asked = { req, res, url, gone, callerP };
      if ((await readRoutes(core, asked)) || (await hookRoutes(core, asked)) || (await controlRoutes(core, asked))) return;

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
      core.link.start();
      for (const a of core.startupAlerts.splice(0)) core.raise(a);
      void core.link.refresh().then((p) => p && log(`phone link: ${core.link.phones().length} phone(s) via ${core.link.relayUrl()}`));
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
            core.closed = true;
            core.lookout.close();
            core.closeCompany?.();
            core.closeLater?.();
            checks.close();
            lineage.close();
            if (indexTimer) clearInterval(indexTimer);
            if (core.fleetTimer) clearInterval(core.fleetTimer);
            if (core.recordTimer) clearInterval(core.recordTimer);
            if (core.firstCheckIn) clearTimeout(core.firstCheckIn);
            decisionLog.close();
            notices.close();
            clearInterval(core.digestTimer);
            clearTimeout(core.firstScan);
            if (core.scanTimer) clearInterval(core.scanTimer);
            // A clean stop: say so in the record and to the relay, and remove the "running" mark.
            try {
              ledger.appendEvent({ agent: "urd", tool: "Daemon", input: { stopped: true }, tier: "low", decision: "recorded", summary: "Urd stopped" });
              fs.rmSync(core.runningFile, { force: true });
            } catch {
              // closing anyway
            }
            // Tell the company's control centre Urd is stopping, so it shows "Urd stopped", not just "quiet".
            const leaving = core.fleet && !core.fleet.state.revoked ? Promise.race([core.fleet.heartbeat({ daemon: false, stopping: true }), new Promise((t) => setTimeout(t, 3000))]) : Promise.resolve();
            void Promise.all([core.link.goodbye(), leaving]).then(() => core.link.stop()).then(() =>
              server.close(() => {
                void record.close().then(() => {
                  ledger.close();
                  r();
                });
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
