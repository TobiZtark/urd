import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Ledger, type LedgerEntry } from "./ledger.js";
import { CheckPool } from "./checkPool.js";
import { loadPolicy, PolicyError, type Policy } from "./policy.js";
import { policyPath, resolveFrom, urdHome, userHome } from "./paths.js";
import { collectSessionFacts, reviewSession, type SessionFacts } from "./session.js";
import { takeSnapshot, type SnapshotRecord, type SnapshotRequest } from "./snapshot.js";
import { PhoneLink, type PhoneAnswer, type PhoneCommand } from "./phoneLink.js";
import { projectFacts } from "./publishCheck.js";
import { agentLabel, explainCall, explainEntry, projectOf, redactSecrets } from "./explain.js";
import { AlertWatcher, digestFacts, readAdvisorConfig, touchesBait, writeDigest, type Alert, type Bait } from "./advisor.js";
import { antigravityResponse, antigravityToCall, type AntigravityInput } from "./antigravity.js";
import { CURSOR_PERMISSION_EVENTS, cursorResponse, cursorToCall, type CursorInput } from "./cursor.js";
import { agentsAsRoot, findUnconnected, listProcesses, runHint, unconnectedText, type Proc, type Unconnected } from "./agents.js";
import type { ToolCall, Verdict } from "./types.js";

export const VERSION = "0.10.3";
export type Mode = "auto" | "here" | "away";
export const MODES: readonly Mode[] = ["auto", "here", "away"];

/** A stop that covers part of the agents: one session, one agent everywhere, or every agent in one project. */
export interface Stop {
  id: string;
  scope: "session" | "agent" | "project";
  agent?: string;
  session?: string;
  cwd?: string;
  /** For people: "claude-code in shop-api (this session)". */
  label: string;
  at: string;
  by: string;
}

/** What survives a restart: the mode, whether all agents are stopped, and partial stops. */
export interface DaemonState {
  mode: Mode;
  frozen: boolean;
  frozenAt: string | null;
  frozenBy: string | null;
  stops: Stop[];
}

export const statePath = (dir: string) => path.join(dir, "state.json");
/**
 * Who to record an action as. Anything that came through the socket without the control token
 * may have come from any program running as you, agents included, so it isn't recorded as you.
 */
const LOCAL_SOURCES = new Set(["the command line", "the dashboard or command line", "the dashboard"]);
const who = (by: string) => (LOCAL_SOURCES.has(by) ? "local" : "user");

const ONE_AT_A_TIME = new Set(["admin-rights", "sudo-password", "tamper-urd", "bait-touched"]);

/** Claude Code permission modes where a prompt may be answered without you seeing it. */
const UNATTENDED_MODES = new Set(["bypassPermissions", "dontAsk", "auto"]);

export const controlTokenPath = (dir: string) => path.join(dir, "control-token");

export function readState(dir: string): DaemonState {
  const base: DaemonState = { mode: "auto", frozen: false, frozenAt: null, frozenBy: null, stops: [] };
  try {
    const s = JSON.parse(fs.readFileSync(statePath(dir), "utf8")) as Partial<DaemonState>;
    return {
      mode: MODES.includes(s.mode as Mode) ? (s.mode as Mode) : "auto",
      frozen: s.frozen === true,
      frozenAt: typeof s.frozenAt === "string" ? s.frozenAt : null,
      frozenBy: typeof s.frozenBy === "string" ? s.frozenBy : null,
      stops: Array.isArray(s.stops) ? s.stops.filter((x) => x && typeof x.id === "string" && ["session", "agent", "project"].includes(x.scope)) : [],
    };
  } catch {
    return base;
  }
}

function writeState(dir: string, s: DaemonState): void {
  const file = statePath(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** A secret only Urd's user and root can read. `sudo urd resume` proves itself with it. */
function ensureControlToken(dir: string): string {
  const file = controlTokenPath(dir);
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    const t = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(file, t + "\n", { mode: 0o600 });
    return t;
  }
}

/** How long the caller will wait for an answer: from `urd hook --deadline`, the hook URL, or the old 30-second default. */
function deadlineOf(body: unknown, url: URL): number | undefined {
  const fromBody = Number((body as { urd_deadline_ms?: unknown } | null)?.urd_deadline_ms);
  if (Number.isFinite(fromBody) && fromBody > 0) return fromBody;
  const fromUrl = Number(url.searchParams.get("deadline"));
  if (Number.isFinite(fromUrl) && fromUrl > 0) return fromUrl * 1000 - 3000;
  return undefined;
}

/** One line describing what a tool call would do, for the phone. */
export function describeCall(call: ToolCall): string {
  const i = call.tool_input;
  const s =
    typeof i.command === "string" ? i.command
    : typeof i.file_path === "string" ? `${call.tool_name} ${i.file_path}`
    : typeof i.notebook_path === "string" ? `${call.tool_name} ${i.notebook_path}`
    : typeof i.url === "string" ? `${call.tool_name} ${i.url}`
    : `${call.tool_name} ${JSON.stringify(i)}`;
  return s.length > 500 ? s.slice(0, 497) + "..." : s;
}
const MAX_BODY = 1024 * 1024;
const TOKEN_TTL_MS = 120_000;
const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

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
  agentScan?: false | { intervalMs?: number; list?: () => Proc[] };
  /** Worker threads for policy checks (default 2). */
  checkWorkers?: number;
  /** How long one check may take before Urd stops it and asks (default 2 s). */
  checkLimitMs?: number;
}

export interface RunningDaemon {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

/** Hook input from Claude Code, plus facts `urd hook` adds for session checks. */
type HookInput = ToolCall & { tool_response?: unknown; urd_session?: SessionFacts; source?: string };

/** Median and slowest of recent check times, for urd doctor. */
function timeStats(times: number[]): { recent: number; median: number; slowest: number } | null {
  if (!times.length) return null;
  const sorted = [...times].sort((a, b) => a - b);
  return { recent: times.length, median: sorted[Math.floor(sorted.length / 2)]!, slowest: sorted[sorted.length - 1]! };
}

/** Without a stated limit, assume Claude Code's old 30-second hook and answer within 25. */
const DEFAULT_DEADLINE_MS = 25_000;

const FROZEN_REASON =
  "Urd has stopped all agents, so this was not run. Don't try another way. Tell the user; they can let agents run again from their phone or with: sudo urd resume";

/** Reloads the policy when the file changes. A broken edit keeps the last good policy. */
class PolicyHolder {
  private policy: Policy;
  private mtimeMs = -1;
  lastError: string | null = null;

  constructor(private file: string, private log: (l: string) => void) {
    this.policy = loadPolicy(file);
    this.mtimeMs = this.statMtime();
  }

  private statMtime(): number {
    try {
      return fs.statSync(this.file).mtimeMs;
    } catch {
      return -1;
    }
  }

  get(): Policy {
    const m = this.statMtime();
    if (m !== this.mtimeMs) {
      this.mtimeMs = m;
      try {
        this.policy = loadPolicy(this.file);
        this.lastError = null;
        this.log(`policy reloaded from ${this.policy.source}`);
      } catch (e) {
        this.lastError = e instanceof PolicyError ? e.message : String(e);
        this.log(`policy NOT reloaded, keeping the previous one: ${this.lastError}`);
      }
    }
    return this.policy;
  }
}

/** Claude Code's response format for a PreToolUse hook. */
export function claudeCodeResponse(v: Verdict): Record<string, unknown> {
  if (v.decision === "pass") return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: v.decision,
      permissionDecisionReason:
        v.decision === "deny"
          ? `Blocked by Urd (${v.tier} risk): ${v.summary}`
          : `Urd flagged this as ${v.tier} risk: ${v.summary}`,
    },
  };
}

/** Which snapshot, if any, a tool call needs before it runs. */
export function snapshotNeeded(call: ToolCall, verdict: Verdict, policy: Policy): Omit<SnapshotRequest, "token" | "for"> | null {
  if (verdict.decision === "deny") return null;
  const cwd = call.cwd ?? process.cwd();
  if (FILE_WRITE_TOOLS.has(call.tool_name) && policy.snapshots.fileEdits) {
    const raw = call.tool_input.file_path ?? call.tool_input.notebook_path;
    if (typeof raw !== "string" || raw === "") return null;
    return { kind: "file", target: resolveFrom(raw, cwd, userHome()), settings: policy.snapshots.settings };
  }
  if (call.tool_name === "Bash" && policy.snapshots.folderOnTiers.includes(verdict.tier)) {
    return { kind: "folder", target: path.resolve(cwd), settings: policy.snapshots.settings };
  }
  return null;
}

export function snapshotSummary(r: SnapshotRecord): string {
  if (r.skipped) return `Snapshot skipped: ${r.skipped}`;
  const mb = r.bytes / 1048576;
  const size = mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(r.bytes / 1024))} KB`;
  const file = path.join(r.root, r.file ?? "");
  return r.kind === "file"
    ? r.files === 0
      ? `Noted that ${file} didn't exist yet`
      : `Saved ${file} (${size})`
    : `Saved ${r.files} files (${size}) from ${r.root}`;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("request too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: http.ServerResponse, status: number, body: object): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function isRecord(v: unknown): v is SnapshotRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.for === "number" &&
    (r.kind === "file" || r.kind === "folder") &&
    typeof r.root === "string" &&
    (r.id === null || (typeof r.id === "string" && /^[\w.-]+$/.test(r.id))) &&
    (r.manifestHash === null || (typeof r.manifestHash === "string" && /^[0-9a-f]{64}$/.test(r.manifestHash))) &&
    typeof r.files === "number" &&
    typeof r.bytes === "number"
  );
}

export function startDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  const log = opts.log ?? ((l: string) => process.stderr.write(`[urd] ${l}\n`));
  const policies = new PolicyHolder(opts.policyFile ?? policyPath(), log);
  // Checks run off this thread with a time limit, so one slow check can't hold up every agent.
  const checks = new CheckPool(opts.checkWorkers ?? 2, opts.checkLimitMs, log);
  const checkTimes: number[] = [];
  const ledger = new Ledger(opts.ledgerFile, { keyDir: opts.keyDir ?? urdHome() });
  const snapshotsInDaemon = opts.snapshotsInDaemon ?? !opts.socket;
  const dataDir = opts.dataDir ?? opts.keyDir ?? urdHome();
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
    grants = []; // stopping agents also ends every time-limited approval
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

  /** Time-limited approvals you gave from the phone ("approve for 10 minutes"). Kept in memory only. */
  interface Grant { id: string; of: number; rules: string[]; agent: string; cwd: string | null; until: number; explain: string; project: string }
  let grants: Grant[] = [];
  const liveGrants = () => (grants = grants.filter((g) => g.until > Date.now()));
  /** Approvals that can't cover more than the one action: getting root could switch Urd off. */
  const oneAtATime = (verdict: Verdict) => verdict.tier === "critical" || verdict.matches.some((m) => ONE_AT_A_TIME.has(m.ruleId));
  const grantFor = (verdict: Verdict, agent: string, cwd: string | null): Grant | undefined => {
    if (oneAtATime(verdict)) return undefined;
    const needed = verdict.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId);
    return liveGrants().find((g) => g.agent === agent && g.cwd === cwd && needed.every((r) => g.rules.includes(r)));
  };
  const grantList = () => liveGrants().map((g) => ({ id: g.id, of: g.of, explain: g.explain, project: g.project, agent: g.agent, until: g.until }));
  // --- Advisor: alerts, decoys and the daily digest ---
  const watcher = new AlertWatcher(path.join(dataDir, "known-hosts.json"));
  const baitFile = path.join(dataDir, "baits.json");
  const readBaits = (): Bait[] => {
    try {
      return JSON.parse(fs.readFileSync(baitFile, "utf8")) as Bait[];
    } catch {
      return [];
    }
  };
  let baits = readBaits();
  const raise = (a: Alert, ctx: { cwd?: string | null; session?: string | null } = {}) => {
    const e = ledger.appendEvent({ agent: "urd", tool: "Alert", input: { kind: a.kind, agent: a.agent, project: a.project, host: a.host ?? null }, tier: "high", decision: "recorded", summary: a.text });
    log(`#${e.seq} ALERT ${a.text}`);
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
    return { facts: f, ...(await writeDigest(f, readAdvisorConfig(dataDir))) };
  };
  const sendDigest = async () => {
    const d = await digestNow();
    const e = ledger.appendEvent({ agent: "urd", tool: "Digest", input: { by: d.by, calls: d.facts.calls }, tier: "low", decision: "recorded", summary: `Daily digest sent to your phone (${d.by === "claude" ? "written by Claude" : "written by Urd"})` });
    log(`#${e.seq} ${e.summary}`);
    link.notify("digest", { text: d.text, by: d.by });
    return d;
  };
  // A mark that Urd is running, refreshed every minute and removed on a clean stop. Finding it at
  // start-up means the last run ended without stopping cleanly: a crash, lost power, or a forced kill.
  const runningFile = path.join(dataDir, "running");
  try {
    const last = fs.statSync(runningFile).mtime;
    raise({ kind: "unclean-stop", text: `Urd stopped without shutting down properly, at about ${last.toLocaleString()}. That happens after a crash, a power cut, or when something forces it to stop. Check urd log for anything you don't expect around then.`, agent: "", project: "" });
  } catch {
    // no mark: the last stop was clean, or this is the first start
  }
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
  const hookSeen = new Map<string, number>((() => {
    try {
      return Object.entries(JSON.parse(fs.readFileSync(hookSeenFile, "utf8")) as Record<string, number>).filter(([, t]) => typeof t === "number");
    } catch {
      return [];
    }
  })());
  let hookSeenSaved = 0;
  const sawHook = (agent: string) => {
    hookSeen.set(agent, Date.now());
    if (Date.now() - hookSeenSaved < 60_000) return;
    hookSeenSaved = Date.now();
    try {
      fs.writeFileSync(hookSeenFile, JSON.stringify(Object.fromEntries(hookSeen)), { mode: 0o600 });
    } catch {
      // not fatal: only the warning depends on it
    }
  };
  const viaHooks = (agent: string) => Date.now() - (hookSeen.get(agent) ?? 0) < 6 * 3_600_000;
  const scanOpts = opts.agentScan === false ? null : { intervalMs: opts.agentScan?.intervalMs ?? 20_000, list: opts.agentScan?.list ?? listProcesses };
  let closed = false;
  const scanAgents = () => {
    if (!scanOpts || closed) return;
    try {
      scanAgentsNow(scanOpts);
    } catch (e) {
      // A failed scan must never take the daemon down.
      log(`agent scan failed: ${(e as Error).message}`);
    }
  };
  const scanAgentsNow = (scanOpts: { list: () => Proc[] }) => {
    const procs = scanOpts.list();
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

  /** Requests waiting on your phone right now, for the dashboard. */
  const waitingNow = new Map<number, { seq: number; explain: string; agent: string; project: string; tier: string; expires: number; session?: string; cwd: string | null; cancel: AbortController }>();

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
    stops: state.stops,
    allowances: allowances.map((a) => ({ id: a.id, explain: a.explain, agent: a.agent, project: a.project, created: a.created })),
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
  const revoke = (id: string | undefined, by: string) => {
    const ended = liveGrants().filter((g) => id === "all" || g.id === id);
    if (!ended.length) return;
    grants = grants.filter((g) => !ended.includes(g));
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
      else if (c.type === "mode" && MODES.includes(c.mode as Mode)) {
        setState({ mode: c.mode as Mode });
        const e = ledger.appendEvent({ agent: "user", tool: "Mode", input: { mode: c.mode, by: c.phoneName }, tier: "low", decision: "recorded", summary: `Mode set to ${c.mode} from phone "${c.phoneName}"` });
        log(`#${e.seq} ${e.summary}`);
        link.notifyStatus(state.frozen, statusExtra());
      }
      // The phone app opened: tell it the real state.
      else link.notifyStatus(state.frozen, statusExtra());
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

  // --- Partial stops: one session, one agent, or one project ---
  const inside = (cwd: string | null | undefined, root: string) => !!cwd && (cwd === root || cwd.startsWith(root.endsWith("/") ? root : root + "/"));
  const stopFor = (agent: string, session: string | null | undefined, cwd: string | null | undefined): Stop | undefined =>
    state.stops.find(
      (x) =>
        (x.scope === "agent" && x.agent === agent) ||
        (x.scope === "session" && x.agent === agent && !!session && x.session === session) ||
        (x.scope === "project" && !!x.cwd && inside(cwd, x.cwd)),
    );
  const stoppedReason = (x: Stop) =>
    `Urd has stopped ${x.label}, so this was not run. Don't try another way. Tell the user; they can let it run again from their phone or with: sudo urd resume`;
  const addStop = (scope: Stop["scope"], t: { agent?: string; session?: string; cwd?: string }, by: string): Stop | { error: string } => {
    if (scope === "agent" && !t.agent) return { error: "which agent?" };
    if (scope === "session" && (!t.agent || !t.session)) return { error: "which session?" };
    if (scope === "project" && (!t.cwd || !path.isAbsolute(t.cwd))) return { error: "which project folder?" };
    const project = projectOf(t.cwd);
    const name = t.agent ? agentLabel(t.agent) : "";
    const label = scope === "agent" ? `${name}, everywhere` : scope === "session" ? `${name} in ${project}, this session only` : `every agent in ${project}`;
    const existing = state.stops.find((x) => x.scope === scope && x.agent === t.agent && x.session === t.session && x.cwd === t.cwd);
    if (existing) return existing;
    const stop: Stop = { id: crypto.randomUUID().slice(0, 8), scope, agent: scope === "project" ? undefined : t.agent, session: scope === "session" ? t.session : undefined, cwd: scope === "agent" ? undefined : t.cwd, label, at: new Date().toISOString(), by };
    setState({ stops: [...state.stops, stop] });
    // Requests from it that are still waiting on the phone: no.
    for (const w of waitingNow.values()) {
      if ((scope === "agent" && w.agent === stop.agent) || (scope === "session" && w.agent === stop.agent && w.session === stop.session) || (scope === "project" && inside(w.cwd, stop.cwd!))) w.cancel.abort();
    }
    grants = grants.filter((g) => !((scope === "agent" && g.agent === stop.agent) || (scope === "project" && inside(g.cwd, stop.cwd!))));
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

  // --- Standing approvals: "always allow this here" ---
  interface Allowance { id: string; rules: string[]; agent: string; cwd: string | null; explain: string; project: string; created: string; by: string }
  const allowFile = path.join(dataDir, "allowances.json");
  let allowances: Allowance[] = (() => {
    try {
      return JSON.parse(fs.readFileSync(allowFile, "utf8")) as Allowance[];
    } catch {
      return [];
    }
  })();
  const saveAllowances = () => fs.writeFileSync(allowFile, JSON.stringify(allowances, null, 2) + "\n", { mode: 0o600 });
  const allowanceFor = (verdict: Verdict, agent: string, cwd: string | null): Allowance | undefined => {
    if (oneAtATime(verdict)) return undefined;
    const needed = verdict.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId);
    return allowances.find((a) => a.agent === agent && a.cwd === cwd && needed.every((r) => a.rules.includes(r)));
  };
  const removeAllowance = (id: string, by: string) => {
    const gone = allowances.filter((a) => id === "all" || a.id === id);
    if (!gone.length) return;
    allowances = allowances.filter((a) => !gone.includes(a));
    saveAllowances();
    for (const a of gone) ledger.appendEvent({ agent: who(by), tool: "Approval", input: { allowance: a.id, removed: true }, tier: "low", decision: "recorded", summary: `Standing approval removed by ${by}: ${a.explain}` });
    link.notifyStatus(state.frozen, statusExtra());
  };
  let alertsMutedUntil = 0;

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
    opts: { phoneEvenIfHere?: boolean; deadlineMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown> | null> => {
    const started = Date.now();
    // Answer before the agent stops waiting. An agent that gives up on its hook runs the
    // call anyway, so a late "no" is worth nothing. Unknown limit: assume an old 30-second hook.
    const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
    if (typeof call.tool_name !== "string" || typeof call.tool_input !== "object" || call.tool_input === null) return null;
    const policy = policies.get();

    const stopped = state.frozen ? null : stopFor(agent, call.session_id, call.cwd);
    if (state.frozen || stopped) {
      const reason = stopped ? stoppedReason(stopped) : FROZEN_REASON;
      const v: Verdict = { tier: "critical", decision: "deny", matches: [{ ruleId: "urd-frozen", tier: "critical", reason: stopped ? `stopped: ${stopped.label}` : "agents are stopped" }], summary: stopped ? `Stopped: ${stopped.label}` : "Agents are stopped" };
      const entry = ledger.append(agent, call, v);
      log(`#${entry.seq} DENY (stopped) ${agent} ${call.tool_name}`);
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
    const checked = await checks.check(call, policy);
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
    // Record first. If the record can't be written, the call is not allowed.
    const entry = ledger.append(agent, call, verdict);
    log(`#${entry.seq} ${verdict.decision.toUpperCase()} ${verdict.tier} ${agent} ${call.tool_name}: ${verdict.summary}`);
    let response = claudeCodeResponse(verdict);
    let allowedToRun = verdict.decision !== "deny";
    const where = { cwd: call.cwd ?? null, session: call.session_id ?? null };
    if (bait) raise({ kind: "bait", agent, project: projectOf(call.cwd), text: `${agentLabel(agent)} in ${projectOf(call.cwd)} tried to use decoy credentials, and Urd blocked it. No real task needs them, so the agent may be following instructions hidden in a file or web page.` }, where);
    else for (const a of watcher.observe(call, verdict, agent, projectOf(call.cwd))) raise(a, where);
    if (verdict.decision === "deny") {
      noteDecision({ seq: entry.seq, at: Date.now(), explain: explainCall(call, verdict), outcome: "blocked by Urd", agent, project: projectOf(call.cwd) });
    }
    glanceSoon();

    // You approved this kind of action for a while from your phone: it's approved, and recorded as such.
    const standing = verdict.decision === "ask" ? allowanceFor(verdict, agent, call.cwd ?? null) : undefined;
    if (standing) {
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
    const grant = !standing && verdict.decision === "ask" ? grantFor(verdict, agent, call.cwd ?? null) : undefined;
    if (grant) {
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
    }

    // You're away and a phone is paired: ask the phone instead of the terminal.
    if (!grant && !standing && verdict.decision === "ask" && (isAway() || opts.phoneEvenIfHere) && (await link.refresh())) {
      const left = deadlineMs - (Date.now() - started) - 3000;
      const cancel = new AbortController();
      waitingNow.set(entry.seq, { seq: entry.seq, explain: explainCall(call, verdict), agent, project: projectOf(call.cwd), tier: verdict.tier, expires: Date.now() + Math.min(left, link.approvalWaitMs()), session: call.session_id, cwd: call.cwd ?? null, cancel });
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
              },
              { timeoutMs: left, signal: opts.signal, cancel: cancel.signal },
            );
      const answer = asked.answer;
      waitingNow.delete(entry.seq);
      if (answer === "allow" && asked.always && !state.frozen && !oneAtATime(verdict)) {
        const a: Allowance = {
          id: crypto.randomUUID().slice(0, 8),
          rules: verdict.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId),
          agent,
          cwd: call.cwd ?? null,
          explain: explainCall(call, verdict),
          project: projectOf(call.cwd),
          created: new Date().toISOString(),
          by: "your phone",
        };
        allowances.push(a);
        saveAllowances();
        ledger.appendEvent({ agent: "user", tool: "Approval", input: { allowance: a.id, rules: a.rules, cwd: a.cwd, agent }, tier: "medium", decision: "recorded", summary: `Standing approval added from your phone: ${a.explain} (${agent} in ${a.project})` });
        link.notifyStatus(state.frozen, statusExtra());
      }
      if (answer === "allow" && asked.minutes && !state.frozen && !oneAtATime(verdict)) {
        grants.push({
          id: crypto.randomUUID().slice(0, 8),
          of: entry.seq,
          rules: verdict.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId),
          agent,
          cwd: call.cwd ?? null,
          until: Date.now() + asked.minutes * 60_000,
          explain: explainCall(call, verdict),
          project: projectOf(call.cwd),
        });
        link.notifyStatus(state.frozen, statusExtra());
      }
      const frozenMeanwhile = state.frozen;
      const final = frozenMeanwhile ? "deny" : answer;
      const a = ledger.appendEvent({
        agent: "user",
        tool: "Approval",
        input: { of: entry.seq, answer: final, waitedMs: Date.now() - started },
        tier: final === "abandoned" ? "high" : "low",
        decision: "recorded",
        summary:
          final === "allow" ? `#${entry.seq} approved on your phone${asked.minutes ? `, along with the same kind of action from this agent in this project for ${asked.minutes} minutes` : ""}`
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
      response = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Denied by Urd (${verdict.tier} risk): ${verdict.summary}. Claude Code is in ${mode} mode, where approval prompts may be decided without you, so Urd won't leave this to a prompt. Pair a phone with Urd to approve these.`,
        },
      };
    }

    const need = allowedToRun ? snapshotNeeded(call, verdict, policy) : null;
    if (need) {
      if (snapshotsInDaemon) {
        recordSnapshot(takeSnapshot({ ...need, token: "", for: entry.seq }));
      } else {
        response.urd = { seq: entry.seq, snapshot: { ...need, for: entry.seq, token: issueToken(entry.seq) } };
      }
    }
    return response;
  };

  /** You typed a prompt: you're at the computer. Only the time is kept, never the prompt. */
  const handleUserPromptSubmit = (call: HookInput): Record<string, unknown> => {
    lastPresence = Date.now();
    if (state.frozen) return { decision: "block", reason: FROZEN_REASON };
    const x = stopFor("claude-code", call.session_id, call.cwd);
    if (x) return { decision: "block", reason: stoppedReason(x) };
    return {};
  };

  const handlePostToolUse = (call: HookInput, agent = "claude-code"): Record<string, unknown> => {
    const resp = call.tool_response as Record<string, unknown> | undefined;
    const failed = !!resp && typeof resp === "object" && (resp.is_error === true || resp.success === false || typeof resp.error === "string");
    ledger.appendEvent({
      agent,
      tool: call.tool_name ?? "unknown",
      input: { _tool_use_id: call.tool_use_id ?? null, _event: "PostToolUse" },
      tier: "low",
      decision: "ran",
      summary: failed ? "Ran, and reported an error" : "Ran",
      session_id: call.session_id ?? null,
      cwd: call.cwd ?? null,
    });
    return {};
  };

  const handleSessionStart = (call: HookInput): Record<string, unknown> => {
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
    return review.warnings.length ? { systemMessage: `Urd: ${review.warnings.join(" ")}` } : {};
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

      if (req.method === "GET") {
        switch (url.pathname) {
          case "/health": {
            const p = policies.get();
            return send(res, 200, {
              ok: true,
              version: VERSION,
              policy: p.source,
              policyError: policies.lastError,
              entries: ledger.count(),
              keyId: ledger.keyId(),
              checkMs: timeStats(checkTimes),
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
          case "/entry": {
            const e = ledger.get(Number(url.searchParams.get("seq")));
            return e ? send(res, 200, { entry: e }) : send(res, 404, { error: "no such entry" });
          }
          case "/snapshot": {
            const e = ledger.findSnapshot(Number(url.searchParams.get("for")));
            return e ? send(res, 200, { entry: e }) : send(res, 404, { error: "no snapshot for that entry" });
          }
          case "/snapshots": {
            const n = Number(url.searchParams.get("n") ?? 20);
            return send(res, 200, { entries: ledger.snapshots(Number.isFinite(n) ? Math.min(Math.max(n, 1), 500) : 20) });
          }
          case "/public-key":
            return send(res, 200, { keyId: ledger.keyId(), pem: ledger.publicKeyPem() });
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
              phones: link.phones().map((p) => ({ id: p.id, name: p.name, paired: p.paired })),
              grants: grantList(),
              allowances: allowances.map((a) => ({ id: a.id, explain: a.explain, agent: a.agent, project: a.project, created: a.created })),
              mutedUntil: alertsMutedUntil > Date.now() ? alertsMutedUntil : null,
              unconnected: unconnectedNow,
              asRoot: asRootNow,
              runs: [...runs.entries()].map(([pid, r]) => ({ pid, ...r })),
            });
          }
          // --- Dashboard queries: paged, filtered and summed in the database ---
          case "/summary": {
            const since = url.searchParams.get("since") ?? new Date(Date.now() - 86_400_000).toISOString();
            const sm = ledger.summary(since);
            return send(res, 200, { ...sm, projects: sm.projects.map((c) => projectOf(c)), last: ledger.last()?.seq ?? 0 });
          }
          case "/sessions": {
            const since = url.searchParams.get("since") ?? "1970-01-01T00:00:00Z";
            const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
            const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20));
            const rows = ledger.sessions(since, offset, limit);
            const sessions = rows.map((r) => {
              const all = url.searchParams.get("open")?.split(",").includes(`${r.last_seq}`) ?? false;
              const entries = ledger.sessionEntries(r.agent, r.session_id, r.cwd, all, all ? 200 : 5).map((e) => ({ ...e, explain: explainEntry(e) }));
              const related = ledger.related(entries.map((e) => e.seq));
              return { ...r, entries, related };
            });
            return send(res, 200, { sessions, total: ledger.sessionCount(since) });
          }
          case "/page": {
            const n = (k: string) => (url.searchParams.get(k) !== null ? Number(url.searchParams.get(k)) : undefined);
            const entries = ledger
              .page({
                since: url.searchParams.get("since") ?? undefined,
                agent: url.searchParams.get("agent") || undefined,
                session: url.searchParams.get("session") ?? undefined,
                cwd: url.searchParams.get("cwd") ?? undefined,
                show: url.searchParams.get("show") || undefined,
                q: (url.searchParams.get("q") || "").slice(0, 200) || undefined,
                notes: url.searchParams.get("notes") === "1",
                tool: url.searchParams.get("tool") || undefined,
                before: n("before"),
                limit: n("limit") ?? 50,
              })
              .map((e) => ({ ...e, explain: explainEntry(e) }));
            return send(res, 200, { entries, related: ledger.related(entries.map((e) => e.seq)), agents: ledger.agents() });
          }
          case "/digest": {
            const d = await digestNow();
            return send(res, 200, { text: d.text, by: d.by, facts: d.facts });
          }
          case "/baits":
            return send(res, 200, { baits: baits.map((b) => ({ path: b.path, created: b.created })) });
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
        const r = await handlePreToolUse(call, `mcp:${server}`, { phoneEvenIfHere: true, deadlineMs: deadlineOf(b, url), signal: gone.signal });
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
        const r = await handlePreToolUse(call, agent, { phoneEvenIfHere: true, deadlineMs: deadlineOf(b, url), signal: gone.signal });
        anchorSoon();
        if (!r) return send(res, 400, { error: "invalid call" });
        const out = r.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
        const d = r.continue === false ? "deny" : out?.permissionDecision;
        const reason = out?.permissionDecisionReason ?? (r.stopReason as string | undefined) ?? "";
        const urd = r.urd;
        if (d === "deny") return send(res, 200, { decision: "deny", reason });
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
        const proc = (scanOpts?.list ?? listProcesses)().find((p) => p.pid === pid);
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
          for (const k of ["urd_publish", "urd_scripts", "urd_files", "urd_nearby_secrets"] as const) if (input[k] !== undefined) (call as unknown as Record<string, unknown>)[k] = input[k];
          const r = await handlePreToolUse(call as HookInput, "antigravity", { deadlineMs: deadlineOf(input, url), signal: gone.signal });
          if (!r) return send(res, 400, { error: "invalid call" });
          return send(res, 200, antigravityResponse(r));
        }
        if (event === "PostToolUse") {
          const call = antigravityToCall(input);
          if (call) handlePostToolUse(call as HookInput, "antigravity");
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
          const r = await handlePreToolUse(call as HookInput, "cursor", { phoneEvenIfHere, deadlineMs: deadlineOf(input, url), signal: gone.signal });
          if (!r) return send(res, 400, { error: "missing tool_name or tool_input" });
          return send(res, 200, cursorResponse(event, r));
        }
        if (event === "postToolUse") {
          const tool = String(input.tool_name ?? "unknown");
          return send(res, 200, (handlePostToolUse({ ...input, tool_name: tool === "Shell" ? "Bash" : tool, tool_input: {}, session_id: input.conversation_id } as HookInput, "cursor"), {}));
        }
        if (event === "beforeSubmitPrompt") {
          lastPresence = Date.now();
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
          const response = await handlePreToolUse(call, "claude-code", { phoneEvenIfHere: unattended, deadlineMs: deadlineOf(call, url), signal: gone.signal });
          // Fail closed: an error status makes Claude Code block the call.
          if (!response) return send(res, 400, { error: "missing tool_name or tool_input" });
          return send(res, 200, response);
        }
        if (event === "PostToolUse") return send(res, 200, handlePostToolUse(call));
        if (event === "SessionStart") return send(res, 200, handleSessionStart(call));
        if (event === "UserPromptSubmit") return send(res, 200, handleUserPromptSubmit(call));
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
        return send(res, 200, { seq: entry.seq });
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
        link.notifyStatus(state.frozen, statusExtra());
        const e = ledger.appendEvent({ agent: trusted ? "user" : "local", tool: "Mode", input: { mode: body.mode }, tier: "low", decision: "recorded", summary: `Mode set to ${body.mode}${trusted ? " (with sudo)" : " by a program on this computer"}` });
        log(`#${e.seq} ${e.summary}`);
        return send(res, 200, { mode: state.mode, away: isAway() });
      }

      // Register a decoy planted by `urd bait add`. Adding a decoy only ever adds an alarm.
      if (req.method === "POST" && url.pathname === "/bait") {
        const b = JSON.parse(await readBody(req)) as Partial<Bait>;
        if (typeof b.path !== "string" || !path.isAbsolute(b.path) || typeof b.marker !== "string" || !/^URDBAIT[0-9A-F]{12}$/.test(b.marker)) {
          return send(res, 400, { error: "invalid decoy" });
        }
        // A decoy, once planted, can't be swapped for another marker: that would disarm it.
        const existing = readBaits().find((x) => x.path === b.path);
        if (existing && existing.marker !== b.marker && !tokenOk((b as { token?: string }).token)) return send(res, 409, { error: "a decoy is already planted there; replacing it needs sudo" });
        if (existing && existing.marker === b.marker) return send(res, 200, { ok: true, already: true });
        baits = [...readBaits().filter((x) => x.path !== b.path), { path: b.path, marker: b.marker, created: b.created ?? new Date().toISOString() }];
        fs.writeFileSync(baitFile, JSON.stringify(baits, null, 2) + "\n", { mode: 0o600 });
        const e = ledger.appendEvent({ agent: "local", tool: "Bait", input: { path: b.path }, tier: "low", decision: "recorded", summary: `Decoy credentials planted at ${b.path}` });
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
        if (!["session", "agent", "project"].includes(b.scope ?? "")) return send(res, 400, { error: "scope must be session, agent or project" });
        const r = addStop(b.scope as Stop["scope"], b, "the dashboard or command line");
        return "error" in r ? send(res, 400, r) : send(res, 200, { stop: r });
      }
      if (req.method === "POST" && url.pathname === "/deny-all") {
        const n = waitingNow.size;
        for (const w of waitingNow.values()) w.cancel.abort();
        return send(res, 200, { denied: n });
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
      void link.refresh().then((p) => p && log(`phone link: ${link.phones().length} phone(s) via ${link.relayUrl()}`));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      if (opts.socket) {
        // Any local user may ask Urd for a verdict; only Urd's own user can
        // create files in the socket's folder, so nobody can impersonate it.
        fs.chmodSync(opts.socket, 0o666);
        log(`listening on ${opts.socket} (policy: ${policies.get().source}, key ${ledger.keyId() ?? "none"})`);
      } else {
        log(`listening on http://${opts.host}:${port} (policy: ${policies.get().source}, key ${ledger.keyId() ?? "none"})`);
      }
      resolve({
        server,
        port,
        close: () =>
          new Promise<void>((r) => {
            closed = true;
            checks.close();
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
            void link.goodbye().then(() => link.stop()).then(() =>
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
