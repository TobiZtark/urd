/**
 * Shadow mode: a quiet start. For the first hours or days, Urd lets everyday risky actions
 * through without asking, writes down each one it would have asked about, and then suggests a
 * policy that fits how you actually work, so the questions that remain are rare and worth reading.
 *
 * What it never quietens:
 * - anything critical: still blocked (rm -rf ~, decoys, switching Urd off);
 * - anything that can't be approved for good: secrets, sending data out, publishing, root, agent
 *   settings, cloud keys and access;
 * - high-blast-radius actions you can't undo from this computer: force pushes, pushes to main,
 *   dropping tables, deleting cloud resources, unattended infrastructure changes;
 * - commands Urd can't read, and your own rules;
 * - a company's approvals.
 * Snapshots are still taken, so `urd undo` still works for everything it let through.
 */
import { NO_STANDING } from "./daemon/approvals.js";
import { readJson, writeJsonAtomic } from "./daemon/jsonFile.js";
import { ONE_AT_A_TIME } from "./daemon/rules.js";
import { FLOORS, builtInTiers } from "./policy.js";
import type { Tier, Verdict } from "./types.js";
import { parseDocument, Scalar } from "yaml";

export const SHADOW_DEFAULT_HOURS = 48;
export const SHADOW_MAX_HOURS = 168;
/** A rule that would have asked at least this often is worth a policy change. */
export const SUGGEST_AT = 5;

/** Can't be undone from this computer, or Urd can't tell what it does: these keep asking. */
const HIGH_BLAST = new Set([
  "git-force-push", "git-push-protected", "git-push-delete", "sql-destructive", "database-wipe", "cloud-delete", "infra-apply-unattended",
  "rm-root-or-home", "disk-destroy", "protected-path-write", "broad-kill", "urd-undo", "home-folder-change", "outside-sandbox", "unread-program",
  "unanalyzable", "dynamic-command", "unresolved-argument", "inline-code-risky",
]);

/** Checks shadow mode never quietens, whatever their tier. */
export function stillAsks(ruleId: string): boolean {
  return NO_STANDING.has(ruleId) || ONE_AT_A_TIME.has(ruleId) || ruleId in FLOORS || HIGH_BLAST.has(ruleId) || !(ruleId in builtInTiers());
}

/** Shadow mode lets this through only if every reason it would ask is an everyday one. */
export function shadowCovers(verdict: Verdict): boolean {
  if (verdict.decision !== "ask") return false;
  const reasons = verdict.matches.filter((m) => m.tier === "high");
  return reasons.length > 0 && reasons.every((m) => !stillAsks(m.ruleId));
}

interface Tally {
  count: number;
  sessions: string[];
  projects: string[];
  /** A few examples, for the report: entry number and what it was, in plain words. */
  examples: Array<{ seq: number; explain: string }>;
}

export interface ShadowState {
  id: string;
  started: number;
  until: number;
  by: string;
  /** Every action checked while it was on. */
  checked: number;
  /** Actions it let through that would have asked you. */
  quietActions: number;
  /** The same, by check (an action can match more than one). */
  quiet: Record<string, Tally>;
  /** What still asked you, by check. */
  asked: Record<string, number>;
  /** What was blocked, by check. */
  blocked: Record<string, number>;
  ended?: { at: number; why: string };
}

export interface Suggestion {
  rule: string;
  from: Tier;
  to: Tier;
  count: number;
  why: string;
}

export interface ShadowReport {
  on: boolean;
  state: ShadowState | null;
  /** How many questions you'd have had without shadow mode. */
  wouldHaveAsked: number;
  suggestions: Suggestion[];
  /** Everyday checks that came up rarely: worth keeping as questions. */
  keep: Array<{ rule: string; count: number }>;
}

const add = (list: string[], v: string | null | undefined, max = 50) => {
  if (v && !list.includes(v) && list.length < max) list.push(v);
};

export class Shadow {
  private s: ShadowState | null;

  constructor(private file: string, onDamaged?: (why: string) => void) {
    this.s = readJson<ShadowState | null>(file, null, onDamaged);
  }

  active(now = Date.now()): boolean {
    return !!this.s && !this.s.ended && this.s.until > now;
  }

  state(): ShadowState | null {
    return this.s;
  }

  start(hours: number, by: string): ShadowState {
    const now = Date.now();
    this.s = { id: Math.random().toString(36).slice(2, 10), started: now, until: now + hours * 3_600_000, by, checked: 0, quietActions: 0, quiet: {}, asked: {}, blocked: {} };
    this.save();
    return this.s;
  }

  /** End it. Returns the state if it was on. */
  end(why: string): ShadowState | null {
    if (!this.s || this.s.ended) return null;
    this.s.ended = { at: Date.now(), why };
    this.save();
    return this.s;
  }

  /** If its time is up, end it and return it (once). */
  expired(now = Date.now()): ShadowState | null {
    return this.s && !this.s.ended && this.s.until <= now ? this.end("time's up") : null;
  }

  /** Count an action checked while it was on. */
  note(verdict: Verdict, outcome: "quiet" | "asked" | "blocked" | "pass", at: { seq: number; explain: string; session: string | null; project: string }): void {
    if (!this.active()) return;
    const s = this.s!;
    s.checked++;
    if (outcome === "quiet") {
      s.quietActions++;
      for (const m of verdict.matches.filter((x) => x.tier === "high")) {
        const t = (s.quiet[m.ruleId] ??= { count: 0, sessions: [], projects: [], examples: [] });
        t.count++;
        add(t.sessions, at.session);
        add(t.projects, at.project);
        if (t.examples.length < 3) t.examples.push({ seq: at.seq, explain: at.explain });
      }
    } else if (outcome === "asked" || outcome === "blocked") {
      const into = outcome === "asked" ? s.asked : s.blocked;
      const top = verdict.matches.filter((m) => m.tier === verdict.tier);
      for (const m of top) into[m.ruleId] = (into[m.ruleId] ?? 0) + 1;
    }
    this.saveSoon();
  }

  report(currentTiers: Record<string, Tier>): ShadowReport {
    return shadowReport(this.s, this.active(), currentTiers);
  }

  private timer: NodeJS.Timeout | null = null;
  private saveSoon(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.save();
    }, 2000);
    this.timer.unref?.();
  }

  save(): void {
    if (this.timer) clearTimeout(this.timer), (this.timer = null);
    writeJsonAtomic(this.file, this.s);
  }
}

/**
 * What to change. A check that came up often, across more than one session, for an everyday
 * action Urd can undo is lowered to medium: recorded and snapshotted, not asked about. Rare ones
 * stay as questions, since a rare question is one you'll actually read.
 */
export function shadowReport(s: ShadowState | null, on: boolean, currentTiers: Record<string, Tier>): ShadowReport {
  if (!s) return { on: false, state: null, wouldHaveAsked: 0, suggestions: [], keep: [] };
  const suggestions: Suggestion[] = [];
  const keep: Array<{ rule: string; count: number }> = [];
  for (const [rule, t] of Object.entries(s.quiet).sort((a, b) => b[1].count - a[1].count)) {
    const from = currentTiers[rule] ?? builtInTiers()[rule] ?? "high";
    if (from !== "high" || stillAsks(rule)) continue;
    if (t.count >= SUGGEST_AT && t.sessions.length >= 2) {
      suggestions.push({ rule, from, to: "medium", count: t.count, why: `came up ${t.count} times in ${t.sessions.length} sessions${t.projects.length > 1 ? ` across ${t.projects.length} projects` : ""}` });
    } else keep.push({ rule, count: t.count });
  }
  const wouldHaveAsked = s.quietActions;
  return { on, state: s, wouldHaveAsked, suggestions, keep };
}

/** The policy file's text with the suggestions applied, comments and layout kept. */
export function applySuggestions(text: string, suggestions: Suggestion[]): string {
  const doc = parseDocument(text);
  for (const s of suggestions) {
    const value = new Scalar(s.to);
    value.comment = ` lowered by shadow mode: ${s.why}`;
    doc.setIn(["detectors", s.rule], value);
  }
  return doc.toString();
}
