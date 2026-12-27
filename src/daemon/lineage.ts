/**
 * Which agent started which.
 *
 * Agents start other agents: an orchestrator runs `claude -p`, a coding agent starts Codex, a
 * script fans out ten workers. Each child checks in with Urd under its own session, so on its own
 * it looks unrelated. The operating system knows better: the child's process runs under the
 * parent's. Urd's hook connections are traced to their agent process (see caller.ts); here, each
 * session remembers its agent's process, and a new session whose process runs under another
 * session's agent is that session's child.
 *
 * What this gives you:
 * - a family tree of sessions (`urd tree`, the dashboard, the record);
 * - a stop that covers a session and everything it started, including agents it starts later;
 * - a secret read by one agent in a family is remembered for the whole family;
 * - an alert when one agent starts many others quickly.
 *
 * Nothing here comes from an agent's own word: only from the process table.
 */
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./jsonFile.js";

export interface LineageNode {
  key: string;
  agent: string;
  session: string;
  cwd: string | null;
  /** The agent's process, when known. */
  pid: number | null;
  parent: string | null;
  firstSeen: number;
  lastSeen: number;
}

/** What the process table says about a hook call: its agent's process, and agent processes above it. */
export interface CallerChain {
  agentPid?: number;
  ancestors?: number[];
}

export const lineageKey = (agent: string, session: string) => `${agent}\u0000${session}`;

const KEEP_MS = 7 * 24 * 3_600_000;
/** A process id is only trusted to mean the same agent for this long after it was last seen. */
const PID_FRESH_MS = 12 * 3_600_000;
const MAX_NODES = 5000;

export interface Observed {
  node: LineageNode;
  /** First time this session was seen. */
  isNew: boolean;
  /** The session that started it, when this call is the one that found out. */
  newParent: LineageNode | null;
}

export class Lineage {
  private nodes = new Map<string, LineageNode>();
  private byPid = new Map<number, string>();
  /** Processes that several sessions used lately (an editor app with many chats): which one started a child can't be told. */
  private shared = new Map<number, number>();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(private file: string | null = null) {
    if (!file) return;
    try {
      const list = JSON.parse(fs.readFileSync(file, "utf8")) as LineageNode[];
      if (Array.isArray(list)) {
        const now = Date.now();
        for (const n of list) {
          if (!n || typeof n.key !== "string" || typeof n.agent !== "string" || typeof n.session !== "string") continue;
          if (now - n.lastSeen > KEEP_MS) continue;
          this.nodes.set(n.key, { ...n, parent: typeof n.parent === "string" ? n.parent : null });
          if (n.pid && now - n.lastSeen < PID_FRESH_MS) this.byPid.set(n.pid, n.key);
        }
      }
    } catch {
      // first run, or unreadable: start empty
    }
  }

  /** Note a call from a session, and work out its parent if it's new. */
  observe(agent: string, session: string | null | undefined, cwd: string | null | undefined, chain: CallerChain | null | undefined, now = Date.now()): Observed | null {
    const pid = chain?.agentPid ?? null;
    // No session id: the agent's process stands in for one.
    const sess = session ?? (pid ? `pid-${pid}` : null);
    if (!sess) return null;
    const key = lineageKey(agent, sess);
    let node = this.nodes.get(key);
    const isNew = !node;
    if (!node) {
      node = { key, agent, session: sess, cwd: cwd ?? null, pid, parent: null, firstSeen: now, lastSeen: now };
      this.nodes.set(key, node);
      this.trim();
    }
    node.lastSeen = now;
    if (cwd) node.cwd = cwd;
    if (pid) {
      const before = this.byPid.get(pid);
      const other = before && before !== key ? this.nodes.get(before) : undefined;
      if (other && now - other.lastSeen < 10 * 60_000) this.shared.set(pid, now);
      node.pid = pid;
      this.byPid.set(pid, key);
    }
    let newParent: LineageNode | null = null;
    if (!node.parent && chain?.ancestors?.length) {
      for (const up of chain.ancestors) {
        if (up === pid) continue;
        const pk = this.byPid.get(up);
        const p = pk ? this.nodes.get(pk) : undefined;
        if (!p || p.key === key || now - p.lastSeen > PID_FRESH_MS || p.pid !== up) continue;
        // One process, several sessions at once: don't guess which one started this.
        if (now - (this.shared.get(up) ?? 0) < 60 * 60_000) break;
        // Never a loop: the parent can't be this session or one it started.
        if (this.chainOf(p.key).includes(key)) continue;
        node.parent = p.key;
        newParent = p;
        break;
      }
    }
    this.saveSoon();
    return { node, isNew, newParent };
  }

  get(agent: string, session: string | null | undefined): LineageNode | undefined {
    return session ? this.nodes.get(lineageKey(agent, session)) : undefined;
  }

  /** The session and the ones above it, nearest first. */
  chainOf(key: string): string[] {
    const out: string[] = [];
    let k: string | null = key;
    while (k && !out.includes(k) && out.length < 64) {
      out.push(k);
      k = this.nodes.get(k)?.parent ?? null;
    }
    return out;
  }

  /** Is `key` the session `root`, or started (directly or not) by it? */
  inFamily(root: string, key: string): boolean {
    return this.chainOf(key).includes(root);
  }

  /** The top of the family this session belongs to. */
  rootOf(key: string): string {
    return this.chainOf(key).at(-1) ?? key;
  }

  list(): LineageNode[] {
    return [...this.nodes.values()];
  }

  children(key: string): LineageNode[] {
    return [...this.nodes.values()].filter((n) => n.parent === key);
  }

  /** Every session in the same family: the top one and everything under it. */
  family(key: string): LineageNode[] {
    const root = this.rootOf(key);
    return [...this.nodes.values()].filter((n) => this.inFamily(root, n.key));
  }

  /** Children started in the last `windowMs`. */
  recentChildren(key: string, windowMs: number, now = Date.now()): LineageNode[] {
    return this.children(key).filter((n) => now - n.firstSeen <= windowMs);
  }

  /** Families seen recently, for display: each top session with its tree. */
  trees(sinceMs: number, now = Date.now()): TreeNode[] {
    const recent = [...this.nodes.values()].filter((n) => now - n.lastSeen <= sinceMs);
    const keep = new Set<string>();
    for (const n of recent) for (const k of this.chainOf(n.key)) keep.add(k);
    const build = (n: LineageNode): TreeNode => ({
      ...n,
      children: [...this.nodes.values()].filter((c) => c.parent === n.key && keep.has(c.key)).sort((a, b) => a.firstSeen - b.firstSeen).map(build),
    });
    return [...keep]
      .map((k) => this.nodes.get(k)!)
      .filter((n) => n && (!n.parent || !keep.has(n.parent)))
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map(build);
  }

  private trim(): void {
    if (this.nodes.size <= MAX_NODES) return;
    const oldest = [...this.nodes.values()].sort((a, b) => a.lastSeen - b.lastSeen).slice(0, this.nodes.size - MAX_NODES);
    for (const n of oldest) this.nodes.delete(n.key);
  }

  private saveSoon(): void {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 2000);
    this.saveTimer.unref();
  }

  save(): void {
    if (!this.file) return;
    const now = Date.now();
    const list = [...this.nodes.values()].filter((n) => now - n.lastSeen <= KEEP_MS);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      writeJsonAtomic(this.file, list);
    } catch {
      // not fatal: the tree is rebuilt as agents check in
    }
  }

  close(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.save();
  }
}

export interface TreeNode extends LineageNode {
  children: TreeNode[];
}
