/**
 * Undo, shared by `urd undo` and the dashboard: find the snapshot taken before
 * an entry, work out what putting it back would change, and do it. Every undo
 * is recorded, and what it replaces is saved first, so an undo can be undone.
 */
import { request, type Endpoint } from "./client.js";
import { Ledger, type LedgerEntry } from "./ledger.js";
import { ledgerPath, urdHome } from "./paths.js";
import { loadPolicy } from "./policy.js";
import { snapshotSummary } from "./server.js";
import { backupPaths, executeRestore, linkedReason, loadManifest, planRestore, touchedPaths, without, type RestorePlan, type SnapshotRecord } from "./snapshot.js";

export type Prepared =
  | { ok: false; message: string }
  | { ok: true; seq: number; created: string; plan: RestorePlan; loaded: ReturnType<typeof loadManifest>; tampered: boolean; kept: OtherEdit[] };

/** A file another agent session changed after the action being undone. Left as it is. */
export interface OtherEdit {
  file: string;
  agent: string;
  session: string | null;
  seq: number;
}

async function findSnapshotEntry(ep: Endpoint, seq: number): Promise<LedgerEntry | null> {
  try {
    const r = await request(ep, "GET", `/snapshot?for=${seq}`, undefined, 3000);
    if (r.status === 200) return (r.json as { entry: LedgerEntry }).entry;
    if (r.status === 404) return null;
  } catch {
    // daemon not running: read the file
  }
  const ledger = new Ledger(ledgerPath(), { keyDir: urdHome() });
  try {
    return ledger.findSnapshot(seq);
  } finally {
    ledger.close();
  }
}

/** Everything needed to show what an undo would do, without changing anything. */
export async function prepareUndo(ep: Endpoint, seq: number, opts: { includeOthers?: boolean } = {}): Promise<Prepared> {
  const entry = await findSnapshotEntry(ep, seq);
  if (!entry) return { ok: false, message: `No snapshot was taken for #${seq}. Urd saves files before edits and before medium- or high-risk commands.` };
  const rec = JSON.parse(entry.input) as SnapshotRecord;
  if (rec.skipped || !rec.id || !rec.manifestHash) return { ok: false, message: `The snapshot for #${seq} was skipped: ${rec.skipped ?? "no files saved"}.` };
  let loaded;
  try {
    loaded = loadManifest(rec.id);
  } catch {
    return { ok: false, message: `The snapshot files for #${seq} are gone (deleted, or older than the keepDays setting).` };
  }
  let exclude: string[] | undefined;
  try {
    exclude = loadPolicy().snapshots.settings.exclude;
  } catch {
    exclude = undefined;
  }
  let plan = planRestore(loaded.manifest, loaded.dataDir, exclude);
  // Another agent's later edits aren't part of what's being undone.
  let kept: OtherEdit[] = [];
  if (!opts.includeOthers) {
    const touched = new Set(touchedPaths(plan, true));
    kept = (await laterEdits(ep, seq, plan.root)).filter((o) => touched.has(o.file));
    if (kept.length) plan = without(plan, new Set(kept.map((o) => o.file)));
  }
  return { ok: true, seq, created: loaded.manifest.created, plan, loaded, tampered: loaded.hash !== rec.manifestHash, kept };
}

async function laterEdits(ep: Endpoint, seq: number, root: string): Promise<OtherEdit[]> {
  try {
    const r = await request(ep, "GET", `/undo-others?for=${seq}&root=${encodeURIComponent(root)}`, undefined, 10_000);
    if (r.status === 200) return (r.json as { others: OtherEdit[] }).others;
  } catch {
    // daemon not running: read the file
  }
  const ledger = new Ledger(ledgerPath(), { keyDir: urdHome() });
  try {
    return ledger.laterEditsByOthers(seq, root);
  } finally {
    ledger.close();
  }
}

/** Put the files back. Returns the new undo entry's number (to reverse it), if it could be recorded. */
export async function runUndo(ep: Endpoint, p: Extract<Prepared, { ok: true }>, exact: boolean, via: string, opts: { uncheckedOk?: boolean } = {}): Promise<{ files: number; undoSeq: number | null }> {
  if (p.tampered) throw new Error(`the snapshot for #${p.seq} doesn't match the fingerprint in Urd's record, so it wasn't used`);
  if (p.plan.damaged.length) throw new Error(`${p.plan.damaged.length} snapshot copies don't match their record, so nothing was restored`);
  if (p.plan.linked.length) throw new Error(linkedReason(p.plan));
  if (p.plan.unchecked.length && !opts.uncheckedOk) throw new Error(`the snapshot for #${p.seq} was taken by an older Urd without a fingerprint for each file, so Urd can't tell if it was changed. To use it anyway: urd undo ${p.seq}`);
  const work = touchedPaths(p.plan, exact);
  if (work.length === 0) return { files: 0, undoSeq: null };
  const counts = { of: p.seq, root: p.plan.root, restore: p.plan.restore.length, recreate: p.plan.recreate.length, remove: p.plan.remove.length + (exact ? p.plan.newer.length : 0), via };
  let undoSeq: number | null = null;
  try {
    const r = await request(ep, "POST", "/undo", JSON.stringify(counts), 5000);
    if (r.status !== 200) throw new Error(`Urd answered ${r.status}`);
    const { seq: u, token } = r.json as { seq: number; token: string };
    undoSeq = u;
    const backup = backupPaths(p.plan.root, work, u);
    await request(ep, "POST", "/snapshot", JSON.stringify({ token, record: backup }), 5000);
  } catch {
    // The daemon isn't answering. In development mode the record is ours to write.
    try {
      const ledger = new Ledger(ledgerPath(), { keyDir: urdHome() });
      const u = ledger.appendEvent({ agent: "user", tool: "Undo", input: counts, tier: "low", decision: "recorded", summary: `Undo of #${p.seq} started from ${via}` });
      undoSeq = u.seq;
      const backup = backupPaths(p.plan.root, work, u.seq);
      ledger.appendEvent({ agent: "urd", tool: "Snapshot", input: { ...backup }, tier: "low", decision: "recorded", summary: snapshotSummary(backup) });
      ledger.close();
    } catch {
      undoSeq = null;
    }
  }
  executeRestore(p.loaded.manifest, p.loaded.dataDir, p.plan, exact);
  return { files: work.length, undoSeq };
}

// ---------------------------------------------------------------------------
// Rolling back a whole session
// ---------------------------------------------------------------------------

export interface SessionRef {
  agent: string;
  session?: string | null;
  cwd?: string | null;
}

/** The entries of one session that have a snapshot, newest first. */
async function sessionSnapshots(ep: Endpoint, ref: SessionRef): Promise<number[]> {
  const q = new URLSearchParams({ agent: ref.agent });
  if (ref.session) q.set("session", ref.session);
  if (ref.cwd) q.set("cwd", ref.cwd);
  const r = await request(ep, "GET", `/session-snapshots?${q}`, undefined, 10_000);
  if (r.status !== 200) throw new Error(`Urd answered ${r.status}`);
  return (r.json as { seqs: number[] }).seqs;
}

/** What rolling back would touch: every file any of the session's snapshots would put back. */
export async function previewRollback(ep: Endpoint, ref: SessionRef): Promise<{ steps: number[]; files: string[]; root: string | null; problems: string[]; kept: string[] }> {
  const steps = await sessionSnapshots(ep, ref);
  const files = new Set<string>();
  const problems: string[] = [];
  const kept = new Set<string>();
  let root: string | null = null;
  for (const seq of steps) {
    const p = await prepareUndo(ep, seq);
    if (!p.ok) {
      problems.push(`#${seq}: ${p.message}`);
      continue;
    }
    if (p.tampered) problems.push(`#${seq}: the snapshot was changed after it was taken`);
    if (p.plan.linked.length) problems.push(`#${seq}: ${linkedReason(p.plan)}`);
    if (p.plan.unchecked.length) problems.push(`#${seq}: saved by an older Urd without a fingerprint for each file, so it's only undone with: urd undo ${seq}`);
    for (const o of p.kept) kept.add(o.file);
    root ??= p.plan.root;
    for (const f of touchedPaths(p.plan, false)) files.add(p.plan.root === root ? f : `${p.plan.root}/${f}`);
  }
  return { steps, files: [...files].sort(), root, problems, kept: [...kept].sort() };
}

/** Undo each of the session's changes, newest first. Stops at the first step that can't be done safely. */
export async function rollbackSession(ep: Endpoint, ref: SessionRef): Promise<{ undone: number[]; files: number; stoppedAt?: string }> {
  const undone: number[] = [];
  let files = 0;
  for (const seq of await sessionSnapshots(ep, ref)) {
    const p = await prepareUndo(ep, seq);
    if (!p.ok) return { undone, files, stoppedAt: `#${seq}: ${p.message}` };
    if (p.tampered || p.plan.damaged.length) return { undone, files, stoppedAt: `#${seq}: the snapshot doesn't match Urd's record` };
    if (p.plan.linked.length) return { undone, files, stoppedAt: `#${seq}: ${linkedReason(p.plan)}` };
    if (p.plan.unchecked.length) return { undone, files, stoppedAt: `#${seq}: it was saved by an older Urd without a fingerprint for each file. To use it anyway: urd undo ${seq}` };
    const r = await runUndo(ep, p, false, "the dashboard");
    files += r.files;
    undone.push(seq);
  }
  return { undone, files };
}
