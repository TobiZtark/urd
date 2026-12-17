/** Stopping and starting the installed Urd daemon (launchd on macOS, systemd on Linux), for root commands. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

export type UrdService = { kind: "launchd"; plist: string } | { kind: "systemd"; unit: string };

const PLIST = "/Library/LaunchDaemons/dev.urd.daemon.plist";
const UNIT = "/etc/systemd/system/urd.service";

export function urdService(): UrdService | null {
  if (process.platform === "darwin" && fs.existsSync(PLIST)) return { kind: "launchd", plist: PLIST };
  if (process.platform === "linux" && fs.existsSync(UNIT)) return { kind: "systemd", unit: "urd.service" };
  return null;
}

const run = (cmd: string, args: string[]) => {
  try {
    execFileSync(cmd, args, { stdio: "ignore", timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function stopUrdService(s: UrdService): Promise<void> {
  if (s.kind === "systemd") {
    if (!run("systemctl", ["stop", s.unit])) throw new Error("couldn't stop Urd (systemctl stop urd)");
    return;
  }
  run("launchctl", ["bootout", "system", s.plist]);
  // bootout returns before the daemon has fully stopped.
  for (let i = 0; i < 50; i++) {
    if (!run("launchctl", ["print", "system/dev.urd.daemon"])) return;
    await sleep(200);
  }
  throw new Error("Urd didn't stop within 10 seconds; nothing was changed");
}

export async function startUrdService(s: UrdService): Promise<void> {
  if (s.kind === "systemd") {
    if (!run("systemctl", ["start", s.unit])) throw new Error("couldn't start Urd again; run: sudo systemctl start urd");
    return;
  }
  for (let i = 0; i < 10; i++) {
    if (run("launchctl", ["bootstrap", "system", s.plist])) return;
    await sleep(500);
  }
  throw new Error(`couldn't start Urd again; run: sudo launchctl bootstrap system ${s.plist}`);
}
