/** What your phone can ask Urd for. */
import { type PhoneCommand, PhoneLink } from "../phoneLink.js";
import type { Daemon } from "./context.js";
import { MODES, type Mode, type Stop } from "./state.js";
import type { Action } from "./view.js";

export function connectPhone(core: Daemon): void {
  const end = (phone: string) =>
    void core.endRunning(`phone "${phone}"`, false).then((r) => {
      if (r.error) core.link.notify("alert", { kind: "still-running", text: r.error, agent: "", project: "", host: null, cwd: null, session: null });
    }, (e) => core.log(`ending what's running: ${(e as Error).message}`));
  const link = new PhoneLink({
    dir: core.dataDir,
    log: core.log,
    approvalTimeoutMs: core.opts.approvalTimeoutMs,
    onCommand: (c: PhoneCommand) => {
      if (c.type === "freeze") {
        core.freeze(`phone "${c.phoneName}"`);
        if (c.end) end(c.phoneName);
      } else if (c.type === "end-running") end(c.phoneName);
      else if (c.type === "resume") core.resume(`phone "${c.phoneName}"`);
      else if (c.type === "revoke") core.revoke(c.grantId, `phone "${c.phoneName}"`);
      else if (c.type === "stop") {
        core.addStop(c.scope as Stop["scope"], { agent: c.agent, session: c.session, cwd: c.cwd }, `phone "${c.phoneName}"`);
        if (c.end) end(c.phoneName);
      }
      else if (c.type === "unstop") core.removeStops(c.id ?? "", `phone "${c.phoneName}"`);
      else if (c.type === "deny-all") {
        for (const w of core.waitingNow.values()) w.cancel.abort();
        core.ledger.appendEvent({ agent: "user", tool: "Approval", input: { denyAll: true }, tier: "low", decision: "recorded", summary: `Everything waiting was denied from phone "${c.phoneName}"` });
      } else if (c.type === "remove-allowance") core.removeAllowance(c.id ?? "", `phone "${c.phoneName}"`);
      else if (c.type === "trust-site" && c.host) {
        core.watcher.trust(c.host);
        core.ledger.appendEvent({ agent: "user", tool: "Mode", input: { trust: c.host }, tier: "low", decision: "recorded", summary: `${c.host} marked as a known site from phone "${c.phoneName}"` });
      } else if (c.type === "mute") {
        core.alertsMutedUntil = Date.now() + Math.min(Math.max(Number(c.minutes) || 60, 1), 24 * 60) * 60_000;
        core.ledger.appendEvent({ agent: "user", tool: "Mode", input: { muteUntil: core.alertsMutedUntil }, tier: "low", decision: "recorded", summary: `Alerts muted until ${new Date(core.alertsMutedUntil).toLocaleTimeString()} from phone "${c.phoneName}" (decoy alerts still come through)` });
        link.notifyStatus(core.state.frozen, core.statusExtra());
      }
      else if (c.type === "watch-add" && c.query) core.addWatch(c.query, `phone "${c.phoneName}"`);
      else if (c.type === "watch-remove" && c.id) core.removeWatch(c.id, `phone "${c.phoneName}"`);
      else if (c.type === "end-trust") core.endTrust(c.id ?? "all", `phone "${c.phoneName}"`);
      else if (c.type === "work" && c.work && c.agent && c.cwd && c.id === `${c.agent}|${c.cwd}`) {
        const co = core.companyStatus();
        if (co?.cook === false) link.notify("alert", { kind: "company-requires", text: `${co.name} has turned Let it cook off, so it didn't start.`, agent: c.agent, project: "", host: null, cwd: null, session: null });
        else core.startWork({ agent: c.agent, cwd: c.cwd, ...c.work }, `Phone "${c.phoneName}"`);
      }
      else if (c.type === "work-end") core.endWork(c.id ?? "all", `phone "${c.phoneName}"`);
      else if (c.type === "work-allow") core.allowSkipped(Number(c.id), `phone "${c.phoneName}"`);
      else if (c.type === "work-dismiss") core.dismissSkipped(c.id ?? "");
      else if (c.type === "program-stop" || c.type === "program-fine") {
        const r = c.type === "program-stop" ? core.lookout.stop(c.id ?? "", `phone "${c.phoneName}"`) : core.lookout.allow(c.id ?? "", `phone "${c.phoneName}"`);
        if ("error" in r) link.notify("alert", { kind: "lookout", text: r.error, agent: "", project: "", host: null, cwd: null, session: null });
      }
      else if (c.type === "program-forget") core.lookout.forget(c.id ?? "", `phone "${c.phoneName}"`);
      else if (c.type === "end-shadow") {
        if (core.shadow.end(`ended from phone "${c.phoneName}"`)) core.shadowEnded(`ended from phone "${c.phoneName}"`);
      }
      else if (c.type === "mode" && MODES.includes(c.mode as Mode)) {
        core.setState({ mode: c.mode as Mode });
        if (!core.isAway()) core.moveWaitingHere();
        const e = core.ledger.appendEvent({ agent: "user", tool: "Mode", input: { mode: c.mode, by: c.phoneName }, tier: "low", decision: "recorded", summary: `Mode set to ${c.mode} from phone "${c.phoneName}"` });
        core.log(`#${e.seq} ${e.summary}`);
        link.notifyStatus(core.state.frozen, core.statusExtra());
      }
      // The phone app opened: tell it the real state.
      else link.notifyStatus(core.state.frozen, core.statusExtra());
    },
    // A search from your phone: the same search as the dashboard's, trimmed to fit one relay message.
    onQuery: (q) => {
      if (q.type === "live") {
        const v = core.liveView(q.after ?? 0) as { actions: Action[]; agents: unknown[]; held: Array<Action & { held: string }> };
        // One relay message holds about 32 KB: keep well under it.
const size = () => Buffer.byteLength(JSON.stringify(v));
        while (size() > 20_000 && (v.actions.length || v.agents.length > 10 || v.held.length > 5)) {
          if (v.actions.length) v.actions.shift();
          else if (v.held.some((h) => h.held === "blocked") && v.held.length > 5) v.held.splice(v.held.findIndex((h) => h.held === "blocked"), 1);
          else if (v.agents.length > 10) v.agents.pop();
          else v.held.pop();
        }
        return v;
      }
      if (q.type === "activity") return core.record.ask("activityForPhone", q.edges ?? []);
      if (q.type === "sessions") return core.record.ask("sessionsForPhone", q.since ?? "1970-01-01T00:00:00Z", q.until, q.offset ?? 0);
      if (q.type === "action") return core.actionForPhone(q.seq ?? 0);
      return core.record.ask("searchForPhone", q.q ?? "", q.before, { since: q.since, until: q.until }, q.view);
    },
    onPhonesChanged: (added, removed) => {
      for (const p of added) {
        const e = core.ledger.appendEvent({ agent: "user", tool: "Pairing", input: { phone: p.id, name: p.name, pubkey: p.pubkey }, tier: "medium", decision: "recorded", summary: `Phone "${p.name}" paired; it can now approve and stop agents` });
        core.log(`#${e.seq} ${e.summary}`);
      }
      for (const p of removed) {
        const e = core.ledger.appendEvent({ agent: "user", tool: "Pairing", input: { phone: p.id, removed: true }, tier: "low", decision: "recorded", summary: `Phone "${p.name}" unpaired` });
        core.log(`#${e.seq} ${e.summary}`);
      }
      core.anchorSoon();
    },
  });
  core.link = link;
}
