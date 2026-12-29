/** What the daemon is made of, and what its parts share. */
import type { LookoutReport, LookoutStatus } from "./lookout.js";
import http from "node:http";
import { type Alert, AlertWatcher, type Bait, type DigestDay, type DigestFacts } from "../advisor.js";
import type { Proc, Unconnected } from "../agents.js";
import { CheckPool } from "../checkPool.js";
import { CompanyPolicyStore } from "../companyPolicy.js";
import type { CompanyStatus } from "./company.js";
import type { FileDiff } from "../diff.js";
import { type FleetConfig, FleetLink } from "../fleet.js";
import type { InstructionFile } from "../instructions.js";
import { Ledger, type LedgerEntry } from "../ledger.js";
import { PhoneLink } from "../phoneLink.js";
import type { Policy } from "../policy.js";
import type { SessionFacts } from "../session.js";
import { SessionTaint } from "../sessionRisk.js";
import { Shadow } from "../shadow.js";
import type { SnapshotRecord } from "../snapshot.js";
import type { ToolCall, Verdict } from "../types.js";
import { Approvals, type Trust } from "./approvals.js";
import type { One, Ran, Running } from "../running.js";
import type { Caller } from "./caller.js";
import { DecisionLog } from "./decisionLog.js";
import { InstructionsSeen } from "./instructionsSeen.js";
import { KnownTools } from "./knownTools.js";
import { Lineage, type LineageNode } from "./lineage.js";
import { Notes } from "./notes.js";
import { Notices } from "./notices.js";
import { PolicyHolder } from "./policyHolder.js";
import { RecordReader } from "./recordReader.js";
import { RecordViews } from "./recordViews.js";
import { scopeOf } from "./scope.js";
import type { DaemonState, Mode, Stop } from "./state.js";
import { Helpers } from "./view.js";
import { Watches } from "./watches.js";
import { type Heard, type Skipped, type WorkPass, WorkTime } from "./work.js";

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
  /** Is this caller root, in place of asking the operating system (tests). */
  isRoot?: (req: http.IncomingMessage) => boolean;
  /** How long after starting before "the lookout isn't on" counts, and the first look for company stops (tests). */
  settleMs?: number;
  /** The file that starts the lookout, when it's turned on (tests). */
  lookoutUnit?: string;
}

export interface RunningDaemon {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

/** Hook input from Claude Code, plus facts `urd hook` adds for session checks. */
export type HookInput = ToolCall & { tool_response?: unknown; urd_session?: SessionFacts; source?: string };

/** One request over Urd's socket or port. */
export interface Asked {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  /** Stops what's waiting when the caller hangs up. */
  gone: AbortController;
  /** Which program sent a hook call, still being worked out. */
  callerP: Promise<Caller | null>;
}

/**
 * What the daemon's parts share. startDaemon (server.ts) starts the parts in order, and each adds
 * what the others need. What a part keeps to itself stays in its own file.
 */
export interface Daemon {
  // --- set up in server.ts ---
  log: (line: string) => void;
  policies: PolicyHolder;
  checks: CheckPool;
  checkTimes: number[];
  /**
   * Things you should hear about at your desk: an agent waiting for your approval, or an alert.
   * urd notify listens to these and shows them as desktop notifications. Memory only.
   */
  notices: Notices;
  decisionLog: DecisionLog;
  ledger: Ledger;
  views: RecordViews;
  record: RecordReader;
  snapshotsInDaemon: boolean;
  dataDir: string;
  fleetCfg: FleetConfig | null;
  company: CompanyPolicyStore | null;
  policyNow: () => Policy;
  /** What a file change changes, for the phone and the dashboard. Secrets files are never shown. */
  diffOf: (call: { tool_name: string; tool_input: Record<string, unknown>; cwd?: string | null; urd_before?: string | null; }) => (FileDiff & { summary: string; }) | null;
  idleMs: number;
  state: DaemonState;
  tokenOk: (t: unknown) => boolean;
  lastPresence: number;
  /** When you last answered on your phone. */
  lastAnswer: number;
  anchorSoon: () => void;
  setState: (next: Partial<DaemonState>) => void;
  /** Stop every agent. Returns false when they were already stopped. */
  freeze: (by: string) => boolean;
  /** Let agents run again. Returns false when they weren't stopped. */
  resume: (by: string) => boolean;
  approvals: Approvals;
  /** When urd notify was last asked to compare Claude Code's session files with the record. First after 5 minutes. */
  lastSessionCheck: number;
  work: WorkTime;
  instructions: InstructionsSeen;
  notes: Notes;
  known: KnownTools;
  shadow: Shadow;
  sessionTaint: SessionTaint;
  lineage: Lineage;
  sessionName: (n: LineageNode) => string;
  noteLineage: (agent: string, call: HookInput, caller: Caller | null) => void;
  watches: Watches;
  grantList: () => { id: string; of: number; explain: string; covers: string; project: string; agent: string; until: number; }[];
  watcher: AlertWatcher;
  opts: DaemonOptions;

  // --- from alerts.ts ---
  baitFile: string;
  baitsDamaged: string | null;
  /** Projects whose files couldn't be copied lately, and why: don't promise an undo there. */
  noCopy: Map<string, { at: number; why: string; }>;
  readBaits: () => Bait[];
  baits: Bait[];
  raise: (a: Alert, ctx?: { cwd?: string | null; session?: string | null; }) => void;
  digestNow: () => Promise<{ text: string; by: "claude" | "local"; say?: string; facts: DigestFacts; day: DigestDay; }>;
  sendDigest: () => Promise<{ text: string; by: "claude" | "local"; say?: string; facts: DigestFacts; day: DigestDay; }>;
  runningFile: string;
  startupAlerts: Alert[];
  digestTimer: NodeJS.Timeout;

  // --- from otherAgents.ts ---
  runs: Map<number, { agent: string; session: string; cwd: string | null; started: string; }>;
  unconnectedNow: Array<Unconnected & { since: string; hint: string }>;
  asRootNow: Unconnected[];
  warnedAt: Map<string, number>;
  sawHook: (agent: string) => void;
  scanOpts: { intervalMs: number; list: () => Proc[] | Promise<Proc[]>; } | null;
  closed: boolean;
  scanAgents: () => Promise<void>;
  scanTimer: NodeJS.Timeout | null;
  firstScan: NodeJS.Timeout;
  fleet: FleetLink | null;
  fleetTimer: NodeJS.Timeout | null;
  recordTimer: NodeJS.Timeout | null;
  firstCheckIn: NodeJS.Timeout | null;
  /** Check in with the company now, rather than at the next minute. */
  checkInNow: () => void;
  fetchCompanyPolicy: () => Promise<void>;

  // --- from lookout.ts ---
  lookout: {
    report: (b: LookoutReport, gone: AbortSignal) => Promise<{ stop: string[]; decoys: string[] }>;
    status: () => LookoutStatus;
    /** There's something new for it: answer now. */
    nudge: () => void;
    /** Ask it to stop a program it told you about. Needs your fingerprint, or sudo. */
    stop: (run: string, by: string) => { error: string } | { ok: true; name: string };
    allow: (key: string, by: string) => { error: string } | { ok: true; name: string };
    forget: (key: string, by: string) => number;
    close: () => void;
  };

  // --- from standing.ts ---
  /** When a desktop notifier last asked for notices: tells urd doctor whether notifications can show. */
  lastNotifierPoll: number | null;
  waitingNow: Map<number, { seq: number; explain: string; agent: string; project: string; tier: string; expires: number; session?: string; cwd: string | null; cancel: AbortController; move: AbortController | null; }>;
  /** You switched requests to your computer: what's waiting on the phone and can be asked on the computer moves there. */
  moveWaitingHere: () => void;
  noteDecision: (d: { seq: number; at: number; explain: string; outcome: string; agent: string; project: string; }) => void;
  statusExtra: () => { unconnected: (Unconnected & { since: string; hint: string; })[]; asRoot: Unconnected[]; runs: { agent: string; session: string; cwd: string | null; started: string; pid: number; }[]; by: string | null; since: string | null; grants: { id: string; of: number; explain: string; covers: string; project: string; agent: string; until: number; }[]; trusts: { plan?: number | undefined; id: string; agent: string; session: string; project: string; until: number; used: number; limit: number; by: string; }[]; work: { id: string; agent: string; project: string; cwd: string; until: number; push: boolean; approved: number; waiting: number; }[]; skipped: { seq: number; at: number; agent: string; project: string; explain: string; why: string; what: string; times: number; canApprove: boolean; late: boolean; hears: boolean; idle: boolean; }[]; workable: { agent: string; cwd: string; project: string; }[]; shadow: { until: number; quiet: number; } | null; stops: Stop[]; allowances: { id: string; explain: string; covers: string; agent: string; project: string; created: string; }[]; watches: { id: string; query: string; label: string; }[]; mutedUntil: number | null; mode: Mode; away: boolean; glance: { calls: number; asked: number; blocked: number; working: { agent: string; project: string; last: number; }[]; decisions: { seq: number; at: number; explain: string; outcome: string; agent: string; project: string; }[]; }; };
  glanceSoon: () => void;
  /** A trust ended: record it, and tell you what it approved while it was on. */
  trustEnded: (t: Trust, why: string) => void;
  endTrust: (id: string, by: string) => number;
  /** Start trusting a session. Loosening, so only from your phone (with your fingerprint) or sudo. */
  startTrust: (t: { agent: string; session: string; cwd: string | null; minutes: number; plan?: number; }, by: string) => Trust | null;
  skippedForPhone: (s: Skipped) => { seq: number; at: number; agent: string; project: string; explain: string; why: string; what: string; times: number; canApprove: boolean; };
  /** Work time ended: what went ahead, and what's waiting for you. */
  workEnded: (p: WorkPass, why: string) => void;
  /** Deletes let through in work time, until their copy is made: it has to hold everything that goes. */
  cooking: Map<number, { pass: WorkPass; call: ToolCall; verdict: Verdict; explain: string; scope: ReturnType<typeof scopeOf>; }>;
  cookedBadly: (seq: number, why: string) => void;
  endWork: (id: string, by: string) => number;
  /** Start work time. Loosening, so only from your phone (with your fingerprint) or sudo. */
  startWork: (w: { agent: string; cwd: string; minutes: number; push: boolean; }, by: string) => WorkPass | null;
  /** You said yes to something saved while the agent worked. It can run once, if the agent tries it again. */
  /** What stopped agents had already started: still running, and ending it. */
  sawCommand: (r: Ran) => void;
  runningNow: () => Array<{ seq: number; agent: string; project: string; explain: string; since: number }>;
  lookRunning: () => Promise<Running[]>;
  watchRunning: () => void;
  endOrder: () => One[] | null;
  endRunning: (by: string, here: boolean) => Promise<{ found: number; ones?: One[]; error?: string }>;
  /** What you decided after an agent moved on: what it should hear now, and a stopped session waiting to. */
  newsFor: (call: HookInput, how: Heard, agent?: string) => string | null;
  willHear: (s: Skipped) => boolean;
  sessionActive: (session: string | undefined, agent?: string) => void;
  sessionStops: (call: HookInput, agent: string, quiet?: boolean) => string | null;
  somethingDecided: () => void;
  waitForNews: (call: HookInput, caller: Caller | null, signal: AbortSignal | undefined, ms: number, agent?: string) => Promise<{ text?: string; done?: boolean }>;
  closeLater?: () => void;
  allowSkipped: (seq: number, by: string) => Skipped | null;
  dismissSkipped: (id: string) => number;
  /** Shadow mode ended: record it, and tell you what it found and what to change. */
  shadowEnded: (why: string) => void;
  revoke: (id: string | undefined, by: string) => void;
  isAway: () => boolean;

  // --- from phoneCommands.ts ---
  link: PhoneLink;

  // --- from stops.ts ---
  /** One-time tokens for snapshot records we asked for: token -> record entry number. */
  pending: Map<string, { seq: number; expires: number; }>;
  issueToken: (seq: number) => string;
  recordSnapshot: (r: SnapshotRecord) => LedgerEntry;
  /** The copy that was promised couldn't be made: don't run something you were told you could undo. */
  noCopyAnswer: (r: Record<string, unknown>, why: string) => Record<string, unknown>;
  /** Reported by the hook too, which reads the scripts as you. */
  scriptChanged: (of: number, files: string[], session: string | null, cwd: string | null) => void;
  stopFor: (agent: string, session: string | null | undefined, cwd: string | null | undefined) => Stop | undefined;
  stoppedReason: (x: Stop) => string;
  addStop: (scope: Stop["scope"], t: { agent?: string; session?: string; cwd?: string; }, by: string) => Stop | { error: string; };
  removeStops: (id: string, by: string) => number;
  enactStop: (stop: Stop, why: string) => void;

  // --- from company.ts ---
  companyStatus: () => CompanyStatus | null;
  /** Take a newer signed list of the company's stops. Throws if it isn't the company's. */
  applyCompanyStops: (doc: string, sig: string) => boolean;
  keepCompanyRules: () => void;
  companyStopsVersion: () => number;
  closeCompany?: () => void;

  removeAllowance: (id: string, by: string) => void;
  addWatch: (query: string, by: string) => ReturnType<Watches["add"]>;
  removeWatch: (id: string, by: string) => number;
  /** Check a call just recorded against every saved search. Never allowed to get in the way of the call. */
  checkWatches: (entry: LedgerEntry, call: ToolCall, verdict: Verdict, agent: string) => void;

  // --- from liveView.ts ---
  helpers: Helpers;
  /** Pairs of sessions that left files for each other lately. */
  passing: Map<string, { a: string; b: string; at: number; }>;
  /** Agents at work now, what they've just asked to do, and what's held for you. */
  liveView: (after: number) => Record<string, unknown>;
  /** One action for the phone: what the list has, plus why and the whole command, masked. */
  actionForPhone: (seq: number) => Record<string, unknown>;

  // --- from preToolUse.ts ---
  alertsMutedUntil: number;
  handlePreToolUse: (call: HookInput, agent?: string, opts?: { phoneEvenIfHere?: boolean; phoneBecause?: string; deadlineMs?: number; signal?: AbortSignal; caller?: Promise<Caller | null>; /** Its commands go into Urd's own sandbox when that's on. */ boxes?: boolean; }) => Promise<Record<string, unknown> | null>;

  // --- from otherEvents.ts ---
  /** You typed a prompt: you're at the computer. Only the time is kept, never the prompt. */
  handleStop: (call: HookInput, caller: Caller | null) => Record<string, unknown>;
  handleUserPromptSubmit: (call: HookInput, caller?: Caller | null) => Record<string, unknown>;
  handlePostToolUse: (call: HookInput, agent?: string, caller?: Caller | null) => Record<string, unknown>;
  /** Only what Urd's hook could have sent: a few files, not too long. */
  instructionList: (v: unknown) => InstructionFile[];
  noteInstructions: (f: InstructionFile, agent: string, call: { session_id?: string; cwd?: string; }) => void;
  handleSessionStart: (call: HookInput) => Record<string, unknown>;
}
