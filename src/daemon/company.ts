/**
 * What the company this machine joined can do from its control centre, beyond its policy: stop agents
 * here, and require things of this machine.
 *
 * A stop is a list signed with the company's key, the one this machine pinned when it joined. It says
 * which stops are in force now, and each list has a higher number than the last. So nobody in between
 * can make up a stop, or bring back an old list to undo one. Only the company can lift it: not the
 * phone, not the dashboard, not `sudo urd resume`. Someone with root can still leave the company
 * (`sudo urd unenroll`), and the company is told.
 */
import fs from "node:fs";
import path from "node:path";
import { verifyCompanyStops, type CompanyStop, type CompanyStops } from "../companyPolicy.js";
import { agentLabel } from "../explain.js";
import { policyKeyFor } from "../fleet.js";
import type { Daemon } from "./context.js";
import { writeJsonAtomic } from "./jsonFile.js";
import type { Stop } from "./state.js";

export const companyStopsPath = (dir: string) => path.join(dir, "company-stops.json");
const HOLD_MS = 25_000;
/** After starting, the lookout needs a moment to report before "it isn't on" means anything. */
const SETTLE_MS = 3 * 60_000;

export interface CompanyStatus {
  name: string;
  /** Stops from the company that apply to this machine. */
  stops: Stop[];
  /** What the company requires that isn't so here, with the command that puts it right. */
  missing: Array<{ what: "sandbox" | "lookout"; say: string; fix: string }>;
  /** Agents here are stopped until what's missing is put right. */
  blocking: boolean;
  /** Let it cook: false when the company turned it off, or the most hours it may last. */
  cook: boolean | number;
  shadow: boolean;
}

export function companyControl(core: Daemon): void {
  const fleet = core.fleet, cfg = core.fleetCfg;
  const started = Date.now();
  let current: CompanyStops | null = null;
  const file = companyStopsPath(core.dataDir);
  const org = cfg?.org ?? { id: "", name: "" };

  if (cfg) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { doc: string; sig: string };
      const key = policyKeyFor(core.dataDir, cfg);
      if (key) current = verifyCompanyStops(saved.doc, saved.sig, key, org, 0);
    } catch (e) {
      // No file is the usual case. One that doesn't check out is fetched again at the first poll.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") core.log(`the saved list of company stops didn't check out: ${(e as Error).message}`);
    }
  }

  const here = (x: CompanyStop) => !x.machine || x.machine === cfg?.machineId;
  const asStop = (x: CompanyStop): Stop => ({
    id: x.id,
    scope: "company",
    ...(x.agent ? { agent: x.agent } : {}),
    ...(x.session ? { session: x.session } : {}),
    label: x.agent ? `${agentLabel(x.agent)}${x.session ? " (one session)" : ""} on this computer` : x.machine ? "every agent on this computer" : `every agent at ${org.name}`,
    at: x.at,
    by: x.by,
    company: org.name,
    ...(x.note ? { note: x.note } : {}),
  });
  const mine = (): Stop[] => (current?.stops ?? []).filter(here).map(asStop);

  const rules = () => core.company?.current?.rules ?? null;
  const missing = (): CompanyStatus["missing"] => {
    const r = rules();
    if (!r) return [];
    const out: CompanyStatus["missing"] = [];
    if (r.sandbox && !core.policyNow().sandboxed) out.push({ what: "sandbox", say: "the sandbox to be on", fix: "sudo urd sandbox on" });
    if (r.lookout && !core.lookout.status().on && Date.now() - started > (core.opts.settleMs ?? SETTLE_MS)) out.push({ what: "lookout", say: "the lookout to be on", fix: "sudo urd lookout on" });
    return out;
  };
  const blocking = (): Stop | null => {
    if (!rules()?.stopWithout) return null;
    const m = missing();
    return m.length ? { id: "required", scope: "company", label: "every agent on this computer", at: "", by: org.name, company: org.name, fix: m.map((x) => x.fix).join(" and "), note: `${org.name} requires ${m.map((x) => x.say).join(" and ")}` } : null;
  };

  core.companyStatus = () => (cfg && !core.fleet?.state.revoked) || current?.stops.length ? {
    name: org.name,
    stops: mine(),
    missing: missing(),
    blocking: !!blocking(),
    cook: rules()?.cook ?? true,
    shadow: rules()?.shadow ?? true,
  } : null;

  // A stop from the company is looked at first, everywhere a stop is.
  const localStop = core.stopFor, localReason = core.stoppedReason;
  core.stopFor = (agent, session, cwd) => mine().find((x) => (!x.agent || x.agent === agent) && (!x.session || x.session === session)) ?? localStop(agent, session, cwd) ?? blocking() ?? undefined;
  core.stoppedReason = (x) =>
    x.scope !== "company" ? localReason(x)
    : x.fix ? `${x.note}, so agents don't run here until it is. Don't try another way. Tell the user to run this in Terminal: ${x.fix}`
    : `${x.company} has stopped ${x.label}, so this was not run${x.note ? `. They said: "${x.note}"` : ""}. Don't try another way. Tell the user: only ${x.company} can lift this, in its Urd control centre${core.fleet?.state.revoked ? `. It has also removed this computer, so it can't: leaving with sudo urd unenroll is the way to get agents running again` : ""}`;

  /** Take a newer list. Returns whether it was newer. */
  const apply = (doc: string, sig: string): boolean => {
    const key = cfg && policyKeyFor(core.dataDir, cfg);
    if (!key) return false;
    const next = verifyCompanyStops(doc, sig, key, org, current?.version ?? 0);
    if (next.version === current?.version) return false;
    writeJsonAtomic(file, { doc, sig });
    const before = mine();
    current = next;
    const now = mine();
    for (const x of now.filter((s) => !before.some((b) => b.id === s.id))) {
      core.enactStop(x, `${org.name} stopped ${x.label}`);
      const text = `${org.name} stopped ${x.label} (${x.by})${x.note ? `: "${x.note}"` : ""}. Only ${org.name} can let ${x.agent && x.session ? "it" : "them"} run again.`;
      core.ledger.appendEvent({ agent: "user", tool: "Freeze", input: { companyStop: x.id, org: org.id, by: x.by, version: next.version }, tier: "low", decision: "recorded", summary: text });
      core.log(text);
      core.notices.add({ kind: "alert", agent: x.agent ?? "", project: "", text });
      core.link.notify("alert", { kind: "company-stop", text, agent: x.agent ?? "", project: "", host: null, cwd: null, session: null });
    }
    for (const x of before.filter((b) => !now.some((s) => s.id === b.id))) {
      const text = `${org.name} let ${x.label} run again.`;
      core.ledger.appendEvent({ agent: "user", tool: "Resume", input: { companyStop: x.id, org: org.id, version: next.version }, tier: "low", decision: "recorded", summary: text });
      core.log(text);
      core.link.notify("alert", { kind: "company-stop", text, agent: x.agent ?? "", project: "", host: null, cwd: null, session: null });
    }
    if (before.length || now.length) core.link.notifyStatus(core.state.frozen, core.statusExtra());
    core.anchorSoon();
    return true;
  };
  core.applyCompanyStops = apply;
  core.companyStopsVersion = () => current?.version ?? 0;

  /** The company's limits on what quietens Urd: applied when its policy arrives, and every minute. */
  const keepRules = () => {
    if (core.closed) return;
    const r = rules();
    if (r) {
      const most = typeof r.cook === "number" ? r.cook * 3_600_000 : null;
      for (const p of core.work.end((x) => r.cook === false || (most !== null && x.until - x.started > most + 60_000))) core.workEnded(p, r.cook === false ? `${org.name} has turned Let it cook off` : `${org.name} allows at most ${r.cook} hours`);
      if (!r.shadow && core.shadow.active() && core.shadow.end(`${org.name} has turned shadow mode off`)) core.shadowEnded(`${org.name} has turned shadow mode off`);
      const m = missing();
      const k = `company-requires|${m.map((x) => x.what).join()}`;
      if (m.length && Date.now() - (core.warnedAt.get(k) ?? 0) > 24 * 3_600_000) {
        core.warnedAt.set(k, Date.now());
        core.raise({ kind: "company-requires", agent: "", project: "", text: `${org.name} requires ${m.map((x) => x.say).join(" and ")} on this computer.${r.stopWithout ? " Agents don't run here until then." : ""} In Terminal: ${m.map((x) => x.fix).join(", then ")}` });
      }
    }
  };
  core.keepCompanyRules = keepRules;
  if (!fleet) return;
  const minute = setInterval(keepRules, 60_000);
  minute.unref();

  // One request is always waiting at the control centre, so a stop gets here in about a second.
  let timer: NodeJS.Timeout | null = null, failed = 0;
  const hangUp = new AbortController();
  core.closeCompany = () => {
    hangUp.abort();
    clearInterval(minute);
    if (timer) clearTimeout(timer);
  };
  const again = (ms: number) => {
    if (core.closed || hangUp.signal.aborted) return;
    timer = setTimeout(() => void ask(), ms);
    timer.unref();
  };
  const ask = async (): Promise<void> => {
    if (core.closed || fleet.state.revoked) return;
    const t0 = Date.now();
    try {
      const j = await fleet.post("/api/v1/orders", { stops: current?.version ?? 0, policy: core.company?.current?.version ?? 0, waitMs: HOLD_MS }, { timeoutMs: HOLD_MS + 15_000, signal: hangUp.signal });
      failed = 0;
      const s = j.stops as { doc?: unknown; sig?: unknown } | null | undefined;
      let took = false;
      if (s && typeof s.doc === "string" && typeof s.sig === "string") took = apply(s.doc, s.sig);
      if (typeof j.policyVersion === "number" && j.policyVersion !== (core.company?.current?.version ?? 0)) {
        fleet.policyVersion = j.policyVersion;
        const was = core.company?.current?.version;
        await core.fetchCompanyPolicy();
        took ||= core.company?.current?.version !== was;
      }
      if (took) core.checkInNow();
      // Answered at once with nothing new to take: something's wrong at one end. Don't spin.
      again(took || Date.now() - t0 > 1000 ? 50 : 10_000);
    } catch (e) {
      if (hangUp.signal.aborted) return;
      const why = (e as Error).message;
      // A control centre from before company stops: look again now and then.
      if (/answered 404/.test(why)) return again(10 * 60_000);
      if (++failed === 3) core.log(`listening for ${org.name}'s stops: ${why}`);
      again(Math.min(60_000, 2000 * 2 ** Math.min(failed, 5)));
    }
  };
  again(core.opts.settleMs ?? 1500);
}
