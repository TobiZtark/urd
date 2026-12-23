/**
 * Who is on the other end of Urd's socket, according to the operating system.
 *
 * Any program running as you can write to the socket, so the record can't take a caller's
 * word for which agent it is. The operating system can say which process opened the
 * connection. Node can't ask it directly, so a two-line Perl script (Perl ships with macOS and
 * Linux) is handed the connection and asks: LOCAL_PEERPID on macOS, SO_PEERCRED on Linux.
 * Then the process's parents are walked to find the agent that started it.
 *
 * - "verified": one of Urd's own hook programs (urd hook, urd shell, urd mcp), started by an agent Urd knows.
 * - "urd-client": one of Urd's own hook programs, but no known agent above it.
 * - "other": some other program wrote to the socket directly: not a hook at all.
 */
import { execFile, spawn } from "node:child_process";
import type net from "node:net";
import { anyAgentOf, type Proc } from "../agents.js";

export interface Caller {
  check: "verified" | "urd-client" | "other";
  pid: number;
  /** The agent above it, when one was found. */
  agent?: string;
  /** That agent's process. */
  agentPid?: number;
  /** Agent processes further up, nearest first: the agents that started this one, if any. */
  ancestors?: number[];
  /** The program that connected, shortened, when it isn't one of Urd's. */
  program?: string;
}

const PEER_SCRIPT =
  process.platform === "darwin"
    ? 'open(my $s, "+<&=3") or exit 2; my $v = getsockopt($s, 0, 2); exit 3 unless defined $v; my $c = getsockopt($s, 0, 1); print unpack("i", $v), " ", defined $c ? (unpack("II", $c))[1] : ""' // SOL_LOCAL, LOCAL_PEERPID and LOCAL_PEERCRED (struct xucred)
    : 'open(my $s, "+<&=3") or exit 2; my $v = getsockopt($s, 1, 17); exit 3 unless defined $v; print join(" ", (unpack("iII", $v))[0, 1])'; // SOL_SOCKET, SO_PEERCRED

/** The process and account on the other end of a connection. */
export interface Peer {
  pid: number;
  uid: number | null;
}

/** Asked once per connection: neither changes while it's open. */
const peers = new WeakMap<net.Socket, Promise<Peer | null>>();

/** Who opened this Unix socket connection, or null if it can't be told. */
export function peerOf(socket: net.Socket): Promise<Peer | null> {
  let p = peers.get(socket);
  if (!p) {
    // If only the process could be told, the process list says whose it is.
    p = askPeer(socket).then(async (peer) => (peer && peer.uid === null ? { ...peer, uid: (await processTable()).get(peer.pid)?.uid ?? null } : peer));
    peers.set(socket, p);
  }
  return p;
}

/** The pid of the process that opened this Unix socket connection, or null if it can't be told. */
export async function peerPid(socket: net.Socket): Promise<number | null> {
  return (await peerOf(socket))?.pid ?? null;
}

function askPeer(socket: net.Socket, timeoutMs = 5000): Promise<Peer | null> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (v: Peer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("perl", ["-e", PEER_SCRIPT], { stdio: ["ignore", "pipe", "ignore", socket] });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);
    child.stdout!.on("data", (d) => (out += d));
    child.on("error", () => finish(null));
    child.on("exit", (code) => {
      const m = /^(\d+)(?: (\d+))?/.exec(out.trim());
      const pid = Number(m?.[1]);
      finish(code === 0 && pid > 0 ? { pid, uid: m?.[2] !== undefined ? Number(m[2]) : null } : null);
    });
  });
}

/** Every process, from one ps run, reused for two seconds: calls come in bursts. */
let cache: { at: number; procs: Promise<Map<number, Proc>> } | null = null;
function processTable(): Promise<Map<number, Proc>> {
  if (cache && Date.now() - cache.at < 2000) return cache.procs;
  const procs = new Promise<Map<number, Proc>>((resolve) => {
    execFile("ps", ["-A", "-ww", "-o", "pid=,ppid=,uid=,args="], { encoding: "utf8", timeout: 5000, maxBuffer: 32 * 1024 * 1024 }, (err, out) => {
      const map = new Map<number, Proc>();
      if (!err) {
        for (const line of out.split("\n")) {
          const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
          if (m) map.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), args: m[4]! });
        }
      }
      resolve(map);
    });
  });
  cache = { at: Date.now(), procs };
  return procs;
}

/** Urd's own programs that talk to the daemon for an agent. */
const URD_CLIENT = /(?:\/urd|\bcli\.js|^urd)\s+(?:--\S+\s+)*(hook|shell|mcp)\b/;

/** Who opened this connection, or null if that can't be told (not a Unix socket, no Perl, process gone). */
export async function whoIsCalling(socket: net.Socket, pidOf: (s: net.Socket) => Promise<number | null> = peerPid): Promise<Caller | null> {
  const pid = await pidOf(socket);
  if (!pid) return null;
  let table = await processTable();
  if (!table.has(pid)) {
    cache = null; // a process newer than the cached list
    table = await processTable();
  }
  return callerFrom(table, pid);
}

/** The same, from a process table: what the hook program is, its agent, and agents above that. */
export function callerFrom(table: Map<number, Proc>, pid: number): Caller | null {
  const self = table.get(pid);
  if (!self) return null;
  if (!URD_CLIENT.test(self.args)) return { check: "other", pid, program: self.args.slice(0, 120) };
  let p = table.get(self.ppid);
  let found: Caller | null = null;
  const ancestors: number[] = [];
  for (let depth = 0; p && depth < 64; depth++) {
    const a = anyAgentOf(p.args);
    const run = /(?:\/urd|\bcli\.js)\s+run\b/.test(p.args);
    if (a || run) {
      // An agent's helper processes look like the agent: count the outermost of a run as one.
      if (!found) found = { check: "verified", pid, agent: a ? a.id : "urd-run", agentPid: p.pid };
      else if (!(a && found.agent === a.id && ancestors.length === 0 && isHelperOf(table, p.pid, found.agentPid!))) ancestors.push(p.pid);
    } else if (!found && depth >= 10) break;
    if (p.ppid === p.pid || p.ppid <= 1) break;
    p = table.get(p.ppid);
  }
  if (found) return { ...found, ...(ancestors.length ? { ancestors } : {}) };
  return { check: "urd-client", pid };
}

/** Is `child` the direct child process of `parent`, both the same agent program (a helper, not a new agent)? */
function isHelperOf(table: Map<number, Proc>, parent: number, child: number): boolean {
  return table.get(child)?.ppid === parent;
}
