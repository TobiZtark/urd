/** Agents Urd has no hook for, and checking in with your company's control centre. */
import path from "node:path";
import { type Proc, agentsAsRoot, findUnconnected, listProcessesAsync, runHint, unconnectedText } from "../agents.js";
import { agentLabel } from "../explain.js";
import { projectOf } from "../explain.js";
import { FleetLink } from "../fleet.js";
import { VERSION } from "../version.js";
import type { Daemon } from "./context.js";
import { readJson, writeJsonAtomic } from "./jsonFile.js";
import { LeftoverWatch } from "./leftovers.js";

export function watchOtherAgents(core: Daemon): void {
  // --- Agents Urd has no hook for -------------------------------------------------------
  // `urd run` registers the agent it starts; everything under it uses Urd's checked shell.
  const runs = new Map<number, { agent: string; session: string; cwd: string | null; started: string }>();
  core.runs = runs;
  core.unconnectedNow = [];
  core.asRootNow = [];
  const warnedAt = new Map<string, number>();
  core.warnedAt = warnedAt; // agent id → last phone alert
  // Agents connected through their own hooks (Antigravity): heard from in the last 6 hours.
  // Kept on disk, so a restart doesn't make a connected agent look unchecked.
  const hookSeenFile = path.join(core.dataDir, "hooks-seen.json");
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
  core.sawHook = sawHook;
  const viaHooks = (agent: string) => Date.now() - (hookSeen.get(agent) ?? 0) < 6 * 3_600_000;
  const scanOpts = core.opts.agentScan === false ? null : { intervalMs: core.opts.agentScan?.intervalMs ?? 20_000, list: core.opts.agentScan?.list ?? listProcessesAsync };
  core.scanOpts = scanOpts;
  core.closed = false;
  let scanning = false;
  const leftovers = new LeftoverWatch();
  const scanAgents = async () => {
    if (!scanOpts || core.closed || scanning) return;
    scanning = true;
    try {
      // ps runs in the background: agents keep getting answers while it does.
      const procs = await scanOpts.list();
      if (!core.closed) scanAgentsNow(procs);
    } catch (e) {
      // A failed scan must never take the daemon down.
      core.log(`agent scan failed: ${(e as Error).message}`);
    } finally {
      scanning = false;
    }
  };
  core.scanAgents = scanAgents;
  const scanAgentsNow = (procs: Proc[]) => {
    if (!procs.length) return;
    const alive = new Set(procs.map((p) => p.pid));
    for (const pid of [...runs.keys()]) if (!alive.has(pid)) runs.delete(pid);
    const found = findUnconnected(procs, new Set(runs.keys())).filter((u) => !viaHooks(u.agent));
    const before = new Map(core.unconnectedNow.map((u) => [u.pid, u.since]));
    core.unconnectedNow = found.map((u) => ({ ...u, since: before.get(u.pid) ?? new Date().toISOString(), hint: runHint(u) }));
    // Keep the phone's list current when an agent appears or goes away.
    const changed = found.length !== before.size || found.some((u) => !before.has(u.pid));
    if (changed && core.link.paired()) core.link.notifyStatus(core.state.frozen, core.statusExtra());
    // Agents running as root: Urd can't hold them back, so say so.
    const rootNow = agentsAsRoot(procs);
    for (const r of rootNow) {
      if (core.asRootNow.some((x) => x.pid === r.pid)) continue;
      const key = `root:${r.agent}`;
      if (Date.now() - (warnedAt.get(key) ?? 0) < 6 * 3_600_000) continue;
      warnedAt.set(key, Date.now());
      core.raise({ kind: "root-agent", text: `${r.label} is running as root (administrator). With root, an agent can switch Urd off, change its rules and delete its record, so Urd can't protect you from it. Quit it and start it as yourself, without sudo.`, agent: r.agent, project: "" });
    }
    core.asRootNow = rootNow;
    // Programs an agent started that are still running after it closed: unchecked from here on.
    const left = leftovers.observe(procs);
    if (left.length) {
      const list = left.slice(0, 3).map((l) => `${l.args.slice(0, 80)} (pid ${l.pid})`).join("; ");
      const more = left.length > 3 ? `, and ${left.length - 3} more` : "";
      const a = left[0]!;
      core.raise({ kind: "leftover", agent: a.agent, project: "", text: `${agentLabel(a.agent)} has closed, but ${left.length === 1 ? "a program it started is" : `${left.length} programs it started are`} still running: ${list}${more}. Urd checked ${left.length === 1 ? "it" : "them"} when ${left.length === 1 ? "it" : "they"} started, not what ${left.length === 1 ? "it does" : "they do"} now. If you don't need ${left.length === 1 ? "it" : "them"}, stop ${left.length === 1 ? "it" : "them"} with: kill ${left.map((l) => l.pid).join(" ")}` });
    }
    for (const u of found) {
      if (before.has(u.pid)) continue;
      // One warning per agent every 6 hours, however often it's restarted.
      const last = warnedAt.get(u.agent) ?? 0;
      if (Date.now() - last < 6 * 3_600_000) continue;
      warnedAt.set(u.agent, Date.now());
      core.raise({ kind: "unconnected", text: unconnectedText(u), agent: u.agent, project: "" });
    }
  };
  const scanTimer = scanOpts ? setInterval(scanAgents, scanOpts.intervalMs) : null;
  core.scanTimer = scanTimer;
  scanTimer?.unref();
  const firstScan = setTimeout(scanAgents, 1000);
  core.firstScan = firstScan;
  firstScan.unref();

  // --- Joined to a company: check in with its control centre ---
  const fleet = core.fleetCfg ? new FleetLink(core.dataDir, core.fleetCfg, VERSION) : null;
  core.fleet = fleet;
  const checkIn = () => {
    if (!fleet || core.closed || fleet.state.revoked) return;
    const company = core.companyStatus?.(), look = core.lookout?.status(), now = Date.now();
    void fleet.heartbeat({
      sandbox: core.policyNow().sandboxed === true,
      lookout: look ? { on: look.on, files: look.files.on, unknown: look.programs.length } : undefined,
      cooking: core.work.list().map((w) => ({ agent: w.agent, project: w.project, until: w.until })).slice(0, 10),
      saved: core.work.waiting().length,
      shadow: core.shadow.active(),
      stopsVersion: core.companyStopsVersion?.() ?? 0,
      stops: core.state.stops.length,
      missing: company?.missing.map((x) => x.what) ?? [],
      blocking: company?.blocking ?? false,
      // Who's at work, so the company can stop one agent rather than all of them.
      working: core.lineage.list().filter((n) => now - n.lastSeen < 30 * 60_000).sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 20).map((n) => ({ agent: n.agent, session: n.session, project: projectOf(n.cwd), last: n.lastSeen })),
      daemon: true,
      frozen: core.state.frozen,
      agents: [...hookSeen.values()].filter((t) => Date.now() - t < 6 * 3_600_000).length,
      unchecked: core.unconnectedNow.length,
      recordSeq: core.ledger.last()?.seq ?? 0,
      companyPolicy: core.company?.status(),
    }, core.ledger.publicKeyPem(), core.ledger.keyEndorsement()).then(async () => {
      if (fleet.state.revoked) return core.log("this machine was removed from the company's control centre; check-ins stopped");
      // A newer company policy: fetch it, check the company signed it, apply it. Told at the next check-in.
      await core.fetchCompanyPolicy();
    });
  };
  core.checkInNow = checkIn;
  core.fetchCompanyPolicy = async () => {
    if (!fleet || !core.company || !fleet.policyVersion || fleet.policyVersion === core.company.current?.version) return;
    core.company.latest = fleet.policyVersion;
    try {
      const got = await fleet.fetchPolicy();
      if (got && core.company.apply(got.doc, got.sig)) core.keepCompanyRules();
    } catch (e) {
      core.company.error = `couldn't fetch version ${fleet.policyVersion}: ${(e as Error).message}`;
    }
  };
  const fleetTimer = fleet ? setInterval(checkIn, Math.max(15, fleet.cfg.heartbeatSeconds) * 1000) : null;
  core.fleetTimer = fleetTimer;
  fleetTimer?.unref();
  // Forward the record every 15 seconds: new entries reach the company within a minute.
  const recordTimer = fleet
    ? setInterval(() => {
        if (core.closed) return;
        void fleet.syncRecord((after, limit) => core.ledger.exportFrom(after, limit) as unknown as Array<Record<string, unknown>>).then(() => {
          if (fleet.recordError) core.log(`sending the record to the control centre: ${fleet.recordError}`);
        });
      }, 15_000)
    : null;
  core.recordTimer = recordTimer;
  recordTimer?.unref();
  const firstCheckIn = fleet ? setTimeout(checkIn, 2000) : null;
  core.firstCheckIn = firstCheckIn;
  firstCheckIn?.unref();
}
