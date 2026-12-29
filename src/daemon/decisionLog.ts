/**
 * One JSON line per decision, for answering "which agent was slow or denied, and why"
 * without reading the record. It holds no command text or file contents: those stay
 * in the record, which is signed and kept in full.
 */
import { RotatingFile } from "./rotatingFile.js";

export type DecidedBy =
  | "policy" // the policy alone: allowed, denied, or left to the agent's own prompt
  | "phone" // you answered on your phone
  | "time-limited" // a time-limited approval from your phone
  | "standing" // a standing approval ("always allow this here")
  | "stopped" // agents or this agent were stopped
  | "company" // the company's approvers answered in its control centre
  | "trusted-session" // you trusted this agent session for a while
  | "shadow" // shadow mode let an everyday action through and wrote it down
  | "work-time" // you let the agent work for a while: approved, or saved for you
  | "saved" // already waiting for you, and you hadn't been back
  | "unattended-mode"; // the agent's mode could skip prompts, so Urd denied

export interface Decision {
  seq: number;
  agent: string;
  session: string | null;
  project: string;
  tool: string;
  tier: string;
  /** What the agent was told: allow, ask, deny, or pass (nothing to say). */
  decision: string;
  by: DecidedBy;
  rules: string[];
  /** Checking against the policy, queueing included. */
  checkMs: number | null;
  /** From receiving the call to answering it, waiting for your phone included. */
  totalMs: number;
  /** A check that didn't finish, or a phone answer that didn't come: timeout, busy, failed, relay-down... */
  problem?: string;
}

export class DecisionLog {
  private out: RotatingFile;

  constructor(file: string, maxBytes?: number, keep?: number) {
    this.out = new RotatingFile(file, maxBytes, keep);
  }

  get file(): string {
    return this.out.file;
  }

  write(d: Decision): void {
    this.out.write(JSON.stringify({ at: new Date().toISOString(), ...d }));
  }

  close(): void {
    this.out.close();
  }
}
