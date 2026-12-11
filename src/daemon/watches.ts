/**
 * Saved searches that alert you: "tell me whenever anything touches .env in shop-api".
 *
 * Each new call is checked against them as it's recorded. Adding one only adds alerts, so any
 * local program may; removing one is like switching an alarm off, so it needs your phone or sudo.
 */
import crypto from "node:crypto";
import path from "node:path";
import { parseQuery, type ParsedQuery } from "../search.js";
import { readJson, writeJsonAtomic } from "./jsonFile.js";

export interface Watch {
  id: string;
  query: string;
  /** How the query was read, for people. */
  label: string;
  created: string;
  by: string;
}

export const MAX_WATCHES = 50;
/** At most one alert per saved search in this time; the next one says how many more there were. */
export const WATCH_COOLDOWN_MS = 60_000;

export class Watches {
  private list_: Watch[];
  private file: string;
  private parsed = new Map<string, ParsedQuery>();
  private lastAlert = new Map<string, number>();
  private missed = new Map<string, number>();

  constructor(dataDir: string, onDamaged?: (why: string) => void) {
    this.file = path.join(dataDir, "watches.json");
    const loaded = readJson<unknown>(this.file, [], onDamaged);
    this.list_ = Array.isArray(loaded) ? (loaded as Watch[]).filter((w) => w && typeof w.id === "string" && typeof w.query === "string") : [];
  }

  list(): Watch[] {
    return [...this.list_];
  }

  add(query: string, by: string): Watch | { error: string } {
    const q = query.trim().slice(0, 300);
    const p = parseQuery(q);
    if (!p.groups.length && !p.agent && !p.project && !p.decision && !p.tier && !p.tool) {
      return { error: "That search has nothing to look for. Try words like .env, deleted or agent:cursor blocked." };
    }
    if (this.list_.some((w) => w.query.toLowerCase() === q.toLowerCase())) return { error: "You already have that saved search." };
    if (this.list_.length >= MAX_WATCHES) return { error: `You can have up to ${MAX_WATCHES} saved searches. Remove one first.` };
    const w: Watch = { id: crypto.randomBytes(4).toString("hex"), query: q, label: labelOf(p, q), created: new Date().toISOString(), by };
    this.list_.push(w);
    writeJsonAtomic(this.file, this.list_);
    return w;
  }

  remove(id: string): Watch[] {
    const gone = this.list_.filter((w) => id === "all" || w.id === id);
    if (!gone.length) return [];
    this.list_ = this.list_.filter((w) => !gone.includes(w));
    writeJsonAtomic(this.file, this.list_);
    return gone;
  }

  /** The query for matching new entries. A time filter means nothing for what happens next, so it's dropped. */
  queryOf(w: Watch): ParsedQuery {
    let p = this.parsed.get(w.id);
    if (!p) {
      p = { ...parseQuery(w.query) };
      delete p.since;
      this.parsed.set(w.id, p);
    }
    return p;
  }

  /** Whether to alert now for this saved search, and how many matches went unannounced before it. */
  shouldAlert(w: Watch, now = Date.now()): { alert: boolean; missed: number } {
    if (now - (this.lastAlert.get(w.id) ?? 0) < WATCH_COOLDOWN_MS) {
      this.missed.set(w.id, (this.missed.get(w.id) ?? 0) + 1);
      return { alert: false, missed: 0 };
    }
    const missed = this.missed.get(w.id) ?? 0;
    this.lastAlert.set(w.id, now);
    this.missed.set(w.id, 0);
    return { alert: true, missed };
  }
}

function labelOf(p: ParsedQuery, q: string): string {
  const parts = p.understood.filter((u) => !/^(today|since |last )/.test(u));
  return parts.length ? parts.join(" · ") : q;
}
