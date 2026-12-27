/**
 * Slow looks at the record, off the daemon's main thread.
 *
 * The daemon answers every agent from one thread. Checking the whole record, copying it, or adding
 * up months of it takes seconds once the record is big, and every agent used to wait meanwhile.
 * Here they run in worker threads with their own read-only connection:
 *
 * - One worker answers the dashboard's and the phone's questions, in turn.
 * - Checking the whole record, the daily copy, and a report each get a worker of their own, gone
 *   when it's done, so a long check doesn't hold up the dashboard either.
 *
 * Nothing here decides anything about an agent's call. If a worker fails, the question gets an
 * error, never "the record is intact".
 */
import { Worker } from "node:worker_threads";
import type { Ledger, VerifyResult } from "../ledger.js";
import { backupRecord, type BackupInfo } from "./backups.js";
import { RecordViews } from "./recordViews.js";

type Ask = "activity" | "activityForPhone" | "sessions" | "sessionsForPhone" | "summary" | "page" | "searchForPhone" | "digestSource";
type Args<K extends keyof RecordViews> = Parameters<RecordViews[K]>;
type Result<K extends keyof RecordViews> = ReturnType<RecordViews[K]>;

const ASK_LIMIT_MS = 30_000;
const JOB_LIMIT_MS = 10 * 60_000;

interface Waiting {
  ok: (v: unknown) => void;
  no: (e: Error) => void;
}

/** One worker, and what it has been asked. */
class Line {
  private waiting = new Map<number, Waiting>();
  private nextId = 1;
  dead = false;

  constructor(readonly worker: Worker) {
    worker.unref();
    worker.on("message", (m: { id: number; value?: unknown; error?: string }) => {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (!this.waiting.size) worker.unref();
      if (m.error !== undefined) w?.no(new Error(m.error));
      else w?.ok(m.value);
    });
    worker.on("error", (e) => this.lost(e));
    worker.on("exit", () => this.lost(new Error("the record reader stopped")));
  }

  ask(name: string, args: unknown[], limitMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.lost(new Error("reading the record took too long"));
        void this.worker.terminate();
      }, limitMs);
      timer.unref();
      this.waiting.set(id, {
        ok: (v) => (clearTimeout(timer), resolve(v)),
        no: (e) => (clearTimeout(timer), reject(e)),
      });
      this.worker.ref();
      this.worker.postMessage({ id, name, args });
    });
  }

  private lost(e: Error): void {
    this.dead = true;
    for (const w of this.waiting.values()) w.no(e);
    this.waiting.clear();
  }

  stop(): Promise<unknown> {
    this.dead = true;
    return this.worker.terminate();
  }
}

export class RecordReader {
  private line: Line | null = null;
  private jobs = new Set<Line>();
  private closed = false;
  /** The check that's running, and the one that starts after it, which everyone who asked since shares. */
  private checking: Promise<VerifyResult> | null = null;
  private nextCheck: Promise<VerifyResult> | null = null;

  constructor(
    private file: string,
    private ledger: Ledger,
    private log: (msg: string) => void = () => {},
  ) {}

  /** A question the dashboard or the phone asked. */
  ask<K extends Ask>(name: K, ...args: Args<K>): Promise<Result<K>> {
    if (!this.line || this.line.dead) this.line = this.start();
    if (!this.line) return this.here(name, args);
    return this.line.ask(name, args, ASK_LIMIT_MS) as Promise<Result<K>>;
  }

  /** Check the whole record as it is now, or a moment later. */
  verify(): Promise<VerifyResult> {
    if (!this.checking) {
      const run = this.withSameKey(() => this.job<VerifyResult>("verify", []));
      this.checking = run;
      const done = () => {
        this.checking = null;
      };
      run.then(done, done);
      return run;
    }
    // One is running, but it may have started before whatever you want checked.
    this.nextCheck ??= this.checking.then(() => {}, () => {}).then(() => {
      this.nextCheck = null;
      return this.verify();
    });
    return this.nextCheck;
  }

  export(...args: Args<"export">): Promise<Result<"export">> {
    return this.withSameKey(() => this.job<Result<"export">>("export", args));
  }

  /** Copy the record and check the copy. */
  backup(dataDir: string, keyDir: string): Promise<BackupInfo> {
    return this.job("backup", [dataDir, keyDir]);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([this.line?.stop(), ...[...this.jobs].map((j) => j.stop())]);
  }

  /** A worker is given the record's key when it starts. If the key was replaced meanwhile, look again. */
  private async withSameKey<T>(run: () => Promise<T>): Promise<T> {
    for (;;) {
      const key = this.ledger.keyId();
      const v = await run();
      if (this.ledger.keyId() === key) return v;
    }
  }

  private async job<T>(name: "verify" | "export" | "backup", args: unknown[]): Promise<T> {
    const line = this.start();
    if (!line) return this.here(name, args) as Promise<T>;
    this.jobs.add(line);
    try {
      return (await line.ask(name, args, JOB_LIMIT_MS)) as T;
    } finally {
      this.jobs.delete(line);
      void line.stop();
    }
  }

  private start(): Line | null {
    if (this.closed) throw new Error("Urd is stopping");
    try {
      return new Line(new Worker(new URL("./recordWorker.js", import.meta.url), { workerData: { file: this.file, keys: this.ledger.publicKeys() } }));
    } catch (e) {
      this.log(`can't start a worker to read the record, reading it on the main thread: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  /** On the main thread, when workers can't be started at all. */
  private async here(name: Ask | "verify" | "export" | "backup", args: unknown[]): Promise<never> {
    if (name === "backup") return backupRecord(this.ledger, args[0] as string, args[1] as string) as never;
    const views = new RecordViews(this.ledger);
    return (views[name] as (...a: unknown[]) => unknown).apply(views, args) as never;
  }
}
