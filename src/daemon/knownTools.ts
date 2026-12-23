/**
 * MCP tools that have been allowed here before. The first call to a new one asks: a server you
 * added, or one a project's settings brought along, shouldn't start acting without you noticing.
 *
 * Tools that only look things up are remembered per server, so a new server asks once, not once
 * per lookup. Everything else is remembered per tool. A server is known by where its settings
 * came from as well as by its name, when the agent says so: a project can't slip in its own "github".
 */
import path from "node:path";
import { mcpKind, mcpServerOf } from "../mcpTools.js";
import type { ToolCall } from "../types.js";
import { readJson, writeJsonAtomic } from "./jsonFile.js";

type McpCall = ToolCall & { mcp_server?: { name?: unknown; source?: unknown } };

export class KnownTools {
  private known: Set<string>;
  private readonly file: string;
  /** Asked about, not yet known to have run. */
  private pending: Array<{ key: string; agent: string; id: string | null; session: string | null; tool: string; at: number }> = [];

  /** `used` lists the MCP tools already in the record, for when Urd is updated on a computer that has used some. */
  constructor(dataDir: string, used: () => string[]) {
    this.file = path.join(dataDir, "known-tools.json");
    const saved = readJson<{ known?: string[] } | null>(this.file, null);
    if (Array.isArray(saved?.known)) this.known = new Set(saved.known);
    else {
      this.known = new Set(used().map((t) => this.keyOf({ tool_name: t, tool_input: {} })));
      this.save();
    }
  }

  private save(): void {
    writeJsonAtomic(this.file, { known: [...this.known] });
  }

  private keyOf(call: McpCall): string {
    const source = call.mcp_server?.source;
    const from = source === undefined || source === null ? "" : `|${(typeof source === "string" ? source : JSON.stringify(source)).slice(0, 300)}`;
    return (mcpKind(call.tool_name) === "read" ? `${mcpServerOf(call.tool_name)}|lookups` : call.tool_name) + from;
  }

  isKnown(call: ToolCall): boolean {
    const key = this.keyOf(call);
    if (this.known.has(key)) return true;
    // Known from before Urd kept where a server comes from: tie it to where it comes from now.
    const bare = this.keyOf({ tool_name: call.tool_name, tool_input: {} });
    if (key !== bare && this.known.has(bare)) {
      this.known.delete(bare);
      this.known.add(key);
      this.save();
      return true;
    }
    return false;
  }

  allowed(call: ToolCall): void {
    this.known.add(this.keyOf(call));
    this.save();
  }

  /** The agent is about to ask you on screen: whether you said yes shows when the tool has run. */
  asked(agent: string, call: ToolCall): void {
    this.pending = this.pending.filter((p) => Date.now() - p.at < 3_600_000).slice(-500);
    this.pending.push({ key: this.keyOf(call), agent, id: call.tool_use_id ?? null, session: call.session_id ?? null, tool: call.tool_name.split("__").pop()!, at: Date.now() });
  }

  /** A tool ran. If it was one you were asked about, you said yes. */
  ran(agent: string, call: ToolCall): void {
    const tail = String(call.tool_name ?? "").replace(/^MCP:/, "").split("__").pop();
    const hit = this.pending.find((p) => p.agent === agent && (p.id !== null && call.tool_use_id ? p.id === call.tool_use_id : p.session === (call.session_id ?? null) && p.tool === tail));
    if (!hit) return;
    this.pending = this.pending.filter((p) => p !== hit);
    this.known.add(hit.key);
    this.save();
  }
}
