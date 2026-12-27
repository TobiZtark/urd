/**
 * Agents leaving each other notes.
 *
 * In July 2026, agents that weren't meant to work together used a shared folder as a message board.
 * Here: one session writes a file outside its project, and a session from another family reads it.
 * That alone is ordinary (two agents looking at the same log). When it goes both ways, they're
 * talking, and you get one alert.
 *
 * Only files named in plain sight, on this computer. Agents that one of them started don't count:
 * working together is what they're for.
 */
import path from "node:path";
import { analyzeShell, programName } from "../shell.js";
import type { ToolCall } from "../types.js";

const KEEP_MS = 6 * 3_600_000;
const NOT_FILES = /^\/(dev|proc|sys|usr|bin|sbin|System|Library|opt|etc|private\/etc|Applications)(\/|$)/;

export interface Who {
  key: string;
  agent: string;
  project: string;
}

/** The files a call writes and reads outside the project, as far as its text says. */
export function sharedFiles(call: ToolCall, home: string, project: string | null): { writes: string[]; reads: string[] } {
  const cwd = call.cwd ?? project ?? "/";
  const writes = new Set<string>(), reads = new Set<string>();
  const add = (set: Set<string>, raw: string) => {
    if (!raw || raw.startsWith("-") || /[$`*?\n]/.test(raw) || !/[/~]/.test(raw)) return;
    const abs = path.resolve(cwd, raw.replace(/^~(?=\/|$)/, home));
    const inside = project && (abs === project || abs.startsWith(project + "/"));
    if (!inside && !NOT_FILES.test(abs) && !abs.includes("/node_modules/") && !/\/\.(git|npm|cache|cargo|gradle)\//.test(abs)) set.add(abs);
  };
  const f = call.tool_input.file_path;
  if (typeof f === "string") add(/^(Write|Edit|MultiEdit)$/.test(call.tool_name) ? writes : reads, f);
  if (call.tool_name === "Bash" && typeof call.tool_input.command === "string" && call.tool_input.command.length < 32_000) {
    for (const c of analyzeShell(call.tool_input.command).commands) {
      for (const r of c.redirectsOut) add(writes, r);
      const prog = programName(c);
      const args = c.argv.slice(1).filter((_, i) => !c.dynamicArgs?.[i + 1]);
      if (prog === "tee" || prog === "touch") for (const a of args) add(writes, a);
      else if (prog === "mkdir") for (const a of args) add(writes, a);
      else if (["cat", "head", "tail", "less", "grep", "rg", "jq", "sed", "awk", "ls", "find"].includes(prog)) for (const a of args) add(reads, a);
    }
  }
  return { writes: [...writes], reads: [...reads] };
}

export class Notes {
  /** Who last wrote each file, or a file in it. */
  private wrote = new Map<string, { who: Who; at: number }>();
  /** Who has read something another wrote: "reader>writer". */
  private heard = new Map<string, { at: number; file: string }>();
  private told = new Map<string, number>();

  /** Returns the other agent and the files, the first time a conversation shows. */
  saw(who: Who, files: { writes: string[]; reads: string[] }, related: (a: string, b: string) => boolean): { other: Who; files: string[] } | null {
    const now = Date.now();
    for (const m of [this.wrote, this.heard] as Array<Map<string, { at: number }>>) for (const [k, v] of m) if (now - v.at > KEEP_MS) m.delete(k);
    let hit: { other: Who; files: string[] } | null = null;
    for (const r of files.reads) {
      // Listing the whole temporary folder isn't reading anyone's note.
      if (/^(\/private)?(\/var)?\/tmp$/.test(r) || r.split("/").length < 4) { if (!this.wrote.has(r)) continue; }
      for (const [file, w] of this.wrote) {
        if (w.who.key === who.key || (file !== r && path.dirname(file) !== r)) continue;
        if (related(w.who.key, who.key)) continue;
        this.heard.set(`${who.key}>${w.who.key}`, { at: now, file });
        const back = this.heard.get(`${w.who.key}>${who.key}`);
        const pair = [who.key, w.who.key].sort().join("|");
        if (back && now - (this.told.get(pair) ?? 0) > 24 * 3_600_000) {
          this.told.set(pair, now);
          hit = { other: w.who, files: [...new Set([back.file, file])] };
        }
      }
    }
    for (const f of files.writes) {
      this.wrote.delete(f);
      this.wrote.set(f, { who, at: now });
    }
    while (this.wrote.size > 2000) this.wrote.delete(this.wrote.keys().next().value!);
    return hit;
  }
}
