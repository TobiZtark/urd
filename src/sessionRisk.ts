/**
 * Risk that builds up across a session, rather than in one call.
 *
 * A careful attacker splits harm into steps that each look fine: read a secret here, send
 * something out there. Urd remembers, per session, when an agent read a secret and what it
 * looked like (secretWatch.ts). Afterwards, what sends data off the computer is asked about, and
 * web pages and searches go ahead unless the secret is in them.
 */
import path from "node:path";
import { analyzeShell } from "./shell.js";
import { isLocal, MAX_COMPARED, oddAddress, oddSearch, Prints, textOf } from "./secretWatch.js";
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
  if (OWN_LIST.has(tool)) return null;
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

/** The Claude app's own list of steps, shown to you beside the chat. It goes nowhere else. */
const OWN_LIST = new Set(["mcp__ccd_turn__update_plan"]);

/** How long a session stays marked after reading a secret. */
export const TAINT_MS = 2 * 3_600_000;
/** New addresses on one site, after reading a secret, before Urd asks: a secret can also leave a little at a time. */
export const NEW_ADDRESSES = 25;

export interface Taint {
  at: number;
  what: string;
  seq: number;
  agent: string;
  session: string | null;
  cwd: string | null;
  /** Everything it read, for the summary. */
  read: Set<string>;
  prints: Prints;
  /** Urd can't tell what was seen, or it was a decoy: every way out is asked about. */
  strict: boolean;
  /** Reads whose output hasn't come back yet, by the call's id. `everything`: the output is the secret, with no name beside it. */
  waiting: Map<string, { everything: boolean; since: number; late?: boolean; running?: boolean }>;
  /** Reads that are settled, or that you probably said no to. Output that comes later is still read in full. */
  dropped: Map<string, { everything: boolean }>;
  /** Sites opened since, and how many addresses on each that weren't in any result. */
  sites: Map<string, { opened: number; fresh: number; asked?: string }>;
  searches: number;
  blocked: number;
}

/** Why a web call after reading a secret can't just go ahead. */
export type WebAnswer = { block: string } | { ask: string } | null;

/** Sessions that have read a secret, and when. */
export class SessionTaint {
  private seen = new Map<string, Taint>();
  /** Addresses that search results and pages showed each session. Following one isn't sending anything. */
  private links = new Map<string, Set<string>>();
  private waiters = new Set<() => void>();

  private key(agent: string, call: Pick<ToolCall, "session_id" | "cwd">): string {
    return `${agent}|${call.session_id ?? call.cwd ?? "?"}`;
  }

  /** `strict`: a decoy, or something Urd can't compare. */
  mark(agent: string, call: ToolCall, what: string, seq: number, opts: { strict?: boolean; everything?: boolean } = {}): void {
    const k = this.key(agent, call);
    const old = this.get(agent, call);
    const t: Taint = old ?? {
      at: 0, what, seq, agent, session: call.session_id ?? null, cwd: call.cwd ?? null, read: new Set(), prints: new Prints(),
      strict: false, waiting: new Map(), dropped: new Map(), sites: new Map(), searches: 0, blocked: 0,
    };
    Object.assign(t, { at: Date.now(), what, seq });
    if (t.read.size < 20) t.read.add(what);
    const i = call.tool_input ?? {};
    const written = [i.content, i.new_string, i.old_string, i.edits].filter((x) => x !== undefined);
    if (opts.strict) t.strict = true;
    else if (written.length) t.prints.learn(textOf(written), true); // it wrote the secret, so it knows it
    else if (call.tool_use_id) t.waiting.set(call.tool_use_id, { everything: !!opts.everything, since: Date.now() });
    else t.strict = true;
    this.seen.set(k, t);
    if (this.seen.size > 1000) {
      const oldest = [...this.seen.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.seen.delete(oldest[0]);
    }
  }

  /** The secret this session read, if it did so recently. */
  get(agent: string, call: Pick<ToolCall, "session_id" | "cwd">): Taint | null {
    const t = this.seen.get(this.key(agent, call));
    return t && Date.now() - t.at <= TAINT_MS ? t : null;
  }

  /** What a call gave back: the secrets in it are fingerprinted, and links in results are remembered. */
  output(agent: string, call: ToolCall, response: unknown): void {
    const id = call.tool_use_id;
    const text = textOf(response);
    if (NETWORK_TOOLS.test(call.tool_name ?? "")) {
      const k = this.key(agent, call);
      const set = this.links.get(k) ?? new Set<string>();
      for (const m of text.matchAll(/https?:\/\/[^\s"'<>()[\]\\]+/g)) if (set.size < 5000) set.add(m[0].replace(/[.,;:!?*`]+$/, ""));
      this.links.delete(k);
      this.links.set(k, set);
      if (this.links.size > 200) this.links.delete(this.links.keys().next().value!);
    }
    const t = this.get(agent, call);
    if (!t) return;
    const held = id ? t.waiting.get(id) : undefined;
    const wait = held ?? (id ? t.dropped.get(id) : undefined);
    t.prints.learn(text, !!wait, wait?.everything);
    const r = (response ?? {}) as Record<string, unknown>;
    // Only part of it came back, or it's still running: Urd hasn't seen all the agent will.
    const partial = r.cut === true || r.backgroundTaskId !== undefined || r.persistedOutputPath !== undefined;
    if (held && partial) held.running = true;
    else if (held && response !== undefined) {
      // Kept on the side: if something faked this note, the real output is still read in full.
      t.waiting.delete(id!);
      t.dropped.set(id!, held);
    }
    for (const s of t.sites.values()) if (id && s.asked === id) { s.fresh = 0; delete s.asked; }
    for (const w of [...this.waiters]) w();
  }

  /** Claude Code sends a call's output a moment after it ran. Wait briefly for one that's on its way. */
  async settled(taints: Taint[], ms = 1500): Promise<void> {
    const open = () => taints.some((t) => !t.strict && [...t.waiting.values()].some((w) => !w.late && !w.running));
    const until = Date.now() + ms;
    while (open() && Date.now() < until) {
      await new Promise<void>((done) => {
        const end = () => {
          clearTimeout(timer);
          this.waiters.delete(end);
          done();
        };
        const timer = setTimeout(end, until - Date.now());
        this.waiters.add(end);
      });
    }
    // Waited once for this one: it isn't about to arrive.
    for (const t of taints) for (const w of t.waiting.values()) w.late = true;
  }

  /** You typed something new, so nothing is waiting for an answer: a read with no output was one you refused. */
  prompted(agent: string, call: Pick<ToolCall, "session_id" | "cwd">): void {
    const t = this.get(agent, call);
    if (t) for (const [id, w] of t.waiting) if (!w.running && Date.now() - w.since > 5000) {
      t.waiting.delete(id);
      t.dropped.set(id, w);
    }
  }

  /** The name of a secret these sessions saw that is in what this call would send. */
  carries(call: ToolCall, taints: Taint[]): string | null {
    // The address first, so a long text beside it can't push it out of reach.
    const text = `${webAddress(call) ?? ""}\n${textOf(call.tool_input)}`;
    for (const t of taints) {
      const name = t.prints.find(text);
      if (name) return name;
    }
    return null;
  }

  /** Opening a page or searching, after reading a secret. */
  web(agent: string, call: ToolCall, taints: Taint[]): WebAnswer {
    const name = this.carries(call, taints);
    if (name) return { block: name };
    if (taints.some((t) => t.strict || t.prints.full || t.waiting.size > 0)) return { ask: "" };
    if (textOf(call.tool_input).length > MAX_COMPARED - 5000) return { ask: "it's too long for Urd to compare" };
    const url = webAddress(call);
    if (!url) {
      const odd = oddSearch(textOf([call.tool_input.query, call.tool_input.search_term]));
      return odd ? { ask: `the search has ${odd} in it` } : null;
    }
    const host = hostOf(url);
    if (!host || isLocal(host)) return null;
    if (this.links.get(this.key(agent, call))?.has(url)) return null;
    const odd = oddAddress(url);
    if (odd) return { ask: `the address has ${odd} in it` };
    for (const t of taints) {
      const s = t.sites.get(host);
      if (s && s.fresh >= NEW_ADDRESSES) {
        if (call.tool_use_id) s.asked = call.tool_use_id;
        return { ask: `it has opened ${s.fresh} different addresses on ${host} since` };
      }
    }
    return null;
  }

  /** A web call that went ahead, for the limit and the summary. */
  visited(agent: string, call: ToolCall, taints: Taint[]): void {
    const url = webAddress(call);
    const host = url ? hostOf(url) : null;
    for (const t of taints) {
      if (!url) t.searches++;
      else if (host && !isLocal(host)) {
        const s = t.sites.get(host) ?? { opened: 0, fresh: 0 };
        s.opened++;
        if (!this.links.get(this.key(agent, call))?.has(url)) s.fresh++;
        if (t.sites.size < 500) t.sites.set(host, s);
      }
    }
  }

  /** Marks whose time is up: taken out, for their summaries. */
  finished(): Taint[] {
    const out: Taint[] = [];
    for (const [k, t] of this.seen) if (Date.now() - t.at > TAINT_MS) {
      this.seen.delete(k);
      out.push(t);
    }
    return out;
  }
}

/** One line for what a session did after reading secrets, or null when there's nothing to say. */
export function summaryOf(t: Taint, who: string): string | null {
  if (!t.sites.size && !t.searches && !t.blocked) return null;
  const read = [...t.read];
  const n = (x: number, one: string, many = one + "s") => `${x} ${x === 1 ? one : many}`;
  const did = [t.sites.size ? `opened ${n(t.sites.size, "website")}` : "", t.searches ? `searched the web ${t.searches === 1 ? "once" : `${t.searches} times`}` : ""].filter(Boolean).join(" and ");
  const sites = [...t.sites.keys()].slice(0, 8).join(", ") + (t.sites.size > 8 ? ` and ${t.sites.size - 8} more` : "");
  const found = t.blocked ? `Urd blocked ${n(t.blocked, "request")} with part of a secret in ${t.blocked === 1 ? "it" : "them"}.` : t.strict || t.waiting.size ? "Urd couldn't see everything it read, so it asked you about each one." : "Urd found nothing it had read in any of them.";
  return `${who} read ${read.slice(0, 3).join(", ")}${read.length > 3 ? ` and ${read.length - 3} more` : ""}${did ? `, then ${did}` : ""}. ${found}${sites ? ` Websites: ${sites}.` : ""}`;
}

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

/** The address a call opens. For an MCP tool, any argument that is one. */
function webAddress(call: ToolCall): string | null {
  const i = call.tool_input ?? {};
  const u = [i.url, i.Url, i.uri, ...(call.tool_name.startsWith("mcp__") ? Object.values(i) : [])].find((x) => typeof x === "string" && /^https?:\/\//i.test(x));
  return typeof u === "string" ? u : null;
}

/** Opening a page or searching, rather than sending something. Browser tools from an MCP server count by their address. */
export function onlyBrowses(call: ToolCall): boolean {
  if (NETWORK_TOOLS.test(call.tool_name)) return true;
  return call.tool_name.startsWith("mcp__") && webAddress(call) !== null && !SENDING_MCP.test(call.tool_name.split("__").pop() ?? "");
}

/** Where a call would go, without the part that could hold a secret: only the last two names of the website. */
export function siteOf(call: ToolCall): string | null {
  const url = webAddress(call);
  const host = url ? hostOf(url) : null;
  return host ? host.split(".").slice(-2).join(".") : null;
}
