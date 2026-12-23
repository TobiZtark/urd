/**
 * `urd mcp --name NAME -- <server command...>`: put Urd in front of any MCP server.
 *
 * The agent's MCP client starts Urd instead of the server. Urd starts the real
 * server and passes messages through unchanged, except tool calls: each
 * `tools/call` is checked with the daemon first, written to the record, and
 * only then forwarded. A call Urd blocks never reaches the server; the client
 * gets an error result explaining why. If the daemon can't be reached, the
 * call is blocked (fail closed).
 *
 * Claude Code and Cursor already show MCP calls to Urd through their hooks.
 * This proxy is for other MCP clients, and covers servers they start over stdio.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { request, type Endpoint } from "./client.js";
import { userNodeOptions } from "./paths.js";

interface JsonRpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> } & Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

export interface McpVerdict {
  decision: "pass" | "allow" | "deny";
  reason: string;
  seq?: number;
}

/** Ask the daemon about one tool call. Any failure means no. */
export async function checkMcpCall(ep: Endpoint, server: string, tool: string, args: Record<string, unknown>, cwd: string): Promise<McpVerdict> {
  try {
    const r = await request(ep, "POST", "/hook/mcp", JSON.stringify({ server, tool, arguments: args, cwd }), 175_000);
    if (r.status !== 200) throw new Error(`Urd answered ${r.status}`);
    return r.json as McpVerdict;
  } catch (e) {
    return { decision: "deny", reason: `Urd could not check this call (${(e as Error).message}), so it was blocked. Is the Urd daemon running?` };
  }
}

/** Split a byte stream into lines, keeping partial lines for later. */
function lines(onLine: (line: string) => void): (chunk: Buffer) => void {
  let buf = "";
  return (chunk) => {
    buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      onLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  };
}

/** Your environment for the real server, with your own NODE_OPTIONS put back. */
function serverEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (userNodeOptions()) env.NODE_OPTIONS = userNodeOptions();
  delete env.URD_NODE_OPTIONS;
  return env;
}

export interface ProxyOptions {
  ep: Endpoint;
  server: string;
  command: string[];
  cwd?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  log?: (line: string) => void;
}

/** Run the proxy until the server exits. Resolves with the server's exit code. */
export function runMcpProxy(opts: ProxyOptions): Promise<number> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const log = opts.log ?? ((l: string) => process.stderr.write(`[urd mcp ${opts.server}] ${l}\n`));
  const cwd = opts.cwd ?? process.cwd();
  const child = spawn(opts.command[0]!, opts.command.slice(1), { stdio: ["pipe", "pipe", "inherit"], cwd, env: serverEnv() });
  const toClient = (msg: unknown) => stdout.write(JSON.stringify(msg) + "\n");
  const toServer = (text: string) => child.stdin.write(text + "\n");

  // Client messages are handled in order, so a checked call can't be overtaken by a later message.
  let queue: Promise<void> = Promise.resolve();

  const handle = async (raw: string): Promise<void> => {
    let msg: JsonRpc | JsonRpc[];
    try {
      msg = JSON.parse(raw) as JsonRpc | JsonRpc[];
    } catch {
      toServer(raw); // not JSON: the server decides what to do with it
      return;
    }
    const list = Array.isArray(msg) ? msg : [msg];
    const forward: JsonRpc[] = [];
    for (const m of list) {
      if (m && m.method === "tools/call") {
        const tool = String(m.params?.name ?? "");
        const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
        const v = await checkMcpCall(opts.ep, opts.server, tool, args, cwd);
        if (v.decision === "deny") {
          log(`blocked ${tool}: ${v.reason}`);
          if (m.id !== undefined) {
            toClient({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `Blocked by Urd: ${v.reason}` }], isError: true } });
          }
          continue;
        }
      }
      forward.push(m);
    }
    if (forward.length === 0) return;
    toServer(JSON.stringify(Array.isArray(msg) ? forward : forward[0]));
  };

  stdin.on("data", lines((line) => {
    if (line.trim() === "") return;
    queue = queue.then(() => handle(line)).catch((e) => log(`error: ${(e as Error).message}`));
  }));
  stdin.on("end", () => void queue.then(() => child.stdin.end()));
  child.stdout.on("data", (c: Buffer) => stdout.write(c));

  return new Promise((resolve) => {
    child.on("error", (e) => {
      log(`couldn't start the server: ${e.message}`);
      resolve(127);
    });
    child.on("exit", (code) => resolve(code ?? 0));
  });
}

// ---------------------------------------------------------------------------
// urd mcp wrap: put Urd in front of every stdio server in an MCP config file
// ---------------------------------------------------------------------------

interface ServerEntry {
  command?: string;
  args?: string[];
  type?: string;
  url?: string;
  [k: string]: unknown;
}

/**
 * Rewrite a config file (.mcp.json, ~/.cursor/mcp.json, Claude Desktop's config...)
 * so each stdio server starts through `urd mcp`. A backup is kept. Running it
 * twice changes nothing. Servers reached over HTTP are listed but left alone.
 */
export function wrapMcpConfig(file: string, urdCommand: string[]): { wrapped: string[]; skipped: string[]; backup: string | null } {
  const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers?: Record<string, ServerEntry>; servers?: Record<string, ServerEntry> };
  const servers = doc.mcpServers ?? doc.servers;
  if (!servers || typeof servers !== "object") throw new Error(`${file} has no "mcpServers" section`);
  const wrapped: string[] = [];
  const skipped: string[] = [];
  for (const [name, s] of Object.entries(servers)) {
    if (!s.command || s.url || (s.type && s.type !== "stdio")) {
      skipped.push(name);
      continue;
    }
    const already = s.command === urdCommand[0] && (s.args ?? []).includes("mcp") && (s.args ?? []).includes("--");
    if (already) continue;
    servers[name] = { ...s, command: urdCommand[0]!, args: [...urdCommand.slice(1), "mcp", "--name", name, "--", s.command, ...(s.args ?? [])] };
    wrapped.push(name);
  }
  let backup: string | null = null;
  if (wrapped.length) {
    backup = `${file}.urd-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.copyFileSync(file, backup);
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.urd-tmp`);
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
    fs.renameSync(tmp, file);
  }
  return { wrapped, skipped, backup };
}
