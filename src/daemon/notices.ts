/**
 * Things you should hear about at your desk: an agent waiting for your approval, or an alert.
 * `urd notify` waits on these and shows each one as a desktop notification. Kept in memory,
 * the last 100 only. They hold what the dashboard already shows, nothing more.
 */
export interface Notice {
  id: number;
  at: number;
  kind: "approval" | "alert" | "test";
  /** For approvals: the agent asks you on screen ("agent"), Urd asked your phone ("phone"), or the company's approvers ("company"). */
  where?: "agent" | "phone" | "company";
  seq?: number;
  agent: string;
  project: string;
  text: string;
}

export class Notices {
  private list: Notice[] = [];
  private nextId = 1;
  private waiters = new Set<() => void>();

  add(n: Omit<Notice, "id" | "at">): Notice {
    const notice = { ...n, id: this.nextId++, at: Date.now() };
    this.list.push(notice);
    if (this.list.length > 100) this.list.shift();
    for (const wake of [...this.waiters]) wake();
    return notice;
  }

  /** The newest id, so a listener that just started only hears about new things. */
  last(): number {
    return this.nextId - 1;
  }

  /** Notices after `after`, waiting up to `waitMs` for one to arrive. */
  async after(after: number, waitMs: number, signal?: AbortSignal): Promise<Notice[]> {
    const now = this.list.filter((n) => n.id > after);
    if (now.length || waitMs <= 0) return now;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      this.waiters.add(done);
      signal?.addEventListener("abort", done);
    });
    return this.list.filter((n) => n.id > after);
  }

  /** Answer every listener now, though there's no notice: there's something for it to do. */
  poke(): void {
    for (const wake of [...this.waiters]) wake();
  }

  /** Wake every listener, for shutting down. */
  close(): void {
    for (const wake of [...this.waiters]) wake();
  }
}
