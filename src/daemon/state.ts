/** The daemon's state on disk: mode, stops, and the control token. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./jsonFile.js";

export type Mode = "auto" | "here" | "away";
export const MODES: readonly Mode[] = ["auto", "here", "away"];

/** A stop that covers part of the agents: one session, one agent everywhere, or every agent in one project. */
export interface Stop {
  id: string;
  scope: "session" | "agent" | "project" | "family" | "company";
  agent?: string;
  session?: string;
  cwd?: string;
  /** For people: "claude-code in shop-api (this session)". */
  label: string;
  at: string;
  by: string;
  /** From the company's control centre: its name. Never saved here: company.ts keeps the signed list. */
  company?: string;
  note?: string;
  /** What to run to put it right, when the company requires something that's missing. */
  fix?: string;
}

/** What survives a restart: the mode, whether all agents are stopped, and partial stops. */
export interface DaemonState {
  mode: Mode;
  frozen: boolean;
  frozenAt: string | null;
  frozenBy: string | null;
  stops: Stop[];
}

export const statePath = (dir: string) => path.join(dir, "state.json");

export const controlTokenPath = (dir: string) => path.join(dir, "control-token");

export function readState(dir: string): DaemonState {
  const base: DaemonState = { mode: "auto", frozen: false, frozenAt: null, frozenBy: null, stops: [] };
  try {
    const s = JSON.parse(fs.readFileSync(statePath(dir), "utf8")) as Partial<DaemonState>;
    return {
      mode: MODES.includes(s.mode as Mode) ? (s.mode as Mode) : "auto",
      frozen: s.frozen === true,
      frozenAt: typeof s.frozenAt === "string" ? s.frozenAt : null,
      frozenBy: typeof s.frozenBy === "string" ? s.frozenBy : null,
      stops: Array.isArray(s.stops) ? s.stops.filter((x) => x && typeof x.id === "string" && ["session", "agent", "project", "family"].includes(x.scope)) : [],
    };
  } catch {
    return base;
  }
}

export function writeState(dir: string, s: DaemonState): void {
  writeJsonAtomic(statePath(dir), s);
}

/** A secret only Urd's user and root can read. `sudo urd resume` proves itself with it. */
export function ensureControlToken(dir: string): string {
  const file = controlTokenPath(dir);
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    const t = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(file, t + "\n", { mode: 0o600 });
    return t;
  }
}

