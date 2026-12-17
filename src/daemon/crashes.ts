/**
 * Crashes and crash loops.
 *
 * When the daemon is down, every hook blocks, so a crash is safe but stops your agents. You should
 * hear about it, once, with the reason, and not once per restart.
 *
 *   last-crash.json  the error that stopped the last run (written by the crash handler)
 *   starts.json      when Urd started in the last 15 minutes, and when you were last told it keeps crashing
 */
import fs from "node:fs";
import path from "node:path";
import { relayConfigPath, relayFetch, type RelayConfig } from "../phoneLink.js";

const WINDOW_MS = 15 * 60_000;
/** Starts within the window, after an unclean stop, that count as a crash loop. */
export const LOOP_STARTS = 3;
/** Tell you about a crash loop at most this often. */
const TELL_EVERY_MS = 60 * 60_000;

interface Starts {
  starts: number[];
  toldAt?: number;
}

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
};
const writeJson = (file: string, v: unknown) => {
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // not fatal
  }
};

/** First line of the error, short enough for a notification. */
export function crashReason(err: unknown): string {
  const e = err as { message?: unknown } | null;
  const msg = e && typeof e.message === "string" ? e.message : String(err);
  const line = msg.split("\n")[0]!.trim() || "unknown error";
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

/** Called by the crash handler, before the process exits. */
export function recordCrash(dir: string, err: unknown, now = Date.now()): void {
  writeJson(path.join(dir, "last-crash.json"), { at: now, reason: crashReason(err) });
}

/** Tell the relay Urd is going down because it crashed, so your phone hears if it doesn't come back. */
export async function crashGoodbye(dir: string, timeoutMs = 2000): Promise<void> {
  const c = readJson<RelayConfig>(relayConfigPath(dir));
  if (!c?.relay || !c.deviceToken || !c.phones?.length) return;
  await Promise.race([
    relayFetch(c.relay, c.deviceToken, "POST", "/v1/device/goodbye", { reason: "crash" }, AbortSignal.timeout(timeoutMs)).catch(() => {}),
    new Promise((r) => setTimeout(r, timeoutMs)),
  ]);
}

export interface StartReport {
  /** The last run ended without a clean stop. */
  unclean: boolean;
  /** Why, if the crash handler caught it. */
  reason: string | null;
  /** Starts in the last 15 minutes, this one included. */
  recentStarts: number;
  /** Several unclean stops in a short time. */
  looping: boolean;
  /** What to tell you, or null to stay quiet (a loop you were told about within the hour). */
  text: string | null;
}

/** Note this start and work out what, if anything, to tell you about the last stop. */
export function noteStart(dir: string, opts: { unclean: boolean; lastRunAt?: Date | null; now?: number }): StartReport {
  const now = opts.now ?? Date.now();
  const file = path.join(dir, "starts.json");
  const prev = readJson<Starts>(file);
  const starts = [...(Array.isArray(prev?.starts) ? prev!.starts.filter((t) => typeof t === "number" && now - t < WINDOW_MS) : []), now];
  const crashFile = path.join(dir, "last-crash.json");
  const crash = readJson<{ at: number; reason: string }>(crashFile);
  fs.rmSync(crashFile, { force: true });
  const reason = crash && typeof crash.reason === "string" ? crash.reason : null;
  const unclean = opts.unclean || !!crash;
  const looping = unclean && starts.length >= LOOP_STARTS;
  let toldAt = prev?.toldAt;
  let text: string | null = null;
  if (looping) {
    if (!toldAt || now - toldAt > TELL_EVERY_MS) {
      toldAt = now;
      text =
        `Urd keeps crashing: it has started ${starts.length} times in the last 15 minutes. ` +
        `While it's down, your agents are blocked.` +
        (reason ? ` Last error: ${reason}.` : "") +
        ` On your computer, run urd doctor and urd log.`;
    }
  } else if (unclean) {
    const when = opts.lastRunAt ? `, at about ${opts.lastRunAt.toLocaleString()}` : "";
    text = reason
      ? `Urd crashed${when} and started again. The error: ${reason}. Check urd log for anything you don't expect around then.`
      : `Urd stopped without shutting down properly${when}. That happens after a crash, a power cut, or when something forces it to stop. Check urd log for anything you don't expect around then.`;
  }
  writeJson(file, { starts, ...(toldAt ? { toldAt } : {}) });
  return { unclean, reason, recentStarts: starts.length, looping, text };
}
