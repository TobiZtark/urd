// The Urd phone app. Everything sensitive is encrypted on this phone before it
// leaves, and decrypted here when it arrives; the relay only carries ciphertext.
// Text from the computer is always shown with textContent, never as HTML.
import * as uc from "/urd-crypto.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
/** The daily summary, in parts: the one thing to know, the numbers, then short lists. */
function digestParts(dg) {
  const d = dg.day;
  if (!d || !Array.isArray(d.numbers)) return [el("p", "pre", dg.text)]; // from an Urd before 0.32.1
  const num = (x) => Number(x || 0).toLocaleString();
  const out = [el("p", "head", d.headline)];
  if (dg.say) out.push(el("p", "say", dg.say));
  const grid = el("dl", "nums");
  for (const x of d.numbers) {
    const cell = el("div");
    cell.append(el("dt", "", x.label), el("dd", "", num(x.n)));
    grid.append(cell);
  }
  out.push(grid);
  const list = (title, items, more, folded) => {
    if (!items || !items.length) return;
    const ul = el("ul");
    for (const [text, side, sub] of items) {
      const li = el("li");
      const words = el("span", "", text);
      if (sub) words.append(el("small", "", sub));
      li.append(words);
      if (side) li.append(el("b", "", side));
      ul.append(li);
    }
    if (more) ul.append(el("li", "more", `and ${num(more)} more`));
    if (!folded) return out.push(el("h3", "", title), ul);
    const box = el("details");
    box.append(el("summary", "", title), ul);
    out.push(box);
  };
  const times = (word) => (x) => [x.text, x.count > 1 ? `${num(x.count)} ${word}` : ""];
  list("Worth a look", (d.look || []).map(times("alerts")), d.lookMore);
  list("What Urd blocked", (d.blocked || []).map(times("times")), d.blockedMore, true);
  list("Where they worked", (d.places || []).map((p) => [p.project, num(p.calls), p.agents]), d.placesMore, true);
  if (d.secrets && d.secrets.length) {
    const box = el("details");
    box.append(el("summary", "", "After reading passwords or keys"), ...d.secrets.map((t) => el("p", "", t)));
    out.push(box);
  }
  return out;
}
const views = ["unpaired", "pairing", "verify", "main"];
function show(view) {
  for (const v of views) $(`view-${v}`).hidden = v !== view;
  $("dock").hidden = view !== "main";
}
function error(msg) {
  $("error").textContent = msg || "";
  $("error").hidden = !msg;
}
let shownStops = 0;
function note(text, danger) {
  $("control-note").textContent = text || "";
  $("control-note").hidden = !text;
  $("control-note").className = "note" + (danger ? " bad" : "");
}
const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
};
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// --- Storage (IndexedDB keeps the private key as a non-extractable CryptoKey) ---
const DB = "urd";
function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function get(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction("kv").objectStore("kv").get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function set(key, value) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
async function clearAll() {
  const db = await idb();
  return new Promise((resolve) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").clear();
    tx.oncomplete = () => resolve();
  });
}

// state: { phoneId, phoneToken, deviceId, devicePubkey, myPub, confirmed, lastId, frozen, status, fpCred }
let state = null;
let key = null;
const approvals = new Map();
const answered = new Set();
let pending = null; // "stopping" | "resuming" while waiting for the computer
// Search: the record stays on your computer, so the question goes there and the answer comes back.
const search = { id: null, q: "", rows: [], said: "", more: false, waiting: false };
let pendingTimer = null;
let online = false;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "content-type": "application/json", ...(state?.phoneToken ? { authorization: `Bearer ${state.phoneToken}` } : {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// --- Pairing ---
async function pair(code, without = false) {
  error("");
  $("btn-pair-without").hidden = true;
  $("btn-pair").disabled = true;
  try {
    // First, while the tap still counts: a key held by this phone's fingerprint or face reader.
    // Every Approve will be signed with it, and your computer checks the signature.
    const made = without ? {} : await makeSigningKey();
    if (made.problem) {
      // Say so: a phone paired without it looks the same, but your computer can't check its answers.
      error(`${made.problem} Nothing is paired yet: tap Pair to try again.`);
      $("btn-pair").disabled = false;
      $("btn-pair-without").hidden = false;
      return;
    }
    const fp = made.id ? made : null;
    const kp = await uc.generateKeyPair(false);
    const myPub = await uc.exportPublic(kp.publicKey);
    const name = /iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : /Android/.test(navigator.userAgent) ? "Android phone" : "Phone";
    const r = await api(`/v1/pair/${code}`, { method: "POST", body: JSON.stringify({ pubkey: myPub, name, ...(fp ? { fp } : {}) }) });
    await set("privateKey", kp.privateKey);
    state = { phoneId: r.phoneId, phoneToken: r.phoneToken, deviceId: r.deviceId, devicePubkey: r.devicePubkey, myPub, confirmed: false, lastId: 0, signKey: fp ? fp.id : null, signPub: fp ? fp.key : "" };
    await set("state", state);
    $("verify-code").textContent = await uc.verificationCode(myPub, r.devicePubkey, fp ? fp.key : "");
    history.replaceState(null, "", "/");
    show("verify");
  } catch (e) {
    error(e.message);
    $("btn-pair").disabled = false;
  }
}

// --- Main ---
async function start() {
  key = await uc.sessionKey(await get("privateKey"), state.devicePubkey);
  $("phone-info").textContent = `This phone: ${state.phoneId}. Computer: ${state.deviceId}.`;
  show("main");
  setupNotifications();
  setupFingerprint();
  render();
  reply("command", { type: "hello" }).catch(() => {});
  await poll();
  setInterval(() => document.visibilityState === "visible" && poll(), 3000);
  setInterval(render, 1000); // countdowns
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && poll());
}

let deviceCheckedAt = 0;
let computerSilentFor = 0;
let computerStopped = false;

async function poll() {
  try {
    const r = await api(`/v1/phone/messages?after=${state.lastId || 0}`);
    for (const m of r.messages) {
      state.lastId = Math.max(state.lastId || 0, m.id);
      try {
        handle(await uc.open(key, m.kind, m.blob));
      } catch {
        // Not for us, or altered in transit: ignore it.
      }
    }
    await set("state", state);
    online = true;
    // When your computer last checked in with the relay (every few seconds while Urd runs).
    if (Date.now() - (deviceCheckedAt || 0) > 30_000) {
      deviceCheckedAt = Date.now();
      const d = await api("/v1/phone/device").catch(() => null);
      if (d && d.lastSeen) computerSilentFor = Math.max(0, d.now - d.lastSeen);
      computerStopped = !!(d && d.stoppedAt);
    }
  } catch {
    online = false;
  }
  render();
}

function handle(msg) {
  if (msg.type === "approval") {
    if (!answered.has(msg.id)) approvals.set(msg.id, msg);
  } else if (msg.type === "resolved") {
    if (msg.result === "moved" && approvals.has(msg.id)) note("Moved to your computer: it's asked there now.");
    approvals.delete(msg.id);
  } else if (msg.type === "alert") {
    state.alerts = [{ text: msg.text, at: msg.at, kind: msg.kind, agent: msg.agent, cwd: msg.cwd, session: msg.session, host: msg.host }, ...(state.alerts || [])].slice(0, 10);
  } else if (msg.type === "result") {
    if (msg.requestId !== search.id) return; // an answer to an older search
    search.waiting = false;
    if (msg.error) { search.said = `Your computer couldn't search: ${msg.error}`; return; }
    search.rows.push(...(msg.entries || []));
    search.more = !!msg.more;
    const read = msg.understood && msg.understood.length ? msg.understood.join(" · ") : `“${search.q}”`;
    search.said = `${search.rows.length ? "" : "Nothing found for "}${read}${msg.indexing ? ". Older entries are still being indexed" : ""}.`;
  } else if (msg.type === "digest") {
    state.digest = { text: msg.text, by: msg.by, at: msg.at, day: msg.day, say: msg.say };
  } else if (msg.type === "status") {
    const was = pending;
    state.frozen = !!msg.frozen;
    state.status = msg;
    if (was === "resuming" && !msg.frozen) {
      note(msg.already
        ? "Agents weren't stopped, so nothing changed."
        : "Your computer confirmed: agents can run again. They don't continue on their own. Send your agent a new prompt to carry on.");
    } else if (was === "stopping" && msg.frozen) {
      note("Your computer confirmed: all agents are stopped.", true);
    }
    if ((was === "resuming" && !msg.frozen) || (was === "stopping" && msg.frozen)) {
      pending = null;
      clearTimeout(pendingTimer);
    }
  }
}

// --- Rendering ---
const AGENTS = { "claude-code": "Claude Code", cursor: "Cursor", antigravity: "Antigravity", opencode: "OpenCode", codex: "Codex", copilot: "GitHub Copilot CLI", gemini: "Gemini CLI" };
const agentName = (a) => AGENTS[a] || (a && a.startsWith("mcp:") ? `MCP server "${a.slice(4)}"` : a || "An agent");
const projectOf = (cwd) => (cwd ? cwd.split("/").filter(Boolean).pop() : "a project");
const plain = (t) => (t || "").replace(/\.$/, "");

function render() {
  if ($("view-main").hidden) return;
  const st = state.status || {};
  const g = st.glance || { calls: 0, asked: 0, blocked: 0, working: [], decisions: [] };
  const now = Date.now();
  for (const [id, a] of approvals) if (a.expires < now) approvals.delete(id);
  const stops = st.stops || [];
  const decoy = (state.alerts || []).some((x) => x.kind === "bait" && now - x.at < 3_600_000);

  // Urd checks in every few seconds while it runs. Silence for minutes means the computer is asleep,
  // off, offline, or Urd was stopped.
  const silent = online && (computerStopped || computerSilentFor > 5 * 60_000);
  const silentFor = computerSilentFor < 3_600_000 ? `${Math.round(computerSilentFor / 60_000)} min` : `${Math.round(computerSilentFor / 3_600_000)} h`;
  $("conn").textContent = !online ? "Offline" : computerStopped ? "Urd was stopped on your computer" : silent ? `Computer last seen ${silentFor} ago` : pending ? "Waiting for your computer" : "Connected";
  $("conn").className = "conn " + (online && !silent ? "ok" : "bad");

  // Status at a glance
  const working = g.working || [];
  let title, sub;
  if (state.frozen) [title, sub] = ["All agents stopped", "Nothing runs until you let them run again."];
  else if (decoy) [title, sub] = ["A decoy was touched", "An agent tried to use decoy credentials. Read the alert below."];
  else if (approvals.size) [title, sub] = [approvals.size === 1 ? "1 thing needs you" : `${approvals.size} things need you`, "An agent is waiting for your answer."];
  else if (working.length) [title, sub] = [working.length === 1 ? "1 agent working" : `${working.length} agents working`, working.map((w) => `${agentName(w.agent)} in ${w.project}`).join(", ") + "."];
  else [title, sub] = ["All quiet", st.glance ? "No agent has done anything in the last 15 minutes." : "Waiting to hear from your computer…"];
  if (!state.frozen && stops.length) sub += ` ${stops.length === 1 ? "1 stop is" : `${stops.length} stops are`} in place.`;
  $("hero-state").textContent = title;
  $("hero-sub").textContent = sub;
  $("hero-state").parentElement.className = "status" + (state.frozen || decoy ? " stopped" : approvals.size ? " needs" : "");
  $("st-calls").textContent = g.calls ?? 0;
  $("st-asked").textContent = g.asked ?? 0;
  $("st-blocked").textContent = g.blocked ?? 0;
  const mode = st.mode || "auto";
  for (const b of document.querySelectorAll(".modes button")) {
    b.classList.toggle("on", b.dataset.mode === mode);
    b.setAttribute("aria-checked", String(b.dataset.mode === mode));
  }
  $("mode-help").textContent =
    mode === "here" ? "Requests appear on your computer's screen. A few can't be asked there (Claude Code in auto or bypass mode, some of Cursor's, urd run agents, MCP tools): those still come here, and say why."
    : mode === "away" ? "Requests come to this phone. If you don't answer in time, the answer is no."
    : `Requests come to this phone once you haven't used your computer for a while. Right now they go to ${st.away ? "this phone" : "your computer"}.`;

  // Needs you now
  $("sec-waiting").hidden = approvals.size === 0;
  // Cards are built once and kept: only their countdowns change each second, so what you opened stays open.
  for (const id of cards.keys()) if (!approvals.has(id)) cards.delete(id);
  const shown = [...approvals.values()].map((a) => {
    let c = cards.get(a.id);
    if (!c) cards.set(a.id, (c = approvalCard(a)));
    c.tick(now);
    return c.card;
  });
  const box = $("approvals");
  if (shown.length !== box.children.length || shown.some((c, i) => box.children[i] !== c)) box.replaceChildren(...shown);

  // Worth a look
  const alerts = state.alerts || [];
  $("sec-alerts").hidden = !alerts.length;
  $("alerts").replaceChildren(...alerts.map((x, i) => {
    const acts = [];
    // An agent Urd isn't connected to can't be stopped by Urd; the alert says how to connect it.
    if (x.agent && x.kind !== "unconnected") acts.push(button("Stop this agent", "", () => openStopSheet({ agent: x.agent, session: x.session, cwd: x.cwd })));
    if (x.kind === "new-domain" && x.host) acts.push(button("This site is fine", "", () => command({ type: "trust-site", host: x.host }, `${x.host} won't raise alerts again.`).then(() => dismiss(i))));
    acts.push(button("Dismiss", "", () => dismiss(i)));
    return row(x.kind === "bait" ? "!" : "!", x.kind === "bait" ? "no" : "waits", x.text, ago(x.at), acts);
  }));

  // Agents running without Urd
  const unchecked = st.unconnected || [];
  $("sec-unchecked").hidden = !unchecked.length;
  $("unchecked").replaceChildren(...unchecked.map((u) =>
    row("!", "waits", `${u.label} isn't checked by Urd`, `Running since ${ago(Date.parse(u.since))}. To check it, quit it and start it on your computer with: ${u.hint}`)));

  // Stopped. Once the computer confirms a new stop, the "Stop sent" note has done its job.
  if (stops.length > shownStops && $("control-note").textContent.startsWith("Stop sent")) note("");
  shownStops = stops.length;
  $("sec-stops").hidden = !stops.length;
  $("stops").replaceChildren(...stops.map((x) =>
    row("■", "no", `${x.label.charAt(0).toUpperCase()}${x.label.slice(1)}`, `Stopped ${ago(Date.parse(x.at))}`, [
      button("Let it run again", "", async () => {
        if (!(await confirmIdentity())) return;
        await command({ type: "unstop", id: x.id }, "It can run again. Send the agent a new prompt to carry on.");
      }),
    ])));

  // Working without asking: where it's on, and where it could be.
  const work = (st.work || []).filter((x) => x.until > now);
  const could = (st.workable || []).filter((r) => !work.some((w) => w.agent === r.agent && (r.cwd === w.cwd || r.cwd.startsWith(w.cwd + "/")))).slice(0, 4);
  $("sec-work").hidden = !(work.length || could.length) || !!state.frozen;
  $("work").replaceChildren(
    ...work.map((x) =>
      row("✓", "ok", `${agentName(x.agent)} in ${x.project}`, `Working without asking until ${clock(x.until)}${x.push ? ", and it may push to main" : ""}. ${x.approved} approved so far, ${x.waiting} saved for you.`, [button("End now", "", () => command({ type: "work-end", id: x.id }, "Ended. A summary is on its way."))])),
    ...could.map((r) =>
      row("·", "ok", `${agentName(r.agent)} in ${r.project}`, "Asks you about risky actions.", [button("Let it cook…", "", () => openWorkSheet(r, r.cwd))])));

  // What was saved for you while an agent worked. Nothing here runs by itself.
  const saved = st.skipped || [];
  $("sec-skipped").hidden = !saved.length;
  $("skipped").replaceChildren(...saved.map((x) => {
    const r = row("?", "waits", plain(x.explain), `${agentName(x.agent)} in ${x.project}, ${ago(x.at).toLowerCase()}${x.times > 1 ? `, tried ${x.times} times` : ""}. ${x.why}.${x.canApprove ? "" : " It has to be asked about when it happens."}`, [
      ...(x.canApprove ? [button("Approve", "", async () => {
        if (!(await confirmIdentity())) return;
        await command({ type: "work-allow", id: String(x.seq) }, "Approved. Tell the agent to try it again.");
      })] : []),
      button("Remove", "", () => command({ type: "work-dismiss", id: String(x.seq) }, "Removed. It stays in the record.")),
    ]);
    if (x.what) r.querySelector(".line > div").append(el("code", "", x.what));
    return r;
  }));

  // Trusted sessions: what they've approved so far, and a way to end each one.
  const trusts = (st.trusts || []).filter((x) => x.until > now);
  $("sec-trusts").hidden = !trusts.length;
  $("trusts").replaceChildren(...trusts.map((x) =>
    row("✓", "ok", `${agentName(x.agent)} in ${x.project}`, `${x.plan ? `Working on its plan (#${x.plan}). ` : ""}Trusted until ${clock(x.until)}. ${x.used} of ${x.limit} actions approved so far.`, [button("End now", "", () => command({ type: "end-trust", id: x.id }, "Ended. A list of what it approved is on its way."))])));

  // Shadow mode: everyday actions let through and recorded while Urd learns how you work.
  const sh = st.shadow && st.shadow.until > now ? st.shadow : null;
  $("sec-shadow").hidden = !sh;
  if (sh) $("shadow").replaceChildren(
    row("◐", "ok", "Shadow mode is on", `Until ${clock(sh.until)}. ${sh.quiet} everyday action${sh.quiet === 1 ? "" : "s"} let through and recorded so far. Risky actions still ask; dangerous ones are still blocked.`, [button("End now", "", () => command({ type: "end-shadow" }, "Ended. Urd asks as usual again, and a summary is on its way."))]));

  // Approved for a while / always
  const grants = (st.grants || []).filter((x) => x.until > now);
  $("sec-grants").hidden = !grants.length;
  $("grants").replaceChildren(...grants.map((x) =>
    row("✓", "ok", plain(x.explain), `${x.covers ? `Covers ${x.covers}. ` : ""}${agentName(x.agent)} in ${x.project}, until ${clock(x.until)}`, [button("End now", "", () => command({ type: "revoke", grantId: x.id }, "Ended."))])));
  const allow = st.allowances || [];
  $("sec-allow").hidden = !allow.length;
  $("allow").replaceChildren(...allow.map((x) =>
    row("✓", "ok", plain(x.explain), `${x.covers ? `Covers ${x.covers}. ` : ""}${agentName(x.agent)} in ${x.project}`, [button("Remove", "", () => command({ type: "remove-allowance", id: x.id }, "Removed. It will ask you again."))])));

  // Daily summary, shown for a day
  const dg = state.digest;
  const showDigest = dg && now - dg.at < 86_400_000;
  $("sec-digest").hidden = !showDigest;
  if (showDigest) {
    const box = $("digest");
    // Drawn once per summary: redrawing would close the parts you've opened.
    if (box.dataset.at !== String(dg.at)) {
      box.dataset.at = String(dg.at);
      box.replaceChildren(...digestParts(dg), el("p", "s"));
    }
    box.lastElementChild.textContent = `${dg.by === "claude" ? "Written by Claude from masked summaries, with the numbers from Urd's record" : "Written by Urd"}, ${ago(dg.at)}.`;
  }

  // Recent decisions
  const decisions = g.decisions || [];
  if (decisions.length) {
    $("decisions").replaceChildren(...decisions.map((d) => {
      const ok = /^approved/.test(d.outcome), risky = /may have run/.test(d.outcome);
      return row(risky ? "!" : ok ? "✓" : "✕", risky ? "waits" : ok ? "ok" : "no", plain(d.explain), `${d.outcome.charAt(0).toUpperCase()}${d.outcome.slice(1)}. ${agentName(d.agent)} in ${d.project}, ${ago(d.at).toLowerCase()}.`);
    }));
  }

  // Search results
  $("search-said").textContent = search.waiting ? "Asking your computer…" : search.said;
  $("search-results").replaceChildren(...search.rows.map((e) => {
    const blocked = e.decision === "deny", asked = e.decision === "ask";
    const r = row(blocked ? "✕" : asked ? "?" : "·", blocked ? "no" : asked ? "waits" : "ok", plain(e.explain || e.what || e.tool),
      `${agentName(e.agent)}${e.project ? " in " + e.project : ""}, ${ago(Date.parse(e.ts)).toLowerCase()}. ${blocked ? "Blocked" : asked ? "Asked" : "Allowed"}. #${e.seq}`);
    if (e.what && e.explain) r.querySelector(".line > div").append(el("code", "", e.what));
    return r;
  }));
  $("search-older").hidden = !search.more || search.waiting;
  const ws = st.watches || [];
  $("search-save").hidden = !search.q || search.waiting || ws.some((w) => w.query.toLowerCase() === search.q.toLowerCase());
  $("sec-watches").hidden = !ws.length;
  $("watches").replaceChildren(...ws.map((w) =>
    row("•", "ok", w.label, w.query, [button("Remove", "", async () => {
      if (!(await confirmIdentity())) return;
      await command({ type: "watch-remove", id: w.id }, "Removed. You won't get alerts for it any more.");
    })])));

  // Quick actions: only what would do something
  $("btn-deny-all").hidden = approvals.size < 1;
  $("btn-end-grants").hidden = !grants.length;
  const muted = st.mutedUntil && st.mutedUntil > now;
  $("btn-mute").textContent = muted ? `Alerts muted until ${clock(st.mutedUntil)}` : "Mute alerts for an hour";
  $("btn-mute").disabled = !!muted;
  $("sec-quick").hidden = false;

  // Dock
  $("btn-freeze").hidden = state.frozen || pending === "stopping";
  $("btn-resume").hidden = !state.frozen || pending === "resuming";
  $("btn-freeze").disabled = $("btn-resume").disabled = !!pending;
}

function row(icon, cls, text, sub, actions = []) {
  const r = el("div", "row");
  const line = el("div", "line");
  const body = el("div");
  body.append(el("div", "t", text), el("div", "s", sub));
  line.append(el("span", `icon ${cls}`, icon), body);
  r.append(line);
  if (actions.length) {
    const a = el("div", "acts");
    a.append(...actions);
    r.append(a);
  }
  return r;
}
function button(label, cls, onclick) {
  const b = el("button", "btn " + cls, label);
  b.type = "button";
  b.onclick = () => Promise.resolve(onclick()).catch((e) => error(e.message));
  return b;
}
async function dismiss(i) {
  state.alerts.splice(i, 1);
  await set("state", state);
  render();
}
async function command(obj, done) {
  await reply("command", obj);
  if (done) note(done);
  setTimeout(poll, 800);
}

const cards = new Map();

/** A request waiting for you: what the agent wants to do, the exact command, why Urd asked, and your answer. */
function approvalCard(a) {
  const card = el("div", `card ${a.tier}`);
  const parts = [el("div", "odd", "That's odd.")];
  parts.push(el("div", "who", `${agentName(a.agent || a.tool)} in ${a.project || "a project"} wants to:`));
  // In plain words first, then exactly what it runs: always shown, since that's what you approve.
  parts.push(el("div", "what", plain(a.explain || a.summary)));
  if (a.what) {
    const cmd = el("div", "cmd clamp", a.what);
    parts.push(cmd);
    if (a.what.split("\n").length > 4 || a.what.length > 220) {
      const more = button("Show all of it", "text small-btn", () => {
        cmd.classList.toggle("clamp");
        more.textContent = cmd.classList.contains("clamp") ? "Show all of it" : "Show less";
      });
      parts.push(more);
    }
  }
  // A plan waiting for a go-ahead: the plan itself.
  if (a.plan) parts.push(el("div", "plan", a.plan));
  // The file change itself, when it's one.
  if (a.diff) {
    const box = diffBox(a.diff);
    box.hidden = true;
    const t = button(`Show the changes (${a.diff.summary})`, "text", () => {
      box.hidden = !box.hidden;
      t.textContent = box.hidden ? `Show the changes (${a.diff.summary})` : "Hide the changes";
    });
    parts.push(t, box);
  }
  // Why Urd stopped it: the risk in plain words, then what exactly it found.
  const why = el("div", "reasons");
  const fact = (label, text, cls = "") => {
    const r = el("div", "reason " + cls);
    r.append(el("div", "label", label), el("p", "", text));
    why.append(r);
  };
  fact("Why Urd asked", a.why || "Urd asks a person before agents do this.");
  if (a.summary && a.summary !== a.explain) fact("What Urd found", a.summary, "found");
  fact("If you approve", a.plan ? "It starts working on the plan." : a.undo || "It runs now. Urd can't undo this for you.", a.undo ? "undo" : "");
  parts.push(why);
  // Requests are set to go to the computer, but this one can't be asked there.
  if (a.phoneBecause) parts.push(el("p", "because", `Sent here: ${a.phoneBecause}`));
  // A long run of requests, or a late hour, is when a yes is least considered: say so.
  const caution = [a.burst ? `This is request ${a.burst} from this session in 10 minutes.` : "", a.night ? "It's late: take a second look." : ""].filter(Boolean).join(" ");
  if (caution) parts.push(el("div", "caution", caution));

  const total = Math.max(1, a.expires - (a.sentAt || a.expires - 120000));
  const timer = el("div", "timer");
  const bar = el("div");
  timer.append(bar);
  const tl = el("div", "timeleft");
  const working = a.canWork ? button("Approve, and let it cook…", a.askHour ? "" : "text", () => openWorkSheet(a, a.canWork, a)) : null;
  const answerRow = el("div", "answer");
  answerRow.append(button("Deny", "", () => answer(a, "deny")), button("Approve", "go", () => answer(a, "allow")));
  const also = el("div", "also");
  // Asked again and again: one broader yes is the better offer, so it goes first.
  if (working) {
    if (a.askHour) also.append(el("p", "s", `That's ${a.askHour} questions from ${a.project || "this project"} in an hour.`));
    also.append(working);
  }
  // Root access is approved one action at a time: with root, an agent could switch Urd off.
  const single = (a.rules || []).some((r) => ["admin-rights", "sudo-password", "tamper-urd", "bait-touched", "money-move", "mcp-first-use"].includes(r));
  if (single) also.append(el("p", "s", "This is approved one action at a time."));
  else if (a.plan) {
    // Approve the plan once, and let the session work on it for a while.
    if (a.canTrust) also.append(button("Approve, and let it work on this plan…", "text", () => openTrustSheet(a)));
  } else {
    also.append(button("Approve, and don't ask about this one for 10 minutes", "text", () => answer(a, "allow", { minutes: 10 })));
    // Sending data out or touching secrets is never approved for good.
    if (a.noStanding) also.append(el("p", "s", "This kind of action can't be always allowed."));
    else also.append(button("Always allow this here", "text", () => answer(a, "allow", { always: true })));
    if (a.covers) also.append(el("p", "s covers", `${a.noStanding ? "Ten minutes covers only" : "Both cover only"} ${a.covers}`));
    // An older Urd on the computer has no work time to offer.
    if (a.canTrust && !a.canWork) also.append(button(`Trust this session for a while…`, "text", () => openTrustSheet(a)));
  }
  const stopper = button(`Stop ${agentName(a.agent)}…`, "text danger-text stopper", () => openStopSheet({ agent: a.agent, session: a.session, cwd: a.cwd }));
  card.append(...parts, timer, tl, answerRow, also, stopper);
  const tick = (now) => {
    const left = Math.max(0, a.expires - now);
    bar.style.width = `${Math.min(100, (left / total) * 100)}%`;
    const secs = Math.round(left / 1000);
    tl.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")} left. If you don't answer, the answer is no.`;
  };
  return { card, tick };
}

/** A file change: a short summary, then the changed lines, added in green and removed in red. */
function diffBox(d) {
  const box = el("div", "diff");
  if (d.hidden) {
    box.append(el("p", "small", d.hidden));
    return box;
  }
  if (d.note) box.append(el("p", "small muted", d.note));
  const pre = el("div", "diff-lines");
  for (const line of d.lines || []) {
    if (line === "@") {
      pre.append(el("div", "gap", "⋯"));
      continue;
    }
    const kind = line[0] === "+" ? "add" : line[0] === "-" ? "del" : "same";
    pre.append(el("div", kind, line.slice(1) || " "));
  }
  box.append(pre);
  if (d.more) box.append(el("p", "small muted", `And ${d.more} more lines.`));
  return box;
}

// --- Trust sheet: stop asking about this session for a while ---
function openTrustSheet(a) {
  $("sheet-title").textContent = a.plan ? `Let ${agentName(a.agent)} work on its plan` : `Trust ${agentName(a.agent)} in ${a.project || "this project"}`;
  const intro = el("div", "sheet-intro");
  intro.append(
    el("p", "", a.plan
      ? "The plan is approved, and so is what this session asks for while it works on it, until the time is up, up to 40 actions. A new plan asks you again."
      : "This request is approved, and so is everything this session asks for until the time is up, up to 40 actions."),
    el("p", "small muted", "These still ask every time: passwords and keys, sending data out, publishing, administrator access and changes to Urd. Everything is recorded, and you get a list of what was approved when it ends."),
  );
  const opts = [intro];
  for (const m of [15, 30, 60]) {
    const b = el("button", "option");
    b.type = "button";
    b.append(el("b", "", `For ${m} minutes`), el("span", "", m === 60 ? "For a long task you're keeping an eye on." : m === 30 ? "For most tasks." : "For a quick job."));
    b.onclick = () => {
      closeSheet();
      answer(a, "allow", { trust: m });
    };
    opts.push(b);
  }
  $("sheet-options").replaceChildren(...opts);
  $("sheet").hidden = $("sheet-scrim").hidden = false;
}

// --- Work sheet: one yes for a stretch of work, from a request or from the home screen ---
function openWorkSheet(who, folder, request) {
  $("sheet-title").textContent = `Let ${agentName(who.agent)} cook in ${who.project || projectOf(folder)}`;
  const intro = el("div", "sheet-intro");
  intro.append(
    el("p", "", `${request ? "This request is approved, and Urd" : "Urd"} won't ask you about ${agentName(who.agent)} in this folder until then. It covers every session there and the helpers they start.`),
    el("code", "", folder),
    el("p", "small muted", "Goes ahead: deleting files inside the project (Urd copies it first), running outside the sandbox and stopping Node.js programs. Saved for you instead: passwords and keys, sending data out, publishing, administrator access, wiping databases and force pushes. The agent carries on without those, and you decide later."),
  );
  const label = el("label", "small");
  const push = el("input");
  push.type = "checkbox";
  label.append(push, " It may also push to main");
  intro.append(label);
  const opts = [intro];
  const morning = new Date();
  morning.setHours(8, 0, 0, 0);
  if (morning.getTime() - Date.now() < 3_600_000) morning.setDate(morning.getDate() + 1);
  const toMorning = Math.round((morning.getTime() - Date.now()) / 60000);
  const choices = [[120, "For 2 hours"], [480, "For 8 hours"], ...(toMorning <= 960 ? [[toMorning, "Until 8 in the morning"]] : [])];
  for (const [m, title] of choices) {
    const b = el("button", "option");
    b.type = "button";
    b.append(el("b", "", title), el("span", "", `Until ${clock(Date.now() + m * 60000)}. End it any time.`));
    b.onclick = async () => {
      closeSheet();
      const trust = `work:${m}${push.checked ? ":push" : ""}`;
      if (request) return void answer(request, "allow", { trust });
      try {
        if (!(await confirmIdentity())) return;
        await command({ type: "work", agent: who.agent, cwd: folder, id: `${who.agent}|${folder}`, trust }, "Sent. It shows under Let it cook once your computer confirms.");
      } catch (e) {
        error(e.message);
      }
    };
    opts.push(b);
  }
  $("sheet-options").replaceChildren(...opts);
  $("sheet").hidden = $("sheet-scrim").hidden = false;
}

// --- Stop sheet: how much to stop ---
function openStopSheet(ref) {
  $("sheet-title").textContent = `Stop ${agentName(ref.agent)}`;
  const opts = [];
  const opt = (title, hint, body) => {
    const b = el("button", "option");
    b.type = "button";
    b.append(el("b", "", title), el("span", "", hint));
    b.onclick = async () => {
      closeSheet();
      try {
        await command({ type: "stop", ...body }, "Stop sent. It shows under Stopped once your computer confirms.");
      } catch (e) {
        error(e.message);
      }
    };
    opts.push(b);
  };
  if (ref.session) opt("Just this session", "Other work by the same agent carries on.", { scope: "session", agent: ref.agent, session: ref.session, cwd: ref.cwd });
  if (ref.session) opt("This session and every agent it started", "Also any agent it starts later. Others carry on.", { scope: "family", agent: ref.agent, session: ref.session, cwd: ref.cwd });
  if (ref.agent) opt(`${agentName(ref.agent)}, everywhere`, "Every session of this agent stops.", { scope: "agent", agent: ref.agent });
  if (ref.cwd) opt(`Every agent in ${projectOf(ref.cwd)}`, "Agents in other projects carry on.", { scope: "project", cwd: ref.cwd });
  $("sheet-options").replaceChildren(...opts);
  $("sheet").hidden = $("sheet-scrim").hidden = false;
}
function closeSheet() {
  $("sheet").hidden = $("sheet-scrim").hidden = true;
}

// --- Actions ---
// Approve, and anything that loosens Urd, is signed with this phone's fingerprint key (when it
// has one). Your computer checks the signature, so nothing can approve without your fingerprint.
const SIGNED_COMMANDS = new Set(["resume", "unstop", "trust-site", "mute", "watch-remove", "work", "work-allow"]);
// Everything the card shows. The answer is signed over a fingerprint of it, and your computer
// checks that against what it asked: a yes belongs to that exact text.
const SHOWN = ["id", "tool", "what", "explain", "summary", "agent", "project", "cwd", "covers", "why", "undo", "plan", "diff"];
async function shownDigest(a) {
  const text = JSON.stringify(SHOWN.map((k) => a[k] ?? null));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...hash)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function signedText(kind, msg) {
  const f = (k) => (msg[k] === undefined || msg[k] === null ? "" : String(msg[k]));
  return ["urd-sign-v1", state.phoneId, kind, f("nonce"), f("type"), f("id"), f("decision"), f("trust"), f("minutes"), msg.always === true ? "1" : "", f("grantId"), f("host"), ...(msg.shown === undefined ? [] : [f("shown")])].join("|");
}
async function reply(kind, obj) {
  const msg = { ...obj, nonce: crypto.randomUUID(), at: Date.now() };
  const needs = kind === "reply" ? msg.decision === "allow" : kind === "command" && SIGNED_COMMANDS.has(msg.type);
  if (needs && state.signKey) {
    let a;
    try {
      a = await navigator.credentials.get({
        publicKey: {
          challenge: new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signedText(kind, msg)))),
          allowCredentials: [{ type: "public-key", id: uc.unb64u(state.signKey) }],
          userVerification: "required",
          rpId: location.hostname,
          timeout: 60000,
        },
      });
    } catch {
      throw new Error("Your fingerprint or face wasn't confirmed, so nothing was approved.");
    }
    msg.sig = { a: b64(a.response.authenticatorData), c: b64(a.response.clientDataJSON), s: b64(a.response.signature) };
  }
  const blob = await uc.seal(key, kind, msg);
  await api("/v1/phone/replies", { method: "POST", body: JSON.stringify({ kind, blob }) });
}

async function answer(a, decision, extra = {}) {
  try {
    if (decision === "allow" && (a.burst || a.night) && !confirm(`${a.burst ? `This session has asked ${a.burst} times in 10 minutes. ` : ""}Approve: ${plain(a.explain || a.summary)}?`)) return;
    if (decision === "allow" && !(await confirmIdentity())) return;
    if (extra.always && !confirm(`Always allow ${a.covers || "this"} for ${agentName(a.agent)} in ${a.project}? It won't ask again until you remove it.`)) return;
    const works = String(extra.trust || "").startsWith("work:");
    if (extra.trust && !works && !confirm(`Trust this ${agentName(a.agent)} session in ${a.project} for ${extra.trust} minutes?`)) return;
    const shown = decision === "allow" && a.signText ? { shown: await shownDigest(a) } : {};
    await reply("reply", { type: "reply", id: a.id, decision, ...extra, ...shown });
    answered.add(a.id);
    approvals.delete(a.id);
    note(decision === "deny" ? "Denied." : works ? "Approved, and now it can cook. What needs you is saved under Saved for you." : extra.trust ? `Approved, and this session is trusted for ${extra.trust} minutes. End it any time under Trusted sessions.` : extra.minutes ? `Approved, and ${a.covers || "the same kind of action"} for ${extra.minutes} minutes.` : extra.always ? "Approved, and always allowed here from now on." : "Approved.");
    render();
  } catch (e) {
    error(e.message);
  }
}

function waitForComputer(kind) {
  pending = kind;
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    if (pending !== kind) return;
    note("Your computer hasn't confirmed yet. It may be asleep or offline. The request is kept and applies when it reconnects.");
  }, 20000);
  note(kind === "resuming" ? "Waiting for your computer to confirm…" : "Stopping all agents. Waiting for your computer to confirm…", kind === "stopping");
  render();
}

async function runSearch(q, before) {
  q = q.trim();
  if (!q) return;
  if (!before) { search.rows = []; search.q = q; }
  search.id = crypto.randomUUID();
  search.waiting = true;
  render();
  try {
    await reply("query", { type: "search", q, before, requestId: search.id });
  } catch (e) {
    search.waiting = false;
    search.said = `Couldn't send the search: ${e.message}`;
    return render();
  }
  // Ask the relay often until the answer is in, instead of every 3 seconds.
  const id = search.id;
  for (let i = 0; i < 30 && search.waiting && search.id === id; i++) {
    await new Promise((r) => setTimeout(r, 500));
    await poll();
  }
  if (search.waiting && search.id === id) {
    search.waiting = false;
    search.said = "Your computer didn't answer. It may be asleep or offline.";
    render();
  }
}

async function freeze() {
  if (!confirm("Stop every agent now? What they're doing ends, and nothing runs until you let them run again.")) return;
  await reply("command", { type: "freeze" });
  waitForComputer("stopping");
}

async function resume() {
  if (!confirm("Let all agents run again? They won't pick up where they left off; send your agent a new prompt.")) return;
  if (!(await confirmIdentity())) return;
  await reply("command", { type: "resume" });
  waitForComputer("resuming");
}

async function setMode(mode) {
  await reply("command", { type: "mode", mode });
  state.status = { ...(state.status || {}), mode };
  render();
}

// --- Fingerprint or face (WebAuthn, this phone only) ---
// A local check: someone holding your unlocked phone still can't approve without your fingerprint.
function b64(buf) {
  return uc.b64u(new Uint8Array(buf));
}
async function setupFingerprint() {
  const box = $("set-fp");
  if (state.signKey) {
    // Made at pairing, and part of the code you compared: it can't be turned off from here.
    box.checked = true;
    box.disabled = true;
    $("fp-note").textContent = "On since pairing: every Approve is signed with your fingerprint or face, and your computer checks the signature. Approve buttons on notifications are hidden.";
    return;
  }
  box.checked = !!state.fpCred;
  const supported = !!window.PublicKeyCredential && (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable?.().catch(() => false));
  if (!supported) {
    box.disabled = true;
    $("fp-note").textContent = "This phone's browser can't check a fingerprint or face here.";
    return;
  }
  $("fp-note").textContent = (box.checked ? "This phone asks for your fingerprint or face before approving. Approve buttons on notifications are hidden. " : "") + "Your computer can't check it, because this phone was paired without a fingerprint key. To fix that, run sudo urd pair on your computer and pair again.";
  box.onchange = async () => {
    try {
      if (box.checked) {
        const cred = await navigator.credentials.create({
          publicKey: {
            challenge: crypto.getRandomValues(new Uint8Array(32)),
            rp: { name: "Urd" },
            user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "urd", displayName: "Urd approvals" },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
            authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
            timeout: 60000,
          },
        });
        state.fpCred = b64(cred.rawId);
      } else {
        if (!(await confirmIdentity())) {
          box.checked = true;
          return;
        }
        state.fpCred = null;
      }
      await set("state", state);
      setupFingerprint();
    } catch (e) {
      box.checked = !!state.fpCred;
      error("Couldn't set that up: " + e.message);
    }
  };
}
/** Make the fingerprint key used to sign approvals. Null where the browser can't. */
async function makeSigningKey() {
  if (!window.PublicKeyCredential || !navigator.credentials?.create) return { problem: "This browser can't make a fingerprint key. Open this page in Chrome, and turn on a screen lock with a fingerprint or face." };
  try {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: "Urd", id: location.hostname },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "urd-approvals", displayName: "Urd approvals" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
        attestation: "none",
        timeout: 60000,
      },
    });
    const spki = cred.response.getPublicKey?.();
    const alg = cred.response.getPublicKeyAlgorithm?.();
    if (!spki || (alg !== -7 && alg !== -257)) return { problem: "This browser made a fingerprint key Urd can't use. Try Chrome." };
    return { id: b64(cred.rawId), key: b64(spki), alg };
  } catch (e) {
    return { problem: e.name === "NotAllowedError" ? "The fingerprint check was cancelled or timed out." : `The phone couldn't make a fingerprint key (${e.message}).` };
  }
}

async function confirmIdentity() {
  // A phone with a signing key proves it on every Approve, in reply(): no second prompt.
  if (state.signKey) return true;
  if (!state.fpCred) return true;
  try {
    await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: "public-key", id: uc.unb64u(state.fpCred) }],
        userVerification: "required",
        timeout: 60000,
      },
    });
    return true;
  } catch {
    error("Your fingerprint or face wasn't confirmed, so nothing was approved.");
    return false;
  }
}

// --- Notifications ---
function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}
function setupNotifications() {
  const ios = /iPhone|iPad/.test(navigator.userAgent);
  $("install-hint").hidden = !(ios && !isStandalone());
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  $("notify-box").hidden = !supported || Notification.permission === "granted";
  if (supported && Notification.permission === "granted") subscribe().catch(() => {});
}
async function registerWorker() {
  // The full worker reads and decrypts requests to show them on the notification. Browsers that
  // can't run it get a basic one that only says to open Urd.
  try {
    return await navigator.serviceWorker.register("/sw.js", { type: "module" });
  } catch {
    return navigator.serviceWorker.register("/sw-basic.js");
  }
}
async function subscribe() {
  const reg = await registerWorker();
  await navigator.serviceWorker.ready;
  const { publicKey } = await api("/v1/vapid");
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: uc.unb64u(publicKey) });
  await api("/v1/phone/push", { method: "POST", body: JSON.stringify({ subscription: sub.toJSON() }) });
}
async function enableNotifications() {
  try {
    if ((await Notification.requestPermission()) !== "granted") {
      // Once refused, the browser won't ask again; only its own settings can change it.
      return error("Notifications are blocked for this page. In Chrome, tap the icon left of the address, then Permissions, then Notifications, and choose Allow. Then come back and tap Turn on notifications.");
    }
    await subscribe();
    $("notify-box").hidden = true;
  } catch (e) {
    error(e.message);
  }
}

// --- Boot ---
async function boot() {
  $("btn-match").onclick = async () => {
    state.confirmed = true;
    await set("state", state);
    await start();
  };
  $("btn-nomatch").onclick = async () => {
    await clearAll();
    state = null;
    error("Pairing cancelled. Run urd pair again on your computer.");
    show("unpaired");
  };
  $("btn-freeze").onclick = () => freeze().catch((e) => error(e.message));
  $("btn-resume").onclick = () => resume().catch((e) => error(e.message));
  $("btn-notify").onclick = enableNotifications;
  $("search-form").onsubmit = (e) => { e.preventDefault(); $("search-q").blur(); runSearch($("search-q").value); };
  $("search-older").onclick = () => { const last = search.rows.at(-1); if (last) runSearch(search.q, last.seq); };
  $("search-save").onclick = () => command({ type: "watch-add", query: search.q }, "Saved. You'll get an alert when an agent does this.");
  $("btn-deny-all").onclick = () => command({ type: "deny-all" }, "Everything waiting was denied.").catch((e) => error(e.message));
  $("btn-end-grants").onclick = () => command({ type: "revoke", grantId: "all" }, "Ended.").catch((e) => error(e.message));
  $("btn-mute").onclick = () => command({ type: "mute", minutes: 60 }, "Alerts are muted for an hour. A touched decoy still alerts you.").catch((e) => error(e.message));
  $("sheet-cancel").onclick = closeSheet;
  $("sheet-scrim").onclick = closeSheet;
  for (const b of document.querySelectorAll(".modes button")) b.onclick = () => setMode(b.dataset.mode).catch((e) => error(e.message));
  $("btn-unpair").onclick = async () => {
    if (!confirm("Unpair this phone? It will no longer get or answer requests.")) return;
    await clearAll();
    location.href = "/";
  };
  // A notification was tapped: show its request.
  navigator.serviceWorker?.addEventListener("message", () => poll());

  state = (await get("state")) || null;
  const m = /^\/pair\/([A-Z0-9]{10})$/.exec(location.pathname);
  // A pairing link comes first, even on a phone that's already paired: otherwise pairing again does nothing.
  if (m) {
    if (state && state.confirmed) {
      $("pair-again").hidden = false;
      $("btn-pair-keep").hidden = false;
      $("btn-pair-keep").onclick = () => (location.href = "/");
    }
    $("btn-pair").onclick = () => pair(m[1]);
    $("btn-pair-without").onclick = () => pair(m[1], true);
    return show("pairing");
  }
  if (state && state.confirmed) return start();
  if (state) {
    $("verify-code").textContent = await uc.verificationCode(state.myPub, state.devicePubkey, state.signPub || "");
    return show("verify");
  }
  show("unpaired");
}

boot().catch((e) => error(e.message));
