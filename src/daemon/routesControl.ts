/** Controlling Urd. What makes things stricter, any program may do; what loosens them needs the control token (sudo). Each answers and returns true, or leaves the question to the next. */
import path from "node:path";
import { type Bait, markersOf } from "../advisor.js";
import { projectOf } from "../explain.js";
import { userHome } from "../paths.js";
import { SHADOW_MAX_HOURS } from "../shadow.js";
import { TRUST_MINUTES } from "./approvals.js";
import { peerOf } from "./caller.js";
import type { LookoutReport } from "./lookout.js";
import type { Asked, Daemon } from "./context.js";
import { readBody, send } from "./http.js";
import { writeJsonAtomic } from "./jsonFile.js";
import { MODES, type Mode, type Stop } from "./state.js";
import { isProject } from "./work.js";

export async function controlRoutes(core: Daemon, { req, res, url, gone }: Asked): Promise<true | undefined> {
  // Sending approvals to the phone only makes things stricter, so anyone may. Keeping them in the
  // terminal ("here", "auto") needs the control token, like resuming: any program running as you
  // can reach this socket, so otherwise an agent could keep its requests away from your phone.
  if (req.method === "POST" && url.pathname === "/mode") {
    const body = JSON.parse(await readBody(req)) as { mode?: string; token?: string };
    if (!MODES.includes(body.mode as Mode)) return send(res, 400, { error: "mode must be auto, here or away" });
    const trusted = core.tokenOk(body.token);
    if (body.mode !== "away" && !trusted) return send(res, 403, { error: `switching to "${body.mode}" needs the control token: run sudo urd ${body.mode}, or change it from your phone` });
    core.setState({ mode: body.mode as Mode });
    if (!core.isAway()) core.moveWaitingHere();
    core.link.notifyStatus(core.state.frozen, core.statusExtra());
    const e = core.ledger.appendEvent({ agent: trusted ? "user" : "local", tool: "Mode", input: { mode: body.mode }, tier: "low", decision: "recorded", summary: `Mode set to ${body.mode}${trusted ? " (with sudo)" : " by a program on this computer"}` });
    core.log(`#${e.seq} ${e.summary}`);
    return send(res, 200, { mode: core.state.mode, away: core.isAway() });
  }

  // Replace the record's signing key: sudo urd rotate-keys --record.
  if (req.method === "POST" && url.pathname === "/keys/rotate") {
    const body = JSON.parse(await readBody(req)) as { token?: string };
    if (!core.tokenOk(body.token)) return send(res, 403, { error: "replacing Urd's keys needs the control token: run sudo urd rotate-keys --record" });
    const r = core.ledger.rotateKey();
    core.log(`#${r.entry.seq} ${r.entry.summary}`);
    core.anchorSoon();
    return send(res, 200, { from: r.from, to: r.to, upToSeq: r.upToSeq });
  }

  // Where the decoys are: root only, or an agent could ask and step around them.
  if (req.method === "POST" && url.pathname === "/baits/list") {
    const b = JSON.parse(await readBody(req)) as { token?: string };
    if (!core.tokenOk(b.token)) return send(res, 403, { error: "Only root can see where the decoys are: sudo urd bait list" });
    return send(res, 200, { baits: core.baits.map((x) => ({ path: x.path, created: x.created })) });
  }

  // Register a decoy planted by `urd bait add`. Adding a decoy only ever adds an alarm.
  if (req.method === "POST" && url.pathname === "/bait") {
    const b = JSON.parse(await readBody(req)) as Partial<Bait>;
    if (typeof b.path !== "string" || !path.isAbsolute(b.path) || !Array.isArray(b.markers) || !b.markers.length || b.markers.length > 20 || !b.markers.every((m) => typeof m === "string" && m.length <= 500 && /^[\x21-\x7e]{16,}$/.test(m) && /[0-9]/.test(m) && /[A-Za-z]/.test(m))) {
      return send(res, 400, { error: "invalid decoy" });
    }
    // A decoy, once planted, can't be swapped for another marker: that would disarm it.
    const existing = core.readBaits().find((x) => x.path === b.path);
    const same = !!existing && JSON.stringify(markersOf(existing)) === JSON.stringify(b.markers);
    if (existing && !same && !core.tokenOk((b as { token?: string }).token)) return send(res, 409, { error: "a decoy is already planted there; replacing it needs sudo" });
    if (same) return send(res, 200, { ok: true, already: true });
    core.baits = [...core.readBaits().filter((x) => x.path !== b.path), { path: b.path, markers: b.markers, created: b.created ?? new Date().toISOString() }];
    writeJsonAtomic(core.baitFile, core.baits);
    core.baitsDamaged = null;
    core.lookout.nudge();
    const e = core.ledger.appendEvent({ agent: "local", tool: "Bait", input: { project: projectOf(path.dirname(b.path)) }, tier: "low", decision: "recorded", summary: `Decoy credentials planted in ${projectOf(path.dirname(b.path))}` });
    core.log(`#${e.seq} ${e.summary}`);
    return send(res, 200, { ok: true });
  }

  // Only the lookout, which runs as root, reports here. It's told where the decoys are in return.
  if (req.method === "POST" && url.pathname === "/lookout") {
    const root = core.opts.isRoot ? core.opts.isRoot(req) : (await peerOf(req.socket))?.uid === 0;
    if (!root) return send(res, 403, { error: "only the lookout reports here" });
    return send(res, 200, await core.lookout.report(JSON.parse(await readBody(req)) as LookoutReport, gone.signal));
  }
  // Closing a program of yours, or not hearing about one again: your phone with its fingerprint, or root.
  if (req.method === "POST" && ["/lookout/stop", "/lookout/allow", "/lookout/forget"].includes(url.pathname)) {
    const b = JSON.parse(await readBody(req)) as { id?: string; token?: string };
    if (!core.tokenOk(b.token)) return send(res, 403, { error: "That needs your phone, or root: sudo urd lookout" });
    const id = String(b.id ?? "");
    if (url.pathname === "/lookout/forget") return send(res, 200, { removed: core.lookout.forget(id, "the command line (sudo)") });
    const r = url.pathname === "/lookout/stop" ? core.lookout.stop(id, "you (sudo urd lookout stop)") : core.lookout.allow(id, "you (sudo urd lookout allow)");
    return "error" in r ? send(res, 400, r) : send(res, 200, r);
  }

  if (req.method === "POST" && url.pathname === "/digest/send") {
    const d = await core.sendDigest();
    return send(res, 200, { text: d.text, by: d.by });
  }

  // Stopping part of the agents, denying what's waiting, and removing a standing approval only ever make things safer.
  if (req.method === "POST" && url.pathname === "/stop") {
    const b = JSON.parse((await readBody(req)) || "{}") as { scope?: string; agent?: string; session?: string; cwd?: string };
    if (!["session", "agent", "project", "family"].includes(b.scope ?? "")) return send(res, 400, { error: "scope must be session, family, agent or project" });
    const r = core.addStop(b.scope as Stop["scope"], b, "the dashboard or command line");
    if ("error" in r) return send(res, 400, r);
    return send(res, 200, { stop: r, ...((b as { end?: unknown }).end === true ? { ended: await core.endRunning("the dashboard or command line", true) } : {}) });
  }
  if (req.method === "POST" && url.pathname === "/deny-all") {
    const n = core.waitingNow.size;
    for (const w of core.waitingNow.values()) w.cancel.abort();
    return send(res, 200, { denied: n });
  }
  // Saved searches. Adding one only adds alerts; removing one switches an alarm off, so it needs
  // the control token (sudo urd watch remove) or your phone.
  if (req.method === "POST" && url.pathname === "/watches/add") {
    const b = JSON.parse(await readBody(req)) as { query?: string; token?: string };
    const by = core.tokenOk(b.token) ? "the command line" : "the dashboard or command line";
    const w = core.addWatch(String(b.query ?? ""), by);
    return "error" in w ? send(res, 400, w) : send(res, 200, { watch: w });
  }
  if (req.method === "POST" && url.pathname === "/watches/remove") {
    const b = JSON.parse(await readBody(req)) as { id?: string; token?: string };
    if (!core.tokenOk(b.token)) return send(res, 403, { error: "Removing a saved search switches an alert off, so it needs your phone or: sudo urd watch remove ID" });
    return send(res, 200, { removed: core.removeWatch(String(b.id ?? ""), "the command line (sudo)") });
  }

  // Trusting a session loosens things, so it needs root (sudo urd trust) or your phone. Ending one doesn't.
  if (req.method === "POST" && url.pathname === "/trust/start") {
    const b = JSON.parse(await readBody(req)) as { token?: string; minutes?: number; seq?: number; check?: boolean };
    // The session to trust: the one that asked most recently, or the one that made entry `seq`.
    const asked = b.seq ? core.ledger.get(Number(b.seq)) : core.ledger.lastAsk(Date.now() - 60 * 60_000);
    if (!asked || !asked.session_id) return send(res, 404, { error: "No agent session has asked for anything in the last hour." });
    const who = { agent: asked.agent, session: asked.session_id, cwd: asked.cwd, project: projectOf(asked.cwd), lastAsked: asked.summary, seq: asked.seq };
    if (b.check) return send(res, 200, { candidate: who });
    if (!core.tokenOk(b.token)) return send(res, 403, { error: "Trusting a session means its requests aren't asked about, so it needs root: sudo urd trust, or your phone" });
    if (core.state.frozen) return send(res, 409, { error: "Agents are stopped. Resume them first." });
    const minutes = Number(b.minutes);
    if (!TRUST_MINUTES.includes(minutes)) return send(res, 400, { error: `Trust lasts ${TRUST_MINUTES.join(", ")} minutes` });
    const t = core.startTrust({ agent: who.agent, session: who.session, cwd: who.cwd, minutes }, "You (sudo urd trust)");
    return t ? send(res, 200, { trust: core.approvals.trustList().find((x) => x.id === t.id), candidate: who }) : send(res, 400, { error: "Couldn't start it" });
  }
  // `urd doctor` and `urd notify` compare Claude Code's own session files with the record: which
  // of these calls did Urd never see? Asked with ids only, never what the calls were.
  if (req.method === "POST" && url.pathname === "/unseen") {
    const b = JSON.parse(await readBody(req)) as { calls?: Array<{ id?: unknown; at?: unknown; tool?: unknown; project?: unknown }>; alert?: boolean };
    const since = core.ledger.firstTime();
    const calls = (b.calls ?? []).slice(0, 5000).filter((c) => typeof c.id === "string" && typeof c.at === "string" && since !== null && c.at > since) as Array<{ id: string; at: string; tool?: string; project?: string }>;
    const missing = new Set(core.ledger.unseen(calls.map((c) => c.id)));
    const unseen = calls.filter((c) => missing.has(c.id));
    if (b.alert && unseen.length && Date.now() - (core.warnedAt.get("unseen") ?? 0) > 6 * 3_600_000) {
      core.warnedAt.set("unseen", Date.now());
      core.raise({ kind: "unseen", agent: "claude-code", project: "", text: `Claude Code ran ${unseen.length} action${unseen.length === 1 ? "" : "s"} on this computer that never reached Urd, the latest at ${new Date(unseen[unseen.length - 1]!.at).toLocaleString()}. Its hooks may be off or failing. Run urd doctor.` });
    }
    return send(res, 200, { checked: calls.length, unseen });
  }

  // Shadow mode quietens questions, so starting it needs root (sudo urd shadow on). Ending it doesn't.
  if (req.method === "POST" && url.pathname === "/shadow/start") {
    const b = JSON.parse(await readBody(req)) as { token?: string; hours?: unknown };
    if (!core.tokenOk(b.token)) return send(res, 403, { error: "Shadow mode means Urd stops asking about everyday actions, so it needs root: sudo urd shadow on" });
    if (core.state.frozen) return send(res, 409, { error: "Agents are stopped. Resume them first." });
    if (core.companyStatus()?.shadow === false) return send(res, 403, { error: `${core.companyStatus()!.name} has turned shadow mode off` });
    const hours = Number(b.hours ?? 48);
    if (!Number.isInteger(hours) || hours < 1 || hours > SHADOW_MAX_HOURS) return send(res, 400, { error: `Shadow mode lasts 1 to ${SHADOW_MAX_HOURS} hours` });
    const s = core.shadow.start(hours, "You (sudo urd shadow on)");
    const until = new Date(s.until).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
    const e = core.ledger.appendEvent({ agent: "user", tool: "Mode", input: { shadow: "on", id: s.id, until: s.until }, tier: "medium", decision: "recorded", summary: `Shadow mode on until ${until}: everyday actions that would ask are let through and recorded. Critical actions are still blocked; secrets, sending data out, publishing, pushes to protected branches and cloud deletes still ask.` });
    core.log(`#${e.seq} ${e.summary}`);
    core.link.notifyStatus(core.state.frozen, core.statusExtra());
    return send(res, 200, { shadow: s });
  }
  if (req.method === "POST" && url.pathname === "/shadow/end") {
    const ended = core.shadow.end("ended from the command line");
    if (ended) core.shadowEnded("ended from the command line");
    return send(res, 200, { ended: !!ended, report: core.shadow.report(core.policyNow().detectorTiers) });
  }
  // Work time: one yes for a stretch of work. Starting it, and approving what was saved, need root or your phone.
  if (req.method === "GET" && url.pathname === "/work") return send(res, 200, { work: core.work.list(), waiting: core.work.waiting().map(core.skippedForPhone), recent: core.work.recent().filter((r) => isProject(r.cwd, userHome())).map((r) => ({ ...r, project: projectOf(r.cwd) })) });
  if (req.method === "POST" && url.pathname === "/work/start") {
    const b = JSON.parse(await readBody(req)) as { token?: string; agent?: unknown; cwd?: unknown; minutes?: unknown; push?: unknown };
    if (!core.tokenOk(b.token)) return send(res, 403, { error: "Let it cook means Urd stops asking for a while, so it needs root: sudo urd cook, or your phone" });
    if (core.state.frozen) return send(res, 409, { error: "Agents are stopped. Resume them first." });
    if (core.companyStatus()?.cook === false) return send(res, 403, { error: `${core.companyStatus()!.name} has turned Let it cook off` });
    const p = typeof b.agent === "string" && typeof b.cwd === "string" ? core.startWork({ agent: b.agent, cwd: b.cwd, minutes: Number(b.minutes), push: b.push === true }, "You (sudo urd cook)") : null;
    return p ? send(res, 200, { work: core.work.list().find((x) => x.id === p.id) }) : send(res, 400, { error: "Couldn't start it: it lasts 30 minutes to 16 hours, in one project folder" });
  }
  if (req.method === "POST" && url.pathname === "/work/end") {
    const b = JSON.parse(await readBody(req)) as { id?: string };
    return send(res, 200, { ended: core.endWork(String(b.id ?? "all"), "the dashboard or command line") });
  }
  if (req.method === "POST" && url.pathname === "/work/allow") {
    const b = JSON.parse(await readBody(req)) as { token?: string; seq?: unknown };
    if (!core.tokenOk(b.token)) return send(res, 403, { error: "Approving needs root: sudo urd skipped allow NUMBER, or your phone" });
    const s = core.allowSkipped(Number(b.seq), "you (sudo urd skipped)");
    return s ? send(res, 200, { approved: core.skippedForPhone(s), tool: !!s.tool }) : send(res, 404, { error: "Nothing with that number is waiting, or it can't be approved ahead of time" });
  }
  if (req.method === "POST" && url.pathname === "/work/dismiss") {
    const b = JSON.parse(await readBody(req)) as { id?: string };
    return send(res, 200, { dismissed: core.dismissSkipped(String(b.id ?? "")) });
  }
  if (req.method === "POST" && url.pathname === "/trust/end") {
    const b = JSON.parse(await readBody(req)) as { id?: string };
    return send(res, 200, { ended: core.endTrust(String(b.id ?? "all"), "the dashboard or command line") });
  }

  // A test notification: on this computer through urd notify, and on every paired phone.
  if (req.method === "POST" && url.pathname === "/notices/test") {
    core.notices.add({ kind: "test", agent: "", project: "", text: "Notifications from Urd reach this computer." });
    let phone: { phones: number; sent: number } | { error: string } | null = null;
    if (core.link.paired()) {
      try {
        phone = await core.link.testPush();
      } catch (e) {
        phone = { error: (e as Error).message };
      }
    }
    return send(res, 200, { ok: true, phone, notifier: core.lastNotifierPoll });
  }

  if (req.method === "POST" && url.pathname === "/allowances/remove") {
    const b = JSON.parse((await readBody(req)) || "{}") as { id?: string };
    core.removeAllowance(b.id ?? "all", "the dashboard or command line");
    return send(res, 200, { ok: true });
  }

  // Ending a time-limited approval early only ever makes things safer.
  if (req.method === "POST" && url.pathname === "/grants/revoke") {
    const b = JSON.parse((await readBody(req)) || "{}") as { id?: string };
    core.revoke(b.id ?? "all", "the dashboard or command line");
    return send(res, 200, { grants: core.grantList() });
  }

  // Anyone may stop the agents. That only ever makes things safer.
  if (req.method === "POST" && url.pathname === "/freeze") {
    const b = JSON.parse((await readBody(req)) || "{}") as { end?: unknown };
    const changed = core.freeze("the command line");
    return send(res, 200, { frozen: true, already: !changed, ...(b.end === true ? { ended: await core.endRunning("the command line", true) } : {}) });
  }
  // End what stopped agents had already started. Only what a stop covers, so anyone can ask.
  if (req.method === "POST" && url.pathname === "/end-running") return send(res, 200, await core.endRunning("the dashboard or command line", true));
  if (req.method === "GET" && url.pathname === "/running") return send(res, 200, { running: (await core.lookRunning(), core.runningNow()) });

  // A root action done on this computer (sudo urd lock), recorded with the control token.
  if (req.method === "POST" && url.pathname === "/note") {
    const body = JSON.parse(await readBody(req)) as { token?: string; summary?: string; detail?: Record<string, unknown> };
    if (!core.tokenOk(body.token)) return send(res, 403, { error: "needs the control token" });
    const e = core.ledger.appendEvent({ agent: "user", tool: "Lock", input: body.detail ?? {}, tier: "low", decision: "recorded", summary: String(body.summary ?? "").slice(0, 200) });
    core.log(`#${e.seq} ${e.summary}`);
    return send(res, 200, { seq: e.seq });
  }

  // Only root (or Urd's own user) can read the control token, so an agent can't resume itself.
  if (req.method === "POST" && url.pathname === "/resume") {
    const body = JSON.parse(await readBody(req)) as { token?: string; id?: string };
    if (!core.tokenOk(body.token)) {
      return send(res, 403, { error: "resuming needs the control token: run sudo urd resume" });
    }
    // sudo urd resume: everything; sudo urd resume --id X: just that stop.
    const n = core.removeStops(body.id ?? "all", "the command line");
    const company = core.companyStatus();
    const changed = body.id ? n > 0 : core.resume("the command line") || n > 0;
    return send(res, 200, { frozen: false, already: !changed, ...(company && (company.stops.length || company.blocking) ? { company: { name: company.name, stops: company.stops.map((x) => ({ label: x.label, by: x.by, note: x.note ?? "" })), fix: company.blocking ? company.missing.map((m) => m.fix) : [] } } : {}) });
  }
}
