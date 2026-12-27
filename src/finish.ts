/**
 * The last steps in a hook, after Urd's answer and just before the command runs: save the files,
 * and read again the scripts you were asked about. Both run as you, because only you can read your
 * files. Either can turn a yes into a no, never the other way round.
 */
import { request, type Endpoint } from "./client.js";
import { hiddenAnswer, type HideRequest } from "./hiddenValues.js";
import { noCopyReason } from "./daemon/calls.js";
import { changedReason, changedSince } from "./publishCheck.js";
import { takeSnapshot, type SnapshotRequest } from "./snapshot.js";

export interface Extra {
  /** Show these files with their values hidden, instead of running the call. */
  hide?: HideRequest;
  /** Run it in Urd's sandbox. */
  box?: { root: string; strict: boolean };
  /** It asked to run outside, and may: run it without the words that asked. */
  plain?: boolean;
  seq?: number;
  snapshot?: SnapshotRequest;
  /** The question said it could be undone, so without the copy it doesn't run. */
  promised?: boolean;
  /** You answered this one: its scripts may have changed while you did. */
  recheck?: boolean;
}

export interface Checked {
  command?: string;
  cwd: string;
  urd_files?: Record<string, string> | null;
  urd_scripts?: Record<string, string> | null;
}

/** The answer for the agent when Urd shows it a secrets file with the values hidden, or null. Only ever goes with a no. */
export const hiddenText = (extra: Extra | undefined): string | null => (extra?.hide ? hiddenAnswer(extra.hide) : null);

/** Returns why it mustn't run after all, or null. `noCopy` says the copy failed, for a question still to be asked. */
export async function finishCall(ep: Endpoint, extra: Extra | undefined, call: Checked, warn: (line: string) => void): Promise<{ stop: string | null; noCopy: string | null }> {
  let stop: string | null = null;
  let noCopy: string | null = null;
  if (extra?.snapshot) {
    const record = takeSnapshot(extra.snapshot);
    try {
      await request(ep, "POST", "/snapshot", JSON.stringify({ token: extra.snapshot.token, record }), 5000);
    } catch (e) {
      warn(`Urd: the snapshot was taken but couldn't be recorded (${(e as Error).message})`);
    }
    if (record.skipped && extra.promised) {
      noCopy = record.skipped;
      stop = noCopyReason(record.skipped);
    }
  }
  if (extra?.recheck && call.command !== undefined) {
    const changed = changedSince(call, call.command, call.cwd);
    if (changed.length) {
      stop = changedReason(changed);
      await request(ep, "POST", "/script-changed", JSON.stringify({ seq: extra.seq, files: changed }), 5000).catch(() => {});
    }
  }
  return { stop, noCopy };
}
