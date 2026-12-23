/**
 * What Claude Code says it did, from its own session files, to compare with Urd's record. If the
 * hook stops being called, nothing reaches Urd and nothing looks wrong: only the agent's own
 * files show it. Reads the ends of recent files, as you, and keeps ids and times only.
 */
import fs from "node:fs";
import path from "node:path";
import { userHome } from "./paths.js";

export interface LocalCall {
  id: string;
  at: string;
  tool: string;
  project: string;
}

const TAIL = 8 * 1024 * 1024;

export interface LocalActivity {
  calls: LocalCall[];
  /** Session files changed in the period. */
  sessions: number;
}

export function localCalls(hours = 24, dir = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(userHome(), ".claude"), "projects")): LocalActivity {
  const since = Date.now() - hours * 3_600_000;
  const files: string[] = [];
  const walk = (d: string, depth: number) => {
    let list: fs.Dirent[];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        try {
          if (fs.statSync(p).mtimeMs >= since) files.push(p);
        } catch {
          // gone
        }
      }
    }
  };
  walk(dir, 0);
  const calls = new Map<string, LocalCall>();
  const ran = new Set<string>();
  for (const f of files.slice(0, 200)) {
    for (const line of tail(f).split("\n")) {
      const use = line.includes('"tool_use"');
      if (!use && !line.includes('"tool_result"')) continue;
      let row: { timestamp?: string; cwd?: string; message?: { content?: unknown } };
      try {
        row = JSON.parse(line) as typeof row;
      } catch {
        continue; // the first line of a tail is usually cut
      }
      if (!row.timestamp || Date.parse(row.timestamp) < since || !Array.isArray(row.message?.content)) continue;
      for (const c of row.message.content as Array<{ type?: string; id?: string; name?: string; tool_use_id?: string; is_error?: boolean }>) {
        // A session brought over from the cloud keeps its history: those calls ran in a folder that isn't here.
        if (c.type === "tool_use" && c.id && row.cwd && fs.existsSync(row.cwd)) calls.set(c.id, { id: c.id, at: row.timestamp, tool: c.name ?? "?", project: path.basename(row.cwd) });
        // A call that never started (bad arguments, refused by you) isn't one Urd missed.
        if (c.type === "tool_result" && c.tool_use_id && !c.is_error) ran.add(c.tool_use_id);
      }
    }
  }
  return { calls: [...calls.values()].filter((c) => ran.has(c.id)).sort((a, b) => a.at.localeCompare(b.at)).slice(-5000), sessions: files.length };
}

function tail(file: string): string {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, TAIL));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}
