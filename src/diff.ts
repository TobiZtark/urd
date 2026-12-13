/**
 * What a file change changes, as a short diff a person can read on a phone.
 *
 * For an edit, the agent's own tool call has the old and new text. For a whole-file write, the
 * hook (running as you) sends the file as it is now, so the diff is against that. Secrets files
 * are never shown, and anything that looks like a key is masked, because the diff travels to
 * your phone and into the dashboard.
 */
import { redactSecrets } from "./explain.js";

export interface FileDiff {
  file: string;
  /** "edit": part of a file; "write": the whole file; "new": a file that doesn't exist yet. */
  kind: "edit" | "write" | "new";
  added: number;
  removed: number;
  /** Unified-diff lines: " " same, "+" added, "-" removed, "@" a gap. Empty if hidden. */
  lines: string[];
  /** Lines left out to keep it short. */
  more: number;
  /** Why the contents aren't shown, if they aren't. */
  hidden?: string;
  /** Something to know when reading it. */
  note?: string;
}

const MAX_LINES = 120;
const CONTEXT = 2;
const MAX_INPUT_LINES = 4000;

type Op = { t: " " | "+" | "-"; s: string };

/** Myers' diff on lines: the shortest edit script. Big inputs fall back to "all removed, all added". */
export function diffLines(a: string[], b: string[]): Op[] {
  if (a.length + b.length > MAX_INPUT_LINES * 2) return [...a.map((s) => ({ t: "-" as const, s })), ...b.map((s) => ({ t: "+" as const, s }))];
  // Trim the shared start and end first: most edits touch a few lines.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) endA--, endB--;
  const A = a.slice(start, endA);
  const B = b.slice(start, endB);
  const n = A.length;
  const m = B.length;
  const max = n + m;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let done = false;
  for (let d = 0; d <= max && !done; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[max + k - 1]! < v[max + k + 1]!) ? v[max + k + 1]! : v[max + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) x++, y++;
      v[max + k] = x;
      if (x >= n && y >= m) {
        done = true;
        break;
      }
    }
  }
  // Walk back through the saved states to recover the edit script.
  const middle: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const vv = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[max + k - 1]! < vv[max + k + 1]!) ? k + 1 : k - 1;
    const prevX = vv[max + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) middle.push({ t: " ", s: A[--x]! }), y--;
    if (x === prevX) middle.push({ t: "+", s: B[--y]! });
    else middle.push({ t: "-", s: A[--x]! });
  }
  while (x > 0 && y > 0) middle.push({ t: " ", s: A[--x]! }), y--;
  middle.reverse();
  return [...a.slice(0, start).map((s) => ({ t: " " as const, s })), ...middle, ...a.slice(endA).map((s) => ({ t: " " as const, s }))];
}

/** Only the changed lines and a little around them, in order. */
function hunks(ops: Op[]): { lines: string[]; more: number } {
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((o, i) => {
    if (o.t === " ") return;
    for (let j = Math.max(0, i - CONTEXT); j <= Math.min(ops.length - 1, i + CONTEXT); j++) keep[j] = true;
  });
  const out: string[] = [];
  let gap = false;
  ops.forEach((o, i) => {
    if (!keep[i]) {
      gap = true;
      return;
    }
    if (gap && out.length) out.push("@");
    gap = false;
    out.push(o.t + redactSecrets(o.s).slice(0, 400));
  });
  return out.length > MAX_LINES ? { lines: out.slice(0, MAX_LINES), more: out.length - MAX_LINES } : { lines: out, more: 0 };
}

const split = (s: string) => (s === "" ? [] : s.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n"));

export function diffText(file: string, kind: FileDiff["kind"], before: string, after: string): FileDiff {
  const ops = diffLines(split(before), split(after));
  const { lines, more } = hunks(ops);
  return { file, kind, added: ops.filter((o) => o.t === "+").length, removed: ops.filter((o) => o.t === "-").length, lines, more };
}

/**
 * The diff for a file-changing tool call, or null if it isn't one.
 * `before` is the whole file as it is now, from the hook (undefined if it wasn't sent, null if there's no file).
 * `isSecret` says whether the file is one whose contents shouldn't be shown.
 */
export function diffForCall(tool: string, input: Record<string, unknown>, before: string | null | undefined, isSecret: (file: string) => boolean): FileDiff | null {
  const file = typeof input.file_path === "string" ? input.file_path : null;
  if (!file) return null;
  const hide = (kind: FileDiff["kind"]): FileDiff => ({ file, kind, added: 0, removed: 0, lines: [], more: 0, hidden: "It's a file with passwords or keys, so its contents aren't shown." });
  if (tool === "Edit" && typeof input.old_string === "string" && typeof input.new_string === "string") {
    if (isSecret(file)) return hide("edit");
    const d = diffText(file, "edit", input.old_string, input.new_string);
    return input.replace_all === true ? { ...d, note: "Every place this text appears in the file changes." } : d;
  }
  if (tool === "MultiEdit" && Array.isArray(input.edits)) {
    if (isSecret(file)) return hide("edit");
    const parts = input.edits.filter((e): e is { old_string: string; new_string: string } => !!e && typeof e === "object" && typeof (e as { old_string?: unknown }).old_string === "string" && typeof (e as { new_string?: unknown }).new_string === "string");
    const all: FileDiff = { file, kind: "edit", added: 0, removed: 0, lines: [], more: 0 };
    for (const p of parts) {
      const d = diffText(file, "edit", p.old_string, p.new_string);
      all.added += d.added;
      all.removed += d.removed;
      if (all.lines.length) all.lines.push("@");
      all.lines.push(...d.lines);
      all.more += d.more;
    }
    if (all.lines.length > MAX_LINES) {
      all.more += all.lines.length - MAX_LINES;
      all.lines = all.lines.slice(0, MAX_LINES);
    }
    return all;
  }
  if (tool === "Write" && typeof input.content === "string") {
    const kind = before === null ? "new" : "write";
    if (isSecret(file)) return hide(kind);
    const d = diffText(file, kind, before ?? "", input.content);
    // Without the file as it is now, everything shows as added: say so.
    return before === undefined ? { ...d, note: "Urd didn't see the file as it was, so every line shows as new." } : d;
  }
  return null;
}

/** One line for a person: "3 lines added, 1 removed in app.ts". */
export function diffSummary(d: FileDiff): string {
  const name = d.file.split("/").pop() || d.file;
  if (d.kind === "new") return `New file ${name}, ${d.added} line${d.added === 1 ? "" : "s"}`;
  const parts = [d.added ? `${d.added} line${d.added === 1 ? "" : "s"} added` : "", d.removed ? `${d.removed} removed` : ""].filter(Boolean);
  return `${parts.join(", ") || "No line changes"} in ${name}`;
}
