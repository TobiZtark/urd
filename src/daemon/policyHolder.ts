/** The policy, reloaded when its file changes. */
import fs from "node:fs";
import { loadPolicy, PolicyError, type Policy } from "../policy.js";

/** Reloads the policy when the file changes. A broken edit keeps the last good policy. */
export class PolicyHolder {
  private policy: Policy;
  private mtimeMs = -1;
  lastError: string | null = null;

  constructor(private file: string, private log: (l: string) => void) {
    this.policy = loadPolicy(file);
    this.mtimeMs = this.statMtime();
  }

  private statMtime(): number {
    try {
      return fs.statSync(this.file).mtimeMs;
    } catch {
      return -1;
    }
  }

  get(): Policy {
    const m = this.statMtime();
    if (m !== this.mtimeMs) {
      this.mtimeMs = m;
      try {
        this.policy = loadPolicy(this.file);
        this.lastError = null;
        this.log(`policy reloaded from ${this.policy.source}`);
      } catch (e) {
        this.lastError = e instanceof PolicyError ? e.message : String(e);
        this.log(`policy NOT reloaded, keeping the previous one: ${this.lastError}`);
      }
    }
    return this.policy;
  }
}

/** Median and slowest of recent check times, for urd doctor. */
export function timeStats(times: number[]): { recent: number; median: number; slowest: number } | null {
  if (!times.length) return null;
  const sorted = [...times].sort((a, b) => a - b);
  return { recent: times.length, median: sorted[Math.floor(sorted.length / 2)]!, slowest: sorted[sorted.length - 1]! };
}
