/** Alerts, decoys, the daily digest, the daily copy of the record, and noticing a bad stop. */
import fs from "node:fs";
import path from "node:path";
import { type Alert, type Bait, digestDay, digestFacts, digestShort, readAdvisorConfig, writeDigest } from "../advisor.js";
import { explainEntry } from "../explain.js";
import { urdHome } from "../paths.js";
import { type RestoredNote, backupDue, listBackups, restoredMark } from "./backups.js";
import type { Daemon } from "./context.js";
import { noteStart } from "./crashes.js";
import { readJson } from "./jsonFile.js";

export function startAlerts(core: Daemon): void {
  const baitFile = path.join(core.dataDir, "baits.json");
  core.baitFile = baitFile;
  // Losing this file would quietly disarm the decoys, so a damaged one is reported.
  core.baitsDamaged = null;
  /** Projects whose files couldn't be copied lately, and why: don't promise an undo there. */
  const noCopy = new Map<string, { at: number; why: string }>();
  core.noCopy = noCopy;
  const readBaits = (): Bait[] => {
    const b = readJson<unknown>(baitFile, [], (why) => {
      core.baitsDamaged = why;
      core.log(why);
    });
    return Array.isArray(b) ? (b as Bait[]) : [];
  };
  core.readBaits = readBaits;
  core.baits = readBaits();
  const raise = (a: Alert, ctx: { cwd?: string | null; session?: string | null } = {}) => {
    const e = core.ledger.appendEvent({ agent: "urd", tool: "Alert", input: { kind: a.kind, agent: a.agent, project: a.project, host: a.host ?? null, ...(a.program ? { program: a.program } : {}) }, tier: "high", decision: "recorded", summary: a.text });
    core.log(`#${e.seq} ALERT ${a.text}`);
    core.notices.add({ kind: "alert", seq: e.seq, agent: a.agent, project: a.project, text: a.text });
    // Muting quiets the phone for ordinary alerts; a touched decoy always gets through.
    if (a.kind !== "bait" && a.kind !== "decoy-opened" && a.kind !== "root-agent" && Date.now() < core.alertsMutedUntil) return;
    core.link.notify("alert", { kind: a.kind, text: a.text, seq: e.seq, agent: a.agent, project: a.project, host: a.host ?? null, cwd: ctx.cwd ?? null, session: ctx.session ?? null, ...(a.program ? { program: a.program } : {}) });
  };
  core.raise = raise;
  const digestNow = async () => {
    // Only the day's non-routine calls are read; the routine ones are counted in the database.
    const src = await core.record.ask("digestSource", new Date(Date.now() - 86_400_000).toISOString());
    const f = digestFacts(src.entries.map((e) => ({ ...e, explain: explainEntry(e) })));
    const by = new Map<string, { agent: string; project: string; calls: number }>();
    for (const c of src.counts) {
      const project = c.cwd ? path.basename(c.cwd) : "unknown folder";
      const k = `${c.agent} ${project}`;
      by.set(k, { agent: c.agent, project, calls: (by.get(k)?.calls ?? 0) + c.calls });
    }
    f.calls = src.counts.reduce((n, c) => n + c.calls, 0);
    f.agents = [...by.values()].sort((a, b) => b.calls - a.calls);
    return { facts: f, day: digestDay(f), ...(await writeDigest(f, readAdvisorConfig(core.dataDir))) };
  };
  core.digestNow = digestNow;
  const sendDigest = async () => {
    const d = await digestNow();
    const e = core.ledger.appendEvent({ agent: "urd", tool: "Digest", input: { by: d.by, calls: d.facts.calls }, tier: "low", decision: "recorded", summary: `Daily digest sent to your phone (${d.by === "claude" ? "written by Claude" : "written by Urd"})` });
    core.log(`#${e.seq} ${e.summary}`);
    // `text` is for a phone app from before 0.32.1; newer ones lay out `day`.
    core.link.notify("digest", { text: d.text, by: d.by, short: digestShort(d.facts), day: d.day, ...(d.say ? { say: d.say } : {}) });
    return d;
  };
  core.sendDigest = sendDigest;
  // A mark that Urd is running, refreshed every minute and removed on a clean stop. Finding it at
  // start-up means the last run ended without stopping cleanly: a crash, lost power, or a forced kill.
  const runningFile = path.join(core.dataDir, "running");
  core.runningFile = runningFile;
  // Alerts found while starting go out once the phone link exists.
  const startupAlerts: Alert[] = [];
  core.startupAlerts = startupAlerts;
  if (core.baitsDamaged) startupAlerts.push({ kind: "bait", text: `Urd's list of decoy credentials couldn't be read (${core.baitsDamaged}), so decoys aren't being watched. Plant them again with: urd bait add`, agent: "", project: "" });
  {
    let last: Date | null = null;
    try {
      last = fs.statSync(runningFile).mtime;
    } catch {
      // no mark: the last stop was clean, or this is the first start
    }
    const started = noteStart(core.dataDir, { unclean: last !== null, lastRunAt: last });
    if (started.unclean) core.log(`last run ended without a clean stop${started.reason ? ` (${started.reason})` : ""}; ${started.recentStarts} start(s) in 15 minutes`);
    if (started.text) startupAlerts.push({ kind: started.looping ? "crash-loop" : "unclean-stop", text: started.text, agent: "", project: "" });
  }
  // `sudo urd restore-record` brought back a copy of the record while Urd was stopped: say so in it.
  try {
    const note = JSON.parse(fs.readFileSync(restoredMark(core.dataDir), "utf8")) as RestoredNote;
    fs.rmSync(restoredMark(core.dataDir), { force: true });
    const aside = note.setAside ? ` The record as it was (${note.setAsideEntries ?? "an unknown number of"} entries) is set aside in ${note.setAside}.` : "";
    const text = `Urd's record was restored from its copy of ${new Date(note.from).toLocaleString()} (${note.entries} entries), at ${new Date(note.at).toLocaleString()}.${aside} urd verify will show the gap against the record's last fingerprint on your relay.`;
    core.ledger.appendEvent({ agent: "urd", tool: "Restore", input: { ...note }, tier: "high", decision: "recorded", summary: text });
    startupAlerts.push({ kind: "record-restored", text, agent: "", project: "" });
  } catch {
    // nothing restored
  }
  // A checked copy of the record once a day (kept 7 days), so a damaged record can be brought back.
  const recordKeyDir = core.opts.keyDir ?? urdHome();
  let lastBackupTry = 0;
  const maybeBackup = async () => {
    if (Date.now() - lastBackupTry < 6 * 3_600_000 || !backupDue(core.dataDir)) return;
    lastBackupTry = Date.now();
    try {
      const b = await core.record.backup(core.dataDir, recordKeyDir);
      if (b.ok) core.log(`record copied to backups/${b.name} (${b.entries} entries, checked)`);
      else {
        const good = listBackups(core.dataDir).at(-1);
        const text = `Urd's daily check of its record found a problem: ${b.problem}. ${good ? `The last good copy is from ${new Date(good.at).toLocaleString()}.` : "There's no good copy yet."} On your computer, run urd verify${good ? "; sudo urd restore-record brings back the good copy" : ""}.`;
        core.log(text);
        raise({ kind: "record-problem", text, agent: "", project: "" });
      }
    } catch (e) {
      if (!core.closed) core.log(`record copy failed: ${(e as Error).message}`);
    }
  };
  const markRunning = () => {
    try {
      fs.writeFileSync(runningFile, String(process.pid), { mode: 0o600 });
    } catch {
      // not fatal
    }
  };
  markRunning();

  // Once a day at the chosen hour (default 8:00), if a phone is paired.
  let lastDigestDay = "";
  const digestTimer = setInterval(() => {
    markRunning();
    void maybeBackup();
    const now = new Date();
    const hour = readAdvisorConfig(core.dataDir).hour ?? 8;
    const day = now.toDateString();
    if (now.getHours() === hour && lastDigestDay !== day && core.link.paired()) {
      lastDigestDay = day;
      void sendDigest().catch((err) => core.log(`digest failed: ${(err as Error).message}`));
    }
  }, 60_000);
  core.digestTimer = digestTimer;
  digestTimer.unref();
}
