/**
 * Commands an agent started that are still running.
 *
 * A stop keeps anything new from running. This finds what had already started, so it can be ended too:
 * processes under the agent whose command line is one Urd let through. Matching the text, and not just
 * "everything the agent started", leaves the agent itself, its tool servers and your own terminals alone.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { anyAgentOf } from "./agents.js";

export interface Proc {
  pid: number;
  ppid: number;
  uid: number;
  /** When it started, as ps says it: with the pid, this is one process and no other. */
  start: string;
  args: string;
}
/** A command Urd let through. */
export interface Ran {
  seq: number;
  at: number;
  agent: string;
  session: string | null;
  cwd: string | null;
  project: string;
  explain: string;
  words: string;
  /** The agent's process, when Urd could tell. */
  host?: number;
}
export type One = Pick<Proc, "pid" | "start">;

export function processes(): Promise<Proc[]> {
  return new Promise((done) => {
    execFile("ps", ["-A", "-ww", "-o", "pid=,ppid=,uid=,lstart=,args="], { encoding: "utf8", timeout: 5000, maxBuffer: 64 << 20, env: { ...process.env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" } }, (_e, out) => {
      const list: Proc[] = [];
      for (const line of (out ?? "").split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
        if (m) list.push({ pid: +m[1]!, ppid: +m[2]!, uid: +m[3]!, start: m[4]!, args: m[5]! });
      }
      done(list);
    });
  });
}

/** The words of a command, without quotes, escapes and line breaks: how ps shows those differs. */
export const wordsOf = (s: string): string => s.replace(/\\0(11|12|15)/g, " ").replace(/[^\p{L}\p{N}_]+/gu, " ").trim();
const SHELL = /^-?(ba|z|da|k|fi)?sh$/;
const RUNS = /^(node|nodejs|bun|deno|python[\d.]*|ruby|perl|php|env)$/i;
const program = (args: string) => path.basename(args.split(/\s+/)[0] ?? "");
/** `node /usr/bin/npm run dev` is `npm run dev`. */
function plainly(args: string): string {
  const w = args.trim().split(/\s+/);
  while (w.length > 1 && RUNS.test(path.basename(w[0]!)) && !w[1]!.startsWith("-")) w.shift();
  return wordsOf([path.basename(w[0] ?? ""), ...w.slice(1)].join(" "));
}

export interface Running extends Omit<Ran, "words" | "host"> {
  since: number;
  /** The command and everything it started. */
  procs: One[];
}

/** What's still running of these commands. */
export function stillRunning(ran: Ran[], list: Proc[]): Running[] {
  if (!ran.length) return [];
  const by = new Map(list.map((p) => [p.pid, p])), kids = new Map<number, Proc[]>();
  for (const p of list) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const above = (p: Proc) => {
    const out: Proc[] = [];
    for (let up = by.get(p.ppid); up && up.pid > 1 && out.length < 40 && !out.includes(up); up = by.get(up.ppid)) out.push(up);
    return out;
  };
  const newest = [...ran].sort((a, b) => b.at - a.at), found = new Map<number, { p: Proc; r: Ran }>();
  for (const p of list) {
    const shell = SHELL.test(program(p.args)), started = Date.parse(p.start), text = ` ${wordsOf(p.args)} `, plain = shell ? "" : plainly(p.args);
    let up: Proc[] | null = null;
    for (const r of newest) {
      // ps gives whole seconds.
      if (r.words.length < 2 || r.at > started + 2000) continue;
      // A shell given the command; or, when the shell handed over to it, the last program the command names.
      if (!(shell ? text.includes(` ${r.words} `) : plain.length > 2 && (plain === r.words || r.words.endsWith(` ${plain}`)))) continue;
      up ??= above(p);
      const isHost = (x: Proc) => x.pid === r.host || anyAgentOf(x.args)?.id === r.agent;
      if (!(shell ? up.some(isHost) : up[0] && isHost(up[0]))) continue;
      found.set(p.pid, { p, r });
      break;
    }
  }
  const out: Running[] = [];
  for (const { p, r } of found.values()) {
    if (above(p).some((x) => found.has(x.pid))) continue;
    const tree: Proc[] = [], walk = (q: Proc) => { tree.push(q); for (const k of kids.get(q.pid) ?? []) if (!tree.includes(k)) walk(k); };
    walk(p);
    const { words: _w, host: _h, ...rest } = r;
    out.push({ ...rest, since: Date.parse(p.start), procs: tree.map((x) => ({ pid: x.pid, start: x.start })) });
  }
  return out;
}

/**
 * End these, and what they've started since: asked nicely first, so git can clean up after itself, then
 * for good. Only processes of the account this runs as, and only the very ones named.
 */
export async function endAll(ones: One[], waitMs = 2000): Promise<{ left: number }> {
  const me = process.getuid?.() ?? -1;
  const own = new Set([process.pid, process.ppid]);
  const held = new Map(ones.filter((o) => Number.isInteger(o.pid) && o.pid > 1 && typeof o.start === "string").map((o) => [o.pid, o.start]));
  const alive = async () => {
    const list = await processes();
    // What they started in the meantime. Repeated, for what that started.
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of list) if (!held.has(p.pid) && held.has(p.ppid) && list.some((x) => x.pid === p.ppid && x.start === held.get(x.pid))) (held.set(p.pid, p.start), (grew = true));
    }
    return list.filter((p) => held.get(p.pid) === p.start && !own.has(p.pid) && !/<defunct>|^\(.*\)$|^\[/.test(p.args));
  };
  const signal = (list: Proc[], s: NodeJS.Signals) => {
    for (const p of list) {
      if (me !== 0 && p.uid !== me) continue;
      try {
        process.kill(p.pid, s);
      } catch {
        // gone already
      }
    }
  };
  signal(await alive(), "SIGTERM");
  for (let t = 0; t < waitMs; t += 250) {
    await new Promise((r) => setTimeout(r, 250));
    if (!(await alive()).length) return { left: 0 };
  }
  for (let i = 0; i < 3; i++) {
    signal(await alive(), "SIGKILL");
    await new Promise((r) => setTimeout(r, 200));
  }
  return { left: (await alive()).length };
}
