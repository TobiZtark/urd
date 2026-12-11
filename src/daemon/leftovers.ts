/**
 * Programs an agent started that keep running after the agent has gone.
 *
 * Urd checks commands when they start. A server or background job started by an approved
 * command carries on doing whatever it does, unchecked, after the agent closes. These are
 * worth knowing about: most are harmless dev servers, but one may be the part that matters.
 */
import path from "node:path";
import { anyAgentOf, type Proc } from "../agents.js";

export interface Leftover {
  pid: number;
  args: string;
  agent: string;
  /** When the agent that started it was last seen. */
  agentGoneAt: number;
}

interface Adopted {
  agent: string;
  agentPid: number;
  args: string;
  goneAt: number | null;
  told: boolean;
}

/** Programs that are fine to leave running, or that are part of the agent or of Urd. */
const HARMLESS = /^(sleep|caffeinate|ssh-agent|gpg-agent|tail|less|more|man|cat|tee|git-credential-\S+|git|sh|bash|zsh|fish|dash|login|ps|top)$/;
const URD_PROGRAM = /(?:\/urd|\bcli\.js)\s+(hook|shell|mcp|notify|run)\b/;

/** How long a program must outlive its agent before it's reported. */
export const LEFTOVER_AFTER_MS = 120_000;

export class LeftoverWatch {
  private adopted = new Map<number, Adopted>();

  /** Look at every process; returns programs newly found outliving their agent. */
  observe(procs: Proc[], now = Date.now()): Leftover[] {
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    // Who started what: walk up from each process to the nearest agent.
    for (const p of procs) {
      if (this.adopted.has(p.pid) || anyAgentOf(p.args) || URD_PROGRAM.test(p.args)) continue;
      let up = byPid.get(p.ppid);
      for (let depth = 0; up && depth < 15; depth++) {
        const a = anyAgentOf(up.args);
        if (a) {
          this.adopted.set(p.pid, { agent: a.id, agentPid: up.pid, args: p.args, goneAt: null, told: false });
          break;
        }
        if (up.ppid <= 1 || up.ppid === up.pid) break;
        up = byPid.get(up.ppid);
      }
    }
    const found: Leftover[] = [];
    for (const [pid, a] of this.adopted) {
      const p = byPid.get(pid);
      // Gone, or the number now belongs to another program.
      if (!p || p.args !== a.args) {
        this.adopted.delete(pid);
        continue;
      }
      if (byPid.has(a.agentPid) && anyAgentOf(byPid.get(a.agentPid)!.args)) continue;
      a.goneAt ??= now;
      if (a.told || now - a.goneAt < LEFTOVER_AFTER_MS) continue;
      a.told = true;
      if (HARMLESS.test(path.basename(a.args.split(/\s+/)[0] ?? ""))) continue;
      found.push({ pid, args: a.args, agent: a.agent, agentGoneAt: a.goneAt });
    }
    if (this.adopted.size > 5000) for (const k of [...this.adopted.keys()].slice(0, 1000)) this.adopted.delete(k);
    return found;
  }
}
