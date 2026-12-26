/**
 * "Let it work": one yes for a stretch of work instead of one for every step.
 *
 * It covers one kind of agent in one project folder, every session there and the helpers they
 * start, until a time you pick. While it's on, nobody is asked:
 * - what can be undone, or stays on this computer, goes ahead and is recorded;
 * - everything else is refused for now and saved for you, and the agent is told to carry on with
 *   the rest. Nothing saved runs by itself: you approve it, and the agent has to try it again.
 * What Urd blocks outright stays blocked.
 *
 * Also here: which projects may leave the sandbox today. You say yes once, not at every command.
 */
import path from "node:path";
import type { ToolCall, Verdict } from "../types.js";
import { TIER_ORDER } from "../types.js";
import { readJson, writeJsonAtomic } from "./jsonFile.js";
import { oneAtATime } from "./approvals.js";
import type { Scope } from "./scope.js";
import { analyzeShell, programName } from "../shell.js";

export const WORK_MIN_MINUTES = 30;
export const WORK_MAX_MINUTES = 16 * 60;
/** From this many questions in an hour, the offer to let it work comes first. */
export const OFFER_AT = 5;

/** Goes ahead during work time. Anything not listed here is saved for you: new checks start out strict. */
const COVERED = new Set(["broad-kill", "outside-sandbox", "plan-approval"]);
/** Goes ahead only in the folder Urd saves a copy of first, so it can be undone. */
const WITH_COPY = new Set(["rm-recursive-force", "find-delete", "git-clean-force", "ci-workflow-write"]);
/** Programs that only look: not knowing which file they're given can't cost you a file. What they show is watched for secrets. */
const ONLY_LOOKS = /^(cat|head|tail|grep|egrep|fgrep|rg|ls|wc|file|stat|diff|cmp|unzip|zipinfo|sort|uniq|cut|jq|du|less|more|nl|strings|md5|shasum|sha256sum|cksum) (is given|gets its file names)/;

/**
 * Does this only delete things inside the folder Urd copies first (or in the temporary folder)?
 * Read strictly: every deleting command has to be there in plain sight, with plain paths. A script
 * that deletes, a path from a variable or a step to somewhere else, and it's one for you.
 */
export function deletesOnlyInside(call: ToolCall, v: Verdict): boolean {
  const command = call.tool_input.command;
  const root = call.cwd;
  if (typeof command !== "string" || !root || !path.isAbsolute(root) || root === "/") return false;
  if (v.matches.some((m) => WITH_COPY.has(m.ruleId) && /\bscripts?\b/i.test(m.reason))) return false;
  const a = analyzeShell(command);
  if (a.tooDeep || a.malformed || a.elevated.length || a.inlineCode.length) return false;
  const inRoot = (p: string) => p !== root && within(p, root) && !within(p, path.join(root, ".git"));
  const inTemp = (p: string) => /^(\/private)?\/tmp\/./.test(p);
  const dirs = [root];
  let deletes = 0;
  for (const c of a.commands) {
    if (!c.argv.length) continue;
    if (c.dynamicProgram || c.viaXargs) return false;
    const prog = programName(c);
    const rest = c.argv.slice(1);
    const dynamic = (c.dynamicArgs ?? []).slice(1);
    if (["pushd", "popd", "chroot"].includes(prog)) return false;
    if (prog === "cd") {
      if (rest.length !== 1 || dynamic.some(Boolean) || /^[-~]/.test(rest[0]!)) return false;
      const to = path.resolve(dirs[dirs.length - 1]!, rest[0]!);
      if (to !== root && !inRoot(to)) return false;
      dirs.push(to);
      continue;
    }
    let targets: string[] | null = null;
    if (["rm", "rmdir", "unlink"].includes(prog)) targets = rest.filter((w) => !w.startsWith("-"));
    else if (prog === "find") {
      if (rest.some((w) => /^-(exec|execdir|ok|okdir|L|follow)$/.test(w))) return false;
      const end = rest.findIndex((w) => /^[-(!]/.test(w));
      // Its starting folder isn't deleted unless it's named: `find . -delete` empties the project, and that's copied.
      targets = (end < 0 ? rest : rest.slice(0, end)).map((w) => (w === "." ? "./x" : w));
      if (!targets.length) targets = ["./x"];
    } else if (prog === "git" && rest.includes("clean")) {
      if (rest[0] !== "clean") return false; // -C, --git-dir, --work-tree
      deletes++;
      continue;
    } else continue;
    if (dynamic.some(Boolean) || !targets.length) return false;
    deletes++;
    for (const t of targets) {
      if (/^~/.test(t)) return false;
      if (!dirs.every((d) => inRoot(path.resolve(d, t)) || inTemp(path.resolve(d, t)))) return false;
    }
  }
  return deletes > 0;
}

export interface WorkPass {
  id: string;
  agent: string;
  cwd: string;
  project: string;
  started: number;
  until: number;
  by: string;
  /** It may push to a protected branch such as main. Never a force push. */
  push: boolean;
  approved: number;
  /** The first few things it approved, for the summary. */
  did: Record<string, number>;
  firstSeq: number | null;
}

export interface Skipped {
  seq: number;
  at: number;
  agent: string;
  session: string | null;
  cwd: string | null;
  project: string;
  explain: string;
  why: string;
  what: string;
  rules: string[];
  scope: Scope;
  times: number;
  /** You can say yes to it from the list. What needs you every time can't be. */
  canApprove: boolean;
  /** For a tool no agent has used before: enough to remember it by. */
  tool?: { tool_name: string; mcp_server?: unknown };
  approvedAt?: number;
  /** The agent has been told you said yes. */
  told?: boolean;
}

interface Saved {
  passes: WorkPass[];
  skipped: Skipped[];
  sandbox: Array<{ agent: string; cwd: string; until: number }>;
}

/** What the phone sends, inside the signed answer: "work:480" or "work:480:push". */
export function parseWork(v: unknown): { minutes: number; push: boolean } | null {
  const m = typeof v === "string" ? /^work:(\d{1,4})(:push)?$/.exec(v) : null;
  if (!m) return null;
  const minutes = Number(m[1]);
  return minutes >= WORK_MIN_MINUTES && minutes <= WORK_MAX_MINUTES ? { minutes, push: !!m[2] } : null;
}

export const within = (cwd: string | null | undefined, root: string): boolean =>
  !!cwd && (cwd === root || cwd.startsWith(root.endsWith("/") ? root : root + "/"));

const HIGH = TIER_ORDER.indexOf("high");
const asking = (v: Verdict) => v.matches.filter((m) => TIER_ORDER.indexOf(m.tier) >= HIGH);

export const onlyLeavesSandbox = (v: Verdict): boolean => {
  const a = asking(v);
  return v.decision === "ask" && a.length > 0 && a.every((m) => m.ruleId === "outside-sandbox");
};

/** Urd can't tell what it would do, and that's the only thing wrong with it. */
export const onlyUnclear = (v: Verdict): boolean => {
  const a = asking(v);
  return v.decision === "ask" && a.every((m) => ["dynamic-command", "unresolved-argument", "outside-sandbox"].includes(m.ruleId)) && a.some((m) => m.ruleId !== "outside-sandbox");
};

export class WorkTime {
  private data: Saved;
  private readonly file: string;
  /** Asked about leaving the sandbox, not yet known to have run. */
  private pending: Array<{ agent: string; id: string; cwd: string; at: number }> = [];
  /** Commands sent back to be written plainly: when, and which. */
  private sentBack = new Map<string, Array<{ at: number; text: string }>>();
  private asks = new Map<string, number[]>();
  /** The folder each session started in: agents move around inside it. */
  private roots = new Map<string, { agent: string; cwd: string; at: number }>();

  constructor(dataDir: string, onDamaged?: (why: string) => void) {
    this.file = path.join(dataDir, "work.json");
    const d = readJson<Partial<Saved> | null>(this.file, null, onDamaged);
    const list = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
    this.data = { passes: list(d?.passes), skipped: list(d?.skipped), sandbox: list(d?.sandbox) };
  }

  private save(): void {
    writeJsonAtomic(this.file, this.data);
  }

  /**
   * Where this session works: the folder it was first seen in, or one above it that it has been in since.
   * Stepping into /tmp doesn't move it, and neither does your home folder or a catch-all like Downloads.
   */
  saw(agent: string, session: string | null | undefined, cwd: string | null, home: string): string | null {
    if (!cwd || !path.isAbsolute(cwd)) return null;
    const key = `${agent}|${session ?? cwd}`;
    const had = this.roots.get(key);
    const catchAll = within(home, cwd) || ["Downloads", "Documents", "Desktop"].some((d) => cwd === path.join(home, d));
    const root = !had || (within(had.cwd, cwd) && !catchAll) ? cwd : had.cwd;
    this.roots.delete(key);
    this.roots.set(key, { agent, cwd: root, at: Date.now() });
    if (this.roots.size > 300) this.roots.delete(this.roots.keys().next().value!);
    return root;
  }

  /** Projects agents worked in lately, to start from the phone or the terminal. */
  recent(): Array<{ agent: string; cwd: string; at: number }> {
    const seen = new Map<string, { agent: string; cwd: string; at: number }>();
    for (const r of [...this.roots.values()].reverse()) {
      if (Date.now() - r.at > 24 * 3_600_000 || r.agent.startsWith("mcp:")) continue;
      const k = `${r.agent}|${r.cwd}`;
      if (!seen.has(k)) seen.set(k, r);
    }
    return [...seen.values()].slice(0, 5);
  }

  start(p: Omit<WorkPass, "approved" | "did" | "firstSeq" | "started">): { pass: WorkPass; replaced: WorkPass[] } {
    const same = (x: WorkPass) => x.agent === p.agent && (x.cwd === p.cwd || within(x.cwd, p.cwd));
    const replaced = this.data.passes.filter(same);
    this.data.passes = this.data.passes.filter((x) => !same(x));
    const pass: WorkPass = { ...p, started: Date.now(), approved: 0, did: {}, firstSeq: null };
    this.data.passes.push(pass);
    this.save();
    return { pass, replaced };
  }

  passFor(agent: string, cwd: string | null | undefined): WorkPass | undefined {
    return this.data.passes.find((p) => p.until > Date.now() && p.agent === agent && within(cwd, p.cwd));
  }

  /** Does work time cover this, or is it one for you? */
  covers(p: WorkPass, call: ToolCall, v: Verdict, copied: boolean): boolean {
    const a = asking(v);
    if (v.decision !== "ask" || !a.length) return false;
    return a.every((m) =>
      WITH_COPY.has(m.ruleId) ? copied && (m.ruleId === "ci-workflow-write" || deletesOnlyInside(call, v))
      : m.ruleId === "unresolved-argument" ? ONLY_LOOKS.test(m.reason)
      : COVERED.has(m.ruleId) || (m.ruleId === "git-push-protected" && p.push));
  }

  did(p: WorkPass, seq: number, explain: string): void {
    p.approved++;
    p.firstSeq ??= seq;
    if (explain in p.did || Object.keys(p.did).length < 200) p.did[explain] = (p.did[explain] ?? 0) + 1;
    this.save();
  }

  skip(call: ToolCall, v: Verdict, s: Omit<Skipped, "times" | "canApprove" | "rules" | "at">): Skipped {
    const had = this.data.skipped.find((x) => !x.approvedAt && x.agent === s.agent && x.cwd === s.cwd && x.scope.kind === s.scope.kind && x.scope.text === s.scope.text);
    const newTool = asking(v).every((m) => m.ruleId === "mcp-first-use");
    const full: Skipped = {
      ...s,
      at: Date.now(),
      times: (had?.times ?? 0) + 1,
      rules: v.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId),
      canApprove: newTool || !oneAtATime(v),
      ...(newTool ? { tool: { tool_name: call.tool_name, mcp_server: (call as { mcp_server?: unknown }).mcp_server } } : {}),
    };
    this.data.skipped = [...this.data.skipped.filter((x) => x !== had), full].slice(-100);
    this.save();
    return full;
  }

  /** You said yes to one on the list. It still needs the agent to try it again. */
  approve(seq: number): Skipped | undefined {
    const s = this.data.skipped.find((x) => x.seq === seq && x.canApprove && !x.approvedAt);
    if (s) {
      s.approvedAt = Date.now();
      this.save();
    }
    return s;
  }

  dismiss(which: number | "all"): number {
    const n = this.data.skipped.length;
    this.data.skipped = which === "all" ? [] : this.data.skipped.filter((x) => x.seq !== which);
    if (n !== this.data.skipped.length) this.save();
    return n - this.data.skipped.length;
  }

  /** Approved, and not tried again yet. */
  readyFor(agent: string, cwd: string | null | undefined): Skipped[] {
    return this.data.skipped.filter((s) => s.approvedAt && Date.now() - s.approvedAt < 12 * 3_600_000 && s.agent === agent && (s.cwd === null || within(cwd, s.cwd) || within(s.cwd, cwd ?? "\0")));
  }

  toldAbout(list: Skipped[]): void {
    for (const s of list) s.told = true;
    if (list.length) this.save();
  }

  waiting(): Skipped[] {
    return this.data.skipped.filter((s) => !s.approvedAt).reverse();
  }

  /** It ran after your yes: off the list. */
  done(scope: Scope, agent: string): void {
    const n = this.data.skipped.length;
    this.data.skipped = this.data.skipped.filter((s) => !(s.approvedAt && s.agent === agent && s.scope.kind === scope.kind && s.scope.text === scope.text));
    if (n !== this.data.skipped.length) this.save();
  }

  end(test: (p: WorkPass) => boolean): WorkPass[] {
    const ended = this.data.passes.filter(test);
    if (ended.length) {
      this.data.passes = this.data.passes.filter((p) => !ended.includes(p));
      this.save();
    }
    return ended;
  }

  list() {
    return this.data.passes.filter((p) => p.until > Date.now()).map((p) => ({
      id: p.id, agent: p.agent, project: p.project, cwd: p.cwd, until: p.until, push: p.push, approved: p.approved,
      waiting: this.data.skipped.filter((s) => !s.approvedAt && s.agent === p.agent && within(s.cwd, p.cwd) && s.at >= p.started).length,
    }));
  }

  // --- Leaving the sandbox: one question a day for each project ---

  mayLeaveSandbox(agent: string, cwd: string | null | undefined): boolean {
    return this.data.sandbox.some((s) => s.until > Date.now() && s.agent === agent && within(cwd, s.cwd));
  }

  askedToLeave(agent: string, call: ToolCall, cwd: string | null): void {
    if (!call.tool_use_id || !cwd) return;
    this.pending = this.pending.filter((p) => Date.now() - p.at < 3_600_000).slice(-200);
    this.pending.push({ agent, id: call.tool_use_id, cwd, at: Date.now() });
  }

  left(agent: string, cwd: string): void {
    this.data.sandbox = [...this.data.sandbox.filter((s) => s.until > Date.now() && !(s.agent === agent && s.cwd === cwd)), { agent, cwd, until: Date.now() + 24 * 3_600_000 }];
    this.save();
  }

  /** A command ran. If you were asked about it leaving the sandbox, you said yes. Returns the project it was for. */
  ran(agent: string, id: string | undefined): string | null {
    const hit = id ? this.pending.find((p) => p.agent === agent && p.id === id) : undefined;
    if (!hit) return null;
    this.pending = this.pending.filter((p) => p !== hit);
    this.left(agent, hit.cwd);
    return hit.cwd;
  }

  /** Stopping agents takes it back. */
  noLeaving(test: (s: { agent: string; cwd: string }) => boolean): void {
    this.pending = [];
    const n = this.data.sandbox.length;
    this.data.sandbox = this.data.sandbox.filter((s) => !test(s));
    if (n !== this.data.sandbox.length) this.save();
  }

  // --- Commands Urd can't read, and how often you're asked ---

  /** Send it back to be written plainly? Not the same command twice, and not over and over. */
  sendBack(key: string, text: string): boolean {
    const now = Date.now();
    const list = (this.sentBack.get(key) ?? []).filter((x) => now - x.at < 600_000);
    if (list.length >= 4 || list.some((x) => x.text === text)) return false;
    list.push({ at: now, text });
    this.sentBack.set(key, list);
    if (this.sentBack.size > 300) this.sentBack.delete(this.sentBack.keys().next().value!);
    return true;
  }

  countAsk(agent: string, cwd: string | null): number {
    const key = `${agent}|${cwd ?? ""}`;
    const list = (this.asks.get(key) ?? []).filter((t) => Date.now() - t < 3_600_000);
    list.push(Date.now());
    this.asks.set(key, list);
    if (this.asks.size > 300) this.asks.delete(this.asks.keys().next().value!);
    return list.length;
  }
}
