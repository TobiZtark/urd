/**
 * Risk that builds up across a session, rather than in one call.
 *
 * A careful attacker splits harm into steps that each look fine: read a secret here, send
 * something out there. Urd remembers, per session, when an agent read a secret; afterwards,
 * anything that could carry data off the computer is asked about, with the reason.
 */
import path from "node:path";
import { analyzeShell } from "./shell.js";
import type { ToolCall, Verdict } from "./types.js";

/** Programs that send data to another machine. */
const SENDERS = new Set(["curl", "wget", "nc", "ncat", "netcat", "socat", "scp", "sftp", "ftp", "rsync", "ssh", "telnet", "http", "https", "xh", "aria2c", "mail", "sendmail", "mutt"]);
/** Subcommands that send data out. */
const SENDING_SUBCOMMANDS: Record<string, RegExp> = {
  git: /^(push|send-email|request-pull)$/,
  npm: /^(publish|pub)$/,
  pnpm: /^publish$/,
  yarn: /^(publish|npm)$/,
  docker: /^push$/,
  gh: /^(gist|release|api|issue|pr|repo)$/,
  aws: /^(s3|s3api|sns|sqs|ses|lambda)$/,
  gcloud: /^(storage|functions|pubsub)$/,
  gsutil: /^(cp|rsync|mv)$/,
  az: /^storage$/,
};
/** Inline code that opens a network connection. */
const NETWORK_CODE = /\b(requests\.|urllib|http\.client|httpx|socket\.|fetch\s*\(|axios|https?\.request|XMLHttpRequest|WebSocket|net\.connect|smtplib)/;

/** Tools of the agent itself that reach the network. */
const NETWORK_TOOLS = /^(WebFetch|WebSearch|web_fetch|browse|read_url_content)$/i;
/** MCP tools whose names say they send something somewhere. */
const SENDING_MCP = /(send|post|create|upload|publish|comment|message|reply|email|share|write|update|push|webhook)/i;

/** What a call does that could carry data off this computer, in a few words, or null. */
export function sendsOut(call: ToolCall): string | null {
  const tool = call.tool_name;
  const input = call.tool_input ?? {};
  if (NETWORK_TOOLS.test(tool)) return "reaches a website";
  if (tool.startsWith("mcp__") && SENDING_MCP.test(tool.split("__").pop() ?? "")) return `uses ${tool.split("__").slice(1).join(" ")}, which sends something out`;
  if (tool !== "Bash") return null;
  const command = typeof input.command === "string" ? input.command : "";
  if (!command || command.length > 32 * 1024) return null;
  const a = analyzeShell(command);
  for (const c of a.commands) {
    const prog = path.basename(c.argv[0] ?? "");
    if (SENDERS.has(prog)) return `runs ${prog}, which talks to another machine`;
    const sub = SENDING_SUBCOMMANDS[prog];
    const first = c.argv.slice(1).find((w) => !w.startsWith("-"));
    if (sub && first && sub.test(first)) return `runs ${prog} ${first}, which sends data out`;
  }
  if (a.inlineCode.some((code) => NETWORK_CODE.test(code))) return "runs code that opens a network connection";
  return null;
}

/** Rules that mean the agent has seen a secret. */
const SECRET_RULES = new Set(["secret-access", "bait-touched", "publish-secrets", "secret-dump", "keychain-read", "cloud-secret-read"]);

/** What secret this call reads, in a few words, or null. */
export function readsSecret(call: ToolCall, verdict: Verdict): string | null {
  const m = verdict.matches.find((x) => SECRET_RULES.has(x.ruleId));
  if (!m) return null;
  const input = call.tool_input ?? {};
  const file = [input.file_path, input.path, input.notebook_path].find((v) => typeof v === "string") as string | undefined;
  if (file) return path.basename(file);
  return m.ruleId === "keychain-read" ? "passwords from the keychain" : m.ruleId === "secret-dump" ? "every environment variable" : m.ruleId === "cloud-secret-read" ? "a secret from a cloud secret store" : "a secrets file";
}

/** How long a session stays marked after reading a secret. */
export const TAINT_MS = 2 * 3_600_000;

interface Taint {
  at: number;
  what: string;
  seq: number;
}

/** Sessions that have read a secret, and when. */
export class SessionTaint {
  private seen = new Map<string, Taint>();

  private key(agent: string, call: ToolCall): string {
    return `${agent}|${call.session_id ?? call.cwd ?? "?"}`;
  }

  mark(agent: string, call: ToolCall, what: string, seq: number): void {
    this.seen.set(this.key(agent, call), { at: Date.now(), what, seq });
    if (this.seen.size > 1000) {
      const oldest = [...this.seen.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.seen.delete(oldest[0]);
    }
  }

  /** The secret this session read, if it did so recently. */
  get(agent: string, call: ToolCall): Taint | null {
    const t = this.seen.get(this.key(agent, call));
    if (!t) return null;
    if (Date.now() - t.at > TAINT_MS) {
      this.seen.delete(this.key(agent, call));
      return null;
    }
    return t;
  }
}
