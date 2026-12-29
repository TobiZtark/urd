// Urd's dashboard. Everything from the record is shown with textContent, never as HTML: commands and
// file names come from agents and could otherwise try to run script on this page.
// It can stop agents, turn things down and put files back. It can't approve anything: that takes your
// phone, or an administrator password.
import { agentName, dot, Glass, KIND, keyOf, outOf, REACH, replayControls, RESULT, resultWords, ribs, ring, slotsFor, stepsFor, titleOf, total, who } from "./glass.js";
import { arrive, flow, moving, pill, press, run, snap, spring } from "./motion.js";

const base = location.pathname.replace(/\/(index\.html)?$/, "");
const api = (p, opts) => fetch(base + "/api" + p, { cache: "no-store", ...opts }).then(async (r) => {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "Urd didn't answer");
  return j;
});
const post = (p, body) => api(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
const $ = (id) => document.getElementById(id);
const el = (tag, cls, ...kids) => { const e = document.createElement(tag); if (cls) e.className = cls; e.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false).map((k) => (k instanceof Node ? k : String(k)))); return e; };
const btn = (label, cls, fn) => { const b = el("button", `btn ${cls || ""}`, label); b.type = "button"; b.onclick = () => Promise.resolve(fn(b)).catch((e) => toast(e.message, { bad: true })); return b; };
/** Rebuild part of the page only when what it shows has changed, so what you've opened stays open. */
const drawn = new WeakMap();
const swap = (box, key, build) => { const k = JSON.stringify(key); if (drawn.get(box) === k) return; drawn.set(box, k); const kids = [build()].flat(3).filter(Boolean), one = kids.length === 1 && kids[0].matches?.(".table") && box.firstElementChild?.matches(".table"); one ? flow(box.firstElementChild, () => box.firstElementChild.replaceChildren(...kids[0].childNodes)) : flow(box, () => box.replaceChildren(...kids)); };

const num = (n) => Number(n || 0).toLocaleString();
const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many || one + "s"}`;
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const clockS = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const when = (t) => { const y = new Date(), z = new Date(); y.setDate(y.getDate() - 1); z.setDate(z.getDate() + 1); return sameDay(t, Date.now()) ? clock(t) : sameDay(t, z) ? `tomorrow, ${clock(t)}` : sameDay(t, y) ? `Yesterday, ${clock(t)}` : `${new Date(t).toLocaleDateString([], { month: "short", day: "numeric", ...(new Date(t).getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) })}, ${clock(t)}`; };
const ago = (t) => { const m = Math.round((Date.now() - t) / 60_000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min ` : ""}ago` : `${plural(Math.round(m / 1440), "day")} ago`; };
const folderName = (cwd) => (cwd ? cwd.split("/").filter(Boolean).pop() || "/" : "an unknown folder");
const plain = (t) => (t || "").replace(/\.$/, "");
const NUMBERS = ["Nothing", "One thing", "Two things", "Three things", "Four things", "Five things", "Six things"];

// ---- State ---------------------------------------------------------------------------------------------
let tab = "now", view = "map", dview = "ring", range = "today", kind = "sessions";
let live = { projects: [], agents: [], held: [], passing: [] }, status = {}, alerts = [], recent = [], lastSeq = 0;
let lost = false, lostSince = 0, heardAt = 0, project = null, picked = null, day = null, dayAt = 0;
let hist = { rib: null, scope: null, cursors: [], rows: [], sessions: [], total: 0, pages: 1, open: new Set() };
let histData = null, histSum = null, replaying = false, record = null;
/** Things you've just turned down, not sent yet: you have a few seconds to change your mind. */
const turning = new Map();
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* only a convenience */ } } };
let seenAlert = Number(store.get("urd-alert-seen") || 0);
const hiddenUnchecked = new Set();

const glass = new Glass($("map"), { onPick: (a) => pick(a.seq), onProject: (n) => goProject(n) });
let player = null;

const waitingList = () => live.held.filter((h) => h.held !== "blocked" && !turning.has(h.seq)).sort((a, b) => (b.held === "asking") - (a.held === "asking") || a.t - b.t);
const asking = () => waitingList().filter((h) => h.held === "asking" && h.expires > Date.now());

// ---- Small pieces ------------------------------------------------------------------------------------------
const goesTo = (a) => (a.into ? a.into : REACH[a.reach]);
function rowOf(a, { time = when, on = false } = {}) {
  const out = outOf(a), res = el("span", `res c${KIND[out]}`, a.note ? null : dot(out), el("span", "", resultWords(a)));
  const b = el("button", `tr${on ? " on" : ""}`, el("span", "t", time(a.t)), el("span", "", who(a.agent)), el("span", "", a.project), el("span", "", el("span", "", titleOf(a)), a.cmd ? el("span", "cmd", a.cmd) : null), el("span", "far", a.note ? "" : goesTo(a)), res);
  b.type = "button"; b.dataset.seq = b.dataset.key = a.seq; b.onclick = () => pick(a.seq); return b;
}
const headRow = () => { const r = el("div", "tr head", ...["Time", "Agent", "Project", "What it asked to do", "Goes as far as", "Result"].map((t) => el("span", "", t))); return r; };
let toastTimer, toastDone;
function toast(text, { bad = false, undo, done } = {}) {
  clearTimeout(toastTimer); toastDone?.(); toastDone = done;
  const t = $("toast"), close = () => { clearTimeout(toastTimer); t.hidden = true; const d = toastDone; toastDone = null; d?.(); };
  const ok = btn("OK", "", close), back = undo && btn("Put it back", "", () => { clearTimeout(toastTimer); toastDone = null; t.hidden = true; undo(); });
  t.className = bad ? "err" : ""; t.replaceChildren(text, ...[back, ok].filter(Boolean)); t.hidden = false; run(t, [{ transform: "translate(-50%, 46px) scale(.94)", opacity: 0 }, { transform: "translate(-50%, 0)", opacity: 1 }], spring(380, 25)); toastTimer = setTimeout(close, 7000);
}

/** Turn down something saved for you. It's sent after a few seconds, so a slip can be taken back. */
function turnDown(a) {
  document.querySelectorAll(`main:not([hidden]) article[data-key="${a.seq}"], main:not([hidden]) aside .panel[data-key="${a.seq}"]`).forEach(snap); // it breaks, as a blocked command does in the map
  turning.set(a.seq, true); picked = null; render();
  toast("It won't run.", { undo: () => { turning.delete(a.seq); render(); }, done: () => { post("/work/dismiss", { id: String(a.seq) }).then(poll).catch((e) => toast(e.message, { bad: true })).finally(() => setTimeout(() => turning.delete(a.seq), 4000)); } });
}
const approveHow = (a) => (a.canApprove === false ? "Tell the agent to try it again: it has to be asked about when it happens." : "It hasn't run. " + (a.hears ? "Approve it on your phone, and Urd tells the agent." : a.idle ? `Approve it on your phone. ${agentName(a.agent)} has stopped, so then tell it to try again.` : "Approve it on your phone, then tell the agent to try it again."));

// ---- The panel for one action ----------------------------------------------------------------------------------
function folder(d) {
  const a = d.action, i = d.input, file = i.file_path ?? i.notebook_path ?? i.path, out = outOf({ ...a, held: d.expires ? "asking" : d.saved ? "saved" : undefined });
  const undo = a.undo ? "Urd saved the files first, so you can put them back." : KIND[out] === 2 ? "Nothing changed: it never ran." : KIND[out] === 1 && out !== "unanswered" ? (a.reach === 2 ? "If it runs, Urd can't take it back: it leaves your computer." : "It hasn't run. If you approve it, Urd saves a copy first when it can.") : a.reach === 2 ? "Urd can't undo this: it left your computer." : /^(Read|Glob|Grep|WebFetch|WebSearch)$/.test(a.tool || "") ? "Nothing to undo: it only read." : "Urd has no copy for this, so it can't undo it.";
  const files = typeof file === "string" ? file : d.copy?.root ? `Anything in ${folderName(d.copy.root)}. Urd copied ${plural(d.copy.files ?? 0, "file")} first.` : "The command doesn't name files Urd can list.";
  const sheets = [["How far it goes", stepsFor({ ...a, held: d.expires ? "asking" : d.saved ? "saved" : undefined }).map(([t, c]) => { const e = el("em", "", el("i"), el("span", "txt", t)); e.firstChild.style.color = c; return e; })], ["Files", [files]], ["Undo", [undo]]];
  const box = el("div", "folder"); let front = 0;
  const els = sheets.map(([t, body], k) => { const b = el("button", "sheet", el("b", "", t), el("span", "", ...body.map((x) => (x instanceof Node ? x : el("em", "", x))))); b.type = "button"; b.onclick = () => { front = k; place(); }; return b; });
  const place = () => els.forEach((b, k) => { b.className = `sheet s${(k - front + 3) % 3}`; b.setAttribute("aria-pressed", String(k === front)); });
  place(); const flap = el("div", "flap"); flap.setAttribute("aria-hidden", "true"); box.append(...els, flap); return box;
}
function diffView(d) {
  if (!d) return [el("p", "", "No changes recorded.")];
  if (d.hidden) return [el("p", "", d.hidden)];
  const box = el("div", "diff", ...(d.lines || []).map((l) => (l === "@" ? el("div", "", "⋯") : el("div", l[0] === "+" ? "add" : l[0] === "-" ? "del" : "", l.slice(1) || " "))));
  return [d.note ? el("p", "", d.note) : null, box, d.more ? el("p", "", `And ${d.more} more lines.`) : null].filter(Boolean);
}
const fileList = (title, files) => (files.length ? [el("h3", "", `${title} (${files.length})`), el("ul", "files", ...files.slice(0, 15).map((f) => el("li", "", f)), files.length > 15 ? el("li", "", `and ${files.length - 15} more`) : null)] : []);
function detail(d, close) {
  const a = { ...d.action, held: d.expires ? "asking" : d.saved ? "saved" : undefined }, out = outOf(a), held = a.held;
  const top = el("div", `line c${KIND[out]}`, dot(out), el("span", "", resultWords(a) || "A note from Urd"), btn("Close", "link", close));
  const why = held && d.saved ? d.saved.why : d.summary, cmd = typeof d.input.command === "string" ? d.input.command : a.cmd;
  const facts = el("dl", "facts"); const fact = (k, v) => v && facts.append(el("dt", "", k), el("dd", "", v));
  fact("Who", `${who(a.agent)}, in ${a.project}`); fact("Goes to", a.to); fact("When", `${when(a.t)}, ${ago(a.t)}`); fact("Folder", d.folder); fact("Risk", a.note ? "" : { low: "Everyday", medium: "Worth noting", high: "Needs a person", critical: "Never allowed" }[a.tier]);
  const rest = a.words.slice(titleOf(a).length).replace(/^\. /, ""), parts = [top, el("h2", "big", titleOf(a))];
  if (rest && !a.note) parts.push(el("p", "", `${rest}.`)); else if (!a.note && a.tier !== "low" && why && plain(why) !== a.words) parts.push(el("p", "", why));
  const change = el("div"); if (/^(Edit|MultiEdit|Write|NotebookEdit|apply_patch)$/.test(d.tool || "")) api(`/diff?seq=${a.seq}`).then((r) => change.replaceChildren(...diffView(r.diff))).catch(() => change.replaceChildren(el("pre", "", cmd)));
  if (!a.note) parts.push(change.isConnected === false && /^(Edit|MultiEdit|Write|NotebookEdit|apply_patch)$/.test(d.tool || "") ? change : el("pre", "", cmd));
  parts.push(facts);
  if (!a.note) parts.push(folder({ ...d, action: { ...a, tool: d.tool } }));
  if (held === "asking") parts.push(el("div", "acts", el("p", "say", "It's waiting for your answer. Approve it on your phone."), btn("Deny everything waiting", "danger", async () => { await post("/deny-all"); toast("Everything waiting was denied."); poll(); })));
  if (held === "saved") parts.push(el("div", "acts", el("p", "say", d.saved.canApprove ? `${approveHow(d.saved)} Or in Terminal: sudo urd skipped allow ${a.seq}` : approveHow(d.saved)), btn("Don't run", "", () => turnDown(a))));
  if (a.undo) { const area = el("div", "in"); area.append(btn("See what undo would change", "main", () => previewUndo(a.seq, area))); parts.push(area); }
  const more = el("details", "", el("summary", "", "Technical details"), el("pre", "", JSON.stringify(d.input, null, 2)), el("p", "small-print", `Entry #${a.seq}, fingerprint ${d.hash.slice(0, 16)}…`)); parts.push(more);
  const panel = el("div", "panel", ...parts); panel.dataset.key = a.seq; panel.dataset.opened = "1"; return panel;
}
async function previewUndo(seq, area) {
  const say = (t, bad) => area.replaceChildren(el("p", bad ? "bad" : "", t)); say("Checking the files…");
  const p = await api(`/undo-plan?seq=${seq}`).catch((err) => ({ ok: false, message: err.message }));
  if (!p.ok) return say(p.message, true);
  if (p.tampered) return say("This snapshot was changed after it was saved, so Urd won't use it.", true);
  if (p.linked.length) return say("A folder in this project is now a link leading somewhere else, so Urd won't write there. Remove the link and try again.", true);
  if (p.damaged.length) return say("Some saved copies were changed after they were taken, so Urd won't use them.", true);
  if (p.unchecked) return say(`An older Urd saved these files without a fingerprint for each, so Urd can't tell if they were changed. To use them anyway, run: urd undo ${seq}`, true);
  const n = p.restore.length + p.recreate.length + p.remove.length;
  if (!n) return say("Nothing to undo: the files already match what was saved.");
  const go = btn(`Put ${plural(n, "file")} back`, "main", async () => {
    go.disabled = true;
    try { const r = await post("/undo", { seq }); say(`Done. ${plural(r.files, "file")} put back.${r.undoSeq ? " Changed your mind? This undo can itself be undone, from History." : ""}`); poll(); } catch (err) { go.disabled = false; throw err; }
  });
  area.replaceChildren(el("p", "", `Files in ${folderName(p.root)} as they were at ${when(p.created)}. What's there now is saved first.`), ...fileList("Changed since, will be put back", p.restore), ...fileList("Deleted since, will come back", p.recreate), ...fileList("Created by the agent, will be removed", p.remove), ...fileList("Created later, will be left alone", p.newer), ...fileList("Secrets files that are gone: Urd doesn't copy these, so it can't bring them back", p.lost || []), ...fileList("Edited since by another agent session, will be left alone", p.kept.map((k) => k.file)), el("div", "acts", go));
}
async function rollback(ref, box, close) {
  const area = el("div", "in"), panel = el("div", "panel", el("div", "line", el("span", "", "Roll back a session"), btn("Close", "link", close)), el("h2", "big", `Undo everything ${agentName(ref.agent)} changed in ${folderName(ref.cwd)}`), area);
  box.replaceChildren(panel); area.append(el("p", "", "Checking the files…"));
  const p = await api("/rollback-plan?" + new URLSearchParams({ agent: ref.agent, session: ref.session || "", cwd: ref.cwd || "" })).catch((err) => ({ steps: [], files: [], problems: [err.message] }));
  if (!p.steps.length) return area.replaceChildren(el("p", "", "Nothing in this session can be undone."), ...p.problems.map((x) => el("p", "bad", x)));
  const go = btn("Roll back this session", "main", async () => {
    go.disabled = true;
    try { const r = await post("/rollback", ref); area.replaceChildren(el("p", r.stoppedAt ? "bad" : "", r.stoppedAt ? `Undid ${plural(r.undone.length, "change")}, then stopped: ${r.stoppedAt}` : `Done. ${plural(r.undone.length, "change")} undone, ${plural(r.files, "file")} put back.`)); poll(); } catch (err) { go.disabled = false; throw err; }
  });
  area.replaceChildren(el("p", "", `Urd will undo ${plural(p.steps.length, "change")}, newest first. Other sessions and other agents' work stay as they are. What's there now is saved first, so this can be undone too.`), ...fileList("Files that may change", p.files), ...p.problems.map((x) => el("p", "bad", x)), el("div", "acts", go, btn("Cancel", "", close)));
}
async function pick(seq) {
  picked = { seq, tab }; hist.roll = null; render();
  try { const d = await api(`/action?seq=${seq}`); if (picked?.seq === seq) { picked.d = { ...d, tool: d.input && d.action.tool ? d.action.tool : d.tool }; render(); opened(); } } catch (e) { picked = null; render(); toast(e.message, { bad: true }); }
}
/** What you picked grows out from the side it opens on. */
function opened() { const p = document.querySelector("main:not([hidden]) aside .panel[data-opened]"); if (!p) return; glass.rest(420); run(p, [{ transform: "translateX(46px) scale(.96)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(320, 27)); }
const unpick = () => { picked = null; hist.roll = null; render(); };

// ---- Now ---------------------------------------------------------------------------------------------------------
function goProject(n) { project = n; glass.focus(n); if (picked?.tab === "now") picked = null; render(); }
const projects = () => { const names = [...new Set([...live.projects.map((p) => p.name)])]; return names.map((name) => { const a = live.agents.filter((x) => x.project === name), n = a.reduce((s, x) => s + 1 + x.helpers, 0); return { name, n, agents: a, waits: waitingList().filter((h) => h.project === name).length }; }); };
function names(p) { const by = new Map(); for (const a of p.agents) { const k = agentName(a.agent), v = by.get(k) || { n: 0, h: 0 }; v.n++; v.h += a.helpers; by.set(k, v); } return [...by].map(([k, v]) => `${k}${v.n > 1 ? ` (${v.n})` : ""}${v.h ? ` and ${plural(v.h, "helper")}` : ""}`).join(", "); }
/** Alerts that mean something may be wrong. The rest, like a new website, are worth knowing but not worth red. */
const SERIOUS = ["bait", "decoy-opened", "unknown-agent", "key-opened", "lookout", "secret-out", "root-agent", "record-problem", "not-a-hook", "unseen", "instructions", "script-changed", "urd-recon", "mass-delete", "agent-notes", "crash-loop", "unclean-stop", "record-restored"];
const kindOf = (a) => { try { return JSON.parse(a.input).kind || ""; } catch { return ""; } };
const freshAlerts = () => alerts.filter((a) => a.seq > seenAlert).sort((a, b) => (SERIOUS.indexOf(kindOf(a)) + 1 || 99) - (SERIOUS.indexOf(kindOf(b)) + 1 || 99) || b.seq - a.seq);
const sawAlerts = () => { seenAlert = Math.max(seenAlert, ...alerts.map((x) => x.seq)); store.set("urd-alert-seen", seenAlert); render(); };
const allAlerts = () => { search(""); kind = "all"; range = "7d"; slots = null; $("f-notes").checked = true; hist.tool = "Alert"; loadHistory().catch((e) => toast(e.message, { bad: true })); };
function renderStrips() {
  const ask = asking(), every = freshAlerts(), fresh = every.filter((a) => SERIOUS.includes(kindOf(a))), minor = every.filter((a) => !SERIOUS.includes(kindOf(a))), un = (status.unconnected || []).filter((u) => !hiddenUnchecked.has(u.pid)), relayDown = status.phones?.length && status.relayHealth && !status.relayHealth.ok;
  swap($("strips"), [ask.map((a) => a.seq), fresh.map((a) => a.seq), minor.length, un.map((u) => u.pid), !!relayDown, lost, status.frozen, (status.running || []).map((r) => r.seq)], () => {
    if (lost) return [];
    const out = [], going = status.running || [];
    // Stopped, but what had already started carries on until it's done, or you end it.
    if (going.length) out.push(el("section", "strip plain", el("p", "", el("strong", "", `${going.length === 1 ? "One command" : `${going.length} commands`} had already started and ${going.length === 1 ? "is" : "are"} still running. `), "Ending can leave work half done.", ...going.slice(0, 3).map((r) => el("span", "going", el("code", "", r.explain), el("small", "", `${agentName(r.agent)} in ${r.project}, started ${ago(r.since)}`))), going.length > 3 ? el("span", "going", el("small", "", `And ${going.length - 3} more.`)) : null), btn(going.length === 1 ? "End it" : `End all ${going.length}`, "danger", endRunning)));
    for (const a of ask.slice(0, 2)) { const c = el("span", "count"), bar = el("span", "time"); c.dataset.until = a.expires; bar.dataset.until = a.expires; const s = el("section", "strip ask", bar, c, el("p", "", el("strong", "", `${titleOf(a)}?`), el("br"), `${agentName(a.agent)} in ${a.project}. ${status.phones?.length ? "Answer on your phone." : "No phone is paired, so nobody can answer."}`), btn("See it", "", () => pick(a.seq)), btn("Deny everything waiting", "danger", async () => { await post("/deny-all"); toast("Everything waiting was denied."); poll(); })); s.setAttribute("aria-label", "An agent is asking"); out.push(s); }
    if (fresh.length) { const a = fresh[0], i = (() => { try { return JSON.parse(a.input); } catch { return {}; } })(); const s = el("section", "strip", dot("blocked"), el("p", "", el("strong", "", "Look at this. "), a.summary, every.length > 1 ? ` And ${plural(every.length - 1, "more alert")}.` : ""), i.agent && i.kind !== "unconnected" ? btn("Stop agents…", "danger", () => stopSheet({ agent: i.agent, session: a.session_id, cwd: a.cwd })) : null, every.length > 1 ? btn("See them all", "", allAlerts) : null, btn(every.length > 1 ? "I've seen them" : "I've seen it", "link", sawAlerts)); s.setAttribute("aria-label", "Alert"); out.push(s); }
    if (relayDown) out.push(el("section", "strip", dot("blocked"), el("p", "", el("strong", "", "Your phone can't be reached. "), "The relay isn't answering, so requests sent to your phone are denied."), null));
    if (minor.length && !fresh.length) out.push(el("section", "strip plain", el("p", "", minor.length === 1 ? minor[0].summary : `${plural(minor.length, "alert")} in the last day, none of them serious. The latest: ${minor[0].summary}`), btn("See", "small", allAlerts), btn("OK", "link", sawAlerts)));
    for (const u of un.slice(0, 2)) out.push(el("section", "strip quiet", el("p", "", el("strong", "", `${u.label} is running, and Urd can't see what it does. `), "Quit it, then start it again with ", el("code", "", u.hint)), btn("Hide", "link", () => { hiddenUnchecked.add(u.pid); renderStrips(); })));
    return out;
  });
}
function renderNow() {
  const ps = projects(), wait = waitingList(), ask = asking(), n = wait.length, idle = !live.agents.length;
  // A stop by the company this computer joined comes first: nothing here can lift it.
  const co = lost ? null : status.company, all = co?.stops.find((x) => !x.agent), held = all || co?.blocking;
  $("head").textContent = lost ? "This page can't reach Urd" : held ? (all ? `${co.name} stopped your agents` : "Agents don't run here now") : status.frozen ? "All agents are stopped" : ask.length ? `${agentName(ask[0].agent)} is asking you now` : n ? `${NUMBERS[n] || `${n} things`} ${n === 1 ? "is" : "are"} waiting for you` : "Nothing is waiting for you";
  $("sub").textContent = lost ? `What you see is from ${clock(lostSince)} and may be out of date. In Terminal, run: urd status` : held ? (all ? `${all.note ? `"${all.note}" ` : ""}Only ${co.name} can let them run again.` : `${co.name} requires ${co.missing.map((m) => m.say).join(" and ")}. In Terminal: ${co.missing.map((m) => m.fix).join(", then ")}`) : status.frozen ? "Nothing new runs until you let them run again, from your phone or with: sudo urd resume" : ask.length ? `It waits for up to ${plural(Math.round((status.approvalWaitSeconds || 120) / 60), "minute")}. No answer means no.` : n ? `${n === 1 ? "It hasn't run." : n === 2 ? "Neither has run." : "None of them has run."} ${freshAlerts().some((a) => SERIOUS.includes(kindOf(a))) ? "Look at the alert first." : "Nothing else needs you."}` : freshAlerts().some((a) => SERIOUS.includes(kindOf(a))) ? "But there's an alert to look at." : idle ? "No agent has worked in the last half hour." : "Your agents are working. Nothing needs you.";
  renderStrips();
  if (project && !ps.some((p) => p.name === project)) { project = null; glass.focus(null); }
  swap($("crumbs"), [ps.map((p) => p.name), project], () => [null, ...ps.map((p) => p.name)].map((name) => { const b = el("button", "", name || "All projects"); b.type = "button"; b.setAttribute("aria-pressed", String(project === name)); b.onclick = () => goProject(name); return b; }));
  for (const b of document.querySelectorAll("[data-view]")) b.setAttribute("aria-pressed", String(b.dataset.view === view));
  $("map-box").hidden = view !== "map"; $("now-list").hidden = view !== "list";
  if (view === "list") {
    const here = (a) => !project || a.project === project, held = live.held.filter((h) => here(h) && !turning.has(h.seq)), done = new Set(held.map((h) => h.seq)), now = recent.filter((a) => here(a) && !done.has(a.seq)).slice(0, 25);
    swap($("now-list"), [held.map((h) => [h.seq, h.held]), now.map((a) => [a.seq, a.out]), picked?.seq], () => el("div", "table", headRow(), held.length ? [el("h2", "", "Held at the glass"), ...held.map((a) => rowOf(a, { time: clockS, on: picked?.seq === a.seq }))] : null, el("h2", "", "Just now, newest first"), ...(now.length ? now.map((a) => rowOf(a, { time: clockS, on: picked?.seq === a.seq })) : [el("p", "empty", "Nothing in the last few minutes.")])));
  }
  const side = $("now-side");
  if (picked?.tab === "now") return swap(side, ["pick", picked.seq, !!picked.d, live.held.find((h) => h.seq === picked.seq)?.held], () => (picked.d ? detail(picked.d, unpick) : el("div", "panel", "Opening…")));
  const inside = project ? ps.find((p) => p.name === project) : null;
  swap(side, ["now", wait.map((w) => [w.seq, w.times]), ps.map((p) => [p.name, p.n, p.waits]), inside?.agents.map((a) => [a.key, a.state, a.helpers]), Math.floor(Date.now() / 60_000), live.passing.length, cooking(), cookOff()], () => {
    const q = el("div", "panel tight", el("h2", "", "Waiting for you"), ...(wait.length ? wait.slice(0, 6).map((w) => { const b = el("button", "row-btn with-dot", dot(outOf(w)), el("span", "", titleOf(w), el("small", "", `${agentName(w.agent)} in ${w.project}, ${w.held === "asking" ? "asking now" : w.times > 1 ? `asked ${w.times} times` : `asked ${ago(w.t)}`}`))); b.type = "button"; b.onclick = () => pick(w.seq); return b; }) : [el("p", "sub", "Nothing.")]), wait.length > 6 ? btn(`See all ${wait.length}`, "link", () => goTab("waiting")) : null);
    const cook = cookPanel();
    if (!inside) return [q, cook, ps.length ? el("div", "panel tight", el("h2", "", "Projects"), ...ps.map((p) => { const b = el("button", "row-btn", el("span", "line", el("strong", "", p.name), el("span", "sub", plural(p.n, "agent")), p.waits ? el("span", "wait-n", `${p.waits} waiting`) : el("span"))); b.append(el("small", "", names(p))); b.type = "button"; b.onclick = () => goProject(p.name); return b; })) : null];
    const other = live.passing.map((x) => [x.a, x.b]).filter((x) => x.some((k) => inside.agents.some((a) => a.key === k))).map((x) => live.agents.find((a) => x.includes(a.key) && a.project !== inside.name)?.project).filter(Boolean);
    return [q, cook, el("div", "panel tight", el("h2", "", `Agents in ${inside.name}`), ...inside.agents.map((a) => { const from = live.agents.find((x) => x.key === a.parent); return el("div", "row", el("div", "", agentName(a.agent), a.helpers || from ? el("small", "", [a.helpers ? `with ${plural(a.helpers, "helper")}` : "", from ? `started by ${agentName(from.agent)} in ${from.project}` : ""].filter(Boolean).join(", ")) : null), el("span", a.state === "stopped" ? "bad" : a.state === "working" ? "good" : "sub", { stopped: "Stopped", working: "Working", idle: "Idle" }[a.state])); }), other.length ? el("p", "sub", `Passing files with ${[...new Set(other)].join(" and ")}`) : null)];
  });
}

// ---- Let it cook -----------------------------------------------------------------------------------------------------------------
const cooking = () => (lost ? [] : status.work || []).filter((w) => w.until > Date.now());
const cookOff = () => status.frozen || status.company?.cook === false || status.company?.stops.some((x) => !x.agent);
function timeLeft(until) { const m = Math.max(1, Math.ceil((until - Date.now()) / 60_000)), h = Math.floor(m / 60); return h ? `${h} h${m % 60 ? ` ${m % 60} min` : ""} left` : `${m} min left`; }
/** Who works without asking, for how long, and how to let another. */
function cookPanel() {
  const on = cooking(); if (lost || (!on.length && (cookOff() || !live.agents.length))) return null;
  return el("div", "panel tight", el("h2", "", "Let it cook"), ...(on.length ? on.map((w) => row(`${agentName(w.agent)} in ${w.project}`, [el("span", "good", `${timeLeft(w.until)}. `), `${num(w.approved)} approved without asking, ${num(w.waiting)} saved for you.`], btn("End", "", async () => { await post("/work/end", { id: w.id }); toast("Ended. It asks you again from now on."); poll(); }))) : [el("p", "sub", "Too many questions? Let an agent work for a few hours without asking. What needs you is saved.")]), cookOff() ? null : btn(on.length ? "Let another cook…" : "Let it cook…", "", cookSheet));
}
/** It loosens Urd, so this page can't start it: an agent on this computer could press the button too. It says how. */
function cookSheet() {
  const max = typeof status.company?.cook === "number" ? status.company.cook : 16, hours = Math.min(8, max), line = `sudo urd cook ${hours}`, signed = status.phones?.some((p) => p.signed), d = $("dialog");
  const copy = btn("Copy", "", async () => { await navigator.clipboard.writeText(line); copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 2000); });
  d.replaceChildren(el("div", "in", el("div", "line", el("h2", "", "Let it cook"), btn("Close", "link", shutDialog)),
    el("p", "", "Urd stops asking you about one agent in one project until the time you choose. It covers every session there and the helpers they start."),
    el("div", "",
      row("Goes ahead", "Deleting files inside the project (Urd copies them first), running outside the sandbox and stopping Node.js programs."),
      row("Saved for you", "Passwords and keys, sending data out, publishing, administrator access, wiping databases and force pushes. The agent carries on without those."),
      signed ? row("Start it on your phone", "Open Urd there. Beside the agent, tap Let it cook… and choose how long.") : null,
      row(signed ? "Or start it in Terminal" : "Start it in Terminal", [cmd(line), el("br"), "It asks which agent, if there's more than one."], copy)),
    el("p", "small-print", "This page can't start it by itself: an agent on this computer could press the button too. Your fingerprint or password shows it's you.")));
  slideIn(d);
}

// ---- Waiting -----------------------------------------------------------------------------------------------------------
function renderWaiting() {
  const w = waitingList(), n = w.length;
  $("wait-head").textContent = n ? `${NUMBERS[n] || `${n} things`} ${n === 1 ? "is" : "are"} waiting for you` : "Nothing is waiting for you";
  $("wait-sub").textContent = n ? `${n === 1 ? "It hasn't" : "None of these has"} run. Approve on your phone, or say no here.` : "What you didn't answer, and what an agent asks while you let it cook, is saved here and on your phone.";
  swap($("wait-list"), w.map((a) => [a.seq, a.held, a.times]), () => w.map((a) => el("article", "card", el("div", "what", el("h2", "", titleOf(a)), a.why ? el("p", "", `${plain(a.why)}.`) : null, el("pre", "", a.cmd), el("p", "sub", `${agentName(a.agent)} in ${a.project}. ${a.to ? `Goes to ${a.to}. ` : ""}${a.times > 1 ? `Asked ${a.times} times, last` : "Asked"} at ${when(a.t)}.${a.canApprove === false ? " It has to be asked about when it happens." : ""}`)), el("div", "do", el("span", "wait-n", a.held === "asking" ? "Asking now, on your phone" : a.canApprove === false ? "" : "Approve on your phone"), a.held === "asking" ? null : btn("Don't run", "", () => turnDown(a)), btn("Details", "link", () => { goTab("now"); pick(a.seq); })))).map((c, i) => { c.dataset.key = w[i].seq; return c; }));
}

// ---- Last 24 hours -------------------------------------------------------------------------------------------------------
async function loadDay(force) {
  if (!force && day && Date.now() - dayAt < 30_000) return;
  dayAt = Date.now(); const end = Math.ceil(Date.now() / 60_000) * 60_000, edges = Array.from({ length: 145 }, (_, i) => end - (144 - i) * 600_000);
  const d = await api("/activity?edges=" + edges.map((t) => new Date(t).toISOString()).join(",")); const first = !day; day = { ...d, edges }; if (tab === "day") { render(); if (first) showRing(); }
}
function renderDay() {
  loadDay().catch(() => {});
  for (const b of document.querySelectorAll("[data-dview]")) b.setAttribute("aria-pressed", String(b.dataset.dview === dview));
  $("day-tools").hidden = $("day-side").hidden = replaying; $("replay").hidden = !replaying; $("ring-box").hidden = replaying || dview !== "ring"; $("day-list").hidden = replaying || dview !== "list";
  if (!day) return;
  // Saved for you some time in the last day isn't the same as still waiting.
  const open_ = new Set(waitingList().map((h) => h.seq)), notable = day.notable.map((e) => (e.out === "saved" && open_.has(e.seq) ? { ...e, out: "waiting" } : e));
  const all = day.slots.reduce((s, x) => s + total(x), 0), wait = waitingList().length;
  if (replaying) return;
  if (dview === "ring") {
    swap($("ring"), [dayAt, [...open_]], () => { ring($("ring"), { ...day, notable }, { onPick: (e) => pick(e.seq) }); return [...$("ring").childNodes]; });
    swap($("ring-mid"), [wait, day.blocked, all], () => [el("b", "", num(wait)), el("em", "", "waiting for you"), `${num(day.blocked)} blocked`, el("br"), plural(all, "action")]);
    $("ring-note").textContent = `Each bar is ten minutes. ${day.cooks?.length ? "The inner line shows when Let it cook was on." : "Circles needed you, squares were blocked."}`;
  } else swap($("day-list"), [dayAt, [...hist.open], [...open_]], () => {
    const out = [];
    for (let h = 0; h < 24; h++) {
      const a = 144 - (h + 1) * 6, from = day.edges[a], to = day.edges[a + 6], by = new Map(); for (let i = a; i < a + 6; i++) { const s = day.slots[i]; for (let j = 0; j < s.length; j += 2) by.set(s[j], (by.get(s[j]) || 0) + s[j + 1]); }
      const n = [...by.values()].reduce((x, y) => x + y, 0), open = hist.open.has("h" + h), bar = el("i"); bar.style.width = `${Math.min(340, Math.round((n / Math.max(1, all)) * 1800))}px`;
      const its = notable.filter((e) => e.t >= from && e.t < to); if (!n && !its.length) continue;
      out.push(el("div", "hour", el("b", "", clock(from)), bar, el("span", "", plural(n, "action")), btn(open ? "Hide" : "Who did it", "link", () => { open ? hist.open.delete("h" + h) : hist.open.add("h" + h); render(); })), ...its.map((e) => rowOf(e, { time: clock })), ...(open ? [...by].sort((x, y) => y[1] - x[1]).map(([i, v]) => el("div", "who", el("span", "", `${agentName(day.who[i].agent)} in ${day.who[i].project}`), el("span", "", plural(v, "action")))) : []));
    }
    return el("div", "table", ...(out.length ? out : [el("p", "empty", "No agent has done anything in the last 24 hours.")]));
  });
  const side = $("day-side"); if (picked?.tab === "day") return swap(side, ["pick", picked.seq, !!picked.d], () => (picked.d ? detail(picked.d, unpick) : el("div", "panel", "Opening…")));
  swap(side, ["day", dayAt, wait], () => el("div", "panel", el("h2", "big", "Last 24 hours"), el("p", "", `${num(wait)} waiting, ${num(day.blocked)} blocked, ${plural(all, "action")}.`), all ? btn("Replay it", "main", startReplay) : null, el("div", "", ...notable.slice().sort((a, b) => (b.out === "waiting") - (a.out === "waiting") || (b.bait ? 1 : 0) - (a.bait ? 1 : 0) || b.t - a.t).slice(0, 12).map((e) => { const b = el("button", "row-btn with-dot", dot(e.out), el("span", "", titleOf(e), el("small", "", `${when(e.t)}, ${agentName(e.agent)} in ${e.project}. ${RESULT[e.out]}`))); b.type = "button"; b.onclick = () => pick(e.seq); return b; }), day.notable.length > 12 ? btn("See them all in the list", "link", () => { dview = "list"; render(); }) : null), day.more ? el("p", "small-print", `${plural(day.more, "older one")} not shown here. Search for them in History.`) : null));
}
function startReplay() {
  replaying = true; picked = null; render();
  // Skip the empty stretch before the first thing happened.
  const first = Math.max(0, day.slots.findIndex((s) => total(s)) - 1), data = { ...day, edges: day.edges.slice(first), slots: day.slots.slice(first) };
  if (!player) player = new Glass($("replay-map"), { onPick: (a) => { stopReplay(); pick(a.seq); }, onProject: (n) => player.focus(n) });
  player.focus(null); player.replay(data);
  replayControls($("player"), player, data, { on: () => replaying, close: stopReplay, when });
}
function stopReplay() { replaying = false; player?.replay(null); render(); }

// ---- History --------------------------------------------------------------------------------------------------------------
const TRIES = ["deleted", "secrets", "blocked 7d", "agent:cursor", ".env", "root"], PAGE = 50, SESS = 20;
let slots = null, histTurn = 0, slotsShown = null;
const bounds = () => { if (!slots) return {}; const i = hist.rib, a = i === null ? slots.edges[0] : slots.edges[i], b = i === null ? null : slots.edges[i + 1]; return { since: range === "all" && i === null ? "1970-01-01T00:00:00Z" : new Date(a).toISOString(), ...(b ? { until: new Date(b).toISOString() } : {}) }; };
function pageQuery(before) {
  const p = new URLSearchParams({ limit: String(PAGE), ...bounds() }); if (before) p.set("before", before);
  if ($("f-agent").value) p.set("agent", $("f-agent").value); if ($("f-show").value) p.set("show", $("f-show").value); if ($("q").value.trim()) p.set("q", $("q").value.trim()); if ($("f-notes").checked) p.set("notes", "1"); if (hist.tool) p.set("tool", hist.tool);
  if (hist.scope) { p.set("agent", hist.scope.agent); p.set("session", hist.scope.session || ""); p.set("cwd", hist.scope.cwd || ""); }
  return p;
}
async function loadHistory(ribsToo = true) {
  const mine = ++histTurn; if (!histSum) histSum = await api("/summary?since=" + encodeURIComponent(new Date(new Date().setHours(0, 0, 0, 0)).toISOString())); if (ribsToo || !slots) slots = slotsFor(range, histSum.first ? Date.parse(histSum.first) : 0); const b = bounds();
  const jobs = [kind === "all" || $("q").value.trim() ? api("/page?view=1&" + pageQuery(hist.cursors.at(-1))) : Promise.all(Array.from({ length: hist.pages }, (_, i) => api(`/sessions?view=1&since=${encodeURIComponent(b.since)}${b.until ? `&until=${encodeURIComponent(b.until)}` : ""}&offset=${i * SESS}&limit=${SESS}&open=${[...hist.open].join(",")}`)))];
  if (ribsToo) jobs.push(api("/activity?edges=" + slots.edges.map((t) => new Date(t).toISOString()).join(",")), api("/summary?since=" + encodeURIComponent(new Date(slots.edges[0]).toISOString())));
  const [list, act, sm] = await Promise.all(jobs); if (mine !== histTurn) return;
  if (Array.isArray(list)) { hist.sessions = list.flatMap((x) => x.sessions); hist.total = list[0].total; } else { hist.rows = list.actions; hist.understood = list.understood; hist.indexing = list.indexing; fillAgents(list.agents); }
  const fresh = ribsToo && slotsShown !== slots; if (ribsToo) { histData = act; histSum = sm; slotsShown = slots; } hist.v = (hist.v || 0) + 1; render(); if (fresh) showRibs();
}
function fillAgents(list) { const s = $("f-agent"); if (s.options.length === list.length + 1) return; const keep = s.value; s.replaceChildren(new Option("All agents", ""), ...list.map((a) => new Option(agentName(a), a))); s.value = keep; }
function renderHistory() {
  const q = $("q").value.trim(), all = kind === "all" || !!q; if (!slots) { loadHistory().catch((e) => toast(e.message, { bad: true })); return; }
  for (const b of $("range").children) b.setAttribute("aria-pressed", String(b.dataset.range === range)); for (const b of document.querySelectorAll("[data-kind]")) b.setAttribute("aria-pressed", String((b.dataset.kind === "all") === all));
  $("filters").hidden = $("exports").hidden = !all; const words = { today: "today", "7d": "in the last 7 days", "30d": "in the last 30 days", all: "since Urd started" }[range];
  if (histData && histSum) {
    const n = histData.slots.reduce((s, x) => s + total(x), 0), who = histSum.agents.length, where = new Set(histSum.projects).size;
    $("story").textContent = !n ? `No agent did anything ${words}.` : `${plural(n, "action")} by ${who === 1 ? agentName(histSum.agents[0]) : `${who} kinds of agent`} in ${where === 1 ? histSum.projects[0] : `${where} projects`} ${words}. ${num(histData.needed)} needed you, and Urd blocked ${num(histData.blocked)}.${histSum.earlier ? ` ${num(histSum.earlier)} went ahead on an earlier yes.` : ""}`;
    swap($("ribs"), [hist.v, hist.rib], () => { ribs($("ribs"), histData, { ...slots, picked: hist.rib, onPick: (i) => { hist.rib = i; hist.cursors = []; hist.pages = 1; loadHistory(false).catch((e) => toast(e.message, { bad: true })); } }); return [...$("ribs").childNodes]; });
  }
  const watched = (status.watches || []).some((w) => w.query.toLowerCase() === q.toLowerCase());
  swap($("understood"), [q, hist.understood, hist.indexing, hist.rib, hist.scope?.label, hist.tool, watched, range], () => [
    q ? el("p", "", "Searching for ", el("strong", "", hist.understood?.length ? hist.understood.join(", ") : `“${q}”`), hist.indexing ? ". Older entries are still being indexed, so some may be missing." : ".") : null,
    hist.rib !== null ? chip(`Only ${slots.names[hist.rib]}`, () => { hist.rib = null; }) : null, hist.scope ? chip(`Only ${hist.scope.label}, this session`, () => { hist.scope = null; }) : null, hist.tool ? chip("Only alerts", () => { hist.tool = null; $("f-notes").checked = false; }) : null,
    q && !watched ? btn("Alert me when this happens", "small", async () => { const r = await post("/watches/add", { query: q }); toast(`Saved. You'll get an alert on your phone and here when this happens: ${r.watch.label}`); poll(); }) : null ]);
  const box = $("hist-list");
  if (all) swap(box, ["all", hist.v, picked?.seq], () => { const t = el("div", "table", headRow(), ...hist.rows.map((a) => rowOf(a, { on: picked?.seq === a.seq }))); if (!hist.rows.length) t.append(el("div", "empty", el("p", "", hist.cursors.length ? "Nothing older." : `Nothing matches ${words}.`), hist.cursors.length ? null : tries())); return t; });
  else swap(box, ["sessions", hist.v, picked?.seq], () => (hist.sessions.length ? hist.sessions.map(sessionCard) : [el("p", "empty", range === "all" ? "When an agent starts working, its sessions appear here." : `No sessions ${words}. Try a longer time range.`)]));
  swap($("pager"), [all, hist.v, hist.cursors.length], () => (all ? [el("span", "", hist.rows.length ? `Showing ${num(hist.cursors.length * PAGE + 1)} to ${num(hist.cursors.length * PAGE + hist.rows.length)}, newest first` : ""), hist.cursors.length ? btn("Newer", "small", () => { hist.cursors.pop(); return loadHistory(false); }) : null, hist.rows.length === PAGE ? btn("Older", "small", () => { hist.cursors.push(hist.rows.at(-1).seq); return loadHistory(false).then(() => box.scrollIntoView({ block: "start" })); }) : null] : [el("span", "", hist.total ? `Showing ${Math.min(hist.sessions.length, hist.total)} of ${plural(hist.total, "session")}` : ""), hist.sessions.length < hist.total ? btn("Show 20 more sessions", "small", () => { hist.pages++; return loadHistory(false); }) : null]).filter(Boolean));
  const side = $("hist-side");
  if (hist.roll) return; // it draws itself
  if (picked?.tab === "history") return swap(side, ["pick", picked.seq, !!picked.d], () => (picked.d ? detail(picked.d, unpick) : el("div", "panel", "Opening…")));
  swap(side, ["side", status.watches], () => [el("div", "panel", el("h2", "", "Search in your own words"), el("p", "sub", "“Deleted” also finds rm. Add an agent, a project or a number of days."), tries()), status.watches?.length ? el("div", "panel tight", el("h2", "", "Saved searches"), ...status.watches.map((w) => { const b = el("button", "row-btn", w.label); b.type = "button"; b.onclick = () => search(w.query); return b; }), el("p", "small-print", "You get an alert when one of these happens.")) : null]);
}
const chip = (t, clear) => el("p", "", `${t}. `, btn("Show all", "link", () => { clear(); hist.cursors = []; return loadHistory(false); }));
const tries = () => el("div", "tries", ...TRIES.map((t) => btn(t, "", () => search(t))));
let family = new Map();
function sessionCard(x) {
  const ref = { agent: x.agent, session: x.session_id, cwd: x.cwd }, first = Date.parse(x.first_ts), lastT = Date.parse(x.last_ts), k = String(x.last_seq), open = hist.open.has(k), fam = family.get(keyOf(x.agent, x.session_id));
  const parts = [plural(x.calls, "action"), x.asked ? `${num(x.asked)} asked about` : "", x.blocked ? `${num(x.blocked)} blocked` : "", x.undoable ? `${num(x.undoable)} can be undone` : "", fam?.parent ? `started by ${fam.parent}` : "", fam?.kids ? `started ${plural(fam.kids, "agent")}` : ""].filter(Boolean);
  return el("article", "session", el("h2", "", `${agentName(x.agent)} in ${x.name}`, el("span", "", Date.now() - lastT < 90_000 ? `${when(first)} to now` : when(first) === when(lastT) ? when(first) : `${when(first)} to ${sameDay(first, lastT) ? clock(lastT) : when(lastT)}`)), el("p", "", `${parts.join(", ")}.`), ...(x.actions.length ? x.actions.map((a) => rowOf(a, { on: picked?.seq === a.seq })) : [el("p", "sub", "Only everyday actions, like reading and searching files.")]),
    el("div", "acts", x.calls > x.actions.length || open ? btn(open ? "Show only what mattered" : `Show ${x.calls > 200 ? "the last 200" : `all ${num(x.calls)}`} actions`, "link", () => { open ? hist.open.delete(k) : hist.open.add(k); return loadHistory(false); }) : null, btn("See it in Everything", "link", () => { kind = "all"; hist.scope = { ...ref, label: `${agentName(x.agent)} in ${x.name}` }; hist.cursors = []; return loadHistory(false); }), el("span", "grow"), x.undoable ? btn("Roll back…", "", () => { picked = null; hist.roll = k; drawn.delete($("hist-side")); return rollback(ref, $("hist-side"), unpick); }) : null, btn("Stop…", "", () => stopSheet(ref))));
}
/** Search from anywhere: everything, across all time, filtered by the words. */
function search(q) { $("q").value = q; hist.cursors = []; hist.scope = null; hist.rib = null; hist.tool = null; picked = null; if (q) { kind = "all"; range = "all"; } tab = "history"; slots = null; document.title = "Urd: History"; loadHistory().catch((e) => toast(e.message, { bad: true })); }
const csvCell = (v) => { const t = v === null || v === undefined ? "" : String(v); const safe = /^[=+\-@\t\r]/.test(t) ? "'" + t : t; return /[",\n\r]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe; }; // a leading = + - @ could run as a formula
const exportParams = () => { const p = pageQuery(); p.delete("limit"); return p; };
async function csv() {
  const x = await api("/export?" + exportParams()), cols = ["seq", "ts", "agent", "project", "folder", "session", "tool", "what", "explain", "tier", "decision", "rules", "from", "hash"], head = ["Entry", "Time", "Agent", "Project", "Folder", "Session", "Tool", "What", "In plain words", "Risk", "Result", "Rules", "Sent by", "Fingerprint"];
  const a = el("a"); a.href = URL.createObjectURL(new Blob([[head.join(","), ...x.entries.map((e) => cols.map((c) => csvCell(c === "agent" ? agentName(e.agent) : e[c])).join(","))].join("\r\n") + "\r\n"], { type: "text/csv" })); a.download = `urd-${new Date().toISOString().slice(0, 10)}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`Downloaded ${plural(x.entries.length, "entry", "entries")}${x.truncated ? " (the first 10,000)" : ""}.`);
}
async function report() {
  const w = window.open("", "_blank"); // now: browsers block windows opened after waiting for an answer
  if (!w) return toast("Your browser blocked the report window. Allow pop-ups for this page and try again.", { bad: true });
  const d = w.document, T = (tag, text, cls) => { const n = d.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; }; d.body.textContent = "Preparing the report…";
  try {
    const x = await api("/export?" + exportParams()), css = d.createElement("link"); css.rel = "stylesheet"; css.href = `${location.origin}${base}/report.css`; d.head.replaceChildren(css); d.title = "Urd report " + x.generated.slice(0, 10); d.body.replaceChildren();
    const span = { today: ", today", "7d": ", the last 7 days", "30d": ", the last 30 days", all: "" }[range];
    d.body.append(T("h1", "What agents did: Urd's record"), T("p", `Search: ${x.query ? (x.understood.length ? x.understood.join(", ") : x.query) : "everything"}${hist.rib !== null ? `, ${slots.names[hist.rib]}` : span}. ${plural(x.entries.length, "entry", "entries")}${x.truncated ? " (the first 10,000)" : ""}.`), T("p", `Made ${new Date(x.generated).toLocaleString()} from the record on this computer.`));
    d.body.append(x.record.intact ? T("p", `The record was intact when this report was made: all ${num(x.record.entries)} entries in order and unchanged${x.record.keyId ? `, signed with key ${x.record.keyId}` : ""}. Each entry's fingerprint is listed, so it can be checked against the record later.`) : T("p", `Warning: the record has been altered (${x.record.problem}). Entries in this report may not be reliable.`, "bad"));
    const pb = T("button", "Print or save as PDF"); pb.onclick = () => w.print(); const table = T("table"), hr = T("tr"), th = T("thead"), tb = T("tbody"); for (const h of ["#", "When", "Agent", "Project", "What happened", "Result", "Fingerprint"]) hr.append(T("th", h)); th.append(hr);
    for (const e of x.entries) { const tr = T("tr"), what = T("td", e.explain || e.tool), code = T("td"); if (e.what) what.append(T("br"), T("code", e.what.length > 300 ? e.what.slice(0, 297) + "…" : e.what)); if (e.from === "other") what.append(T("div", "Not sent by an agent's hook", "bad")); code.append(T("code", e.hash.slice(0, 16))); tr.append(T("td", String(e.seq)), T("td", new Date(e.ts).toLocaleString([], { dateStyle: "short", timeStyle: "short" })), T("td", agentName(e.agent)), T("td", e.project || ""), what, T("td", { deny: "Blocked", ask: "Asked", pass: "Allowed", allow: "Allowed", recorded: "Noted" }[e.decision] || e.decision), code); tb.append(tr); }
    table.append(th, tb); d.body.append(pb, table);
  } catch (e) { d.body.textContent = "Couldn't make the report: " + e.message; }
}

// ---- Settings and permissions -------------------------------------------------------------------------------------------------
const row = (t, sub, act) => el("div", "row", el("div", "", t, sub ? el("small", "", ...[sub].flat()) : null), act);
const sec = (title, note, rows) => el("section", "set", el("h2", "", title), note ? el("p", "", ...[note].flat()) : null, ...rows);
const cmd = (t) => el("code", "", t);
function renderSettings() {
  const now = Date.now(), s = status;
  swap($("settings"), [s.work, s.trusts, s.grants, s.allowances, s.shadow, s.stops, s.frozen, s.watches, s.phones, s.mode, s.away, s.relayHealth?.ok, (s.unconnected || []).map((u) => u.pid), (s.asRoot || []).length, s.lookout, s.company, record, Math.floor(now / 60_000)], () => {
    const end = (label, path_, body, done) => btn(label, "", async () => { await post(path_, body); toast(done); poll(); }), ended = "Ended. It asks you again from now on.", tag = (t) => el("span", "good", t);
    const can = [
      ...(s.work || []).filter((w) => w.until > now).map((w) => row(`${agentName(w.agent)} in ${w.project}`, [tag("Let it cook. "), `Until ${when(w.until)}${w.push ? ", and it may push to main" : ""}. ${num(w.approved)} approved without asking, ${num(w.waiting)} saved for you.`], end("End", "/work/end", { id: w.id }, ended))),
      ...(s.trusts || []).filter((t) => t.until > now).map((t) => row(`${agentName(t.agent)} in ${t.project}`, [tag("Trusted session. "), `Until ${clock(t.until)}. ${t.used} of ${t.limit} actions approved without asking.`], end("End", "/trust/end", { id: t.id }, ended))),
      ...(s.grants || []).filter((g) => g.until > now).map((g) => row(plain(g.explain), [tag("Approved for a while. "), `${agentName(g.agent)} in ${g.project}, until ${clock(g.until)}.${g.covers ? ` Covers ${plain(g.covers)}.` : ""}`], end("End", "/grants/revoke", { id: g.id }, ended))),
      ...(s.allowances || []).map((a) => row(plain(a.explain), [tag("Always allowed. "), `${agentName(a.agent)} in ${a.project}.${a.covers ? ` Covers ${plain(a.covers)}.` : ""}`], end("Remove", "/allowances/remove", { id: a.id }, "Removed. It will ask you again."))),
    ], timed = (s.grants || []).some((g) => g.until > now);
    const sh = s.shadow && s.shadow.until > now ? s.shadow : null;
    const left = el("div", "", sec("What can run without asking you", "You can end any of these here. Starting one needs your phone, or an administrator password in Terminal.", can.length ? [...can, timed ? end("End everything approved for a while", "/grants/revoke", { id: "all" }, "Ended.") : null].filter(Boolean) : [row("Nothing", "Every risky action asks you.")]),
      s.company ? sec(s.company.name, `This computer has joined ${s.company.name}'s control centre. Its rules can add to yours, not loosen them.`, [
        ...s.company.stops.map((x) => row(`${s.company.name} stopped ${x.label}`, `${x.note ? `"${x.note}" ` : ""}${x.by}, ${ago(Date.parse(x.at))}. Only ${s.company.name} can lift this.`)),
        ...s.company.missing.map((m) => row(`${s.company.name} requires ${m.say}`, [s.company.blocking ? "Agents don't run here until it is. Run " : "Turn it on with ", cmd(m.fix)])),
        s.company.cook === true ? null : row("Let it cook", s.company.cook === false ? `${s.company.name} has turned it off.` : `${s.company.name} allows at most ${s.company.cook} hours.`),
        s.company.shadow ? null : row("Shadow mode", `${s.company.name} has turned it off.`),
      ].filter(Boolean).concat(s.company.stops.length || s.company.missing.length || s.company.cook !== true || !s.company.shadow ? [] : [row("Nothing is stopped", "Everything it requires is on.")])) : null,
      sec("Stopped agents", null, s.frozen ? [row("Every agent is stopped", ["Let them run again from your phone, or with ", cmd("sudo urd resume")])] : s.stops?.length ? s.stops.map((x) => row(x.label.charAt(0).toUpperCase() + x.label.slice(1), ["Let it run again from your phone, or with ", cmd(`sudo urd resume --id ${x.id}`)])) : [row(s.company?.stops.length ? "You haven't stopped anything yourself" : "Nothing is stopped")]),
      sec("Shadow mode", null, [sh ? row("On while Urd learns how you work", [`Until ${when(sh.until)}. ${num(sh.quiet)} everyday actions let through and recorded so far; risky ones still ask. See what it found: `, cmd("urd shadow")], end("End", "/shadow/end", {}, "Ended. Urd asks as usual again.")) : row("Off", ["Lets everyday actions through while Urd learns how you work. Risky ones still ask. Turn it on with ", cmd("sudo urd shadow on")])]));
    const modes = { away: ["Your phone", "Every request goes to your phone. No answer in time means no."], here: ["This computer", "Requests appear where the agent runs. The few that can't be asked there go to your phone."], auto: ["Automatic", `To your phone once you haven't used this computer for a while. Right now: ${s.away && s.phones?.length ? "your phone" : "this computer"}.`] }[s.mode] || ["", ""];
    const right = el("div", "", s.unconnected?.length ? sec("Not checked by Urd", null, s.unconnected.map((u) => row(u.label, ["Quit it, then start it again with ", cmd(u.hint)]))) : null, s.asRoot?.length ? sec("Running as administrator", null, s.asRoot.map((u) => row(u.label, "An agent with administrator rights can switch Urd off. Quit it and start it as yourself."))) : null,
      s.lookout ? sec("Unknown programs", s.lookout.on ? (s.lookout.files.on ? "The lookout is watching for agents Urd doesn't know, and for programs opening your keys or a decoy." : ["The lookout is watching for agents Urd doesn't know. It can't see who opens your files yet. To see why: ", cmd("urd lookout")]) : null, !s.lookout.on ? [row("Nobody is watching for them", ["The lookout spots agents that aren't connected to Urd. Turn it on with ", cmd("sudo urd lookout on")])] : s.lookout.programs.length ? s.lookout.programs.map((p) => row(p.name, [`${p.what}${p.startedBy ? `. Started by ${p.startedBy}` : ""}. `, p.state === "stopping" ? "Stopping it now." : p.stoppable ? "Stop it from your phone, or with " : "Quit it yourself: Urd doesn't stop system programs.", p.state !== "stopping" && p.stoppable ? cmd(`sudo urd lookout stop ${p.run}`) : ""])) : [row("None right now", "You get an alert when one appears.")]) : null,
      sec("Where requests go", null, [row(modes[0], [modes[1], el("br"), "Change it on your phone, or with ", cmd("urd here"), ", ", cmd("urd away"), " or ", cmd("urd auto")])]),
      sec("Paired phones", null, s.phones?.length ? s.phones.map((p) => row(p.name, p.signed ? "Every Approve is signed with its fingerprint, and checked on this computer." : "Its answers aren't signed with a fingerprint. Pair it again to turn that on: sudo urd pair")) : [row("No phone yet", ["Pair one to answer from anywhere: ", cmd("sudo urd pair")])]),
      sec("Saved searches", s.watches?.length ? ["You get an alert when one of these happens. Remove one from your phone, or with ", cmd("sudo urd watch remove ID")] : null, s.watches?.length ? s.watches.map((w) => row(w.label, `ID ${w.id}`, btn("Search", "", () => search(w.query)))) : [row("None yet", "Search in History, then choose Alert me when this happens.")]),
      sec("The record", null, [record ? row(el("span", record.ok ? "good" : "bad", record.ok ? "Intact" : "Altered"), record.ok ? `All ${plural(record.count, "entry", "entries")} are in order${record.signed ? ", and signed by Urd" : ""}.` : `${record.problems?.[0] || "An entry doesn't match"}. Run urd verify for details.`) : row("Checking…")]));
    return [left, right];
  });
}

// ---- Stopping ---------------------------------------------------------------------------------------------------------------------
async function endRunning(b) { b.disabled = true; b.textContent = "Ending…"; try { const r = await post("/end-running"); if (!r.found) toast("Nothing was still running."); setTimeout(poll, 2500); } finally { setTimeout(() => { if (b.isConnected) { b.disabled = false; b.textContent = "End"; } }, 13000); } }
function stopSheet(ref) {
  const d = $("dialog"), say = el("div"), too = el("input", "sw"); say.setAttribute("aria-live", "polite"); too.type = "checkbox"; too.setAttribute("role", "switch"); too.id = "end-too";
  const also = el("label", "row", el("div", "", "Also end what's running", el("small", "", "Otherwise a command that had already started carries on. Ending it can leave work half done.")), too), ends = () => (too.checked ? { end: true } : {});
  const stop = (label, body, words) => btn(label, "danger", async (b) => { b.disabled = true; try { await post("/stop", { ...body, ...ends() }); say.replaceChildren(el("p", "", el("strong", "", `Stopped ${words}. `), too.checked ? "Nothing new they ask for will run, and what was running is being ended." : "Nothing new they ask for will run. A command that had already started carries on.")); b.textContent = "Stopped"; poll(); } catch (e) { b.disabled = false; throw e; } });
  const all = el("button", "stop-all", "Stop every agent"); all.type = "button"; all.onclick = async () => { all.disabled = true; try { await post("/freeze", ends()); shutDialog(); toast(too.checked ? "Every agent is stopped, and what was running is being ended." : "Every agent is stopped."); poll(); } catch (e) { all.disabled = false; toast(e.message, { bad: true }); } };
  const line = (t, sub, b) => el("div", "row", el("div", "", t, el("small", "", sub)), b), rows = [];
  if (ref) {
    const name = agentName(ref.agent), proj = folderName(ref.cwd);
    if (ref.session) rows.push(line("This session only", "Other work by the same agent carries on.", stop("Stop", { scope: "session", agent: ref.agent, session: ref.session, cwd: ref.cwd }, "that session")), line("This session and every agent it started", "Also any agent it starts later.", stop("Stop", { scope: "family", agent: ref.agent, session: ref.session, cwd: ref.cwd }, "that session and its agents")));
    if (ref.agent) rows.push(line(`${name}, everywhere`, "Every session of this agent.", stop("Stop", { scope: "agent", agent: ref.agent }, name)));
    if (ref.cwd) rows.push(line(`Every agent in ${proj}`, "Agents in other projects carry on.", stop("Stop", { scope: "project", cwd: ref.cwd }, `every agent in ${proj}`)));
  } else {
    const keys = new Set(live.agents.map((a) => a.key));
    for (const a of live.agents.filter((x) => !(x.parent && keys.has(x.parent)))) { const kids = live.agents.filter((x) => { let k = x, n = 0; while (k?.parent && n++ < 20) { if (k.parent === a.key) return true; k = live.agents.find((y) => y.key === k.parent); } return false; }).length, h = kids + a.helpers; rows.push(line(`${agentName(a.agent)} in ${a.project}`, `${h ? `with ${plural(h, "helper")} it started, ` : ""}last active ${ago(a.last)}`, a.state === "stopped" ? el("span", "bad", "Stopped") : stop("Stop", { scope: "family", agent: a.agent, session: a.session, cwd: a.cwd }, `${agentName(a.agent)} in ${a.project}${h ? " and its helpers" : ""}`))); }
    if (!rows.length) rows.push(el("p", "sub", "No agent has worked in the last half hour. You can still stop every agent, so nothing starts."));
  }
  d.replaceChildren(el("div", "in", el("div", "line", el("h2", "", ref ? `Stop ${agentName(ref.agent)}` : "Stop which agents?"), btn("Close", "link", shutDialog)), status.frozen ? el("p", "bad", "Every agent is already stopped.") : all, el("div", "", status.frozen ? null : also, ...rows), say, el("p", "small-print", "To let them run again, use your phone, or ", cmd("sudo urd resume"), " in Terminal.")));
  slideIn(d);
}
function slideIn(d) {
  if (!d.open) { d.showModal(); glass.rest(500); run(d, [{ transform: "translateX(110%)" }, { transform: "none" }], spring(300, 28)); arrive(d.querySelectorAll(".row"), { from: "translateX(34px)", gap: 32, wait: 70 }); }
}
/** The panel slides out the way it came; nothing waits for it. */
function shutDialog() { const d = $("dialog"); if (!d.open || d.dataset.going) return; if (!moving()) return d.close(); d.dataset.going = "1"; const end = () => { delete d.dataset.going; d.close(); }; run(d, [{ transform: "none" }, { transform: "translateX(112%)" }], { ms: 190, easing: "cubic-bezier(.4,0,.9,.6)" }).finished.then(end, end); }

// ---- Keeping it current ------------------------------------------------------------------------------------------------------------------
function render() {
  for (const t of ["now", "waiting", "day", "history", "settings"]) { $(`tab-${t}`).hidden = t !== tab; const b = document.querySelector(`[data-tab="${t}"]`); t === tab ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"); }
  const n = waitingList().length, count = live.agents.reduce((s, a) => s + 1 + a.helpers, 0), stopped = live.agents.filter((a) => a.state === "stopped").reduce((s, a) => s + 1 + a.helpers, 0); $("n-waiting").textContent = n || "";
  $("state").className = `state ${lost ? "lost" : status.frozen || stopped ? "stopped" : "ok"}`;
  $("state-text").textContent = lost ? "Can't reach Urd" : status.frozen ? "All agents stopped" : count ? `Urd is checking ${plural(count - stopped, "agent")}${stopped ? `, ${stopped} stopped` : ""}` : "Urd is on";
  $("btn-stop").hidden = lost; $("btn-stop").textContent = replaying && tab === "day" ? "Stop agents now" : "Stop agents…"; tickState();
  ({ now: renderNow, waiting: renderWaiting, day: renderDay, history: renderHistory, settings: renderSettings })[tab]();
}
function tickState() {
  const s = Math.max(0, Math.round((Date.now() - heardAt) / 1000)); $("state-sub").textContent = !heardAt ? "" : lost ? `Last heard from ${ago(lostSince)}` : `Updated ${s < 1 ? "just now" : `${s} sec ago`}`;
  const total_ = (status.approvalWaitSeconds || 120) * 1000; for (const e of document.querySelectorAll("[data-until]")) { const left = Math.max(0, e.dataset.until - Date.now()), sec_ = Math.ceil(left / 1000); if (e.className === "time") e.style.width = `${Math.min(100, (left / total_) * 100)}%`; else e.textContent = `${Math.floor(sec_ / 60)}:${String(sec_ % 60).padStart(2, "0")}`; }
}
function goTab(t) { const d = TABS.indexOf(t) - TABS.indexOf(tab); if (replaying) { replaying = false; player?.replay(null); } if (t !== tab) { picked = null; hist.roll = null; } tab = t; document.title = `Urd: ${{ now: "Now", waiting: "Waiting", day: "Last 24 hours", history: "History", settings: "Settings" }[t]}`; if (t === "history") { slots = null; } render(); entered(d); }
// ---- Movement: what moves when. All of it is in motion.js, and nothing waits for it -----------------------------------------------------
const TABS = ["now", "waiting", "day", "history", "settings"], showRing = () => run($("ring").firstElementChild, [{ transform: "rotate(-70deg) scale(.88)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(130, 19)), showRibs = () => document.querySelectorAll("#ribs .bar").forEach((n, i) => run(n, [{ transform: "scaleY(0)" }, { transform: "none" }], spring(260, 19), { delay: Math.min(420, i * 14) }));
function entered(d) {
  if (!d) return; glass.rest(420);
  run($(`tab-${tab}`), [{ transform: `translateX(${d > 0 ? 34 : -34}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], spring(420, 36));
  if (tab === "waiting") arrive($("wait-list").children, { gap: 40 }); if (tab === "settings") arrive(document.querySelectorAll("#settings .set"), { gap: 34, wait: 40 }); if (tab === "day" && day) showRing(); if (tab === "history" && histData) showRibs();
}
for (const s of document.querySelectorAll(".seg")) pill(s, { drag: s.id !== "crumbs" });
$("q").addEventListener("focus", () => run(document.querySelector(".findglass"), [{ transform: "scaleX(.86)" }, { transform: "none" }], spring(330, 22)));
press(document.body, ".btn, .tr, .row-btn, .stop-all");
let polling = false;
async function poll() {
  if (polling) return; polling = true;
  try {
    const [l, st, al] = await Promise.all([api(`/live?after=${lastSeq}`), api("/status"), api(`/page?tool=Alert&limit=20&since=${encodeURIComponent(new Date(Date.now() - 86_400_000).toISOString())}`)]);
    const cut = Date.now() - 10 * 60_000; live = l; status = st; alerts = al.entries; const had = lastSeq; lastSeq = Math.max(lastSeq, l.last);
    recent = [...l.actions.slice().reverse(), ...recent].filter((a) => a.t > cut).slice(0, 200); heardAt = Date.now(); lost = false;
    // A blocked decoy stays at the glass until you've seen the alert; other blocks leave after a minute.
    const held = l.held.filter((h) => !turning.has(h.seq) && (h.held !== "blocked" || h.bait || Date.now() - h.t < 60_000));
    glass.setWorld({ projects: l.projects, agents: l.agents, held, passing: l.passing, unchecked: (st.unconnected || []).map((u) => u.label), waitMs: (st.approvalWaitSeconds || 120) * 1000, lost: false }); glass.push(l.actions);
    render(); if (tab === "history" && l.actions.length && had && !hist.cursors.length && !picked && !hist.roll && range === "today" && Date.now() - (hist.at || 0) > 15_000) { hist.at = Date.now(); loadHistory().catch(() => {}); }
  } catch { if (!lost) { lost = true; lostSince = heardAt || Date.now(); glass.setWorld({ lost: true }); render(); } }
  finally { polling = false; }
}
// Checking a big record takes a while: wait 20 times as long as it took before the next one.
async function verify() {
  const t = performance.now();
  try { record = await api("/verify"); if (tab === "settings") render(); } catch { /* shown by poll */ }
  setTimeout(verify, Math.max(30_000, 20 * (performance.now() - t)));
}
async function lineage() { try { const m = new Map(), walk = (t, parent) => { m.set(keyOf(t.agent, t.session), { parent, kids: t.children.length }); for (const c of t.children) walk(c, t.label); }; for (const t of (await api("/lineage")).trees) walk(t, null); family = m; } catch { /* only extra words */ } }

for (const b of document.querySelectorAll("[data-tab]")) b.onclick = () => goTab(b.dataset.tab);
for (const b of document.querySelectorAll("[data-view]")) b.onclick = () => { if (view === b.dataset.view) return; view = b.dataset.view; glass.rest(300); render(); view === "map" ? run($("map"), [{ transform: "scale(.93)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(260, 24)) : arrive(document.querySelectorAll("#now-list .table > *")); };
for (const b of document.querySelectorAll("[data-dview]")) b.onclick = () => { if (dview === b.dataset.dview) return; dview = b.dataset.dview; render(); dview === "ring" ? showRing() : arrive(document.querySelectorAll("#day-list .table > *")); };
const reload = () => loadHistory().catch((e) => toast(e.message, { bad: true }));
for (const b of $("range").children) b.onclick = () => { range = b.dataset.range; hist.rib = null; hist.cursors = []; hist.pages = 1; reload(); };
for (const b of document.querySelectorAll("[data-kind]")) b.onclick = () => { kind = b.dataset.kind; if (kind === "sessions") { $("q").value = ""; hist.scope = null; hist.tool = null; } hist.cursors = []; reload(); };
for (const id of ["f-agent", "f-show", "f-notes"]) $(id).onchange = () => { hist.cursors = []; reload(); };
$("btn-csv").onclick = () => csv().catch((e) => toast(e.message, { bad: true })); $("btn-report").onclick = report; $("btn-stop").onclick = () => stopSheet();
$("btn-pause").onclick = () => { glass.paused = !glass.paused; $("btn-pause").textContent = glass.paused ? "Play map" : "Pause map"; };
let typing; $("q").onkeydown = (e) => { if (e.key === "Enter") { clearTimeout(typing); search($("q").value.trim()); } }; $("q").oninput = () => { clearTimeout(typing); if (tab === "history") typing = setTimeout(() => search($("q").value.trim()), 350); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && picked && !$("dialog").open) unpick(); if (e.key !== "/" || e.metaKey || e.ctrlKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "")) return; e.preventDefault(); $("q").focus(); });
$("dialog").onclick = (e) => { if (e.target === $("dialog")) shutDialog(); };
$("dialog").addEventListener("cancel", (e) => { e.preventDefault(); shutDialog(); });

goTab("now"); poll().then(verify).then(lineage);
setInterval(poll, 3000); setInterval(tickState, 1000); setInterval(lineage, 30_000);
