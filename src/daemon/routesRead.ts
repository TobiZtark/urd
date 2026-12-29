/** Reading: the record, what's happening now, and Urd's state. Nothing here changes anything. Each answers and returns true, or leaves the question to the next. */
import { explainEntry } from "../explain.js";
import type { LedgerEntry } from "../ledger.js";
import { VERSION } from "../version.js";
import { callerMethod } from "./caller.js";
import type { Asked, Daemon } from "./context.js";
import { send } from "./http.js";
import type { TreeNode } from "./lineage.js";
import { timeStats } from "./policyHolder.js";

export async function readRoutes(core: Daemon, { req, res, url, gone }: Asked): Promise<true | undefined> {
  if (req.method === "GET") {
    switch (url.pathname) {
      case "/health": {
        const p = core.policyNow();
        return send(res, 200, {
          ok: true,
          version: VERSION,
          notifier: core.lastNotifierPoll,
          policy: p.source,
          policyError: core.policies.lastError,
          entries: core.ledger.count(),
          keyId: core.ledger.keyId(),
          checkMs: timeStats(core.checkTimes),
          callerMethod: core.opts.socket ? callerMethod() : undefined,
          decisionLog: core.decisionLog.file,
          fleet: core.fleet ? { org: core.fleet.cfg.org.name, controlUrl: core.fleet.cfg.controlUrl, machineId: core.fleet.cfg.machineId, ...core.fleet.state, recordAcked: core.fleet.recordAcked, recordSeq: core.ledger.last()?.seq ?? 0, recordError: core.fleet.recordError, companyPolicy: core.company ? { ...core.company.status(), publishedBy: core.company.current?.publishedBy, publishedAt: core.company.current?.publishedAt } : null } : null,
        });
      }
      case "/log": {
        const n = Number(url.searchParams.get("n") ?? 20);
        const limit = Number.isFinite(n) ? Math.min(Math.max(n, 1), 1000) : 20;
        const after = url.searchParams.get("after");
        const withWords = (list: LedgerEntry[]) => list.map((e) => ({ ...e, explain: explainEntry(e) }));
        if (after !== null) return send(res, 200, { entries: withWords(core.ledger.since(Number(after) || 0, limit)) });
        const before = url.searchParams.get("before");
        return send(res, 200, { entries: withWords(core.ledger.recent(limit, before !== null ? Number(before) : undefined)) });
      }
      case "/verify":
        return send(res, 200, await core.record.verify());
      case "/watches":
        return send(res, 200, { watches: core.watches.list() });
      case "/export": {
        // Everything a search finds (up to 10,000 entries), with the record's integrity, for a report.
        const q = (url.searchParams.get("q") || "").trim().slice(0, 300);
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 10_000) || 10_000, 1), 10_000);
        const filters = {
          since: url.searchParams.get("since") ?? undefined,
          agent: url.searchParams.get("agent") || undefined,
          show: url.searchParams.get("show") || undefined,
          notes: url.searchParams.get("notes") === "1",
          q: q || undefined,
        };
        return send(res, 200, await core.record.export(filters, limit));
      }
      case "/notices": {
        // urd notify waits here for things to show as desktop notifications.
        const after = url.searchParams.get("after");
        core.lastNotifierPoll = Date.now();
        if (after === null) return send(res, 200, { notices: [], last: core.notices.last() });
        const wait = Math.min(Math.max(Number(url.searchParams.get("wait") ?? 25) || 0, 0), 30) * 1000;
        const order = core.endOrder();
        const list = await core.notices.after(Number(after) || 0, order ? 0 : wait, gone.signal);
        const end = order ?? core.endOrder();
        const checkSessions = Date.now() - core.lastSessionCheck > 30 * 60_000;
        if (checkSessions) core.lastSessionCheck = Date.now();
        return send(res, 200, { notices: list, last: core.notices.last(), ...(checkSessions ? { checkSessions } : {}), ...(end ? { end } : {}) });
      }
      case "/trusts":
        return send(res, 200, { trusts: core.approvals.trustList() });
      case "/shadow":
        return send(res, 200, core.shadow.report(core.policyNow().detectorTiers));
      case "/diff": {
        // What a file change changed: saved when it was checked, or worked out from the record.
        const seq = Number(url.searchParams.get("seq"));
        const saved = core.ledger.getDiff(seq);
        if (saved) return send(res, 200, { diff: saved });
        const e = core.ledger.get(seq);
        if (!e) return send(res, 404, { error: "no such entry" });
        let input: Record<string, unknown> = {};
        try {
          input = JSON.parse(e.input) as Record<string, unknown>;
        } catch {
          /* nothing to show */
        }
        const d = core.diffOf({ tool_name: e.tool, tool_input: input, cwd: e.cwd });
        return d ? send(res, 200, { diff: d }) : send(res, 404, { error: "this entry didn't change a file" });
      }
      case "/entry": {
        const e = core.ledger.get(Number(url.searchParams.get("seq")));
        return e ? send(res, 200, { entry: e }) : send(res, 404, { error: "no such entry" });
      }
      case "/snapshot": {
        const e = core.ledger.findSnapshot(Number(url.searchParams.get("for")));
        return e ? send(res, 200, { entry: e }) : send(res, 404, { error: "no snapshot for that entry" });
      }
      case "/undo-others":
        return send(res, 200, { others: core.ledger.laterEditsByOthers(Number(url.searchParams.get("for")), url.searchParams.get("root") ?? "/") });
      case "/session-snapshots":
        return send(res, 200, { seqs: core.ledger.sessionSnapshotSeqs(url.searchParams.get("agent") ?? "", url.searchParams.get("session") || null, url.searchParams.get("cwd") || null) });
      case "/snapshots": {
        const n = Number(url.searchParams.get("n") ?? 20);
        return send(res, 200, { entries: core.ledger.snapshots(Number.isFinite(n) ? Math.min(Math.max(n, 1), 500) : 20) });
      }
      case "/public-key":
        return send(res, 200, { keyId: core.ledger.keyId(), pem: core.ledger.publicKeyPem() });
      case "/lineage": {
        // Which agent started which, in the last day.
        const view = (t: TreeNode): Record<string, unknown> => ({
          agent: t.agent,
          session: t.session,
          cwd: t.cwd,
          label: core.sessionName(t),
          firstSeen: t.firstSeen,
          lastSeen: t.lastSeen,
          stopped: !!core.stopFor(t.agent, t.session, t.cwd),
          children: t.children.map(view),
        });
        return send(res, 200, { trees: core.lineage.trees(24 * 3_600_000).map(view) });
      }
      case "/status": {
        await core.link.refresh();
        return send(res, 200, {
          ...core.state,
          away: core.isAway(),
          idleMinutes: Math.round(core.idleMs / 60_000),
          lastPresence: core.lastPresence ? new Date(core.lastPresence).toISOString() : null,
          relay: core.link.relayUrl(),
          relayHealth: core.link.relayUrl() ? core.link.relayHealth() : null,
          approvalWaitSeconds: Math.round(core.link.approvalWaitMs() / 1000),
          phonePush: core.link.paired() ? await core.link.phonePush() : null,
          phones: core.link.phones().map((p) => ({ id: p.id, name: p.name, paired: p.paired, signed: !!p.fp, signsText: !!p.signsText })),
          grants: core.grantList(),
          trusts: core.approvals.trustList(),
      work: core.work.list(),
      leaving: core.work.leaving(),
        skipped: core.work.waiting().slice(0, 50).map(core.skippedForPhone),
          running: core.runningNow(),
          shadow: core.statusExtra().shadow,
          allowances: core.approvals.allowanceList(),
          watches: core.watches.list().map((w) => ({ id: w.id, query: w.query, label: w.label })),
          mutedUntil: core.alertsMutedUntil > Date.now() ? core.alertsMutedUntil : null,
          unconnected: core.unconnectedNow,
          asRoot: core.asRootNow,
          lookout: core.lookout.status(),
          company: core.companyStatus(),
          runs: [...core.runs.entries()].map(([pid, r]) => ({ pid, ...r })),
        });
      }
      case "/action": {
        // One action in full, for the panel that opens when you pick it.
        const e = core.ledger.get(Number(url.searchParams.get("seq")));
        if (!e) return send(res, 404, { error: "no such entry" });
        const s = core.work.waiting().find((x) => x.seq === e.seq), w = core.waitingNow.get(e.seq);
        let input: Record<string, unknown> = {};
        try {
          input = JSON.parse(e.input) as Record<string, unknown>;
        } catch {
          // shown without detail
        }
        const snap = core.ledger.findSnapshot(e.seq);
        return send(res, 200, {
          action: core.views.actionsFrom([e])[0],
          tool: e.tool,
          summary: e.summary,
          folder: e.cwd,
          input,
          hash: e.hash,
          copy: snap ? (JSON.parse(snap.input) as { kind?: string; root?: string; files?: unknown }) : null,
          saved: s ? core.skippedForPhone(s) : null,
          expires: w && w.expires > Date.now() ? w.expires : null,
        });
      }
      case "/live":
        return send(res, 200, core.liveView(Number(url.searchParams.get("after") ?? 0) || 0));
      case "/activity":
        return send(res, 200, await core.record.ask("activity", (url.searchParams.get("edges") ?? "").split(",")));
      // --- Dashboard queries: paged, filtered and summed in the database ---
      case "/summary": {
        const since = url.searchParams.get("since") ?? new Date(Date.now() - 86_400_000).toISOString();
        return send(res, 200, await core.record.ask("summary", since));
      }
      case "/sessions": {
        const since = url.searchParams.get("since") ?? "1970-01-01T00:00:00Z";
        const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20));
        const until = url.searchParams.get("until") ?? undefined;
        const opened = url.searchParams.get("open")?.split(",") ?? [];
        return send(res, 200, await core.record.ask("sessions", since, until, offset, limit, opened, !!url.searchParams.get("view")));
      }
      case "/page": {
        const q = (url.searchParams.get("q") || "").trim().slice(0, 300);
        const n = (k: string) => (url.searchParams.get(k) !== null ? Number(url.searchParams.get(k)) : undefined);
        const filters = {
          since: url.searchParams.get("since") ?? undefined,
          until: url.searchParams.get("until") ?? undefined,
          agent: url.searchParams.get("agent") || undefined,
          session: url.searchParams.get("session") ?? undefined,
          cwd: url.searchParams.get("cwd") ?? undefined,
          show: url.searchParams.get("show") || undefined,
          q: q || undefined,
          notes: url.searchParams.get("notes") === "1",
          tool: url.searchParams.get("tool") || undefined,
          before: n("before"),
          limit: n("limit"),
        };
        return send(res, 200, await core.record.ask("page", filters, !!url.searchParams.get("view")));
      }
      case "/digest": {
        const d = await core.digestNow();
        return send(res, 200, { text: d.text, by: d.by, facts: d.facts, day: d.day });
      }
      case "/baits":
        return send(res, 200, { count: core.baits.length });
      case "/pending":
        return send(res, 200, { waiting: [...core.waitingNow.values()].filter((w) => w.expires > Date.now()).map(({ cancel: _c, ...w }) => w) });
      case "/anchor-check": {
        if (!(await core.link.refresh()) && !core.link.relayUrl()) return send(res, 200, { configured: false });
        try {
          const anchor = await core.link.latestAnchor();
          if (!anchor) return send(res, 200, { configured: true, anchor: null });
          const local = core.ledger.get(anchor.seq);
          const problem = !local
            ? `The relay holds a fingerprint of entry #${anchor.seq}, but your record now ends at #${core.ledger.last()?.seq ?? 0}. Entries were removed.`
            : local.hash !== anchor.hash
              ? `Entry #${anchor.seq} no longer matches the fingerprint the relay holds. The record was rewritten.`
              : null;
          return send(res, 200, { configured: true, anchor, matches: !problem, problem });
        } catch (e) {
          return send(res, 200, { configured: true, error: (e as Error).message });
        }
      }
    }
  }
}
