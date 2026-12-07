/**
 * Policy checks run in a small pool of worker threads, each with a time limit.
 *
 * The daemon serves every agent from one thread. A check that runs long (a huge
 * command, or a slow pattern in someone's own policy) would otherwise hold up every
 * agent's hook until they all timed out. Here a check that passes the limit is
 * stopped, its worker replaced, and the call is asked about: never allowed.
 */
import { Worker } from "node:worker_threads";
import { CHECK_TIME_LIMIT_MS } from "./limits.js";
import { evaluate, findingVerdict, type Policy } from "./policy.js";
import type { ToolCall, Verdict } from "./types.js";

export interface CheckResult {
  verdict: Verdict;
  /** Time from asking to answer, queueing included. */
  ms: number;
  /** Set when the check didn't finish: "timeout", "busy" or "failed". */
  problem?: "timeout" | "busy" | "failed";
}

interface Task {
  id: number;
  call: ToolCall;
  policy: Policy;
  queuedAt: number;
  resolve: (r: CheckResult) => void;
}

interface Slot {
  worker: Worker | null;
  policy: Policy | null;
  task: Task | null;
  timer: NodeJS.Timeout | null;
}

export class CheckPool {
  private slots: Slot[];
  private queue: Task[] = [];
  private nextId = 1;
  private closed = false;
  /** Set when workers can't be started at all: checks then run on the main thread, as before. */
  private inline = false;

  constructor(
    size = 2,
    private limitMs = CHECK_TIME_LIMIT_MS,
    private log: (msg: string) => void = () => {},
  ) {
    this.slots = Array.from({ length: Math.max(1, size) }, () => ({ worker: null, policy: null, task: null, timer: null }));
  }

  check(call: ToolCall, policy: Policy): Promise<CheckResult> {
    const queuedAt = Date.now();
    if (this.inline || this.closed) {
      return Promise.resolve({ verdict: evaluate(call, policy), ms: Date.now() - queuedAt });
    }
    return new Promise((resolve) => {
      this.queue.push({ id: this.nextId++, call, policy, queuedAt, resolve });
      this.pump();
    });
  }

  close(): void {
    this.closed = true;
    for (const s of this.slots) {
      if (s.timer) clearTimeout(s.timer);
      void s.worker?.terminate();
      s.worker = null;
    }
    // Anything still waiting is checked here rather than dropped.
    for (const t of this.queue.splice(0)) t.resolve({ verdict: evaluate(t.call, t.policy), ms: Date.now() - t.queuedAt });
  }

  private pump(): void {
    for (const slot of this.slots) {
      if (slot.task) continue;
      const task = this.queue.shift();
      if (!task) return;
      // It waited its whole allowance behind other checks: answer now rather than make the agent wait longer.
      if (Date.now() - task.queuedAt >= this.limitMs) {
        this.finish(task, "busy", "Urd was busy checking other calls and couldn't check this one in time");
        continue;
      }
      this.start(slot, task);
    }
  }

  private start(slot: Slot, task: Task): void {
    if (!slot.worker) {
      try {
        slot.worker = this.spawn(slot);
        slot.policy = null;
      } catch (e) {
        this.log(`check workers unavailable, checking on the main thread: ${e instanceof Error ? e.message : e}`);
        this.inline = true;
        task.resolve({ verdict: evaluate(task.call, task.policy), ms: Date.now() - task.queuedAt });
        for (const t of this.queue.splice(0)) t.resolve({ verdict: evaluate(t.call, t.policy), ms: Date.now() - t.queuedAt });
        return;
      }
    }
    slot.task = task;
    const sendPolicy = slot.policy !== task.policy;
    slot.policy = task.policy;
    const left = Math.max(1, this.limitMs - (Date.now() - task.queuedAt));
    slot.timer = setTimeout(() => {
      // Stuck: stop the thread itself, since a running regular expression can't be interrupted any other way.
      this.log(`check of ${task.call.tool_name} took over ${this.limitMs} ms; stopped`);
      this.reset(slot);
      this.finish(task, "timeout", `Checking this took over ${this.limitMs / 1000} seconds, so Urd stopped and is asking instead`);
      this.pump();
    }, left);
    slot.worker!.postMessage(sendPolicy ? { id: task.id, call: task.call, policy: task.policy } : { id: task.id, call: task.call });
  }

  private spawn(slot: Slot): Worker {
    const w = new Worker(new URL("./checkWorker.js", import.meta.url));
    w.unref();
    w.on("message", (m: { id: number; verdict?: Verdict; error?: string }) => {
      const task = slot.task;
      if (!task || task.id !== m.id) return;
      if (slot.timer) clearTimeout(slot.timer);
      slot.timer = null;
      slot.task = null;
      if (m.verdict) task.resolve({ verdict: m.verdict, ms: Date.now() - task.queuedAt });
      else this.finish(task, "failed", `Urd's check failed (${m.error ?? "unknown error"}), so it's asking instead`);
      this.pump();
    });
    const lost = (why: string) => {
      if (slot.worker !== w) return;
      const task = slot.task;
      this.reset(slot);
      if (task) this.finish(task, "failed", `Urd's check stopped unexpectedly (${why}), so it's asking instead`);
      this.pump();
    };
    w.on("error", (e) => lost(e.message));
    w.on("exit", (code) => lost(`exit ${code}`));
    return w;
  }

  private reset(slot: Slot): void {
    if (slot.timer) clearTimeout(slot.timer);
    const w = slot.worker;
    slot.worker = null;
    slot.policy = null;
    slot.task = null;
    slot.timer = null;
    void w?.terminate();
  }

  private finish(task: Task, problem: NonNullable<CheckResult["problem"]>, reason: string): void {
    const detector = problem === "failed" ? "check-failed" : "check-timeout";
    task.resolve({ verdict: findingVerdict(detector, reason, task.policy), ms: Date.now() - task.queuedAt, problem });
  }
}
