/** What the dashboard and the phone draw from what is happening now. */
import { HEARS } from "./later.js";
import { projectOf, redactSecrets } from "../explain.js";
import type { LedgerEntry } from "../ledger.js";
import { describeCall } from "./calls.js";
import type { Daemon } from "./context.js";
import type { TreeNode } from "./lineage.js";
import { Helpers, projectNames, rootFor } from "./view.js";

export function liveViews(core: Daemon): void {
  // --- What the dashboard and the phone draw (src/daemon/view.ts) ---
  const helpers = new Helpers();
  core.helpers = helpers;
  /** Pairs of sessions that left files for each other lately. */
  const passing = new Map<string, { a: string; b: string; at: number }>();
  core.passing = passing;
  /** Agents at work now, what they've just asked to do, and what's held for you. */
  const liveView = (after: number): Record<string, unknown> => {
    const now = Date.now();
    const roots = core.views.projectsNow(), rootOf = rootFor(roots), names = projectNames(roots);
    const nameFor = (cwd: string | null) => names.get(rootOf(cwd) ?? "") ?? projectOf(cwd);
    const recent = core.ledger.callsAfter(after, new Date(now - 90_000).toISOString(), 60);
    const actions = core.views.actionsFrom(recent, roots);
    const nodes = core.lineage.trees(30 * 60_000).flatMap(function flat(t: TreeNode): TreeNode[] { return [t, ...t.children.flatMap(flat)]; });
    const agents = nodes.sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 60).map((n) => ({
      key: n.key,
      agent: n.agent,
      session: n.session,
      cwd: n.cwd,
      root: rootOf(n.cwd),
      project: nameFor(n.cwd),
      parent: n.parent,
      helpers: helpers.active(n.key).length,
      last: n.lastSeen,
      state: core.state.frozen || core.stopFor(n.agent, n.session, n.cwd) ? "stopped" : now - n.lastSeen < 90_000 ? "working" : "idle",
    }));
    // What's held at the glass: questions waiting for you, things saved for you, and blocks from the last few minutes.
    const asking = [...core.waitingNow.values()].filter((w) => w.expires > now);
    const saved = core.work.waiting().slice(0, 30);
    const blocked = core.ledger.notable(new Date(now - 10 * 60_000).toISOString(), "9999", 20).filter((e) => e.decision === "deny");
    const seqs = [...new Set([...asking.map((w) => w.seq), ...saved.map((s) => s.seq), ...blocked.map((e) => e.seq)])];
    const held = core.views.actionsFrom(seqs.map((q) => core.ledger.get(q)).filter((e): e is LedgerEntry => !!e), roots)
      .filter((a) => a.out !== "sent-back")
      .map((a) => {
        const w = asking.find((x) => x.seq === a.seq), s = saved.find((x) => x.seq === a.seq);
        return { ...a, held: w ? "asking" : s ? "saved" : "blocked", ...(w ? { expires: w.expires, words: w.explain.replace(/\.$/, "") } : {}), ...(s ? { times: s.times, words: s.explain.replace(/\.$/, ""), why: s.why, hears: HEARS.has(s.agent) && !!s.session, canApprove: s.canApprove } : {}) };
      });
    for (const [k, p] of passing) if (now - p.at > 60 * 60_000) passing.delete(k);
    return {
      now,
      projects: roots.filter((r) => agents.some((a) => a.root === r) || held.some((h) => h.root === r)).map((r) => ({ root: r, name: names.get(r) })),
      agents,
      actions,
      held,
      passing: [...passing.values()].map((p) => ({ a: p.a, b: p.b })),
      last: recent.at(-1)?.seq ?? after,
      first: core.ledger.firstTime(),
    };
  };
  core.liveView = liveView;
  /** One action for the phone: what the list has, plus why and the whole command, masked. */
  const actionForPhone = (seq: number): Record<string, unknown> => {
    const e = core.ledger.get(seq);
    if (!e) return { error: "that entry isn't in the record" };
    const s = core.work.waiting().find((x) => x.seq === seq), w = core.waitingNow.get(seq), snap = core.ledger.findSnapshot(seq);
    let input: Record<string, unknown> = {};
    try {
      input = JSON.parse(e.input) as Record<string, unknown>;
    } catch {
      // shown without detail
    }
    return {
      action: core.views.actionsFrom([e], core.views.rootsWith([e]))[0],
      summary: redactSecrets(e.summary).slice(0, 1000),
      folder: e.cwd,
      full: e.decision === "recorded" ? "" : redactSecrets(typeof input.command === "string" ? input.command : describeCall({ tool_name: e.tool, tool_input: input })).slice(0, 4000),
      copied: !!snap,
      saved: s ? core.skippedForPhone(s) : null,
      expires: w && w.expires > Date.now() ? w.expires : null,
    };
  };
  core.actionForPhone = actionForPhone;
}
