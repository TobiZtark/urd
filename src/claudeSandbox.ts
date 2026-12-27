/**
 * Claude Code's own sandbox, turned on and set up by Urd.
 *
 * Urd reads a command before it runs; it can't see what a compiled program or a container does
 * once started. Claude Code can run its shell commands inside the operating system's sandbox
 * (Seatbelt on macOS, bubblewrap on Linux), where writes outside the project fail whatever the
 * program is. `sudo urd sandbox on` turns that on in a root-owned settings file, so an agent can't
 * turn it off, and Urd asks you when Claude wants to run something outside it.
 *
 * It covers shell commands only: Claude's own file tools, hooks and MCP servers run outside it.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { managedDropInPath } from "./hookConfig.js";
import { userHome } from "./paths.js";
import { defaultPolicy, type Policy } from "./policy.js";

export function sandboxFile(): string {
  return path.join(path.dirname(managedDropInPath()), "60-urd-sandbox.json");
}

/** Keys that ordinary commands don't need. npm, gh, docker and kubectl read their own, so those stay readable. */
const HOME_KEYS = ["~/.aws", "~/.azure", "~/.config/gcloud", "~/.gnupg", "~/.ssh/id_*", "~/.netrc", "~/.vault-token"];
const NEEDED_BY_TOOLS = /^~\/\.(npmrc|docker|kube|config\/gh)\b/;

/** Package managers' download folders. None is on the PATH: something written there isn't run later by name. */
export const PACKAGE_CACHES = ["~/.npm", "~/.cache", "~/Library/Caches", "~/.cargo/registry", "~/.cargo/git", "~/go/pkg", "~/.gradle/caches", "~/.m2/repository", "~/.local/share/pnpm/store", "~/Library/pnpm/store"];

/** Where packages come from. Broad hosts (github.com) are left out: a command could send your files there. */
const REGISTRIES = ["registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "crates.io", "index.crates.io", "static.crates.io", "rubygems.org", "proxy.golang.org", "sum.golang.org"];

/** What a command in the sandbox can't read. */
export function hiddenInSandbox(policy: Pick<Policy, "secretPaths">, strict: boolean): string[] {
  const hidden = strict
    ? policy.secretPaths.filter((p) => p !== "**/.env.*")
    : [...HOME_KEYS, ...policy.secretPaths.filter((p) => p.startsWith("~/") && !NEEDED_BY_TOOLS.test(p) && !p.startsWith("~/.ssh"))];
  // In strict mode .env.example stays readable, so the real ones are named.
  if (strict) hidden.push("**/.env.local", "**/.env.production", "**/.env.development", "**/.env.staging", "**/.env.test");
  return hidden;
}

export function sandboxSettings(policy: Pick<Policy, "secretPaths">, opts: { strict: boolean; home?: string } = { strict: false }): Record<string, unknown> {
  const home = opts.home ?? userHome();
  const hidden = hiddenInSandbox(policy, opts.strict);
  const files = [...new Set(hidden.map((p) => p.replace(/\/\*\*$/, "")))].map((p) => ({ path: p, mode: "deny" }));
  // Linux can only open up folders that exist.
  const caches = PACKAGE_CACHES.filter((c) => process.platform === "darwin" ? !/^~\/\.local/.test(c) : fs.existsSync(c.replace(/^~/, home)));
  return {
    sandbox: {
      enabled: true,
      // Being in the sandbox isn't a reason to skip questions: your own settings still decide.
      autoAllowBashIfSandboxed: false,
      // Leaving the sandbox goes through Urd, which asks you. Strict: never.
      allowUnsandboxedCommands: !opts.strict,
      ...(opts.strict ? { failIfUnavailable: true } : {}),
      filesystem: {
        allowWrite: caches,
        denyWrite: ["~/.claude/settings.json", "~/.claude/settings.local.json", "~/.cursor", "~/.gemini/config", "~/.urd", "~/Library/LaunchAgents"],
      },
      network: { allowedDomains: REGISTRIES, allowLocalBinding: true },
      credentials: { files },
    },
  };
}

export interface SandboxStatus {
  on: boolean;
  strict: boolean;
  file: string;
}

export function sandboxStatus(file = sandboxFile()): SandboxStatus {
  try {
    const s = (JSON.parse(fs.readFileSync(file, "utf8")) as { sandbox?: { enabled?: boolean; allowUnsandboxedCommands?: boolean } }).sandbox;
    return { on: s?.enabled === true, strict: s?.allowUnsandboxedCommands === false, file };
  } catch {
    return { on: false, strict: false, file };
  }
}

/** What the sandbox needs that this computer doesn't have, in words, or null. */
export function sandboxMissing(): string | null {
  if (process.platform === "darwin") return null;
  const has = (cmd: string) => ["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin"].some((d) => fs.existsSync(path.join(d, cmd)));
  const need = ["bwrap", "socat"].filter((c) => !has(c)).map((c) => (c === "bwrap" ? "bubblewrap" : c));
  if (need.length) return `it needs ${need.join(" and ")}: sudo apt-get install ${need.join(" ")}`;
  try {
    // As an ordinary user when run with sudo: Ubuntu's AppArmor rules stop them, not root.
    const uid = Number(process.env.SUDO_UID ?? process.getuid?.());
    execFileSync("bwrap", ["--dev-bind", "/", "/", "true"], { stdio: "ignore", timeout: 5000, ...(process.getuid?.() === 0 && uid ? { uid } : {}) });
    return null;
  } catch {
    return "bubblewrap can't make a sandbox for your account here (Ubuntu's AppArmor rules, usually)";
  }
}

export function turnSandboxOn(policy: Policy | null, strict: boolean, home = userHome(), file = sandboxFile()): string {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(sandboxSettings(policy ?? defaultPolicy(), { strict, home }), null, 2) + "\n", { mode: 0o644 });
  fs.renameSync(tmp, file);
  return file;
}

export function turnSandboxOff(file = sandboxFile()): boolean {
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file);
  return true;
}
