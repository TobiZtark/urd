/**
 * The lookout: the one part of Urd that runs all the time with administrator rights.
 * Off until `sudo urd lookout on`.
 *
 * It reports three things to Urd and does one:
 *   - programs that talk to an AI service and run commands, and aren't agents Urd knows
 *   - who opened a decoy, or opened your keys without being a program that normally does
 *   - what it can and can't see
 *   - and it stops a program, when Urd passes on your order
 *
 * It takes as little on trust as it can. It listens on nothing: it calls Urd's socket and nobody can
 * call it. It reads no file you have, only which program opened which. The one order it takes names
 * a run of a program that it reported itself in the last hour; it checks again that it's still that
 * run, that it's yours, and that it's no part of the system or of Urd. So if Urd's own daemon were
 * ever taken over, the most it could do through here is close programs already on that list.
 */
import { spawn, type ChildProcess, execFile } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { AI_SERVICES, KEY_FILES, LOCAL_MODELS, Table, TalkerWatch, judgeOpen, mayPause, mayStop, runOf, type Opened, type P, type Talker } from "./see.js";

const flag = (n: string) => {
  const i = process.argv.indexOf(n);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const socket = flag("--socket") ?? "";
const home = flag("--home") ?? "";
const urdUid = flag("--urd-uid") ? Number(flag("--urd-uid")) : null;
const mac = process.platform === "darwin";
/** People's accounts start here; below are the system's. */
const MIN_UID = flag("--min-uid") ? Number(flag("--min-uid")) : mac ? 500 : 1000;
const EVERY_MS = Number(flag("--every") ?? 4000);
const own = [process.pid];

const log = (s: string) => process.stdout.write(`${new Date().toISOString()} ${s}\n`);

const run = (cmd: string, args: string[]) =>
  new Promise<string>((done) => execFile(cmd, args, { encoding: "utf8", timeout: 10_000, maxBuffer: 64 << 20, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" } }, (_e, out) => done(out ?? "")));

async function processes(): Promise<Table> {
  const out = await run("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,uid=,lstart=,args="]);
  const list: P[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (m) list.push({ pid: +m[1]!, ppid: +m[2]!, pgid: +m[3]!, uid: +m[4]!, start: m[5]!, args: m[6]!.slice(0, 2000) });
  }
  return new Table(list);
}

// --- Who is connected to an AI service -----------------------------------------------------------
const addresses = new Map<string, { service: string; at: number }>();
async function lookUp(): Promise<void> {
  await Promise.all(
    AI_SERVICES.map(async ([host, service]) => {
      const none = (): string[] => [];
      const [v4, v6] = await Promise.all([dns.resolve4(host).catch(none), dns.resolve6(host).catch(none)]);
      for (const ip of [...v4, ...v6]) addresses.set(ip, { service, at: Date.now() });
    }),
  );
  for (const [ip, a] of addresses) if (Date.now() - a.at > 24 * 3_600_000) addresses.delete(ip);
}

const plainIp = (s: string) => s.replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "").replace(/%.*$/, "").toLowerCase();
function serviceAt(address: string): string | null {
  const m = /^(.*):(\d+)$/.exec(address);
  if (!m) return null;
  const ip = plainIp(m[1]!);
  if (ip === "127.0.0.1" || ip === "::1") return LOCAL_MODELS.get(+m[2]!) ?? null;
  return +m[2]! === 443 ? (addresses.get(ip)?.service ?? null) : null;
}

async function connections(): Promise<Array<{ pid: number; service: string }>> {
  const found: Array<{ pid: number; service: string }> = [];
  if (mac) {
    let pid = 0;
    for (const line of (await run("lsof", ["-nP", "-iTCP", "-sTCP:ESTABLISHED", "-Fpn"])).split("\n")) {
      if (line[0] === "p") pid = +line.slice(1);
      const to = line[0] === "n" ? line.split("->")[1] : undefined;
      const service = to && serviceAt(to);
      if (service) found.push({ pid, service });
    }
  } else {
    for (const line of (await run("ss", ["-tnpH", "state", "established"])).split("\n")) {
      const service = serviceAt(line.trim().split(/\s+/)[3] ?? "");
      if (service) for (const m of line.matchAll(/pid=(\d+)/g)) found.push({ pid: +m[1]!, service });
    }
  }
  return found;
}

// --- Who opens the files that matter -------------------------------------------------------------
interface Open {
  pid: number;
  /** What started it, read at once: a program like cat is gone a moment later. */
  ppid?: number;
  exe: string;
  file: string;
}
type Files = { on: boolean; why?: "permission" | "missing" | "stopped" };
let files: Files = { on: false, why: "stopped" };
const setFiles = (f: Files) => {
  const changed = f.on !== files.on || f.why !== files.why;
  files = f;
  if (changed) void report();
};
let decoys = new Set<string>();
let opener: ChildProcess | null = null;
let closing = false;
/** The process list from a moment ago: a program that opens a file and ends is often gone by the time it's looked up. */
let latest = new Table([]);

/** Only lines with one of these in them are looked at at all. */
const FOLDERS = [...new Set(KEY_FILES.map((k) => /^\^(\\\.[\w]+(?:\\\/[\w]+)*)/.exec(k.at.source)?.[1]?.replace(/\\/g, "") ?? "").filter(Boolean))];
const worthReading = (line: string) => FOLDERS.some((f) => line.includes(f)) || [...decoys].some((d) => line.includes(path.basename(d)));

function watchFiles(): void {
  if (closing) return;
  const [cmd, args] = mac ? ["/usr/bin/eslogger", ["open"]] : [["/usr/sbin/fatrace", "/usr/bin/fatrace", "/sbin/fatrace"].find((f) => fs.existsSync(f)) ?? "", ["-f", "O", "-t"]];
  if (!cmd || !fs.existsSync(cmd)) {
    setFiles({ on: false, why: "missing" });
    return;
  }
  // Into a pipe, fatrace saves its output up; line by line, each open is known at once.
  const lines = !mac && fs.existsSync("/usr/bin/stdbuf");
  const child = spawn(lines ? "/usr/bin/stdbuf" : cmd, lines ? ["-oL", cmd, ...(args as string[])] : (args as string[]), { stdio: ["ignore", "pipe", "pipe"], cwd: "/", detached: true });
  opener = child;
  own[1] = child.pid ?? 0;
  let said = "";
  child.stderr!.on("data", (d) => (said = (said + d).slice(-2000)));
  const settled = setTimeout(() => setFiles({ on: true }), 1500);
  readline.createInterface({ input: child.stdout! }).on("line", (line) => {
    if (!worthReading(line)) return;
    const o = mac ? fromEslogger(line) : fromFatrace(line);
    if (o) void opened(o);
  });
  child.on("error", () => {});
  child.on("exit", (code) => {
    clearTimeout(settled);
    opener = null;
    setFiles({ on: false, why: /not.?permitted|full disk access|NOT_PERMITTED|denied/i.test(said) ? "permission" : "stopped" });
    log(`watching files stopped (${code}): ${said.trim().split("\n").at(-1) ?? ""}`);
    setTimeout(watchFiles, 30_000).unref();
  });
}

function fromEslogger(line: string): Open | null {
  try {
    const e = JSON.parse(line) as { process?: { audit_token?: { pid?: number }; ppid?: number; executable?: { path?: string } }; event?: { open?: { file?: { path?: string } } } };
    const file = e.event?.open?.file?.path;
    return file ? { pid: e.process?.audit_token?.pid ?? 0, ppid: e.process?.ppid, exe: e.process?.executable?.path ?? "", file } : null;
  } catch {
    return null;
  }
}
/** 12:00:00.000000 cat(1234): O /home/me/.aws/credentials */
function fromFatrace(line: string): Open | null {
  const m = /^\S+ (.+?)\((\d+)\)\S*: \S*O\S*\s+(\/.*)$/.exec(line);
  if (!m) return null;
  const pid = +m[2]!;
  let exe = m[1]!;
  let ppid: number | undefined;
  try {
    // "1234 (cat) R 1200 …": the name can hold anything, so from the last bracket on.
    ppid = Number(/^.*\) \S (\d+)/s.exec(fs.readFileSync(`/proc/${pid}/stat`, "utf8"))?.[1]);
    exe = fs.readlinkSync(`/proc/${pid}/exe`);
  } catch {
    // gone already
  }
  return { pid, ppid, exe, file: m[3]! };
}

const told = new Map<string, number>();
let news: Opened[] = [];
async function opened(o: Open): Promise<void> {
  // Asked for at once, while it may still be running; what was seen a moment ago fills in the rest.
  const now = await processes();
  let t = now.byPid.has(o.pid) ? now : new Table([...latest.list.filter((p) => !now.byPid.has(p.pid)), ...now.list]);
  // Gone before it could be asked about: the command that started it often still says which file it was for.
  const up = o.ppid ? t.byPid.get(o.ppid) : t.byPid.has(o.pid) ? undefined : now.list.find((p) => p.uid >= MIN_UID && p.pid !== o.pid && p.args.includes(path.basename(o.file)));
  // It's gone, but what started it isn't.
  if (up && !t.byPid.has(o.pid)) t = new Table([...t.list, { pid: o.pid, ppid: up.pid, uid: up.uid, start: "", args: o.exe }]);
  const j = judgeOpen(o, t, { home, decoys, minUid: MIN_UID, own, urdUid });
  if (!j) return;
  remember(j.program);
  // The same program and file once in ten minutes: a loop shouldn't fill your record.
  const k = `${j.program.id}|${j.file}`;
  if (Date.now() - (told.get(k) ?? 0) < 600_000) return;
  told.set(k, Date.now());
  if (told.size > 2000) told.clear();
  news.push(j);
  news = news.slice(-50);
  void report();
}

// --- Stopping ------------------------------------------------------------------------------------
/** Runs of programs it reported, and when. An order can only name one of these. */
const reported = new Map<string, number>();
const remember = (p: { run: string; stoppable: boolean }) => {
  if (p.stoppable) reported.set(p.run, Date.now());
  for (const [k, at] of reported) if (Date.now() - at > 3_600_000) reported.delete(k);
};

/** Ended, and only waiting for its parent to notice. */
const ended = (p: P) => /^\[|<defunct>|^\(/.test(p.args);

async function stop(order: string): Promise<string> {
  if (typeof order !== "string" || !reported.has(order)) return "it isn't a program the lookout reported in the last hour";
  const t = await processes();
  const p = t.byPid.get(Number(order.split(":")[0]));
  if (!p || runOf(p) !== order) return "it had already ended";
  if (!mayStop(p, t, MIN_UID, own)) return "it's part of your system or of Urd";
  // It first, then what it started, so nothing is left to start it again. Where nobody else can be hurt
  // by it, all of it is paused before that, so nothing starts something new in between.
  const held = new Map<number, string>();
  for (let round = 0; round < 6; round++) {
    const now = await processes();
    const left = now.list.filter((x) => (x.pid === p.pid && runOf(x) === order) || (held.has(x.ppid) && !held.has(x.pid)));
    const tree = [...new Set(left.flatMap((x) => now.tree(x.pid)))].filter((x) => x.uid >= MIN_UID && !own.includes(x.pid) && !ended(x));
    if (!tree.length) break;
    const pause = mayPause(tree, now);
    for (const x of tree) if (pause.has(x.pid)) signal(x.pid, "SIGSTOP");
    for (const x of tree) {
      held.set(x.pid, x.start);
      // One that isn't paused is ended now; the rest once all of them hold still.
      if (!pause.has(x.pid)) signal(x.pid, "SIGKILL");
    }
    const late = pause.size ? (await processes()).tree(p.pid).filter((x) => !held.has(x.pid) && x.uid >= MIN_UID && !own.includes(x.pid)) : [];
    for (const x of late) held.set(x.pid, x.start);
    for (const x of [...tree.filter((y) => pause.has(y.pid)), ...late]) signal(x.pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 30));
  }
  await new Promise((r) => setTimeout(r, 300));
  const after = await processes();
  const left = [...held].filter(([pid, start]) => after.byPid.get(pid)?.start === start && !ended(after.byPid.get(pid)!));
  log(`stopped ${held.size} program(s) for order ${order}${left.length ? `, ${left.length} still there` : ""}`);
  return left.length ? "some of it is still running" : "stopped";
}
const signal = (pid: number, s: NodeJS.Signals) => {
  try {
    process.kill(pid, s);
  } catch {
    // gone already
  }
};

// --- Telling Urd ---------------------------------------------------------------------------------
let talkers: Talker[] = [];
let results: Array<{ run: string; result: string }> = [];
let sending = false;
let again = false;
let calling: http.ClientRequest | null = null;

function call(body: object, waitMs: number): Promise<{ stop?: string[]; decoys?: string[] }> {
  return new Promise((done, no) => {
    const text = JSON.stringify(body);
    const req = http.request({ socketPath: socket, path: "/lookout", method: "POST", headers: { host: "localhost", "content-type": "application/json", "content-length": Buffer.byteLength(text) }, timeout: waitMs }, (res) => {
      let b = "";
      res.on("data", (d) => (b += d));
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error(`Urd answered ${res.statusCode}`);
          done(JSON.parse(b));
        } catch (e) {
          no(e as Error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("no answer")));
    req.on("error", no);
    req.end(text);
    calling = req;
  });
}

async function report(): Promise<void> {
  // One at a time. Urd holds the answer until it has something to say, so news has to break in.
  if (sending) {
    again = true;
    calling?.destroy(new Error("news"));
    return;
  }
  sending = true;
  const [openedNow, resultsNow] = [news, results];
  news = [];
  results = [];
  try {
    const urgent = openedNow.length || resultsNow.length;
    const r = await call({ v: 1, files, talkers, opened: openedNow, results: resultsNow, wait: !urgent, decoys: `${decoys.size}:${[...decoys].at(-1) ?? ""}` }, 60_000);
    if (Array.isArray(r.decoys)) decoys = new Set(r.decoys.filter((d) => typeof d === "string" && d.startsWith("/")));
    for (const order of (r.stop ?? []).slice(0, 10)) results.push({ run: order, result: await stop(order) });
    if (results.length) again = true;
  } catch (e) {
    // Not delivered: say it again next time.
    news = [...openedNow, ...news].slice(-50);
    results = [...resultsNow, ...results].slice(-20);
    if ((e as Error).message !== "news") await new Promise((r) => setTimeout(r, 2000));
  } finally {
    sending = false;
    calling = null;
  }
  if (closing) return;
  if (again || news.length || results.length) again = false;
  setImmediate(() => void report());
}

const watch = new TalkerWatch();
async function lookRound(): Promise<void> {
  try {
    latest = await processes();
    const seen = watch.look(latest, await connections(), MIN_UID, Date.now(), own);
    for (const s of seen) remember(s);
    const before = new Set(talkers.map((t) => t.run));
    const changed = seen.length !== before.size || seen.some((s) => !before.has(s.run));
    talkers = seen;
    if (changed) void report();
  } catch (e) {
    log(`looking failed: ${(e as Error).message}`);
  }
  if (!closing) setTimeout(() => void lookRound(), EVERY_MS);
}

if (process.getuid?.() !== 0) {
  process.stderr.write("The lookout runs as administrator: sudo urd lookout on\n");
  process.exit(1);
}
if (!socket || !home) {
  process.stderr.write("usage: main.js --socket PATH --home FOLDER\n");
  process.exit(2);
}
for (const s of ["SIGTERM", "SIGINT"] as const)
  process.on(s, () => {
    closing = true;
    if (opener?.pid) signal(-opener.pid, "SIGTERM");
    process.exit(0);
  });
log("lookout started");
void lookUp();
setInterval(() => void lookUp(), 5 * 60_000);
watchFiles();
void lookRound();
void report();
