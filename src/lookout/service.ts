/** Turning the lookout on and off: its own service, as root, next to Urd's (which isn't). */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LOOKOUT_UNITS: Partial<Record<NodeJS.Platform, string>> = { darwin: "/Library/LaunchDaemons/dev.urd.lookout.plist", linux: "/etc/systemd/system/urd-lookout.service" };

const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
/**
 * macOS gives file-watching rights to a program file. It has its own copy of Node.js for that, so the
 * right doesn't go to one that any program can start: only root can run this copy. It's kept
 * outside Urd's folder, which every update replaces.
 */
export const lookoutNode = (lib = LIB) => path.join(path.dirname(lib), "urd-lookout", "node");

const sh = (cmd: string, args: string[]) => {
  try {
    execFileSync(cmd, args, { stdio: "ignore", timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
};

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface LookoutPaths {
  lib: string;
  node: string;
  socket: string;
  home: string;
  urdUid: number;
  log: string;
}
const command = (p: LookoutPaths) => [p.node, "--no-warnings", path.join(p.lib, "dist/src/lookout/main.js"), "--socket", p.socket, "--home", p.home, "--urd-uid", String(p.urdUid)];

export function plist(p: LookoutPaths): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.urd.lookout</string>
  <key>ProgramArguments</key>
  <array>
${command(p).map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(p.log)}</string>
  <key>StandardErrorPath</key><string>${xml(p.log)}</string>
</dict>
</plist>
`;
}

export function unit(p: LookoutPaths): string {
  return `[Unit]
Description=Urd lookout (watches for unknown agents)
After=urd.service

[Service]
ExecStart=${command(p).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}
Restart=always
RestartSec=5
# Administrator rights, cut down to what it uses: seeing programs and the files they open, and stopping one.
CapabilityBoundingSet=CAP_KILL CAP_SYS_PTRACE CAP_SYS_ADMIN CAP_DAC_READ_SEARCH
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=false
ProtectKernelModules=true
ProtectKernelTunables=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK

[Install]
WantedBy=multi-user.target
`;
}

export const lookoutInstalled = () => fs.existsSync(LOOKOUT_UNITS[process.platform] ?? "/nowhere");

/**
 * Does this Node.js run on its own? Homebrew's is in pieces that stay in Homebrew's folder, which belongs
 * to you: an agent could swap one, and it would be loaded with administrator rights. Returns what's wrong.
 */
export function nodeProblem(node: string): string | null {
  let libs: string[];
  try {
    libs = JSON.parse(execFileSync(node, ["-p", "JSON.stringify(process.report.getReport().sharedObjects)"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"], cwd: "/", env: { PATH: "/usr/bin:/bin" } })) as string[];
  } catch {
    return "it doesn't run from another folder";
  }
  for (const lib of libs) {
    if (!lib.startsWith("/") || /^\/(usr\/lib|System|lib|lib64|usr\/lib64)\//.test(lib)) continue;
    let real = lib;
    try {
      real = fs.realpathSync(lib);
    } catch {
      continue; // built into the system
    }
    if (real === fs.realpathSync(node)) continue;
    for (let d = real; ; d = path.dirname(d)) {
      const st = fs.statSync(d);
      if (st.uid !== 0 || (st.mode & 0o022 && !(st.mode & 0o1000))) return `it uses ${lib}, which programs running as you can change`;
      if (d === "/") break;
    }
  }
  return null;
}

/** Copy Node.js for it, unless the one there is already this version: replacing it can cost you the right you gave it. */
function placeNode(p: LookoutPaths): void {
  const dir = path.dirname(p.node);
  fs.mkdirSync(dir, { recursive: true });
  fs.chownSync(dir, 0, 0);
  fs.chmodSync(dir, 0o755);
  const st = fs.lstatSync(p.node, { throwIfNoEntry: false });
  if (st?.isFile() && st.uid === 0 && sh(p.node, ["-e", "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)"])) return;
  fs.rmSync(p.node, { force: true });
  fs.copyFileSync(path.join(p.lib, "node"), p.node);
  fs.chownSync(p.node, 0, 0);
  // Others may look at it (System Settings has to), only root may run it.
  fs.chmodSync(p.node, 0o744);
}

export function turnLookoutOn(p: LookoutPaths): void {
  const at = LOOKOUT_UNITS[process.platform];
  if (!at) throw new Error("the lookout runs on macOS and Linux only");
  const wrong = nodeProblem(path.join(p.lib, "node"));
  if (wrong) throw new Error(`the lookout runs with administrator rights, and Urd's copy of Node.js isn't safe for that: ${wrong}. Install Node.js from nodejs.org instead of Homebrew, then install Urd again and turn the lookout on`);
  placeNode(p);
  fs.writeFileSync(at, process.platform === "darwin" ? plist(p) : unit(p), { mode: 0o644 });
  if (process.platform === "darwin") {
    sh("launchctl", ["bootout", "system", at]);
    for (let i = 0; i < 20; i++) if (sh("launchctl", ["bootstrap", "system", at])) return;
      else execFileSync("sleep", ["0.5"]);
    throw new Error("macOS didn't start it. Try again: sudo urd lookout on");
  }
  sh("systemctl", ["daemon-reload"]);
  if (!sh("systemctl", ["enable", "urd-lookout.service"]) || !sh("systemctl", ["restart", "urd-lookout.service"])) throw new Error("systemd didn't start it: journalctl -u urd-lookout");
}

export function turnLookoutOff(lib = LIB): boolean {
  const at = LOOKOUT_UNITS[process.platform];
  if (!at || !fs.existsSync(at)) return false;
  if (process.platform === "darwin") sh("launchctl", ["bootout", "system", at]);
  else sh("systemctl", ["disable", "--now", "urd-lookout.service"]);
  fs.rmSync(at, { force: true });
  if (process.platform === "linux") sh("systemctl", ["daemon-reload"]);
  fs.rmSync(path.dirname(lookoutNode(lib)), { recursive: true, force: true });
  return true;
}
export const lookoutLib = LIB;
