/**
 * What the dashboard and the phone show from the record: worked out from the record alone, with
 * nothing about what's running now. The daemon runs the big ones in a worker (recordReader.ts), so
 * a long look back never holds up an agent.
 */
import path from "node:path";
import { explainEntry, projectOf, redactSecrets } from "../explain.js";
import type { Ledger, LedgerEntry, VerifyResult } from "../ledger.js";
import { userHome } from "../paths.js";
import { parseQuery } from "../search.js";
import { answersIn } from "./answers.js";
import { actionOf, projectNames, projectRoots, rootFor, type Action } from "./view.js";

const DAY_MS = 86_400_000;
/** One relay message holds about 32 KB: keep well under it. */
export const PHONE_BYTES = 20_000;

export interface PageFilters {
  since?: string;
  until?: string;
  agent?: string;
  session?: string;
  cwd?: string;
  show?: string;
  q?: string;
  notes?: boolean;
  tool?: string;
  before?: number;
  limit?: number;
}

const inputOf = (e: LedgerEntry): Record<string, unknown> => {
  try {
    return JSON.parse(e.input) as Record<string, unknown>;
  } catch {
    return {}; // shown without detail
  }
};
const whatOf = (i: Record<string, unknown>) => String(i.command ?? i.file_path ?? i.notebook_path ?? i.path ?? i.url ?? "");

export class RecordViews {
  private roots = { at: 0, list: [] as string[] };

  constructor(private ledger: Ledger) {}

  /** The project folders agents worked in over the last day. */
  projectsNow(): string[] {
    if (Date.now() - this.roots.at > 5000) this.roots = { at: Date.now(), list: projectRoots(this.ledger.foldersSince(new Date(Date.now() - DAY_MS).toISOString()), userHome()) };
    return this.roots.list;
  }

  rootsWith(rows: Array<{ cwd: string | null }>): string[] {
    return projectRoots([...this.projectsNow(), ...rows.map((r) => r.cwd ?? "")], userHome());
  }

  actionsFrom(entries: LedgerEntry[], roots = this.projectsNow()): Action[] {
    const related = entries.length ? this.ledger.related(entries.map((e) => e.seq)) : [];
    const answers = answersIn(related);
    const copies = new Set(related.filter((x) => x.tool === "Snapshot").map((x) => JSON.parse(x.input) as { for?: number; skipped?: unknown }).filter((x) => !x.skipped).map((x) => x.for));
    const names = projectNames(roots), rootOf = rootFor(roots);
    return entries.map((e) => {
      const a = actionOf(e, answers.get(e.seq), rootOf, roots);
      return { ...a, project: (a.root && names.get(a.root)) || a.project, ...(a.into ? { into: names.get(a.into) ?? projectOf(a.into) } : {}), ...(copies.has(e.seq) ? { undo: true as const } : {}) };
    });
  }

  /** Counts for a row of time slots, and every question and block in them. */
  activity(edgeList: unknown[], limit = 300): Record<string, unknown> {
    const { ledger } = this;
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
    const all = this.actionsFrom(rows, roots).filter((a) => a.out !== "earlier" && a.out !== "sent-back");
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
  }

  /** The same, small enough for the phone. */
  activityForPhone(edges: unknown[]): Record<string, unknown> {
    let v: Record<string, unknown> = {};
    for (const n of [60, 30, 10, 0]) {
      v = this.activity(edges, n);
      if (Buffer.byteLength(JSON.stringify(v)) < PHONE_BYTES || v.error) return v;
    }
    // Too many agents and projects to list each one: send the totals.
    return { ...v, who: [{ agent: "", project: "all projects" }], slots: (v.slots as number[][]).map((x) => (x.length ? [0, x.reduce((t, y, i) => t + (i % 2 ? y : 0), 0)] : [])) };
  }

  /** Sessions, newest first, each with what mattered most in it. */
  private sessionsWith(rows: ReturnType<Ledger["sessions"]>, count: (last: number) => number) {
    const roots = this.rootsWith(rows), names = projectNames(roots), rootOf = rootFor(roots);
    return rows.map((r) => {
      const n = count(r.last_seq);
      return { ...r, name: names.get(rootOf(r.cwd) ?? "") ?? projectOf(r.cwd), actions: this.actionsFrom(this.ledger.sessionEntries(r.agent, r.session_id, r.cwd, n > 5, n), roots) };
    });
  }

  sessions(since: string, until: string | undefined, offset: number, limit: number, opened: string[], view: boolean): Record<string, unknown> {
    const { ledger } = this;
    const rows = ledger.sessions(since, offset, limit, until);
    const total = ledger.sessionCount(since, until);
    if (view) return { sessions: this.sessionsWith(rows, (last) => (opened.includes(`${last}`) ? 200 : 5)), total };
    const sessions = rows.map((r) => {
      const all = opened.includes(`${r.last_seq}`);
      const entries = ledger.sessionEntries(r.agent, r.session_id, r.cwd, all, all ? 200 : 5).map((e) => ({ ...e, explain: explainEntry(e) }));
      return { ...r, entries, related: ledger.related(entries.map((e) => e.seq)) };
    });
    return { sessions, total };
  }

  sessionsForPhone(since: string, until: string | undefined, offset: number): Record<string, unknown> {
    const sessions = this.sessionsWith(this.ledger.sessions(since, offset, 10, until), () => 3), total = this.ledger.sessionCount(since, until);
    while (sessions.length > 1 && Buffer.byteLength(JSON.stringify(sessions)) > PHONE_BYTES) sessions.pop();
    return { sessions, total };
  }

  summary(since: string): Record<string, unknown> {
    const { ledger } = this;
    const sm = ledger.summary(since);
    const back = ledger.sentBack(since);
    return { ...sm, first: ledger.firstTime(), blocked: sm.blocked - back, sentBack: back, earlier: ledger.answeredEarlier(since), projects: sm.projects.map((c) => projectOf(c)), last: ledger.last()?.seq ?? 0 };
  }

  /** One page of entries, newest first, filtered and searched. */
  page(f: PageFilters, view: boolean): Record<string, unknown> {
    const { ledger } = this;
    const search = f.q ? parseQuery(f.q) : null;
    const entries = ledger.page({ ...f, search: search ?? undefined, limit: f.limit ?? 50 }).map((e) => ({ ...e, explain: explainEntry(e) }));
    return {
      ...(view ? { actions: this.actionsFrom(entries, this.rootsWith(entries)) } : { entries, related: ledger.related(entries.map((e) => e.seq)) }),
      agents: ledger.agents(),
      // How the search was read, and whether older entries are still being indexed.
      ...(search ? { understood: search.understood, indexing: !ledger.searchReady() } : {}),
    };
  }

  /** Results for one search, small enough for the phone. */
  searchForPhone(q: string, before?: number, range: { since?: string; until?: string } = {}, view = false): Record<string, unknown> {
    const query = q.trim();
    if (!query && !range.since) return { entries: [], understood: [] };
    const parsed = parseQuery(query);
    const rows = this.ledger.page({ search: parsed, q: query || undefined, before, limit: 25, ...range });
    const indexing = !this.ledger.searchReady();
    if (view) {
      const actions = this.actionsFrom(rows, this.rootsWith(rows));
      while (actions.length && Buffer.byteLength(JSON.stringify(actions)) > PHONE_BYTES) actions.pop();
      return { actions, understood: parsed.understood, indexing, more: rows.length === 25 || actions.length < rows.length };
    }
    const out = rows.map((e) => ({
      seq: e.seq,
      ts: e.ts,
      agent: e.agent,
      project: e.cwd ? path.basename(e.cwd) : null,
      tool: e.tool,
      decision: e.decision,
      tier: e.tier,
      what: redactSecrets(whatOf(inputOf(e))).slice(0, 160),
      explain: (explainEntry(e) ?? "").slice(0, 200),
    }));
    while (out.length && JSON.stringify(out).length > PHONE_BYTES) out.pop();
    return { entries: out, understood: parsed.understood, indexing, more: rows.length === 25 };
  }

  /** What the daily summary is written from. */
  digestSource(since: string): ReturnType<Ledger["digestSource"]> {
    return this.ledger.digestSource(since);
  }

  /** Everything a search finds (up to 10,000 entries), with the record's integrity, for a report. */
  export(f: PageFilters, limit: number): Record<string, unknown> {
    const { ledger } = this;
    const parsed = f.q ? parseQuery(f.q) : undefined;
    const entries: LedgerEntry[] = [];
    let before: number | undefined;
    while (entries.length < limit) {
      const page = ledger.page({ ...f, search: parsed, before, limit: 200 });
      entries.push(...page);
      if (page.length < 200) break;
      before = page[page.length - 1]!.seq;
    }
    const verified = ledger.verify();
    return {
      generated: new Date().toISOString(),
      query: f.q ?? "",
      understood: parsed?.understood ?? [],
      truncated: entries.length >= limit,
      record: { intact: verified.ok, entries: verified.count, keyId: ledger.keyId(), problem: verified.ok ? null : verified.problems[0] ?? null },
      entries: entries.slice(0, limit).map((e) => {
        const input = inputOf(e);
        const caller = input._caller as { check?: string } | null | undefined;
        return {
          seq: e.seq,
          ts: e.ts,
          agent: e.agent,
          project: e.cwd ? path.basename(e.cwd) : null,
          folder: e.cwd,
          session: e.session_id,
          tool: e.tool,
          what: whatOf(input),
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
    };
  }

  /** Every entry's fingerprint, the chain and the signatures. */
  verify(): VerifyResult {
    return this.ledger.verify();
  }
}
