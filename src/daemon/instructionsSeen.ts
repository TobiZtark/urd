/**
 * Instruction files agents have loaded here, by what they say. A new or changed one is noted in the
 * record; one with a warning sign asks you, once for that exact text.
 */
import path from "node:path";
import { printOf, type InstructionFile } from "../instructions.js";
import { readJson, writeJsonAtomic } from "./jsonFile.js";

interface Seen {
  print: string;
  at: number;
}

export class InstructionsSeen {
  private seen: Record<string, Seen>;
  /** The exact texts you've said yes to. */
  private ok: Set<string>;
  private readonly file: string;
  /** Texts a session started with that you've been warned about: said once, not a yes. */
  private told: Set<string>;
  private pending: Array<{ id: string; agent: string; prints: string[]; at: number }> = [];

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "instructions.json");
    const d = readJson<{ seen?: Record<string, Seen>; ok?: string[]; told?: string[] } | null>(this.file, null);
    this.seen = d?.seen && typeof d.seen === "object" ? d.seen : {};
    this.ok = new Set(Array.isArray(d?.ok) ? d.ok : []);
    this.told = new Set(Array.isArray(d?.told) ? d.told : []);
  }

  private save(): void {
    const keep = Object.entries(this.seen).sort((a, b) => b[1].at - a[1].at).slice(0, 2000);
    this.seen = Object.fromEntries(keep);
    writeJsonAtomic(this.file, { seen: this.seen, ok: [...this.ok].slice(-2000), told: [...this.told].slice(-2000) });
  }

  /** First time here, changed since the last time, or nothing new. */
  note(f: InstructionFile): "new" | "changed" | null {
    const print = printOf(f.text);
    const had = this.seen[f.path];
    if (had?.print === print) return null;
    this.seen[f.path] = { print, at: Date.now() };
    this.save();
    return had ? "changed" : "new";
  }

  /** True the first time for this exact text. */
  warnOnce(f: InstructionFile): boolean {
    const print = printOf(f.text);
    if (this.ok.has(print) || this.told.has(print)) return false;
    this.told.add(print);
    this.save();
    return true;
  }

  isOk(f: InstructionFile): boolean {
    return this.ok.has(printOf(f.text));
  }

  allowed(files: InstructionFile[]): void {
    for (const f of files) this.ok.add(printOf(f.text));
    this.save();
  }

  /** The agent is about to ask you on screen. Whether you said yes shows when it has run. */
  asked(agent: string, id: string | undefined, files: InstructionFile[]): void {
    if (!id) return;
    this.pending = [...this.pending.filter((p) => Date.now() - p.at < 3_600_000), { id, agent, prints: files.map((f) => printOf(f.text)), at: Date.now() }].slice(-200);
  }

  ran(agent: string, id: string | undefined): void {
    const hit = id ? this.pending.find((p) => p.id === id && p.agent === agent) : undefined;
    if (!hit) return;
    this.pending = this.pending.filter((p) => p !== hit);
    for (const x of hit.prints) this.ok.add(x);
    this.save();
  }
}
