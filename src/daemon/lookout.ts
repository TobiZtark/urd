/**
 * What the lookout reports, and your orders to it. The lookout (src/lookout/) is a separate program
 * with administrator rights that you turn on yourself; this is the part without them.
 */
import fs from "node:fs";
import path from "node:path";
import { LOOKOUT_UNITS } from "../lookout/service.js";
import type { Opened, Talker } from "../lookout/see.js";
import type { Daemon } from "./context.js";
import { readJson, writeJsonAtomic } from "./jsonFile.js";
import { who } from "./rules.js";

export interface LookoutReport {
  files?: { on?: boolean; why?: string };
  talkers?: Talker[];
  opened?: Opened[];
  results?: Array<{ run?: string; result?: string }>;
  wait?: boolean;
  /** How many decoys it knows of, and which was last: it waits only once it has them all. */
  decoys?: string;
}
export const decoyMark = (list: string[]) => `${list.length}:${list.at(-1) ?? ""}`;
/** A program you know about, as the phone and the dashboard show it. */
export interface Unknown {
  run: string;
  /** For "This is fine": what it did, and which program. */
  key: string;
  name: string;
  what: string;
  since: number;
  startedBy: string | null;
  stoppable: boolean;
  state: "running" | "stopping";
}
export interface LookoutStatus {
  on: boolean;
  /** Can it see who opens files? If not, why. */
  files: { on: boolean; why?: string };
  programs: Unknown[];
  fine: Array<{ key: string; name: string; at: number }>;
}

const HELD_MS = 25_000;
const QUIET_MS = 90_000;
const listed = (a: string[]) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`);
const text = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, n) : "");

export function startLookout(core: Daemon): void {
  const file = path.join(core.dataDir, "lookout.json");
  const kept = readJson<{ fine?: LookoutStatus["fine"]; named?: Array<{ key: string; name: string }> }>(file, {});
  let fine = Array.isArray(kept.fine) ? kept.fine : [];
  let named = Array.isArray(kept.named) ? kept.named : [];
  const save = () => writeJsonAtomic(file, { fine, named });
  const isFine = (key: string) => fine.some((f) => f.key === key);

  let heard = 0;
  let files: LookoutStatus["files"] = { on: false };
  let talkers: Talker[] = [];
  /** Everything it told you about in the last hour that you could stop, by run. */
  const seen = new Map<string, Unknown & { at: number }>();
  const told = new Map<string, number>();
  /** Orders it hasn't answered yet. Sent again until it does. */
  const orders = new Map<string, { at: number; by: string; name: string }>();
  /** Stopped by you a moment ago: coming back by itself is worth saying. */
  const stopped = new Map<string, { at: number; name: string }>();
  /** The very runs that were stopped: a list made a moment before can still name them. */
  const ended = new Set<string>();
  let wake: (() => void) | null = null;

  const on = () => Date.now() - heard < QUIET_MS;
  const status = (): LookoutStatus => ({
    on: on(),
    files: on() ? files : { on: false },
    programs: on() ? [...seen.values()].filter((p) => !isFine(p.key)).sort((a, b) => b.at - a.at).slice(0, 12).map(({ at: _at, ...p }) => ({ ...p, state: orders.has(p.run) ? "stopping" : p.state })) : [],
    fine: fine.slice(-30),
  });
  const changed = () => core.link.paired() && core.link.notifyStatus(core.state.frozen, core.statusExtra());
  const record = (summary: string, input: Record<string, unknown>, agent = "urd") => {
    const e = core.ledger.appendEvent({ agent, tool: "Lookout", input, tier: "low", decision: "recorded", summary });
    core.log(`#${e.seq} ${summary}`);
  };

  const unknown = (p: Talker | Opened["program"], key: string, what: string): Unknown => ({ run: text(p.run, 60), key, name: text(p.name, 80) || "A program", what, since: Date.now(), startedBy: text(p.startedBy, 60) || null, stoppable: p.stoppable === true, state: "running" });
  /** An alert can be answered hours later, or after a restart, when the program itself is long gone. */
  const remember = (u: Unknown) => {
    named = [...named.filter((n) => n.key !== u.key), { key: u.key, name: u.name }].slice(-100);
    save();
  };
  const recently = (k: string, ms: number) => {
    const last = told.get(k) ?? 0;
    if (Date.now() - last < ms) return true;
    told.set(k, Date.now());
    return false;
  };

  const noteTalker = (t: Talker) => {
    // An agent started with `urd run` is checked, whatever it is.
    if ((t.above ?? []).some((pid) => core.runs.has(pid)) || core.runs.has(t.pid)) return;
    if (ended.has(text(t.run, 60))) return;
    const key = `talks:${text(t.id, 40)}`;
    const services = listed((t.services ?? []).slice(0, 4).map((s) => text(s, 60)));
    const u = unknown(t, key, `Talks to ${services} and runs commands`);
    const had = seen.get(u.run);
    seen.set(u.run, { ...u, since: had?.since ?? u.since, state: had?.state ?? "running", at: Date.now() });
    if (had || isFine(key)) return;
    const back = stopped.get(key);
    if (back && Date.now() - back.at < 10 * 60_000) {
      stopped.delete(key);
      told.set(key, Date.now());
      return core.raise({ kind: "unknown-agent", agent: "", project: "", text: `${u.name} is running again after you stopped it${u.startedBy ? `: ${u.startedBy} started it` : ". Something starts it by itself"}. ${u.startedBy ? `Stop or quit ${u.startedBy} too` : "Look for it in your login items"}, or it will keep coming back.`, program: { run: u.run, key, name: u.name, stoppable: u.stoppable } });
    }
    if (recently(key, 6 * 3_600_000)) return;
    remember(u);
    const runs = listed((t.runs ?? []).slice(0, 4).map((r) => text(r, 30)));
    core.raise({
      kind: "unknown-agent",
      agent: "",
      project: "",
      text: `${u.name} is talking to ${services} and running commands (${runs}), so it's probably an AI agent. Urd isn't checking what it does.${u.startedBy ? ` ${u.startedBy} started it.` : ""} If you don't know it, stop it.`,
      program: { run: u.run, key, name: u.name, stoppable: u.stoppable },
    });
  };

  const noteOpened = (o: Opened) => {
    const decoy = o.kind === "decoy";
    const key = `${decoy ? "decoy" : "key"}:${text(o.program.id, 40)}`;
    if ((o.program.above ?? []).some((pid) => core.runs.has(pid)) && !decoy) return;
    const at = text(o.file, 300).replace(/^\/(Users|home)\/[^/]+\//, "~/");
    const reader = text(o.reader, 80);
    const u = unknown(o.program, key, decoy ? "Opened a decoy" : `Opened ${at}`);
    if (isFine(key)) return;
    const agent = text(o.agent, 40);
    if (!agent) seen.set(u.run, { ...u, at: Date.now() });
    const which = u.name === "unknown" ? "A program that has already closed" : reader === "a program that has already closed" ? u.name : reader && !u.name.startsWith(reader) ? `${u.name} (through ${reader})` : u.name;
    // Where the decoy is stays out of it: this text can be read by programs running as you.
    if (recently(`${key}|${decoy ? "" : at}`, 3_600_000)) return;
    remember(u);
    core.raise({
      kind: decoy ? "decoy-opened" : "key-opened",
      agent: "",
      project: "",
      text: decoy
        ? `${which} opened a decoy Urd planted${agent ? `, and it was started by ${agent}` : u.startedBy ? `. ${u.startedBy} started it` : ""}. Nothing real needs that file, so it's probably looking for passwords.${agent ? ` Stop ${agent}, and look at what it was doing.` : !u.stoppable ? "" : " If you don't know it, stop it."}`
        : `${which} opened ${at}, which holds a key or login. It isn't one of the programs that normally do.${agent ? ` It was started by ${agent}.` : u.startedBy ? ` ${u.startedBy} started it.` : ""} If you don't know why, change that key.`,
      ...(agent || u.name === "unknown" ? {} : { program: { run: u.run, key, name: u.name, stoppable: u.stoppable } }),
    });
  };

  const report = async (b: LookoutReport, gone: AbortSignal): Promise<{ stop: string[]; decoys: string[] }> => {
    const first = !on();
    heard = Date.now();
    const before = JSON.stringify(status());
    files = { on: b.files?.on === true, ...(b.files?.why ? { why: text(b.files.why, 20) } : {}) };
    for (const r of Array.isArray(b.results) ? b.results.slice(0, 20) : []) {
      const o = orders.get(String(r.run));
      if (!o) continue;
      orders.delete(String(r.run));
      const p = seen.get(String(r.run));
      const how = text(r.result, 120);
      if (how === "stopped" || how === "it had already ended") {
        if (p) stopped.set(p.key, { at: Date.now(), name: p.name });
        seen.delete(String(r.run));
        ended.add(String(r.run));
        if (ended.size > 500) ended.delete([...ended][0]!);
        record(how === "stopped" ? `${o.name} was stopped, by ${o.by}` : `${o.name} had already ended when ${o.by} stopped it`, { stopped: r.run, name: o.name }, who(o.by));
      } else core.raise({ kind: "lookout", agent: "", project: "", text: `${o.name} couldn't be stopped: ${how}. Quit it on your computer.` });
    }
    talkers = Array.isArray(b.talkers) ? b.talkers.slice(0, 50) : [];
    const live = new Set(talkers.map((t) => t.run));
    // What talks is listed while it runs; what opened a file, for an hour.
    for (const [run, p] of seen) if ((p.key.startsWith("talks:") && !live.has(run) && !orders.has(run)) || Date.now() - p.at > 3_600_000) seen.delete(run);
    for (const t of talkers) noteTalker(t);
    for (const o of Array.isArray(b.opened) ? b.opened.slice(0, 50) : []) if (o?.program) noteOpened(o);
    if (first || before !== JSON.stringify(status())) changed();
    // Held until there's an order, so a stop from your phone reaches it at once.
    if (b.wait && !orders.size && !core.closed && b.decoys === decoyMark(core.baits.map((x) => x.path))) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, HELD_MS);
        const go = () => (clearTimeout(t), r());
        wake = go;
        gone.addEventListener("abort", go, { once: true });
      });
      wake = null;
      heard = Date.now();
    }
    for (const [run, o] of orders) if (Date.now() - o.at > 60_000) orders.delete(run);
    return { stop: [...orders.keys()], decoys: core.baits.map((x) => x.path) };
  };

  const stop = (run: string, by: string): { error: string } | { ok: true; name: string } => {
    const p = seen.get(run);
    if (!on()) return { error: "The lookout isn't running, so Urd can't stop other programs. Quit it on your computer." };
    if (!p) return { error: "That program isn't running any more." };
    if (!p.stoppable) return { error: `${p.name} is part of your system or runs as another account, so Urd won't stop it.` };
    if (!orders.has(run)) {
      orders.set(run, { at: Date.now(), by, name: p.name });
      setTimeout(() => {
        if (!core.closed && orders.delete(run)) core.raise({ kind: "lookout", agent: "", project: "", text: `${p.name} wasn't stopped: the lookout didn't answer. Quit it on your computer.` });
      }, 30_000).unref();
    }
    wake?.();
    changed();
    return { ok: true, name: p.name };
  };

  const allow = (key: string, by: string): { error: string } | { ok: true; name: string } => {
    const p = [...seen.values()].find((x) => x.key === key) ?? named.find((x) => x.key === key);
    if (!p || !/^(talks|decoy|key):[0-9a-f]{16}$/.test(key)) return { error: "That program isn't on the list any more." };
    if (!isFine(key)) {
      fine = [...fine, { key, name: p.name, at: Date.now() }].slice(-200);
      save();
      record(`${p.name} marked as fine by ${by}: no more alerts when it ${key.startsWith("talks:") ? "talks to an AI service and runs commands" : key.startsWith("key:") ? "opens your keys" : "opens a decoy"}`, { fine: key, name: p.name }, "user");
    }
    changed();
    return { ok: true, name: p.name };
  };
  const forget = (key: string, by: string): number => {
    const gone = fine.filter((f) => key === "all" || f.key === key);
    if (!gone.length) return 0;
    fine = fine.filter((f) => !gone.includes(f));
    save();
    for (const f of gone) record(`${f.name} is no longer marked as fine, by ${by}`, { unfine: f.key }, "user");
    changed();
    return gone.length;
  };

  // Turned on, but silent: someone may have stopped it. The file that starts it says whether it should be here.
  const started = Date.now();
  const quiet = setInterval(() => {
    if (core.closed || on() || Date.now() - Math.max(heard, started) < 5 * 60_000 || !fs.existsSync(core.opts.lookoutUnit ?? LOOKOUT_UNITS[process.platform] ?? "/nowhere")) return;
    if (!recently("quiet", 24 * 3_600_000)) core.raise({ kind: "lookout", agent: "", project: "", text: "The lookout is turned on but isn't answering, so nothing is watching for unknown agents. Start it again with: sudo urd lookout on" });
  }, 60_000);
  quiet.unref();

  core.lookout = { nudge: () => wake?.(), report, status, stop, allow, forget, close: () => (clearInterval(quiet), wake?.()) };
}
