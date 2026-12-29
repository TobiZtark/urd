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
 * Also here: which programs may leave the sandbox today, in which project. You say yes once for
 * each, not at every command.
 */
import path from "node:path";
import type { ToolCall, Verdict } from "../types.js";
import { TIER_ORDER } from "../types.js";
import { readJson, writeJsonAtomic } from "./jsonFile.js";
import { oneAtATime } from "./approvals.js";
import type { Programs } from "./programs.js";
import type { Scope } from "./scope.js";
import { analyzeShell, programName } from "../shell.js";

export const WORK_MIN_MINUTES = 30;
export const WORK_MAX_MINUTES = 16 * 60;
/** From this many questions in an hour, the offer to let it work comes first. */
export const OFFER_AT = 5;
/** How long a yes from the list waits for the agent to try again. What it covers can change meanwhile, so not long. */
export const APPROVED_FOR_MS = 2 * 3_600_000;

/** Goes ahead during work time. Anything not listed here is saved for you: new checks start out strict. */
const COVERED = new Set(["outside-sandbox", "unread-program", "plan-approval"]);
/** Goes ahead only once Urd has copied what's deleted, so it can be undone. */
const WITH_COPY = new Set(["rm-recursive-force", "find-delete", "git-clean-force"]);

/**
 * Anything that could change where a delete lands, in the same command: something moved or linked
 * into the project first, git pointed at another folder, a program redefined.
 */
const MOVES_THE_TARGET = /\b(mv|ln|mount|umount|ditto|rsync|dd|alias|function|chroot|pushd|popd)\b|\(\s*\)|GIT_|worktree/i;

/** What a delete removes, as full paths, or "clean" for git clean. */
export type Deletes = { targets: string[]; clean: boolean };

/**
 * Does this only delete things inside the project (or in the temporary folder), and what exactly?
 * Read strictly: every deleting command has to be there in plain sight, with plain paths. A script
 * that deletes, a path from a variable or a step to somewhere else, and it's one for you. The copy
 * is then checked against the same list before anything runs: see `mustHave` in snapshot.ts.
 */
export function deletesInside(call: ToolCall, v: Verdict, project: string): Deletes | null {
  const command = call.tool_input.command;
  const cwd = call.cwd;
  if (typeof command !== "string" || !cwd || !path.isAbsolute(cwd) || project === "/" || !within(cwd, project)) return null;
  if (MOVES_THE_TARGET.test(command)) return null;
  if (v.matches.some((m) => WITH_COPY.has(m.ruleId) && /\bscripts?\b/i.test(m.reason))) return null;
  const a = analyzeShell(command);
  if (a.tooDeep || a.malformed || a.elevated.length || a.inlineCode.length) return null;
  const inProject = (p: string) => p !== project && within(p, project) && !p.slice(project.length).split("/").some((x) => x.toLowerCase() === ".git");
  const inTemp = (p: string) => /^(\/private)?\/tmp\/./.test(p);
  const dirs = [cwd];
  const out: Deletes = { targets: [], clean: false };
  let deletes = 0;
  for (const c of a.commands) {
    if (!c.argv.length) continue;
    if (c.dynamicProgram || c.viaXargs) return null;
    const prog = programName(c);
    const rest = c.argv.slice(1);
    const dynamic = (c.dynamicArgs ?? []).slice(1);
    if (prog === "cd") {
      if (rest.length !== 1 || dynamic.some(Boolean) || /^[-~]/.test(rest[0]!)) return null;
      const to = path.resolve(dirs[dirs.length - 1]!, rest[0]!);
      if (to !== project && !inProject(to)) return null;
      dirs.push(to);
      continue;
    }
    let targets: string[];
    if (["rm", "rmdir", "unlink"].includes(prog)) targets = rest.filter((w) => !w.startsWith("-"));
    else if (prog === "find") {
      if (rest.some((w) => /^-(exec|execdir|ok|okdir|L|H|follow|files0-from)$/.test(w))) return null;
      const end = rest.findIndex((w) => /^[-(!]/.test(w));
      // Its starting folder isn't deleted unless it's named: `find . -delete` empties the project, and that's copied.
      targets = (end < 0 ? rest : rest.slice(0, end)).map((w) => (w === "." ? "./*" : w));
      if (!targets.length) targets = ["./*"];
    } else if (prog === "git" && rest.includes("clean")) {
      // Only its own short options: no -C, -c, --git-dir or --work-tree.
      if (rest[0] !== "clean" || rest.slice(1).some((w) => !/^-[dfxXnq]+$/.test(w)) || dirs.length > 1) return null;
      deletes++;
      out.clean = true;
      continue;
    } else continue;
    if (dynamic.some(Boolean) || !targets.length) return null;
    deletes++;
    for (const t of targets) {
      if (/^~/.test(t)) return null;
      // A pattern followed by more path (*/src) could go through a link to somewhere else.
      if (/[*?[{][^/]*\//.test(t)) return null;
      for (const d of dirs) {
        const abs = path.resolve(d, t);
        if (!inProject(abs) && !inTemp(abs)) return null;
        out.targets.push(/\/$/.test(t) ? abs + "/" : abs);
      }
    }
  }
  return deletes ? out : null;
}

/** Work time is for a project. Not your home folder, what's above it, or a folder that holds everything. */
export function isProject(cwd: string | null | undefined, home: string): cwd is string {
  if (!cwd || !path.isAbsolute(cwd) || path.resolve(cwd) !== cwd || within(home, cwd)) return false;
  if (!within(cwd, home)) return cwd.split("/").filter(Boolean).length >= 2 && !/^\/(etc|usr|bin|sbin|System|Library|Applications|private\/etc|dev|boot|proc|sys)(\/|$)/.test(cwd);
  const first = path.relative(home, cwd).split("/");
  if (first[0]!.startsWith(".")) return false;
  return first.length > 1 || !["Downloads", "Documents", "Desktop", "Library", "Pictures", "Movies", "Music", "Public", "Applications"].includes(first[0]!);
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
  /** You said no. Kept a while, so the agent can be told. */
  refusedAt?: number;
  /** The helper inside the session that asked, if one did. */
  helper?: string;
  /** Saved because nobody answered, rather than while it cooked. */
  late?: boolean;
  /** Your phone rang for it and you didn't answer. */
  rang?: boolean;
  /** For a change to a file, a website or a tool: exactly which one you were shown. */
  exact?: string;
  /** The session that asked has stopped working since. */
  idle?: boolean;
  /** How the agent has been told what you decided. */
  heard?: Heard[];
}
/** While it worked, just before it would have stopped, woken after it had, or with your next message. */
export type Heard = "working" | "stopping" | "woken" | "prompt";

interface Saved {
  passes: WorkPass[];
  skipped: Skipped[];
  sandbox: Array<{ agent: string; cwd: string; until: number; key: string; name: string }>;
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

/** Questions one yes answers for a day, for the programs in it. */
const LEAVES = new Set(["outside-sandbox", "unread-program"]);
const HIGH = TIER_ORDER.indexOf("high");
const asking = (v: Verdict) => v.matches.filter((m) => TIER_ORDER.indexOf(m.tier) >= HIGH);

export const onlyLeavesSandbox = (v: Verdict): boolean => {
  const a = asking(v);
  return v.decision === "ask" && a.length > 0 && a.every((m) => LEAVES.has(m.ruleId));
};

/** Urd can't tell what it would do, and that's the only thing wrong with it. */
export const onlyUnclear = (v: Verdict): boolean => {
  const a = asking(v);
  return v.decision === "ask" && a.every((m) => ["dynamic-command", "unresolved-argument"].includes(m.ruleId) || LEAVES.has(m.ruleId)) && a.some((m) => !LEAVES.has(m.ruleId));
};

export class WorkTime {
  private data: Saved;
  private readonly file: string;
  /** Asked about leaving the sandbox, not yet known to have run. */
  private pending: Array<{ agent: string; id: string; cwd: string; at: number; programs: Programs }> = [];
  /** Commands sent back to be written plainly: when, and which. */
  private sentBack = new Map<string, Array<{ at: number; text: string }>>();
  private onScreen = new Map<string, Skipped>();
  private asks = new Map<string, number[]>();
  /** The folder each session started in: agents move around inside it. */
  private roots = new Map<string, { agent: string; cwd: string; at: number }>();

  constructor(dataDir: string, onDamaged?: (why: string) => void) {
    this.file = path.join(dataDir, "work.json");
    const d = readJson<Partial<Saved> | null>(this.file, null, onDamaged);
    const list = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
    this.data = { passes: list(d?.passes), skipped: list<Skipped & { told?: boolean }>(d?.skipped).map(({ told, ...s }) => (told ? { ...s, heard: ["prompt" as const] } : s)), sandbox: list<Saved["sandbox"][number]>(d?.sandbox).filter((s) => typeof s?.key === "string") };
  }

  private save(): void {
    writeJsonAtomic(this.file, this.data);
  }

  /**
   * Where this session works: the folder it was first seen in. It never moves: an agent that could
   * step up a folder first would be asking you for more than the project you think you're saying yes to.
   */
  saw(agent: string, session: string | null | undefined, cwd: string | null): string | null {
    if (!cwd || !path.isAbsolute(cwd)) return null;
    const key = `${agent}|${session ?? cwd}`;
    const had = this.roots.get(key);
    const root = had?.cwd ?? cwd;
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

  /** Does work time cover this? If it deletes something, what the copy has to hold before it runs. */
  covers(p: WorkPass, call: ToolCall, v: Verdict, copied: boolean): { mustHave?: Deletes } | null {
    const a = asking(v);
    if (v.decision !== "ask" || !a.length) return null;
    let mustHave: Deletes | undefined;
    for (const m of a) {
      if (WITH_COPY.has(m.ruleId)) {
        const d = copied ? deletesInside(call, v, p.cwd) : null;
        if (!d) return null;
        mustHave = d;
      } else if (m.ruleId === "broad-kill") {
        // Your dev servers. Not everything you have open.
        if (!/every Node\.js program/.test(m.reason)) return null;
      } else if (!COVERED.has(m.ruleId) && !(m.ruleId === "git-push-protected" && p.push)) return null;
    }
    return mustHave ? { mustHave } : {};
  }

  /** It didn't run after all: the copy wasn't good enough. */
  undid(p: WorkPass, explain: string): void {
    p.approved = Math.max(0, p.approved - 1);
    if ((p.did[explain] ?? 0) > 1) p.did[explain]!--;
    else delete p.did[explain];
    this.save();
  }

  did(p: WorkPass, seq: number, explain: string): void {
    p.approved++;
    p.firstSeq ??= seq;
    if (explain in p.did || Object.keys(p.did).length < 200) p.did[explain] = (p.did[explain] ?? 0) + 1;
    this.save();
  }

  skip(call: ToolCall, v: Verdict, s: Omit<Skipped, "times" | "canApprove" | "rules" | "at">): Skipped {
    const had = this.data.skipped.find((x) => !x.approvedAt && !x.refusedAt && x.agent === s.agent && x.cwd === s.cwd && x.scope.kind === s.scope.kind && x.scope.text === s.scope.text && x.exact === s.exact);
    const newTool = asking(v).every((m) => m.ruleId === "mcp-first-use");
    const full: Skipped = {
      ...s,
      at: Date.now(),
      times: (had?.times ?? 0) + 1,
      rules: v.matches.filter((m) => m.tier !== "low").map((m) => m.ruleId),
      canApprove: newTool || !oneAtATime(v),
      ...(newTool ? { tool: { tool_name: call.tool_name, mcp_server: (call as { mcp_server?: unknown }).mcp_server } } : {}),
    };
    // Decided long enough ago that it no longer counts.
    const over = (x: Skipped) => Date.now() - (x.approvedAt ?? x.refusedAt ?? Date.now()) > APPROVED_FOR_MS;
    this.data.skipped = [...this.data.skipped.filter((x) => x !== had && !over(x)), full].slice(-100);
    this.save();
    return full;
  }

  /** You said yes to one on the list. It still needs the agent to try it again. */
  approve(seq: number): Skipped | undefined {
    const s = this.data.skipped.find((x) => x.seq === seq && x.canApprove && !x.approvedAt && !x.refusedAt);
    if (s) {
      s.approvedAt = Date.now();
      this.save();
    }
    return s;
  }

  dismiss(which: number | "all"): number {
    const list = this.data.skipped.filter((x) => !x.approvedAt && !x.refusedAt && (which === "all" || x.seq === which));
    for (const s of list) s.refusedAt = Date.now();
    if (list.length) this.save();
    return list.length;
  }

  /** What you decided that this session hasn't heard this way yet. */
  news(agent: string, session: string | null | undefined, cwd: string | null | undefined, helper: unknown, how: Heard): Skipped[] {
    const now = Date.now(), here = (s: Skipped) => s.cwd === null || within(cwd, s.cwd) || within(s.cwd, cwd ?? "\0");
    return this.data.skipped.filter((s) => {
      const at = s.approvedAt ?? s.refusedAt, heard = s.heard ?? [];
      if (!at || now - at > APPROVED_FOR_MS || s.agent !== agent) return false;
      // Your own message can go to a new session in the same project. Urd by itself tells only the one that asked.
      if (s.session !== session && !(how === "prompt" && s.approvedAt && here(s))) return false;
      if (helper !== undefined && helper !== s.helper) return false;
      // A yes that wasn't used is worth one reminder before it stops. A no isn't worth keeping it going.
      if (how === "stopping") return !!s.approvedAt && !heard.includes("stopping") && !heard.includes("woken");
      // Woken, but not used: you're here now, so it's worth saying once more.
      if (how === "prompt") return !heard.some((h) => h !== "woken");
      return !heard.length && (how !== "woken" || !!s.approvedAt);
    });
  }

  /** That session stopped, or is at work again. Says whether anything on the list changed. */
  idle(agent: string, session: string, on: boolean): boolean {
    const list = this.data.skipped.filter((s) => s.agent === agent && s.session === session && !!s.idle !== on && !s.refusedAt);
    for (const s of list) on ? (s.idle = true) : delete s.idle;
    if (list.length) this.save();
    return list.some((s) => !s.approvedAt);
  }

  /** Is this session waiting for you to decide something you can say yes to? */
  awaited(agent: string, session: string): boolean {
    return this.data.skipped.some((s) => s.agent === agent && s.session === session && s.canApprove && !s.approvedAt && !s.refusedAt);
  }

  /** The same thing, already waiting for you. */
  sameWaiting(agent: string, cwd: string | null, scope: Scope, exact: string | undefined): Skipped | undefined {
    return this.data.skipped.find((s) => !s.approvedAt && !s.refusedAt && s.agent === agent && s.cwd === cwd && s.scope.kind === scope.kind && s.scope.text === scope.text && s.exact === exact);
  }

  /** It's waiting for you, and now it's being asked on your screen too. */
  askedAgain(id: string | undefined, s: Skipped): void {
    if (!id) return;
    this.onScreen.set(id, s);
    if (this.onScreen.size > 200) this.onScreen.delete(this.onScreen.keys().next().value!);
  }
  ranAnyway(id: string | undefined): void {
    this.settled(id ? this.onScreen.get(id) : undefined);
    if (id) this.onScreen.delete(id);
  }

  /** You answered it another way: it isn't waiting any more. */
  settled(s: Skipped | undefined): void {
    if (!s) return;
    this.data.skipped = this.data.skipped.filter((x) => x !== s);
    this.save();
  }

  toldAbout(list: Skipped[], how: Heard): void {
    for (const s of list) s.heard = [...new Set([...(s.heard ?? []), how])];
    if (list.length) this.save();
  }

  waiting(): Skipped[] {
    return this.data.skipped.filter((s) => !s.approvedAt && !s.refusedAt).reverse();
  }

  /** It ran after your yes: off the list. */
  done(scope: Scope, agent: string, exact?: string): void {
    const n = this.data.skipped.length;
    this.data.skipped = this.data.skipped.filter((s) => !(s.approvedAt && s.agent === agent && s.scope.kind === scope.kind && s.scope.text === scope.text && s.exact === exact));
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
      waiting: this.data.skipped.filter((s) => !s.approvedAt && !s.refusedAt && s.agent === p.agent && within(s.cwd, p.cwd) && s.at >= p.started).length,
    }));
  }

  // --- Leaving the sandbox: one question a day for each program in each project ---

  mayLeaveSandbox(agent: string, cwd: string | null | undefined, keys: string[]): boolean {
    const now = Date.now();
    return keys.length > 0 && keys.every((k) => this.data.sandbox.some((s) => s.until > now && s.agent === agent && s.key === k && within(cwd, s.cwd)));
  }

  askedToLeave(agent: string, call: ToolCall, cwd: string | null, programs: Programs): void {
    if (!call.tool_use_id || !cwd) return;
    this.pending = this.pending.filter((p) => Date.now() - p.at < 3_600_000).slice(-200);
    this.pending.push({ agent, id: call.tool_use_id, cwd, at: Date.now(), programs });
  }

  left(agent: string, cwd: string, programs: Programs): void {
    const until = Date.now() + 24 * 3_600_000;
    const old = this.data.sandbox.filter((s) => s.until > Date.now() && !(s.agent === agent && s.cwd === cwd && programs.keys.includes(s.key)));
    this.data.sandbox = [...old, ...programs.keys.map((key, i) => ({ agent, cwd, until, key, name: programs.names[i] ?? programs.names[0]! }))].slice(-500);
    this.save();
  }

  /** What may leave today, for `urd sandbox`. */
  leaving(): Array<{ agent: string; cwd: string; until: number; name: string }> {
    return this.data.sandbox.filter((s) => s.until > Date.now()).map(({ agent, cwd, until, name }) => ({ agent, cwd, until, name }));
  }

  /** A command ran. If you were asked about it leaving the sandbox, you said yes. Returns the project and programs it was for. */
  ran(agent: string, id: string | undefined): { cwd: string; programs: Programs } | null {
    const hit = id ? this.pending.find((p) => p.agent === agent && p.id === id) : undefined;
    if (!hit) return null;
    this.pending = this.pending.filter((p) => p !== hit);
    this.left(agent, hit.cwd, hit.programs);
    return hit;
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
