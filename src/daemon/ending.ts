/**
 * "Stop and end what's running": what stopped agents had already started, and ending it.
 *
 * Urd's daemon runs as its own user on most computers, so it can't end your programs itself. It says
 * which ones, and something running as you does it: Urd's notifier (for your phone), the dashboard or
 * the command line. Urd then looks for itself whether they're gone, and says so either way.
 */
import type { Daemon } from "./context.js";
import { endAll, type One, processes, type Ran, type Running, stillRunning, wordsOf } from "../running.js";
import { projectOf } from "../explain.js";
import { redactSecrets } from "../redact.js";

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** The command, short and with secrets hidden. */
const nameOf = (c: string): string => {
  const t = redactSecrets(c).replace(/\s+/g, " ").trim();
  return t.length > 90 ? `${t.slice(0, 90)}…` : t;
};

export function ending(core: Daemon): void {
  let ran: Ran[] = [], seeded = false, now: Running[] = [], looking = 0, order: { ones: One[]; until: number; sent: number } | null = null, busy = false;

  core.sawCommand = (r) => {
    ran.push({ ...r, explain: nameOf(r.words), words: wordsOf(r.words) });
    if (ran.length > 1000) ran = ran.slice(-800);
  };
  // After a restart, the record says what was let through before it.
  const seed = () => {
    if (seeded) return;
    seeded = true;
    const have = new Set(ran.map((r) => r.seq)), old: Ran[] = [];
    for (const e of core.ledger.recent(1000)) {
      if (e.tool !== "Bash" || e.decision === "deny" || have.has(e.seq) || Date.now() - Date.parse(e.ts) > 48 * 3_600_000) continue;
      try {
        const c = (JSON.parse(e.input) as { command?: unknown }).command;
        if (typeof c === "string") old.push({ seq: e.seq, at: Date.parse(e.ts), agent: e.agent, session: e.session_id, cwd: e.cwd, project: projectOf(e.cwd), explain: nameOf(c), words: wordsOf(c) });
      } catch {
        // not a command
      }
    }
    ran = [...old, ...ran];
  };
  const covered = (r: { agent: string; session: string | null; cwd: string | null }) => core.state.frozen || !!core.stopFor(r.agent, r.session ?? undefined, r.cwd ?? undefined);
  const look = async (): Promise<Running[]> => {
    seed();
    const list = ran.some(covered) ? stillRunning(ran.filter(covered), await processes()) : [];
    const key = (l: Running[]) => l.map((r) => r.seq).join();
    const before = key(now);
    now = list;
    if (before !== key(now) && !core.closed) core.link.notifyStatus(core.state.frozen, core.statusExtra());
    return now;
  };
  core.runningNow = () => now.map((r) => ({ seq: r.seq, agent: r.agent, project: r.project, explain: r.explain, since: r.since }));
  core.lookRunning = look;

  /** After a stop: look at once, and keep looking while something is left. */
  core.watchRunning = () => {
    const mine = ++looking, from = Date.now();
    const again = async () => {
      if (core.closed || mine !== looking) return;
      const list = await look().catch(() => now);
      if (core.closed || mine !== looking) return;
      const on = core.state.frozen || core.state.stops.length > 0;
      if (!on && !list.length) return;
      // A command that was let through just before the stop may only show up now.
      if (list.length || Date.now() - from < 10_000) setTimeout(() => void again(), list.length ? 3000 : 1500).unref();
    };
    void again();
  };

  /** What the notifier should end now, if anything. Said again until it's gone. */
  core.endOrder = () => {
    if (!order || Date.now() > order.until) return null;
    if (Date.now() - order.sent < 3000) return null;
    order.sent = Date.now();
    return order.ones;
  };

  core.endRunning = async (by, here) => {
    const list = await look();
    const ones = list.flatMap((r) => r.procs);
    if (!ones.length) return { found: 0 };
    const names = list.map((r) => r.explain.replace(/\.$/, "")).slice(0, 5).join("; ");
    const uid = process.getuid?.();
    const mine = (await processes()).filter((p) => ones.some((o) => o.pid === p.pid && o.start === p.start));
    const self = mine.every((p) => p.uid === uid);
    if (!here && !self && Date.now() - (core.lastNotifierPoll ?? 0) > 60_000) {
      const text = `${count(list.length, "command")} can't be ended from here, because Urd's notifier isn't running on your computer. End ${list.length === 1 ? "it" : "them"} there: urd freeze --end`;
      core.log(text);
      return { found: list.length, error: text };
    }
    const seqs = list.map((r) => r.seq);
    if (!busy) {
      busy = true;
      void (async () => {
        try {
          if (self) await endAll(ones);
          else if (!here) {
            order = { ones, until: Date.now() + 12_000, sent: 0 };
            core.notices.poke();
          }
          let left = list;
          for (const from = Date.now(); left.length && Date.now() - from < 12_000 && !core.closed; ) {
            await new Promise((r) => setTimeout(r, 500));
            left = (await look()).filter((r) => seqs.includes(r.seq));
            // It started something else in the meantime.
            if (order && left.length) order.ones = left.flatMap((r) => r.procs);
          }
          if (core.closed) return;
          const gone = list.length - left.length;
          const e = core.ledger.appendEvent({
            agent: "user",
            tool: "Freeze",
            input: { ended: seqs.filter((s) => !left.some((l) => l.seq === s)), left: left.map((l) => l.seq) },
            tier: left.length ? "medium" : "low",
            decision: "recorded",
            summary: `${gone ? `Ended ${count(gone, "running command")} (${names}), by ${by}` : `Couldn't end what was running, asked by ${by}`}${left.length ? `. Still running: ${left.map((l) => l.explain.replace(/\.$/, "")).join("; ")}` : ""}`.slice(0, 600),
          });
          core.log(`#${e.seq} ${e.summary}`);
          core.link.notifyStatus(core.state.frozen, core.statusExtra());
        } finally {
          order = null;
          busy = false;
        }
      })();
    }
    return { found: list.length, ...(here ? { ones } : {}) };
  };
}
