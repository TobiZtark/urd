import crypto from "node:crypto";
import { agentLabel, explainEntry, redactSecrets } from "./explain.js";
import { ftsQuery, type ParsedQuery } from "./search.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ToolCall, Verdict } from "./types.js";

/**
 * Urd's record of every tool call: append-only and hash-chained.
 *
 * Each entry stores the hash of the entry before it, so changing or removing
 * any entry breaks the chain and `urd verify` reports where. SQLite triggers
 * refuse updates and deletes. In production the database belongs to Urd's own
 * system user, so the agent (running as you) cannot open it for writing at all.
 * Copying the latest hash off the machine (planned for v0.3) also catches
 * someone deleting the newest entries.
 */

export interface LedgerEntry {
  seq: number;
  ts: string;
  agent: string;
  session_id: string | null;
  cwd: string | null;
  tool: string;
  input: string;
  tier: string;
  decision: string;
  rules: string;
  summary: string;
  prev_hash: string;
  hash: string;
}

export interface VerifyResult {
  ok: boolean;
  count: number;
  head: string;
  problems: string[];
  /** Entries with a valid signature. */
  signed: number;
  /** Entries written before signing existed (v0.1). */
  unsigned: number;
  /** Fingerprint of the public key that signs the record, when known. */
  keyId: string | null;
}

export interface LedgerOptions {
  /** Folder holding the signing key. The key is created there on first use. */
  keyDir?: string;
  /** Only read the record, checking signatures with these keys. Nothing is created or changed. */
  readOnly?: RecordKeys;
}

/** The keys that check the record's signatures: the current one, and those it replaced. */
export interface RecordKeys {
  current: string | null;
  retired: Array<{ keyId: string; pem: string; upToSeq: number }>;
}

/** Fields for a record entry that isn't a Claude Code tool call (snapshots, undo, session checks). */
export interface EventFields {
  agent: string;
  tool: string;
  input: Record<string, unknown>;
  tier: string;
  decision: string;
  summary: string;
  session_id?: string | null;
  cwd?: string | null;
  rules?: string[];
}

const GENESIS = "0".repeat(64);
const MAX_STRING = 4000;
/** Tool input fields that carry file contents. We keep a fingerprint, not the text. */
const CONTENT_KEYS = new Set(["content", "new_string", "old_string", "new_source", "edits"]);

function sha256(s: string | Buffer): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function entryHash(e: Omit<LedgerEntry, "hash">): string {
  return sha256(
    JSON.stringify([e.seq, e.ts, e.agent, e.session_id, e.cwd, e.tool, e.input, e.tier, e.decision, e.rules, e.summary, e.prev_hash]),
  );
}

/** Keep commands and paths; replace file contents with a length and fingerprint. */
export function redactInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    if (CONTENT_KEYS.has(k)) {
      const text = typeof v === "string" ? v : JSON.stringify(v);
      out[k] = { length: text.length, sha256: sha256(text) };
    } else if (typeof v === "string") {
      // Tokens and passwords typed into commands never reach the record.
      const r = redactSecrets(v);
      out[k] = r.length > MAX_STRING ? r.slice(0, MAX_STRING) + `… [${r.length - MAX_STRING} more characters]` : r;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export class Ledger {
  private db: DatabaseSync;
  private privateKey: crypto.KeyObject | null = null;
  private publicKey: crypto.KeyObject | null = null;
  private keyDir: string | null = null;
  /** Earlier record keys, each good only for the entries written before it was replaced. */
  private retired: Array<{ keyId: string; key: crypto.KeyObject; upToSeq: number; endorsement?: string }> = [];

  constructor(file: string, opts: LedgerOptions = {}) {
    if (opts.readOnly) {
      this.db = new DatabaseSync(file, { readOnly: true });
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.publicKey = opts.readOnly.current ? crypto.createPublicKey(opts.readOnly.current) : null;
      this.retired = opts.readOnly.retired.map((r) => ({ keyId: r.keyId, key: crypto.createPublicKey(r.pem), upToSeq: r.upToSeq }));
      const has = (name: string) => !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name);
      this.searchable = has("entries_fts") && has("search_state");
      this.diffable = has("diffs");
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS entries (
        seq INTEGER PRIMARY KEY,
        ts TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_id TEXT,
        cwd TEXT,
        tool TEXT NOT NULL,
        input TEXT NOT NULL,
        tier TEXT NOT NULL,
        decision TEXT NOT NULL,
        rules TEXT NOT NULL,
        summary TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        hash TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS entries_no_update BEFORE UPDATE ON entries
        BEGIN SELECT RAISE(ABORT, 'The Urd ledger is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS entries_no_delete BEFORE DELETE ON entries
        BEGIN SELECT RAISE(ABORT, 'The Urd ledger is append-only'); END;
      CREATE INDEX IF NOT EXISTS entries_ts ON entries (ts);
      CREATE INDEX IF NOT EXISTS entries_session ON entries (agent, session_id, cwd, seq);
      CREATE INDEX IF NOT EXISTS entries_tool ON entries (tool, seq);
      CREATE TABLE IF NOT EXISTS signatures (
        seq INTEGER PRIMARY KEY,
        sig TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS signatures_no_update BEFORE UPDATE ON signatures
        BEGIN SELECT RAISE(ABORT, 'The Urd ledger is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS signatures_no_delete BEFORE DELETE ON signatures
        BEGIN SELECT RAISE(ABORT, 'The Urd ledger is append-only'); END;
    `);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // best effort
    }
    // A search index beside the record. It's not part of the record (nothing is signed or chained
    // in it) and can be rebuilt from the record at any time.
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(text, tokenize = 'unicode61 remove_diacritics 2');
        CREATE TABLE IF NOT EXISTS search_state (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      `);
      this.searchable = true;
    } catch {
      this.searchable = false; // read-only, or SQLite without full-text search: searching falls back to plain matching
    }
    // What file changes changed, beside the record (not signed or chained), for "show the changes".
    // Kept 30 days. The record itself has what the agent sent; this adds the file as it was.
    try {
      this.db.exec(`CREATE TABLE IF NOT EXISTS diffs (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, diff TEXT NOT NULL)`);
      this.diffable = true;
    } catch {
      this.diffable = false;
    }
    if (opts.keyDir) this.loadKeys(opts.keyDir);
  }

  private diffable = false;

  /** The most recent entry an agent asked about (for trusting its session), since a time. */
  lastAsk(sinceMs: number): LedgerEntry | null {
    const r = this.db.prepare("SELECT * FROM entries WHERE decision = 'ask' AND agent NOT IN ('user', 'urd') AND ts >= ? ORDER BY seq DESC LIMIT 1").get(new Date(sinceMs).toISOString()) as LedgerEntry | undefined;
    return r ?? null;
  }

  saveDiff(seq: number, diff: unknown): void {
    if (!this.diffable) return;
    try {
      this.db.prepare("INSERT OR REPLACE INTO diffs (seq, at, diff) VALUES (?, ?, ?)").run(seq, Date.now(), JSON.stringify(diff));
      if (seq % 200 === 0) this.db.prepare("DELETE FROM diffs WHERE at < ?").run(Date.now() - 30 * 86_400_000);
    } catch {
      // read-only record: diffs are a convenience
    }
  }

  getDiff(seq: number): unknown {
    if (!this.diffable) return null;
    const r = this.db.prepare("SELECT diff FROM diffs WHERE seq = ?").get(seq) as { diff: string } | undefined;
    return r ? (JSON.parse(r.diff) as unknown) : null;
  }

  private searchable = false;

  private indexedUpTo(): number {
    const r = this.db.prepare("SELECT v FROM search_state WHERE k = 'indexed'").get() as { v: number } | undefined;
    return r?.v ?? 0;
  }

  /** Add entries to the search index in order. Returns how many were added. */
  private indexEntries(list: LedgerEntry[]): void {
    const add = this.db.prepare("INSERT INTO entries_fts (rowid, text) VALUES (?, ?)");
    for (const e of list) if (e.decision !== "ran") add.run(e.seq, searchText(e));
    if (list.length) this.db.prepare("INSERT INTO search_state (k, v) VALUES ('indexed', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(list[list.length - 1]!.seq);
  }

  /**
   * Index up to `n` entries the index doesn't have yet (older records, or after an upgrade).
   * The daemon calls this a little at a time, so it never holds up an agent for long.
   * Returns true when the index has caught up.
   */
  indexSome(n = 2000): boolean {
    if (!this.searchable) return true;
    const from = this.indexedUpTo();
    const list = this.db.prepare("SELECT * FROM entries WHERE seq > ? ORDER BY seq LIMIT ?").all(from, n) as unknown as LedgerEntry[];
    if (!list.length) return true;
    this.db.exec("BEGIN");
    try {
      this.indexEntries(list);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return list.length < n;
  }

  /** Does this one entry match the search? */
  matches(seq: number, search: ParsedQuery): boolean {
    return this.page({ seq, search, limit: 1 }).length > 0;
  }

  /** Whether every entry can be found by search yet. */
  searchReady(): boolean {
    if (!this.searchable) return true;
    return this.indexedUpTo() >= (this.last()?.seq ?? 0);
  }

  /** Load the Ed25519 signing key, creating it on first use. Only Urd's own user can read it. */
  private loadKeys(dir: string): void {
    this.keyDir = dir;
    this.retired = readRetiredKeys(dir);
    const priv = path.join(dir, "signing-key.pem");
    const pub = path.join(dir, "signing-key.pub.pem");
    try {
      if (!fs.existsSync(priv)) {
        const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(priv, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
        fs.writeFileSync(pub, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
      }
      this.privateKey = crypto.createPrivateKey(fs.readFileSync(priv));
      this.publicKey = crypto.createPublicKey(this.privateKey);
    } catch {
      // Can't read the private key (for example, the CLI running as the user):
      // fall back to the public key so signatures can still be checked.
      try {
        this.publicKey = crypto.createPublicKey(fs.readFileSync(pub));
      } catch {
        this.publicKey = null;
      }
    }
  }

  keyId(): string | null {
    if (!this.publicKey) return null;
    return sha256(this.publicKey.export({ type: "spki", format: "der" }) as Buffer).slice(0, 16);
  }

  /**
   * Replace the record's signing key. Entries already written keep their signatures: the old public
   * key is kept, good only for them. The old key signs the new one (so anyone holding the old public
   * key, like your company's control centre, can tell the record carries on), then is deleted.
   */
  rotateKey(): { from: string; to: string; upToSeq: number; entry: LedgerEntry } {
    if (!this.privateKey || !this.publicKey || !this.keyDir) throw new Error("Only Urd's daemon can replace its record key");
    const dir = this.keyDir;
    const oldPriv = this.privateKey;
    const oldPem = this.publicKeyPem()!;
    const from = this.keyId()!;
    const upToSeq = this.last()?.seq ?? 0;
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const newPem = publicKey.export({ type: "spki", format: "pem" }) as string;
    const endorsement = crypto.sign(null, Buffer.from(newPem), oldPriv).toString("base64");
    // Keep the old public key first, so the record can always be checked, whatever happens next.
    const list = readRetiredFile(dir);
    list.push({ keyId: from, pem: oldPem, upToSeq, retired: new Date().toISOString(), successorEndorsement: endorsement });
    writeFileAtomic(path.join(dir, RETIRED_KEYS), JSON.stringify(list, null, 2) + "\n", 0o644);
    writeFileAtomic(path.join(dir, "signing-key.pem"), privateKey.export({ type: "pkcs8", format: "pem" }) as string, 0o600);
    writeFileAtomic(path.join(dir, "signing-key.pub.pem"), newPem, 0o644);
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    this.retired = readRetiredKeys(dir);
    const to = this.keyId()!;
    const entry = this.appendEvent({
      agent: "urd",
      tool: "Keys",
      input: { record: { from, to, upToSeq, endorsement } },
      tier: "low",
      decision: "recorded",
      summary: `Urd's record key was replaced (${from} → ${to}). Entries up to #${upToSeq} keep their signatures from the old key.`,
    });
    return { from, to, upToSeq, entry };
  }

  /** The old key's signature over the current public key, if the current key replaced one. */
  keyEndorsement(): { upToSeq: number; sig: string } | null {
    const last = this.keyDir ? readRetiredFile(this.keyDir).at(-1) : undefined;
    return last?.successorEndorsement ? { upToSeq: last.upToSeq, sig: last.successorEndorsement } : null;
  }

  /** Copy the record to a file, consistently, while Urd keeps writing. */
  backupTo(file: string): void {
    fs.rmSync(file, { force: true });
    this.db.prepare("VACUUM INTO ?").run(file);
    fs.chmodSync(file, 0o600);
  }

  /** For reading the record somewhere else (a worker): public keys only. */
  publicKeys(): RecordKeys {
    return { current: this.publicKeyPem(), retired: this.retired.map((r) => ({ keyId: r.keyId, pem: r.key.export({ type: "spki", format: "pem" }) as string, upToSeq: r.upToSeq })) };
  }

  /** Read several things from the record as it was at one moment, while others keep writing to it. */
  atOneMoment<T>(read: () => T): T {
    this.db.exec("BEGIN");
    try {
      return read();
    } finally {
      this.db.exec("COMMIT");
    }
  }

  publicKeyPem(): string | null {
    return this.publicKey ? (this.publicKey.export({ type: "spki", format: "pem" }) as string) : null;
  }

  private write(fields: Omit<LedgerEntry, "seq" | "ts" | "prev_hash" | "hash">): LedgerEntry {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const last = this.db.prepare("SELECT seq, hash FROM entries ORDER BY seq DESC LIMIT 1").get() as
        | { seq: number; hash: string }
        | undefined;
      const base: Omit<LedgerEntry, "hash"> = {
        seq: (last?.seq ?? 0) + 1,
        ts: new Date().toISOString(),
        ...fields,
        prev_hash: last?.hash ?? GENESIS,
      };
      const entry: LedgerEntry = { ...base, hash: entryHash(base) };
      this.db
        .prepare(
          `INSERT INTO entries (seq, ts, agent, session_id, cwd, tool, input, tier, decision, rules, summary, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.seq, entry.ts, entry.agent, entry.session_id, entry.cwd, entry.tool, entry.input,
          entry.tier, entry.decision, entry.rules, entry.summary, entry.prev_hash, entry.hash,
        );
      if (this.privateKey) {
        const sig = crypto.sign(null, Buffer.from(entry.hash, "hex"), this.privateKey).toString("base64");
        this.db.prepare("INSERT INTO signatures (seq, sig) VALUES (?, ?)").run(entry.seq, sig);
      }
      // Searchable straight away, unless older entries are still being indexed (they're done in order).
      if (this.searchable && this.indexedUpTo() === entry.seq - 1) this.indexEntries([entry]);
      this.db.exec("COMMIT");
      return entry;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  append(agent: string, call: ToolCall, verdict: Verdict): LedgerEntry {
    const input = redactInput(call.tool_input);
    if (call.tool_use_id) input._tool_use_id = call.tool_use_id;
    // Only the daemon says who called; anything a caller put under that name is dropped.
    delete input._caller;
    if (call.urd_caller !== undefined) input._caller = call.urd_caller;
    return this.write({
      agent,
      session_id: call.session_id ?? null,
      cwd: call.cwd ?? null,
      tool: call.tool_name,
      input: JSON.stringify(input),
      tier: verdict.tier,
      decision: verdict.decision,
      rules: JSON.stringify(verdict.matches.map((m) => m.ruleId)),
      summary: redactSecrets(verdict.summary),
    });
  }

  appendEvent(f: EventFields): LedgerEntry {
    return this.write({
      agent: f.agent,
      session_id: f.session_id ?? null,
      cwd: f.cwd ?? null,
      tool: f.tool,
      input: JSON.stringify(f.input),
      tier: f.tier,
      decision: f.decision,
      rules: JSON.stringify(f.rules ?? []),
      summary: f.summary,
    });
  }

  get(seq: number): LedgerEntry | null {
    return (this.db.prepare("SELECT * FROM entries WHERE seq = ?").get(seq) as unknown as LedgerEntry | undefined) ?? null;
  }

  /** The snapshot taken for a record entry, if any. */
  findSnapshot(forSeq: number): LedgerEntry | null {
    const row = this.db
      .prepare("SELECT * FROM entries WHERE tool = 'Snapshot' AND json_extract(input, '$.for') = ? ORDER BY seq DESC LIMIT 1")
      .get(forSeq) as unknown as LedgerEntry | undefined;
    return row ?? null;
  }

  /**
   * Files that other sessions edited after an entry, inside a folder: undoing that entry shouldn't
   * throw their work away. Known from the copy Urd saves before each edit; changes made by shell
   * commands can't be told apart.
   */
  laterEditsByOthers(seq: number, root: string): Array<{ file: string; agent: string; session: string | null; seq: number }> {
    const me = this.get(seq);
    if (!me) return [];
    const rows = this.db
      .prepare(
        `SELECT s.input AS input, c.seq AS seq, c.agent AS agent, c.session_id AS session_id FROM entries s JOIN entries c ON c.seq = json_extract(s.input, '$.for')
          WHERE s.seq > ? AND s.tool = 'Snapshot' AND json_extract(s.input, '$.kind') = 'file' AND c.seq > ? AND c.agent NOT IN ('user', 'urd', 'local')
            AND NOT (c.agent = ? AND c.session_id IS ?)`,
      )
      .all(seq, seq, me.agent, me.session_id) as Array<{ input: string; seq: number; agent: string; session_id: string | null }>;
    const out = new Map<string, { file: string; agent: string; session: string | null; seq: number }>();
    for (const r of rows) {
      const s = JSON.parse(r.input) as { root?: string; file?: string };
      if (!s.root || !s.file) continue;
      const rel = path.relative(root, path.join(s.root, s.file));
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      out.set(rel, { file: rel, agent: r.agent, session: r.session_id, seq: r.seq });
    }
    return [...out.values()];
  }

  /** Every entry of one session that has files saved for it, newest first. */
  sessionSnapshotSeqs(agent: string, session: string | null, cwd: string | null): number[] {
    return (this.db
      .prepare(
        `SELECT DISTINCT c.seq AS seq FROM entries s JOIN entries c ON c.seq = json_extract(s.input, '$.for')
          WHERE s.tool = 'Snapshot' AND json_extract(s.input, '$.skipped') IS NULL AND c.agent = ? AND c.session_id IS ? AND c.cwd IS ? ORDER BY c.seq DESC`,
      )
      .all(agent, session, cwd) as Array<{ seq: number }>).map((r) => r.seq);
  }

  /** Of these tool calls (by the agent's own ids), which has the record never seen? */
  unseen(ids: string[]): string[] {
    if (!ids.length) return [];
    // One pass over the recent entries, however many ids: a pass for each would hold every agent up.
    const from = Math.max(0, (this.last()?.seq ?? 0) - 50_000);
    const want = new Set(ids);
    for (const r of this.db.prepare("SELECT json_extract(input, '$._tool_use_id') AS id FROM entries WHERE seq > ?").iterate(from) as Iterable<{ id: string | null }>) if (r.id) want.delete(r.id);
    return ids.filter((id) => want.has(id));
  }

  /** MCP tools the record shows as having run. */
  mcpToolsUsed(): string[] {
    return (this.db.prepare("SELECT DISTINCT tool FROM entries WHERE tool LIKE 'mcp\\_\\_%' ESCAPE '\\' AND decision IN ('ran', 'pass')").all() as Array<{ tool: string }>).map((r) => r.tool);
  }

  /** When the record starts. */
  firstTime(): string | null {
    return (this.db.prepare("SELECT ts FROM entries ORDER BY seq LIMIT 1").get() as { ts: string } | undefined)?.ts ?? null;
  }

  snapshots(limit = 20): LedgerEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM entries WHERE tool = 'Snapshot' ORDER BY seq DESC LIMIT ?")
      .all(limit) as unknown as LedgerEntry[];
    return rows.reverse();
  }

  lastOf(tool: string): LedgerEntry | null {
    const row = this.db.prepare("SELECT * FROM entries WHERE tool = ? ORDER BY seq DESC LIMIT 1").get(tool) as unknown as
      | LedgerEntry
      | undefined;
    return row ?? null;
  }

  recent(limit = 20, before?: number): LedgerEntry[] {
    const rows = (
      before !== undefined
        ? this.db.prepare("SELECT * FROM entries WHERE seq < ? ORDER BY seq DESC LIMIT ?").all(before, limit)
        : this.db.prepare("SELECT * FROM entries ORDER BY seq DESC LIMIT ?").all(limit)
    ) as unknown as LedgerEntry[];
    return rows.reverse();
  }

  // -------------------------------------------------------------------------
  // Queries for the dashboard. The record can hold millions of entries, so
  // summing, grouping, filtering and paging happen here, not in the browser.
  // -------------------------------------------------------------------------

  /** Tool calls by agents (not Urd's own notes or yours). */
  private static CALLS = "agent NOT IN ('user', 'urd') AND decision NOT IN ('ran', 'recorded')";

  /** Counts for a time range. */
  summary(sinceIso: string): { calls: number; asked: number; blocked: number; undoable: number; agents: string[]; projects: string[] } {
    const c = this.db
      .prepare(`SELECT COUNT(*) AS calls, SUM(decision = 'ask') AS asked, SUM(decision = 'deny') AS blocked FROM entries WHERE ts >= ? AND ${Ledger.CALLS}`)
      .get(sinceIso) as { calls: number; asked: number | null; blocked: number | null };
    const undoable = this.db
      .prepare("SELECT COUNT(DISTINCT json_extract(input, '$.for')) AS n FROM entries WHERE tool = 'Snapshot' AND ts >= ? AND json_extract(input, '$.skipped') IS NULL")
      .get(sinceIso) as { n: number };
    const agents = (this.db.prepare(`SELECT DISTINCT agent FROM entries WHERE ts >= ? AND ${Ledger.CALLS}`).all(sinceIso) as Array<{ agent: string }>).map((r) => r.agent);
    const projects = (this.db.prepare(`SELECT DISTINCT cwd FROM entries WHERE ts >= ? AND cwd IS NOT NULL AND ${Ledger.CALLS}`).all(sinceIso) as Array<{ cwd: string }>).map((r) => r.cwd);
    return { calls: c.calls, asked: c.asked ?? 0, blocked: c.blocked ?? 0, undoable: undoable.n, agents, projects };
  }

  /** Of the questions in a range, how many went ahead on a yes you gave earlier (Let it cook, a trusted session, always allowed). */
  answeredEarlier(sinceIso: string): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(DISTINCT json_extract(input, '$.of')) AS n FROM entries WHERE tool = 'Approval' AND ts >= ? AND json_extract(input, '$.answer') = 'allow'
           AND COALESCE(json_extract(input, '$.allowance'), json_extract(input, '$.grant'), json_extract(input, '$.trust'), json_extract(input, '$.work'), json_extract(input, '$.shadow')) IS NOT NULL`,
      )
      .get(sinceIso) as { n: number };
    return r.n;
  }

  /** Commands sent back to the agent to be written plainly: not run, but not dangerous either. */
  sentBack(sinceIso: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE decision = 'deny' AND ts >= ? AND summary LIKE 'Sent back to be written plainly%'").get(sinceIso) as { n: number }).n;
  }

  /** How many calls each agent made in each folder, for a row of time slots. */
  countSlots(edges: string[]): Array<Array<{ agent: string; cwd: string | null; n: number }>> {
    const q = this.db.prepare(`SELECT agent, cwd, COUNT(*) AS n FROM entries WHERE ts >= ? AND ts < ? AND ${Ledger.CALLS} GROUP BY agent, cwd`);
    return edges.slice(0, -1).map((from, i) => q.all(from, edges[i + 1]!) as Array<{ agent: string; cwd: string | null; n: number }>);
  }

  /** Questions and blocks in a range, newest first. */
  notable(sinceIso: string, untilIso: string, limit: number): LedgerEntry[] {
    return this.db
      .prepare(`SELECT * FROM entries WHERE ts >= ? AND ts < ? AND decision IN ('ask', 'deny') AND ${Ledger.CALLS} ORDER BY seq DESC LIMIT ?`)
      .all(sinceIso, untilIso, limit) as unknown as LedgerEntry[];
  }

  /** Calls after an entry, oldest first; the newest ones if there are more than `limit`. */
  callsAfter(after: number, sinceIso: string, limit: number): LedgerEntry[] {
    return (this.db.prepare(`SELECT * FROM entries WHERE seq > ? AND ts >= ? AND ${Ledger.CALLS} ORDER BY seq DESC LIMIT ?`).all(after, sinceIso, limit) as unknown as LedgerEntry[]).reverse();
  }

  /** Folders agents have worked in since a time. */
  foldersSince(sinceIso: string): string[] {
    return (this.db.prepare(`SELECT DISTINCT cwd FROM entries WHERE ts >= ? AND cwd IS NOT NULL AND ${Ledger.CALLS} LIMIT 500`).all(sinceIso) as Array<{ cwd: string }>).map((r) => r.cwd);
  }

  /** Sessions active in a range, newest first, a page at a time. */
  sessions(sinceIso: string, offset: number, limit: number, untilIso = "9999"): Array<{ agent: string; session_id: string | null; cwd: string | null; first_ts: string; last_ts: string; last_seq: number; calls: number; asked: number; blocked: number; undoable: number }> {
    return this.db
      .prepare(
        `SELECT agent, session_id, cwd, MIN(ts) AS first_ts, MAX(ts) AS last_ts, MAX(seq) AS last_seq, COUNT(*) AS calls,
                SUM(decision = 'ask') AS asked, SUM(decision = 'deny') AS blocked,
                SUM(seq IN (SELECT json_extract(input, '$.for') FROM entries WHERE tool = 'Snapshot' AND json_extract(input, '$.skipped') IS NULL)) AS undoable
           FROM entries WHERE ts >= ? AND ts < ? AND ${Ledger.CALLS}
          GROUP BY agent, session_id, cwd ORDER BY last_seq DESC LIMIT ? OFFSET ?`,
      )
      .all(sinceIso, untilIso, limit, offset) as never;
  }

  /** How many sessions a range has (for paging). */
  sessionCount(sinceIso: string, untilIso = "9999"): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM entries WHERE ts >= ? AND ts < ? AND ${Ledger.CALLS} GROUP BY agent, session_id, cwd)`).get(sinceIso, untilIso) as { n: number }).n;
  }

  /** The calls in one session worth showing (not everyday ones), or all of them, newest first. */
  sessionEntries(agent: string, session: string | null, cwd: string | null, all: boolean, limit: number): LedgerEntry[] {
    const notable = all
      ? ""
      : "AND (tier != 'low' OR seq IN (SELECT json_extract(input, '$.for') FROM entries WHERE tool = 'Snapshot' AND agent = 'urd'))";
    return this.db
      .prepare(
        `SELECT * FROM entries WHERE agent = ? AND session_id IS ? AND cwd IS ? AND ${Ledger.CALLS} ${notable} ORDER BY seq DESC LIMIT ?`,
      )
      .all(agent, session, cwd, limit) as unknown as LedgerEntry[];
  }

  /** Approvals and snapshots that belong to these calls, to say how each one ended. */
  related(seqs: number[]): LedgerEntry[] {
    if (!seqs.length) return [];
    const list = seqs.map(() => "?").join(",");
    return this.db
      .prepare(`SELECT * FROM entries WHERE tool IN ('Approval', 'Snapshot') AND json_extract(input, '$.of') IN (${list}) OR (tool = 'Snapshot' AND json_extract(input, '$.for') IN (${list}))`)
      .all(...seqs, ...seqs) as unknown as LedgerEntry[];
  }

  /** One page of the record, filtered, newest first. `before` is the last page's oldest entry. */
  page(f: { since?: string; until?: string; agent?: string; session?: string; cwd?: string; show?: string; q?: string; search?: ParsedQuery; notes?: boolean; tool?: string; before?: number; seq?: number; limit: number }): LedgerEntry[] {
    const where: string[] = ["decision != 'ran'"];
    const args: Array<string | number> = [];
    // One entry only: does it match? (saved searches, as each call is recorded)
    if (f.seq !== undefined) where.push("seq = ?"), args.push(f.seq);
    if (f.since) where.push("ts >= ?"), args.push(f.since);
    if (f.until) where.push("ts < ?"), args.push(f.until);
    if (f.before !== undefined) where.push("seq < ?"), args.push(f.before);
    if (f.agent) where.push("agent = ?"), args.push(f.agent);
    if (f.session !== undefined) where.push("session_id IS ?"), args.push(f.session || (null as never));
    if (f.cwd !== undefined) where.push("cwd IS ?"), args.push(f.cwd || (null as never));
    if (f.tool) where.push("tool = ?"), args.push(f.tool);
    else if (!f.notes) where.push(Ledger.CALLS);
    if (f.show === "needed") where.push("decision = 'ask'");
    if (f.show === "blocked") where.push("decision = 'deny'");
    if (f.show === "undo") where.push("seq IN (SELECT json_extract(input, '$.for') FROM entries WHERE tool = 'Snapshot' AND json_extract(input, '$.skipped') IS NULL)");
    // A query of symbols only ("%", "->") has nothing to look up by word: match it as text.
    const sq = f.search && (f.search.groups.length || f.search.understood.length) ? f.search : undefined;
    if (sq) {
      if (sq.agent && !f.agent) where.push("agent = ?"), args.push(sq.agent);
      if (sq.decision) where.push("decision = ?"), args.push(sq.decision);
      if (sq.tier) where.push("tier = ?"), args.push(sq.tier);
      if (sq.tool) where.push("tool = ? COLLATE NOCASE"), args.push(sq.tool);
      if (sq.since && (!f.since || sq.since > f.since)) where.push("ts >= ?"), args.push(sq.since);
      if (sq.project) {
        // The project is the folder's name, wherever it is.
        where.push("(cwd = ? OR cwd LIKE ? ESCAPE '\\')");
        args.push(sq.project, `%/${sq.project.replace(/[\\%_]/g, (c) => "\\" + c)}`);
      }
      // An entry not indexed yet (older entries still being indexed) is matched as plain text.
      const indexed = this.searchable && (f.seq === undefined || this.indexedUpTo() >= f.seq);
      if (sq.groups.length && indexed && f.seq !== undefined) {
        where.push("EXISTS (SELECT 1 FROM entries_fts WHERE rowid = entries.seq AND entries_fts MATCH ?)");
        args.push(ftsQuery(sq.groups));
      } else if (sq.groups.length && indexed) {
        where.push("seq IN (SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?)");
        args.push(ftsQuery(sq.groups));
      } else if (sq.groups.length) {
        // No full-text index here: each word must appear somewhere, as plain text.
        for (const g of sq.groups) {
          const likes = g.map((t) => `%${t.replace(/^"|"\*$/g, "").replace(/[\\%_]/g, (c) => "\\" + c)}%`);
          where.push(`(${likes.map(() => "(input LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR cwd LIKE ? ESCAPE '\\')").join(" OR ")})`);
          for (const l of likes) args.push(l, l, l);
        }
      }
    } else if (f.q) {
      where.push("(input LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR cwd LIKE ? ESCAPE '\\' OR tool LIKE ? ESCAPE '\\')");
      const like = `%${f.q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
      args.push(like, like, like, like);
    }
    return this.db
      .prepare(`SELECT * FROM entries WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`)
      .all(...args, Math.min(Math.max(f.limit, 1), 200)) as unknown as LedgerEntry[];
  }

  /** What a daily digest needs, however busy the day: the calls that weren't routine, with the
   *  approvals and alerts around them, and a count of everything per agent and project. */
  digestSource(sinceIso: string): { entries: LedgerEntry[]; counts: Array<{ agent: string; cwd: string | null; calls: number }> } {
    const entries = this.db
      .prepare(`SELECT * FROM entries WHERE ts >= ? AND (decision IN ('ask', 'deny') OR tool IN ('Approval', 'Alert', 'Secrets')) ORDER BY seq DESC LIMIT 20000`)
      .all(sinceIso) as unknown as LedgerEntry[];
    const counts = this.db
      .prepare(`SELECT agent, cwd, COUNT(*) AS calls FROM entries WHERE ts >= ? AND ${Ledger.CALLS} GROUP BY agent, cwd`)
      .all(sinceIso) as Array<{ agent: string; cwd: string | null; calls: number }>;
    return { entries: entries.reverse(), counts };
  }

  /** Agents that appear in the record, for filters. */
  agents(): string[] {
    return (this.db.prepare(`SELECT DISTINCT agent FROM entries WHERE ${Ledger.CALLS} ORDER BY agent`).all() as Array<{ agent: string }>).map((r) => r.agent);
  }

  /** Entries newer than `after`, oldest first. */
  since(after: number, limit = 500): LedgerEntry[] {
    return this.db.prepare("SELECT * FROM entries WHERE seq > ? ORDER BY seq LIMIT ?").all(after, limit) as unknown as LedgerEntry[];
  }

  count(): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number };
    return r.n;
  }

  /** The newest entry, or null for an empty record. */
  last(): LedgerEntry | null {
    return (this.db.prepare("SELECT * FROM entries ORDER BY seq DESC LIMIT 1").get() as unknown as LedgerEntry | undefined) ?? null;
  }

  /** The signature of one entry's hash (base64), if it was signed. */
  /** Entries after `after`, oldest first, each with its signature: what a control centre is sent. */
  exportFrom(after: number, limit = 200): Array<LedgerEntry & { sig: string | null }> {
    return this.db
      .prepare("SELECT e.*, s.sig FROM entries e LEFT JOIN signatures s ON s.seq = e.seq WHERE e.seq > ? ORDER BY e.seq LIMIT ?")
      .all(after, limit) as unknown as Array<LedgerEntry & { sig: string | null }>;
  }

  signatureOf(seq: number): string | null {
    const r = this.db.prepare("SELECT sig FROM signatures WHERE seq = ?").get(seq) as { sig: string } | undefined;
    return r?.sig ?? null;
  }

  verify(): VerifyResult {
    const problems: string[] = [];
    let prev = GENESIS;
    let expectedSeq = 1;
    let count = 0;
    let signed = 0;
    let unsigned = 0;
    let signingStarted = false;
    const sigs = new Map<number, string>();
    for (const r of this.db.prepare("SELECT seq, sig FROM signatures").iterate() as Iterable<{ seq: number; sig: string }>) {
      sigs.set(r.seq, r.sig);
    }
    for (const row of this.db.prepare("SELECT * FROM entries ORDER BY seq ASC").iterate() as Iterable<LedgerEntry>) {
      count++;
      if (row.seq !== expectedSeq) problems.push(`Entry ${expectedSeq} is missing (next entry found is ${row.seq})`);
      if (row.prev_hash !== prev) problems.push(`Entry ${row.seq} does not follow the entry before it`);
      const { hash, ...rest } = row;
      if (entryHash(rest) !== hash) problems.push(`Entry ${row.seq} was changed after it was written`);
      const sig = sigs.get(row.seq);
      if (sig) {
        signingStarted = true;
        if (this.publicKey) {
          const data = Buffer.from(row.hash, "hex");
          const s = Buffer.from(sig, "base64");
          const good = (k: crypto.KeyObject) => {
            try {
              return crypto.verify(null, data, k, s);
            } catch {
              return false;
            }
          };
          // The current key, or a replaced key for the entries written while it was in use.
          if (good(this.publicKey) || this.retired.some((r) => row.seq <= r.upToSeq && good(r.key))) signed++;
          else problems.push(`Entry ${row.seq} has a signature that doesn't match Urd's key`);
        }
      } else if (signingStarted) {
        problems.push(`Entry ${row.seq} is not signed, though the entries before it are`);
      } else {
        unsigned++;
      }
      prev = row.hash;
      expectedSeq = row.seq + 1;
    }
    return { ok: problems.length === 0, count, head: prev, problems, signed, unsigned, keyId: this.keyId() };
  }

  close(): void {
    this.db.close();
  }
}

/** What search looks through for one entry: what it did, where, who, and Urd's words for it. */
export function searchText(e: LedgerEntry): string {
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(e.input) as Record<string, unknown>;
  } catch {
    // keep going with the rest
  }
  const parts: string[] = [e.tool, e.agent, agentLabel(e.agent), e.cwd ?? "", e.summary];
  for (const k of ["command", "file_path", "notebook_path", "path", "url", "pattern", "query", "skill", "of"]) {
    const v = input[k];
    if (typeof v === "string") parts.push(v.slice(0, 4000));
  }
  try {
    parts.push((JSON.parse(e.rules) as string[]).join(" "));
  } catch {
    // no rules
  }
  const words = explainEntry(e);
  if (words) parts.push(words);
  return parts.join("\n");
}

/** Record keys that were replaced, kept beside the signing key. Public keys only, so anyone can read it. */
export const RETIRED_KEYS = "signing-keys-retired.json";

interface RetiredKeyFile {
  keyId: string;
  pem: string;
  upToSeq: number;
  retired: string;
  /** This key's signature over the key that replaced it. */
  successorEndorsement?: string;
}

function readRetiredFile(dir: string): RetiredKeyFile[] {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, RETIRED_KEYS), "utf8")) as unknown;
    return Array.isArray(v) ? (v as RetiredKeyFile[]).filter((r) => r && typeof r.pem === "string" && typeof r.upToSeq === "number") : [];
  } catch {
    return [];
  }
}

function readRetiredKeys(dir: string): Array<{ keyId: string; key: crypto.KeyObject; upToSeq: number }> {
  const out: Array<{ keyId: string; key: crypto.KeyObject; upToSeq: number }> = [];
  for (const r of readRetiredFile(dir)) {
    try {
      out.push({ keyId: r.keyId, key: crypto.createPublicKey(r.pem), upToSeq: r.upToSeq });
    } catch {
      // unreadable entry: its entries will show as not matching
    }
  }
  return out;
}

function writeFileAtomic(file: string, data: string, mode: number): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}
