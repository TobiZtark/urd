/**
 * Searching the record in everyday words.
 *
 * Not semantic search: that needs an AI model, either running on your computer or fed your
 * record in the cloud, and a security record needs exact answers ("every time .env was touched",
 * not "things that seem related"). Instead a query is read the way a person writes it:
 *
 *   deleted files yesterday         → anything that deleted, from yesterday on
 *   agent:cursor blocked .env       → Cursor's blocked calls that mention .env
 *   secrets project:shop-api 7d     → secrets touched in shop-api, last 7 days
 *
 * Everyday words map to what Urd records ("deleted" also finds rm, unlink; "root" finds sudo),
 * filters can be typed or written as words, and the rest are words every result must contain.
 */
import { KNOWN_AGENTS } from "./agents.js";
import { TIER_ORDER, type Tier } from "./types.js";

export interface ParsedQuery {
  /** Each group must match; any word within a group will do. Already FTS5 syntax. */
  groups: string[][];
  agent?: string;
  /** A project folder's name. */
  project?: string;
  decision?: "ask" | "deny";
  tier?: Tier;
  tool?: string;
  /** ISO time: only entries from then on. */
  since?: string;
  /** How the query was read, in plain words, to show above the results. */
  understood: string[];
}

/** Everyday words and what Urd's record calls the same thing. Matched by word start. */
const SYNONYMS: Array<{ words: RegExp; label: string; also: string[] }> = [
  { words: /^(delet|remov|eras|wip)/, label: "deleting", also: ["delet", "remov", "rm", "rmdir", "unlink", "wipe", "erase"] },
  { words: /^(secret|credential|password|token|apikey|api-key)/, label: "secrets", also: ["secret", "credential", "password", "token", "env", "ssh", "pem", "aws"] },
  { words: /^(root|sudo|admin)/, label: "admin rights", also: ["sudo", "su", "doas", "admin", "root", "pkexec"] },
  { words: /^(push)/, label: "pushing", also: ["push"] },
  { words: /^(publish|releas)/, label: "publishing", also: ["publish", "release"] },
  { words: /^(upload|send|exfil|leak)/, label: "sending data out", also: ["upload", "curl", "wget", "scp", "rsync", "send", "network"] },
  { words: /^(download|fetch)/, label: "downloading", also: ["download", "curl", "wget", "fetch"] },
  { words: /^(install)/, label: "installing", also: ["install", "npm", "pip", "brew"] },
  { words: /^(edit|chang|writ|modif)/, label: "changing files", also: ["edit", "write", "chang", "modif"] },
  { words: /^(read|open|view)/, label: "reading files", also: ["read", "cat", "open", "view"] },
  { words: /^(git)$/, label: "git", also: ["git"] },
  { words: /^(force)/, label: "forcing", also: ["force"] },
  { words: /^(stop|frozen|freez)/, label: "stopping agents", also: ["stop", "frozen", "freeze"] },
  { words: /^(decoy|bait)/, label: "decoys", also: ["decoy", "bait"] },
];

/** Words that carry no meaning in a search like "show me what cursor deleted today". */
const FILLER = new Set(
  (
    "a an the and or of in on at to from by for with that which who what when where did do does done has have had show me my all any every some " +
    "file files folder folders thing things stuff action actions call calls command commands agent agents was were is are be been it its this these those " +
    "anything everything something about please find search look"
  ).split(" "),
);

const DECISION_WORDS: Record<string, { decision: "ask" | "deny"; label: string }> = {
  blocked: { decision: "deny", label: "only blocked" },
  block: { decision: "deny", label: "only blocked" },
  denied: { decision: "deny", label: "only blocked" },
  deny: { decision: "deny", label: "only blocked" },
  asked: { decision: "ask", label: "only what needed you" },
  ask: { decision: "ask", label: "only what needed you" },
  approval: { decision: "ask", label: "only what needed you" },
  approvals: { decision: "ask", label: "only what needed you" },
  needed: { decision: "ask", label: "only what needed you" },
  flagged: { decision: "ask", label: "only what needed you" },
};

/** Every agent's id and the names people use for it. */
function agentNames(): Array<{ id: string; names: string[]; label: string }> {
  const all = [
    { id: "claude-code", label: "Claude Code", names: ["claude", "claude-code", "claudecode", "cc"] },
    { id: "cursor", label: "Cursor", names: ["cursor"] },
    ...KNOWN_AGENTS.map((a) => ({ id: a.id, label: a.label, names: [a.id, ...(a.names ?? []), a.label.toLowerCase().replace(/\s+/g, "")] })),
  ];
  return all;
}

function agentFor(word: string): { id: string; label: string } | null {
  const w = word.toLowerCase().replace(/\s+/g, "");
  for (const a of agentNames()) if (a.names.includes(w) || a.id === w) return { id: a.id, label: a.label };
  if (/^mcp:[\w-]+$/.test(w)) return { id: w, label: w };
  return null;
}

function sinceFor(word: string, now: number): { iso: string; label: string } | null {
  const day = 86_400_000;
  const startOfDay = (t: number) => {
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const w = word.toLowerCase();
  if (w === "today") return { iso: new Date(startOfDay(now)).toISOString(), label: "today" };
  if (w === "yesterday") return { iso: new Date(startOfDay(now) - day).toISOString(), label: "since yesterday" };
  if (w === "week" || w === "thisweek") return { iso: new Date(now - 7 * day).toISOString(), label: "last 7 days" };
  if (w === "month" || w === "thismonth") return { iso: new Date(now - 30 * day).toISOString(), label: "last 30 days" };
  const m = /^(\d{1,4})(h|d|w)$/.exec(w);
  if (m) {
    const n = Number(m[1]);
    const ms = m[2] === "h" ? 3_600_000 : m[2] === "d" ? day : 7 * day;
    return { iso: new Date(now - n * ms).toISOString(), label: `last ${n} ${m[2] === "h" ? "hour" : m[2] === "d" ? "day" : "week"}${n === 1 ? "" : "s"}` };
  }
  return null;
}

/** A word as an FTS5 term: quoted (so punctuation can't change the query), matching word starts. */
function term(word: string): string | null {
  // FTS5 splits on punctuation, so ".env" is the word "env" and "app.ts" the phrase "app ts".
  const cleaned = word.replace(/"/g, "").trim();
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return null;
  return `"${cleaned}"*`;
}

/** Split a query into words, keeping "quoted phrases" together. */
function tokens(q: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q))) out.push(m[1] !== undefined ? `"${m[1]}"` : m[2]!);
  return out;
}

export function parseQuery(q: string, now = Date.now()): ParsedQuery {
  const p: ParsedQuery = { groups: [], understood: [] };
  const words: string[] = [];
  for (const raw of tokens(q.slice(0, 300))) {
    // A quoted phrase is looked for as written.
    if (raw.startsWith('"')) {
      const t = term(raw.slice(1, -1));
      if (t) p.groups.push([t]), words.push(raw);
      continue;
    }
    const kv = /^(agent|project|tool|risk|since|is):(.+)$/i.exec(raw);
    if (kv) {
      const [, key, value] = kv as unknown as [string, string, string];
      const k = key.toLowerCase();
      if (k === "agent") {
        const a = agentFor(value);
        p.agent = a?.id ?? value.toLowerCase();
        p.understood.push(`agent: ${a?.label ?? value}`);
      } else if (k === "project") {
        p.project = value;
        p.understood.push(`project: ${value}`);
      } else if (k === "tool") {
        p.tool = value;
        p.understood.push(`tool: ${value}`);
      } else if (k === "risk" && (TIER_ORDER as readonly string[]).includes(value.toLowerCase())) {
        p.tier = value.toLowerCase() as Tier;
        p.understood.push(`${p.tier} risk`);
      } else if (k === "since") {
        const s = sinceFor(value, now);
        if (s) (p.since = s.iso), p.understood.push(s.label);
      } else if (k === "is" && DECISION_WORDS[value.toLowerCase()]) {
        const d = DECISION_WORDS[value.toLowerCase()]!;
        p.decision = d.decision;
        p.understood.push(d.label);
      }
      continue;
    }
    const w = raw.toLowerCase().replace(/[?!,;:]+$/, "");
    if (!w || FILLER.has(w)) continue;
    const s = sinceFor(w, now);
    if (s) {
      p.since = s.iso;
      p.understood.push(s.label);
      continue;
    }
    const d = DECISION_WORDS[w];
    if (d) {
      p.decision = d.decision;
      if (!p.understood.includes(d.label)) p.understood.push(d.label);
      continue;
    }
    if ((TIER_ORDER as readonly string[]).includes(w) && w !== "low") {
      p.tier = w as Tier;
      p.understood.push(`${w} risk`);
      continue;
    }
    const a = agentFor(w);
    if (a && !p.agent) {
      p.agent = a.id;
      p.understood.push(`agent: ${a.label}`);
      continue;
    }
    const syn = SYNONYMS.find((x) => x.words.test(w));
    if (syn) {
      p.groups.push([...new Set([term(w)!, ...syn.also.map((x) => term(x)!)])]);
      p.understood.push(syn.label);
      continue;
    }
    const t = term(w);
    if (t) {
      p.groups.push([t]);
      words.push(raw);
    }
  }
  for (const w of words) p.understood.push(w.startsWith('"') ? `“${w.slice(1, -1)}”` : `“${w}”`);
  return p;
}

/** The groups as one FTS5 query: every group must match, any word within one. */
export function ftsQuery(groups: string[][]): string {
  return groups.map((g) => (g.length === 1 ? g[0]! : `(${g.join(" OR ")})`)).join(" AND ");
}
