// The Urd phone app. Everything sensitive is encrypted on this phone before it
// leaves, and decrypted here when it arrives; the relay only carries ciphertext.
// Text from the computer is always shown with textContent, never as HTML.
import * as uc from "/urd-crypto.js";
import { agentName, dot, Glass, KIND, outOf, replayControls, RESULT, resultWords, ribs, ring, slotsFor, stepsFor, titleOf, total, who } from "/glass.js";
import { arrive, bloom, count as runUp, drawer, flow, grow, lift, moving, pill, press, run, snap, spring, unfurl } from "/motion.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const asSent = (dg) => {
  const box = el("details");
  box.append(el("summary", "", "The text as it was sent"), el("p", "pre", dg.text));
  return box;
};
/** A summary from an older Urd has no parts. Lay the same 24 hours out from the record instead. */
function dayFrom(act) {
  const by = new Map(), kinds = new Map();
  for (const s of act.slots) for (let i = 0; i < s.length; i += 2) {
    const w = act.who[s[i]], p = by.get(w.project) || { project: w.project, agents: new Set(), calls: 0 };
    p.agents.add(agentName(w.agent));
    p.calls += s[i + 1];
    by.set(w.project, p);
  }
  for (const e of act.notable) if (e.out === "blocked") kinds.set(titleOf(e), (kinds.get(titleOf(e)) || 0) + 1);
  const places = [...by.values()].sort((a, b) => b.calls - a.calls), blocked = [...kinds].sort((a, b) => b[1] - a[1]), calls = places.reduce((n, p) => n + p.calls, 0);
  return {
    headline: act.blocked ? `Urd blocked ${plural(act.blocked, "action")}` : calls ? "Nothing was blocked" : "No agent activity",
    numbers: [{ n: calls, label: calls === 1 ? "action" : "actions" }, { n: act.needed, label: "needed you" }, { n: act.blocked, label: "blocked by Urd" }],
    blocked: blocked.slice(0, 3).map(([text, count]) => ({ text, count })),
    blockedMore: Math.max(0, blocked.length - 3),
    places: places.slice(0, 3).map((p) => ({ project: p.project, agents: [...p.agents].slice(0, 3).join(", "), calls: p.calls })),
    placesMore: Math.max(0, places.length - 3),
  };
}
/** The daily summary, in parts: the one thing to know, the numbers, then short lists. */
function digestParts(dg) {
  const d = dg.day;
  // From an Urd before 0.32.1: one block of text. It's there if you want it, never in your way.
  if (!d || !Array.isArray(d.numbers)) return [el("p", "say", "This one was written by an older Urd, as one long text."), asSent(dg)];
  const num = (x) => Number(x || 0).toLocaleString();
  const out = [el("p", "head", d.headline)];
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
  if (dg.say) {
    const box = el("details");
    box.append(el("summary", "", "In Claude's words"), ...dg.say.split(/\n+/).filter(Boolean).map((t) => el("p", "", t)));
    out.push(box);
  }
  if (dg.made) out.push(asSent(dg));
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
  for (const id of ["dock", "state", "go-settings", "go-search"]) $(id).hidden = view !== "main";
}
/** Something to tell you: over the buttons at the bottom on the main screen, so it's seen from every section. */
let toastTimer = null;
function toast(text, bad) {
  clearTimeout(toastTimer);
  const box = $("toast"), was = !box.hidden;
  if (!text) {
    if (was && !box.dataset.going) { box.dataset.going = "1"; const end = () => { if (box.dataset.going) { box.hidden = true; delete box.dataset.going; } }; run(box, [{ transform: "none", opacity: 1 }, { transform: "translateY(16px) scale(.96)", opacity: 0 }], { ms: 150, easing: "ease-in" }).finished.then(end, end); }
    return;
  }
  delete box.dataset.going;
  const same = was && $("control-note").textContent === text;
  $("control-note").textContent = text;
  box.hidden = false;
  box.className = bad ? "err" : "";
  if (!same) run(box, [{ transform: "translateY(30px) scale(.94)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(380, 25));
  if (text && !pending) toastTimer = setTimeout(() => toast(""), bad ? 12_000 : 8000);
}
function error(msg) {
  const main = !$("view-main").hidden;
  if (main && msg) toast(msg, true);
  $("error").textContent = (!main && msg) || "";
  $("error").hidden = main || !msg;
}
const note = (text) => toast(text);
const num = (n) => Number(n || 0).toLocaleString();
const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many || one + "s"}`;
const NUMBERS = ["Nothing", "One thing", "Two things", "Three things", "Four things", "Five things", "Six things"];
const things = (n) => NUMBERS[n] || `${n} things`;
/** Rebuild part of the page only when what it shows has changed, so what you've opened stays open. */
const drawn = new WeakMap();
function swap(box, key, build) {
  const k = JSON.stringify(key);
  if (drawn.get(box) === k) return;
  drawn.set(box, k);
  const kids = [build()].flat(3).filter(Boolean);
  flow(box, () => box.replaceChildren(...kids));
}
const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
};
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const when = (t) => {
  const y = new Date(), z = new Date();
  y.setDate(y.getDate() - 1);
  z.setDate(z.getDate() + 1);
  if (sameDay(t, Date.now())) return clock(t);
  if (sameDay(t, y)) return `yesterday, ${clock(t)}`;
  if (sameDay(t, z)) return `tomorrow, ${clock(t)}`;
  return `${new Date(t).toLocaleDateString([], { month: "short", day: "numeric" })}, ${clock(t)}`;
};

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
  if (state.openList) view.now = "list";
  glass = new Glass($("map"), { phone: true, onPick: openAction, onProject: goProject });
  setUpMotion();
  setupNotifications();
  setupFingerprint();
  render();
  reply("command", { type: "hello" }).catch(() => {});
  // Opened from a notification: show that request. One thing asking: go straight to it.
  wantOpen = /^#r=([\w-]+)$/.exec(location.hash)?.[1] || null;
  if (location.hash) history.replaceState(null, "", "/");
  await poll();
  if (!wantOpen && approvals.size === 1) wantOpen = [...approvals.keys()][0];
  render();
  setInterval(() => document.visibilityState === "visible" && poll(), 3000);
  setInterval(() => { look(); render(); }, 1000); // countdowns
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && poll());
}

// --- Questions for your computer ---
// The record stays there: a question goes to it, encrypted, and the answer comes back to this phone.
const asks = new Map();
let pumping = false;
function ask(type, params = {}, wait = 15_000) {
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const end = (fn) => (x) => { clearTimeout(timer); asks.delete(requestId); fn(x); };
    const timer = setTimeout(() => end(reject)(new Error("Your computer didn't answer. It may be asleep or offline.")), wait);
    asks.set(requestId, { resolve: end(resolve), reject: end(reject) });
    reply("query", { type, ...params, requestId }).then(pump, end(reject));
  });
}
/** While a question is out, ask the relay for the answer often instead of every 3 seconds. */
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (asks.size) {
      await new Promise((r) => setTimeout(r, 450));
      await poll();
    }
  } finally {
    pumping = false;
  }
}

/** The map: who is working, what they've just asked to do, and what's held for you. */
let glass = null, player = null, live = null, liveAt = 0, lastSeq = 0, recent = [], liveFails = 0, liveNext = 0, looking = false;
async function look() {
  if (looking || !online || document.visibilityState !== "visible" || Date.now() < liveNext) return;
  looking = true;
  try {
    const v = await ask("live", { after: lastSeq }, 9000);
    live = v;
    liveAt = Date.now();
    lastSeq = Math.max(lastSeq, v.last || 0);
    recent = [...v.actions].reverse().concat(recent).slice(0, 60);
    glass.setWorld({ projects: v.projects, agents: v.agents, held: heldNow(), passing: v.passing, lost: false });
    glass.push(v.actions);
    liveFails = 0;
    liveNext = Date.now() + (tab === "now" ? 3000 : 12_000);
  } catch {
    // An Urd from before 0.33 doesn't know this question: ask less and less often.
    liveFails++;
    liveNext = Date.now() + Math.min(60_000, 3000 * 3 ** liveFails);
    if (live && liveFails > 1) glass.setWorld({ lost: true });
  } finally {
    looking = false;
    render();
  }
}

let deviceCheckedAt = 0;
let computerSilentFor = 0;
let computerStopped = false;

let polling = null;
/** One at a time, or the same message could be handled twice. */
const poll = () => (polling ||= pollOnce().finally(() => { polling = null; }));
async function pollOnce() {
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
    if (r.messages.length) await set("state", state);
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
    state.alerts = [{ text: msg.text, at: msg.at, kind: msg.kind, agent: msg.agent, cwd: msg.cwd, session: msg.session, host: msg.host, program: msg.program }, ...(state.alerts || [])].slice(0, 10);
  } else if (msg.type === "result") {
    const a = asks.get(msg.requestId); // none: an answer that came too late
    if (a) msg.error ? a.reject(new Error(msg.error)) : a.resolve(msg);
  } else if (msg.type === "digest") {
    state.digest = { text: msg.text, by: msg.by, at: msg.at, day: msg.day, say: msg.say };
  } else if (msg.type === "status") {
    const was = pending;
    state.frozen = !!msg.frozen;
    state.status = msg;
    if ((was === "resuming" && !msg.frozen) || (was === "stopping" && msg.frozen)) {
      pending = null;
      clearTimeout(pendingTimer);
    }
    if (was === "resuming" && !msg.frozen) {
      note(msg.already
        ? "Agents weren't stopped, so nothing changed."
        : "Your computer confirmed: agents can run again. They don't continue on their own. Send your agent a new prompt to carry on.");
    } else if (was === "stopping" && msg.frozen) {
      toast("Your computer confirmed: all agents are stopped.", true);
    }
  }
}

// --- Rendering ---
const projectOf = (cwd) => (cwd ? cwd.split("/").filter(Boolean).pop() : "a project");
const plain = (t) => (t || "").replace(/\.$/, "");
const reqTitle = (a) => plain(a.explain || a.summary);
/** The first sentence: enough for a list. What you approve always shows the whole of it. */
const short = (t) => titleOf({ words: plain(t) });

let tab = "now";
const view = { now: "map", day: "map" };
let project = null, nth = 0, wantOpen = null, reviewing = null, allAlerts = false;
/** Things just turned down, until your computer says they're gone. */
const turned = new Set();
const saved = () => (state.status?.skipped || []).filter((x) => !turned.has(x.seq));
const SERIOUS = ["bait", "decoy-opened", "unknown-agent", "key-opened", "lookout", "secret-out", "root-agent", "record-problem", "not-a-hook", "unseen", "instructions", "script-changed", "urd-recon", "mass-delete", "agent-notes", "crash-loop", "unclean-stop", "record-restored"];
/** Blocks leave the map after a minute; a touched decoy stays for as long as your computer reports it. */
const heldNow = () => (live ? live.held.filter((h) => !turned.has(h.seq) && (h.held !== "blocked" || h.bait || Date.now() - h.t < 60_000)) : []);

const TABS = ["now", "waiting", "day", "history"];
function goTab(t) {
  if (setting) openSettings(false);
  const d = TABS.indexOf(t) - TABS.indexOf(tab);
  tab = t;
  if (replaying) stopReplay();
  toast("");
  scrollTo(0, 0);
  quiet();
  if (t === "history" && !hist.at) loadHistory();
  if (t === "day") loadDay();
  render();
  if (!d) return;
  run($(`tab-${t}`), [{ transform: `translateX(${d > 0 ? 30 : -30}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], spring(420, 36));
  if (t === "waiting") arrive($("wait-list").children, { gap: 40 });
  if (t === "day" && day) { showRing(); arrive($("day-list").children, { wait: 100 }); }
  if (t === "history") { showRibs(); arrive($("hist-list").children, { wait: 120 }); }
}

// --- Movement ---
// All of it is in motion.js; here is only what moves when. Nothing waits for it: an answer or a stop
// is sent the moment you give it. What you're approving, alerts and the time left never move.
let setting = false, sheetBox = null, page = null, bloomed = null, sheetDone = null;
/** The map holds still while something bigger moves. */
const quiet = (ms = 420) => { glass?.rest(ms); player?.rest(ms); };
const settled = (p, ms = 500) => Promise.race([p, new Promise((ok) => setTimeout(ok, ms))]);
function setUpMotion() {
  if (sheetBox) return;
  const stage = $("stage");
  sheetBox = drawer($("sheet"), $("sheet-scrim"), { behind: $("app"), thrown: (v) => closeSheet(v), onMove: (on) => (on ? quiet(900) : (glass?.go(), player?.go())) });
  page = grow(stage);
  bloomed = bloom($("settings-x"), $("tab-settings"), stage);
  for (const id of ["tabs", "views", "modes", "range", "kinds"]) pill($(id));
  for (const id of ["chips", "day-filter"]) pill($(id), { drag: false });
  press(document.body);
}
function openSheet() {
  for (const n of $("sheet-options").children) n.classList.add("rise");
  sheetBox.show();
}
function closeSheet(speed) {
  sheetBox?.close(typeof speed === "number" ? speed : 0);
  sheetDone?.(false);
  sheetDone = null;
}
/** A question in Urd's own drawer, for something that needs a second thought. True only if you say yes. */
function sure(title, text, yes, danger = false) {
  sheetDone?.(false);
  return new Promise((ok) => {
    $("sheet-title").textContent = title;
    const go = button(yes, `wide ${danger ? "danger" : "main"}`, () => { sheetDone = null; closeSheet(); ok(true); });
    $("sheet-options").replaceChildren(el("p", "sub", text), go);
    sheetDone = ok;
    openSheet();
  });
}
function openSettings(on, back = false) {
  if (setting === on) return;
  setting = on;
  quiet(560);
  const b = $("go-settings").getBoundingClientRect(), x = $("settings-x"), f = $("stage").getBoundingClientRect();
  if (on) {
    if (b.width) Object.assign(x.style, { left: `${b.left - f.left}px`, top: `${b.top - f.top}px` });
    x.hidden = false;
    $("tab-settings").scrollTop = 0;
    $("tab-settings").hidden = false; // drawn before it opens
    toast("");
    if (!history.state?.layer) history.pushState({ layer: 1 }, "");
    render();
  } else render();
  document.body.classList.toggle("locked", on);
  $("go-settings").setAttribute("aria-expanded", String(on));
  requestAnimationFrame(() => { x.classList.toggle("isopen", on); });
  settled(bloomed(on), 700).then(() => { if (!setting) { x.hidden = true; $("tab-settings").hidden = true; } });
  if (on) x.focus({ preventScroll: true });
  else { $("go-settings").focus({ preventScroll: true }); if (!back && history.state?.layer) history.back(); }
}
const showRing = () => run($("ring").firstElementChild, [{ transform: "rotate(-70deg) scale(.86)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(130, 19));
const showRibs = () => $("ribs").querySelectorAll(".bar").forEach((n, i) => run(n, [{ transform: "scaleY(0)" }, { transform: "none" }], spring(260, 19), { delay: Math.min(420, i * 14) }));
/** The card in a list that something was opened from, wherever it is now. */
const cardFor = (key) => [...document.querySelectorAll(`#app [data-key="${CSS.escape(key)}"]`)].find((n) => n.offsetParent && !n.closest(".same"));
const keyed = (node, key) => { node.dataset.key = key; return node; };
function goProject(name) {
  project = name;
  glass.focus(name);
  render();
}

function render() {
  if ($("view-main").hidden) return;
  const st = state.status || {};
  const now = Date.now();
  let gone = false;
  for (const [id, a] of approvals) if (a.expires < now) { approvals.delete(id); gone ||= reviewing?.id === id; }
  for (const id of cards.keys()) if (!approvals.has(id)) cards.delete(id);
  if (reviewing?.id && !reviewing.leaving && !approvals.has(reviewing.id)) {
    closeReview();
    toast(gone ? "Time ran out, so the answer was no." : "It was answered somewhere else, or the agent stopped asking.");
  }
  if (wantOpen && approvals.has(wantOpen)) { openApproval(approvals.get(wantOpen)); wantOpen = null; }

  // Urd checks in every few seconds while it runs. Silence for minutes means the computer is asleep,
  // off, offline, or Urd was stopped.
  const silent = online && (computerStopped || computerSilentFor > 5 * 60_000);
  const silentFor = computerSilentFor < 3_600_000 ? `${Math.round(computerSilentFor / 60_000)} min` : `${Math.round(computerSilentFor / 3_600_000)} h`;
  const count = live ? live.agents.reduce((n, a) => n + 1 + (a.helpers || 0), 0) : 0;
  $("conn").textContent = !online ? "This phone can't reach Urd" : computerStopped ? "Urd was stopped on your computer" : silent ? `Your computer was last seen ${silentFor} ago` : pending ? "Waiting for your computer" : state.frozen || st.company?.stops?.some((x) => !x.agent) || st.company?.blocking ? "All agents are stopped" : live ? `Urd is checking ${plural(count, "agent")}` : "Connected to your computer";
  $("state").className = $("state2").className = "state " + (!online || silent ? "bad" : state.frozen ? "stopped" : "ok");
  const s = Math.round((now - liveAt) / 1000);
  $("fresh").textContent = !liveAt ? "" : s < 2 ? "Updated just now" : s < 90 ? `Updated ${s} sec ago` : `Updated ${Math.round(s / 60)} min ago`;

  $("conn2").textContent = $("conn").textContent;
  $("fresh2").textContent = $("fresh").textContent;

  for (const b of document.querySelectorAll("[data-tab]")) b.toggleAttribute("aria-current", false), b.dataset.tab === tab && b.setAttribute("aria-current", "page");
  for (const t of TABS) $(`tab-${t}`).hidden = t !== tab;
  $("views").hidden = !(tab in view) || replaying || !(live || tab === "day");
  for (const b of document.querySelectorAll("[data-view]")) b.setAttribute("aria-pressed", String(b.dataset.view === view[tab]));
  const viewName = tab === "day" ? "Timeline" : "Map", viewButton = document.querySelector('[data-view="map"]');
  if (viewButton.textContent !== viewName) viewButton.textContent = viewName;
  const n = approvals.size + saved().length;
  $("n-waiting").textContent = n || "";
  $("go-search").hidden = tab === "history"; // it has its own search box

  if (tab === "now") renderNow(st, now, silent);
  else if (tab === "waiting") renderWaiting(n);
  else if (tab === "day") renderDay();
  else renderHistory();
  if (setting) renderSettings(st, now);
  renderReview(now);

  // In Settings it's in its place, under Stopped agents.
  $("btn-freeze").hidden = !!state.frozen || pending === "stopping" || setting;
  $("btn-resume").hidden = !state.frozen || pending === "resuming";
  $("btn-resume").disabled = !!pending;
}

/** One line in a list: what it asked to do, who, when, and how it ended. */
function item(a, time = when) {
  const b = el("button", "item"), out = outOf(a), t = el("span", "t", titleOf(a));
  b.dataset.key = a.seq;
  if (a.cmd) t.append(el("code", "", a.cmd));
  t.append(el("small", "", `${who(a.agent)}${a.project ? ` in ${a.project}` : ""}, ${time(a.t)}`));
  b.type = "button";
  b.append(dot(out), t, el("span", `r c${KIND[out]}`, resultWords(a)));
  b.onclick = () => openAction(a);
  return b;
}

// --- Let it cook ---
/** Agents and folders that could work without asking for a while. Your computer lists them only for a phone that signs with a fingerprint. */
function canCook(st) {
  if (state.frozen || st.company?.cook === false || st.company?.stops.some((x) => !x.agent)) return [];
  const on = (st.work || []).filter((w) => w.until > Date.now());
  return (st.workable || []).filter((r) => !on.some((w) => w.agent === r.agent && (r.cwd === w.cwd || r.cwd.startsWith(w.cwd + "/")))).slice(0, 6);
}
const endCook = (x) => button("End", "", () => command({ type: "work-end", id: x.id }, "Ended. A summary is on its way."));
function timeLeft(until, now) {
  const m = Math.max(1, Math.ceil((until - now) / 60_000)), h = Math.floor(m / 60);
  return h ? `${h} h${m % 60 ? ` ${m % 60} min` : ""} left` : `${m} min left`;
}
/** On the home screen: who is cooking and for how long, and a button beside each agent at work that isn't. */
function renderCook(st, now) {
  const on = (st.work || []).filter((x) => x.until > now), busy = live ? live.agents.filter((a) => a.state !== "stopped") : st.glance?.working || [];
  const could = canCook(st).filter((r) => busy.some((a) => a.agent === r.agent && a.project === r.project)), room = Math.max(1, 3 - on.length);
  swap($("cook"), [on, could, Math.floor(now / 60_000)], () => [
    ...on.map((x) => keyed(settingRow(`${agentName(x.agent)} in ${x.project}`, [el("span", "good", "Cooking. "), `${timeLeft(x.until, now)}${x.waiting ? `, ${num(x.waiting)} saved for you` : ""}`], endCook(x)), `c${x.id}`)),
    ...could.slice(0, room).map((r) => keyed(settingRow(`${agentName(r.agent)} in ${r.project}`, "Asks you about risky actions", button("Let it cook…", "", () => openWorkSheet(r, r.cwd))), `w${r.agent}|${r.cwd}`)),
    could.length > room ? button(`${plural(could.length - room, "more agent")} you can let cook`, "link", () => goTab("settings")) : null,
  ]);
}

const minuteOf = (t) => Math.floor(t / 60_000);
// --- Now ---
function renderNow(st, now, silent) {
  const ask = [...approvals.values()].sort((a, b) => a.expires - b.expires), wait = saved(), n = wait.length, working = st.glance?.working || [];
  const alerts = state.alerts || [], bad = alerts.filter((x) => SERIOUS.includes(x.kind));
  const stops = (st.stops || []).length;
  let title, sub;
  if (state.frozen) [title, sub] = ["All agents are stopped", "Nothing new runs until you let them run again."];
  else if (ask.length) [title, sub] = [ask.length === 1 ? `${agentName(ask[0].agent || ask[0].tool)} is asking you now` : `${ask.length} agents are asking you now`, "No answer means no."];
  else if (n) [title, sub] = [`${things(n)} ${n === 1 ? "is" : "are"} waiting for you`, `${n === 1 ? "It hasn't run." : n === 2 ? "Neither has run." : "None of them has run."} ${bad.length ? "Look at the alert first." : "Nothing else needs you."}`];
  else if (bad.length) [title, sub] = ["Nothing is waiting for you", "But there's an alert to look at."];
  else if (live ? live.agents.some((a) => a.state === "working") : working.length) [title, sub] = ["Nothing is waiting for you", live ? "Your agents are working. Nothing needs you." : `${working.map((w) => `${agentName(w.agent)} in ${w.project}`).join(", ")} ${working.length === 1 ? "is" : "are"} working.`];
  else [title, sub] = ["Nothing is waiting for you", st.glance || live ? "No agent is working right now." : "Waiting to hear from your computer…"];
  if (!state.frozen && stops) sub += ` ${stops === 1 ? "1 stop is" : `${stops} stops are`} in place.`;
  // The company's stop comes before everything else here: nothing on this phone can lift it.
  const co = st.company;
  if (co?.stops.some((x) => !x.agent) || co?.blocking) [title, sub] = [co.blocking && !co.stops.length ? "Agents don't run on your computer now" : `${co.name} stopped your agents`, co.blocking && !co.stops.length ? `${co.name} requires ${co.missing.map((m) => m.say).join(" and ")}. See Settings.` : `${co.stops.find((x) => !x.agent)?.note ? `"${co.stops.find((x) => !x.agent).note}" ` : ""}Only ${co.name} can let them run again.`];
  $("hero-state").textContent = title;
  $("hero-sub").textContent = sub;

  swap($("asking"), ask.map((a) => a.id), () => ask.map((a) => {
    const s = el("section", "strip ask"), line = el("div", "line"), c = el("span", "count"), p = el("p"), bar = el("span", "time");
    c.dataset.until = bar.dataset.until = a.expires;
    bar.dataset.total = Math.max(1, a.expires - (a.sentAt || a.expires - 120_000));
    p.append(el("strong", "", `${short(reqTitle(a))}?`), el("small", "", `${agentName(a.agent || a.tool)} in ${a.project || "a project"}`));
    line.append(c, p);
    s.append(line, button("Review", "amber", () => openApproval(a)), bar);
    return keyed(s, `q${a.id}`);
  }));
  for (const c of $("asking").querySelectorAll(".count")) c.textContent = mmss(c.dataset.until - now);
  for (const b of $("asking").querySelectorAll(".time")) b.style.width = `${Math.max(0, Math.min(100, ((b.dataset.until - now) / b.dataset.total) * 100))}%`;

  // Stopped, but what had already started carries on until it's done, or you end it.
  const run_ = st.running || [];
  swap($("running"), [run_.map((r) => r.seq), minuteOf(now)], () => {
    if (!run_.length) return [];
    const s = el("section", "strip plain"), p = el("p"), acts = el("div", "acts"), n = run_.length, b = button(n === 1 ? "End it" : `End all ${n}`, "danger", async () => {
      b.disabled = true;
      b.textContent = "Ending…";
      setTimeout(() => { b.disabled = false; b.textContent = n === 1 ? "End it" : `End all ${n}`; }, 15000);
      await command({ type: "end-running" });
    });
    p.append(el("strong", "", `${n === 1 ? "One command" : `${n} commands`} had already started and ${n === 1 ? "is" : "are"} still running. `), "Ending can leave work half done.");
    s.append(p, ...run_.slice(0, 4).map((r) => { const q = el("p", "going"); q.append(el("code", "", r.explain), el("small", "", `${agentName(r.agent)} in ${r.project}, started ${ago(r.since)}`)); return q; }), n > 4 ? el("small", "", `And ${n - 4} more.`) : "", acts);
    acts.append(b);
    return [keyed(s, "running")];
  });

  // Alerts: the serious ones first, in red. The rest are worth knowing, not worth alarm.
  const minor = alerts.filter((x) => !bad.includes(x)), dg = state.digest && now - state.digest.at < 86_400_000 && state.digestSeen !== state.digest.at ? state.digest : null, minute = Math.floor(now / 60_000);
  const strip = (x) => {
    const red = bad.includes(x), s = el("section", `strip${red ? "" : " plain"}`), p = el("p"), acts = el("div", "acts");
    if (red) p.append(el("strong", "", "Look at this. "));
    p.append(x.text, el("small", "", ago(x.at)));
    // An agent Urd isn't connected to can't be stopped by Urd; the alert says how to connect it.
    if (x.agent && !["unconnected", "work", "trust", "shadow"].includes(x.kind)) acts.append(button("Stop this agent…", red ? "danger" : "", () => openStopSheet({ agent: x.agent, session: x.session, cwd: x.cwd })));
    if (x.program) {
      const now = (state.status?.lookout?.programs || []).find((p) => p.run === x.program.run);
      if (x.program.stoppable && now) acts.append(button(now.state === "stopping" ? "Stopping…" : "Stop it…", "danger", () => stopProgram(x.program)));
      acts.append(button("This is fine…", "", () => programFine(x.program).then((ok) => ok && dismiss(x))));
    }
    if (x.kind === "new-domain" && x.host) acts.append(button("This site is fine", "", () => command({ type: "trust-site", host: x.host }, `${x.host} won't raise alerts again.`).then(() => dismiss(x))));
    acts.append(button("I've seen it", "link", () => dismiss(x)));
    s.append(p, acts);
    return keyed(s, `n${x.at}${x.kind}`);
  };
  const cut = (list, n) => (allAlerts ? list : list.slice(0, n)), more = (list, n) => (list.length > n && !allAlerts ? button(`Show ${plural(list.length - n, "more alert")}`, "link", () => { allAlerts = true; render(); }) : null);
  swap($("alerts"), [bad.map((x) => [x.at, x.text]), (st.lookout?.programs || []).map((p) => [p.run, p.state]), allAlerts, minute], () => [...cut(bad, 2).map(strip), more(bad, 2)]);
  swap($("notices"), [minor.map((x) => [x.at, x.text]), allAlerts, !!dg, minute], () => {
    const out = [];
    if (dg) {
      const s = el("section", "strip plain"), a = el("div", "acts");
      a.append(button("Read it", "", () => { goTab("day"); $("sec-digest").scrollIntoView(); }), button("Not now", "link", () => { sawDigest(); render(); }));
      s.append(el("p", "", "Your daily summary is ready."), a);
      out.push(s);
    }
    return [...out, ...cut(minor, 2).map(strip), more(minor, 2)];
  });

  // The first thing saved for you, one at a time.
  nth = n ? nth % n : 0;
  const f = !ask.length && wait[nth];
  $("first").hidden = !f;
  if (f) swap($("first"), [f.seq, f.times, nth, n, Math.floor(now / 60_000)], () => {
    const c = el("section", "first"), line = el("div", "line"), t = el("div", "", short(f.explain)), acts = el("div", "acts");
    t.append(el("small", "", `${agentName(f.agent)} in ${f.project}, ${ago(f.at)}`));
    line.append(t, el("span", "", n > 1 ? `${nth + 1} of ${n}` : ""));
    acts.append(button("Review", "main", () => openSaved(f)));
    if (n > 1) acts.append(button("Next", "", () => { const old = $("first").firstElementChild; toss(old); nth++; render(); run($("first").firstElementChild, [{ transform: "translateY(10px) scale(.93)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(360, 26)); }));
    c.append(line, acts);
    return keyed(c, f.seq);
  });

  renderCook(st, now);

  // An Urd from before 0.33 can't draw itself here. Everything else still works.
  const old = !live && liveFails > 1 && online && !silent;
  $("old").hidden = !old;
  $("old-say").textContent = "There's no map yet: Urd on your computer didn't send one. If this stays, update Urd there. Requests, alerts and stopping agents work as before.";
  $("now-map").hidden = !live || view.now !== "map";
  $("tab-now").classList.toggle("fills", !$("now-map").hidden);
  $("now-list").hidden = !live || view.now !== "list";
  if (live) {
    const names = live.projects.map((p) => p.name);
    if (project && !names.includes(project)) goProject(null);
    swap($("chips"), [names, project], () => (names.length > 1 ? [null, ...names] : []).map((name) => { const b = el("button", "", name || "All"); b.type = "button"; b.setAttribute("aria-pressed", String(project === name)); b.onclick = () => goProject(name); return b; }));
    if (view.now === "list") {
      const mine = (a) => !project || a.project === project, held = heldNow().filter(mine), ids = new Set(held.map((h) => h.seq)), moving = recent.filter((a) => mine(a) && !ids.has(a.seq)).slice(0, 25);
      const time = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
      swap($("now-list"), [held.map((h) => [h.seq, h.held]), moving.map((a) => [a.seq, a.out])], () => [
        held.length ? [keyed(el("h2", "listhead", "Held at the glass"), "h-held"), ...held.map((a) => item(a, time))] : null,
        keyed(el("h2", "listhead", "Just now, newest first"), "h-now"),
        ...(moving.length ? moving.map((a) => item(a, time)) : [el("p", "empty", "Nothing in the last few minutes.")]),
      ]);
    }
  }

  const un = st.unconnected || [];
  swap($("unchecked"), un.map((u) => [u.label, u.hint]), () => un.map((u) => {
    const s = el("section", "strip quiet"), p = el("p");
    p.append(el("strong", "", `${u.label} is running, and Urd can't see what it does. `), "Quit it, then start it again on your computer with ", el("code", "", u.hint));
    s.append(p);
    return s;
  }));
}
const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
function sawDigest() {
  if (!state.digest || state.digestSeen === state.digest.at) return;
  state.digestSeen = state.digest.at;
  set("state", state).catch(() => {});
}

// --- Waiting ---
function renderWaiting(n) {
  const ask = [...approvals.values()], wait = saved();
  $("wait-head").textContent = `${things(n)} ${n === 1 ? "is" : n ? "are" : "is"} waiting for you`;
  $("wait-sub").textContent = n ? (n === 1 ? "It hasn't run." : n === 2 ? "Neither has run." : "None of these has run.") : "When an agent needs you, it shows up here. What you miss, and what it asks while you let it cook, is saved here.";
  swap($("wait-list"), [ask.map((a) => a.id), wait.map((x) => [x.seq, x.times]), Math.floor(Date.now() / 60_000)], () => [
    ...ask.map((a) => {
      const c = el("article", "want");
      c.append(el("h2", "", short(reqTitle(a))), el("p", "", `${agentName(a.agent || a.tool)} in ${a.project || "a project"} is asking now. No answer means no.`), button("Review", "amber", () => openApproval(a)));
      return keyed(c, `q${a.id}`);
    }),
    ...wait.map((x) => {
      const c = el("article", "want");
      c.append(el("h2", "", short(x.explain)), el("p", "", `${plain(x.why)}.`), el("small", "", `${agentName(x.agent)} in ${x.project}. ${x.times > 1 ? `Asked ${x.times} times, last` : "Asked"} ${ago(x.at)}.`), button("Review", "main", () => openSaved(x)));
      return keyed(c, x.seq);
    }),
  ]);
  $("btn-deny-all").hidden = !ask.length;
}

// --- Last 24 hours ---
let day = null, dayAt = 0, dayError = "", dayBusy = false, replaying = false;
const openHours = new Set(), openSame = new Set();
/** What the list below the ring shows: which results, how many, and a search of the same 24 hours. */
const dayView = { show: "all", limit: 8, q: "", rows: null, busy: false, more: false, problem: "", turn: 0 };
const DAY_KINDS = [["all", "Everything", () => true], ["you", "Waiting for you", (a) => a.out === "waiting"], ["blocked", "Blocked", (a) => a.out === "blocked"], ["yes", "Approved", (a) => a.out === "approved"], ["no", "Not run", (a) => ["saved", "denied"].includes(a.out)], ["other", "Other", (a) => !["waiting", "blocked", "approved", "saved", "denied"].includes(a.out)]];
async function searchDay(q, older = false) {
  const turn = ++dayView.turn;
  dayView.q = q.trim();
  dayView.problem = "";
  if (!older) dayView.rows = dayView.q ? [] : null;
  dayView.busy = !!dayView.q;
  render();
  if (!dayView.q) return;
  try {
    const r = await ask("search", { q: dayView.q, view: true, since: new Date(Date.now() - 86_400_000).toISOString(), before: older ? dayView.rows.at(-1)?.seq : undefined });
    if (turn !== dayView.turn) return;
    dayView.rows.push(...(r.actions || (r.entries || []).map(fromOld)));
    dayView.more = !!r.more;
  } catch (e) {
    if (turn !== dayView.turn) return;
    dayView.problem = e.message;
  }
  dayView.busy = false;
  render();
}
/** The same thing asked again and again is one line, with the rest a tap away. */
function grouped(list, scope) {
  const by = new Map();
  for (const a of list) { const k = [a.agent, a.project, titleOf(a), a.out].join("|"); by.has(k) ? by.get(k).push(a) : by.set(k, [a]); }
  return [...by].map(([k, l]) => {
    if (l.length === 1) return item(l[0]);
    const id = `${scope}|${k}`, open = openSame.has(id), b = item(l[0]);
    b.querySelector("small").textContent = `${who(l[0].agent)} in ${l[0].project}, ${plural(l.length, "time")}, last ${when(l[0].t)}`;
    b.querySelector("code")?.remove();
    b.dataset.key = id;
    b.setAttribute("aria-expanded", String(open));
    b.onclick = () => { open ? openSame.delete(id) : openSame.add(id); render(); };
    if (!open) return b;
    const inner = keyed(el("div", "same"), `${id}|in`);
    inner.append(...l.slice(0, 20).map((a) => item(a)), ...(l.length > 20 ? [el("p", "fine", `And ${num(l.length - 20)} more. Search to see them all.`)] : []));
    return [b, inner];
  });
}
async function loadDay() {
  if (dayBusy || (day && Date.now() - dayAt < 60_000)) return;
  dayBusy = true;
  const end = Math.ceil(Date.now() / 60_000) * 60_000, edges = Array.from({ length: 145 }, (_, i) => end - (144 - i) * 600_000);
  try {
    day = { ...(await ask("activity", { edges })), edges };
    dayError = "";
  } catch (e) {
    dayError = e.message;
  }
  const first = !dayAt;
  dayAt = Date.now();
  dayBusy = false;
  render();
  if (first && day && tab === "day") { showRing(); arrive($("day-list").children, { wait: 100 }); }
}
function renderDay() {
  $("day-body").hidden = replaying;
  $("replay").hidden = !replaying;
  if (replaying) return;
  if (Date.now() - dayAt > (dayError ? 15_000 : 60_000)) loadDay();
  const wait = saved().length + approvals.size;
  const waiting = new Set(saved().map((x) => x.seq));
  // Saved for you some time in the last day isn't the same as still waiting.
  const notable = (day?.notable || []).map((e) => (e.out === "saved" && waiting.has(e.seq) ? { ...e, out: "waiting" } : e));
  const all = day ? day.slots.reduce((s, x) => s + total(x), 0) : 0;
  if (day) swap($("day-sub"), [wait, day.blocked, all], () => { const n = el("span", "", num(all)); if (!$("day-sub").dataset.ran) { $("day-sub").dataset.ran = "1"; runUp(n, all); } return [document.createTextNode(`${num(wait)} waiting, ${num(day.blocked)} blocked, `), n, document.createTextNode(` ${all === 1 ? "action" : "actions"}.`)]; });
  else $("day-sub").textContent = dayError ? `${dayError} If this stays, update Urd on your computer.` : "Asking your computer…";
  const map = view.day === "map", finding = !!dayView.q, pickKind = DAY_KINDS.find((k) => k[0] === dayView.show)[2], seen = notable.filter(pickKind);
  $("day-search").hidden = !day;
  $("day-filter").hidden = !day || finding || !notable.length;
  if (day) swap($("day-filter"), [dayAt, [...waiting], dayView.show], () => DAY_KINDS.map(([k, label, is]) => [k, label, notable.filter(is).length]).filter(([k, , n]) => k === "all" || n || k === dayView.show).map(([k, label, n]) => {
    const b = el("button", "", label);
    b.type = "button";
    if (!day.more) b.append(el("b", "", num(n))); // with more than fit in the list, a count would be short
    b.setAttribute("aria-pressed", String(k === dayView.show));
    b.onclick = () => { dayView.show = k; dayView.limit = 8; render(); };
    return b;
  }));
  if (finding) swap($("day-list"), ["find", dayView.turn, dayView.busy, dayView.rows.length, [...waiting], [...openSame]], () => {
    const head = el("div", "acts found");
    head.append(el("span", "", dayView.busy ? "Searching…" : dayView.problem || (dayView.rows.length ? `Found for “${dayView.q}”` : `Nothing for “${dayView.q}” in the last 24 hours.`)), button("Clear", "link", () => { $("day-q").value = ""; searchDay(""); }), button("Search all time", "link", () => { goTab("history"); $("search-q").value = dayView.q; search(dayView.q); }));
    return [head, ...grouped(dayView.rows.map((e) => (e.out === "saved" && waiting.has(e.seq) ? { ...e, out: "waiting" } : e)), "find"), dayView.more && !dayView.busy ? button("Show older", "wide", () => searchDay(dayView.q, true)) : null];
  });
  $("ring-box").hidden = !day || !map;
  $("btn-replay").hidden = !day || !all;
  if (day && map) {
    swap($("ring"), [dayAt, [...waiting]], () => { const box = el("div"); ring(box, { ...day, notable }, { phone: true, onPick: openAction }); return [...box.childNodes]; });
    $("ring-mid").replaceChildren(el("b", "", num(wait)), "waiting");
    const top = seen.slice().sort((a, b) => (b.out === "waiting") - (a.out === "waiting") || (b.bait ? 1 : 0) - (a.bait ? 1 : 0) || b.t - a.t), rows = grouped(top, "day"), left = rows.length - dayView.limit;
    if (!finding) swap($("day-list"), ["ring", dayAt, [...waiting], dayView.show, dayView.limit, [...openSame]], () => [
      ...rows.slice(0, dayView.limit),
      left > 0 ? button(`Show ${num(Math.min(left, 10))} more`, "wide", () => { dayView.limit += 10; render(); }) : null,
      dayView.limit > 8 ? button("Show fewer", "link", () => { dayView.limit = 8; $("day-filter").scrollIntoView({ block: "center" }); render(); }) : null,
      !top.length ? el("p", "empty", dayView.show === "all" ? "Nothing needed you, and nothing was blocked." : "None in the last 24 hours.") : null,
      left <= 0 && day.more ? el("p", "fine", `${plural(day.more, "older one")} not listed here. Search to find them.`) : null,
    ]);
  } else if (day && !finding) swap($("day-list"), ["list", dayAt, [...openHours], [...waiting], dayView.show, [...openSame]], () => {
    const out = [];
    for (let h = 0; h < 24; h++) {
      const a = 144 - (h + 1) * 6, from = day.edges[a], to = day.edges[a + 6], by = new Map();
      for (let i = a; i < a + 6; i++) { const s = day.slots[i]; for (let j = 0; j < s.length; j += 2) by.set(s[j], (by.get(s[j]) || 0) + s[j + 1]); }
      const n = [...by.values()].reduce((x, y) => x + y, 0), its = seen.filter((e) => e.t >= from && e.t < to), open = openHours.has(h);
      if (!its.length && (!n || dayView.show !== "all")) continue;
      const row = keyed(el("div", "hour"), `h${from}`), bar = el("i");
      bar.style.width = `${Math.min(80, Math.round((n / Math.max(1, all)) * 400))}px`;
      row.append(el("b", "", clock(from)), bar, el("span", "", plural(n, "action")), button(open ? "Hide" : "Who did it", "link", () => { open ? openHours.delete(h) : openHours.add(h); render(); }));
      out.push(row, ...grouped(its, `h${from}`));
      if (open) for (const [i, v] of [...by].sort((x, y) => y[1] - x[1])) { const w = el("div", "who"); w.append(el("span", "", `${agentName(day.who[i].agent)} in ${day.who[i].project}`), el("span", "", num(v))); out.push(w); }
    }
    if (day.more) out.push(el("p", "fine", `${plural(day.more, "older one")} not shown here. Search for them in History.`));
    return out.length ? out : [el("p", "empty", dayView.show === "all" ? "No agent has done anything in the last 24 hours." : "None in the last 24 hours.")];
  });

  // Daily summary, shown for a day
  const dg = state.digest;
  const showDigest = dg && Date.now() - dg.at < 86_400_000;
  $("sec-digest").hidden = !showDigest;
  if (showDigest) {
    const box = $("digest");
    // Drawn once per summary: redrawing would close the parts you've opened.
    const made = !dg.day && !!day?.slots;
    if (box.dataset.at !== String(dg.at) || box.dataset.made !== String(made)) {
      box.dataset.at = String(dg.at);
      box.dataset.made = String(made);
      box.replaceChildren(...digestParts(made ? { ...dg, day: dayFrom(day), made } : dg), el("p", "s"));
    }
    box.lastElementChild.textContent = made ? "Worked out on this phone from Urd's record of the last 24 hours. The next one comes from your computer, laid out like this." : `${dg.by === "claude" ? "Written by Claude from masked summaries, with the numbers from Urd's record" : "Written by Urd"}, ${ago(dg.at)}.`;
    sawDigest();
  }
}
function startReplay() {
  replaying = true;
  render();
  scrollTo(0, 0);
  // Skip the empty stretch before the first thing happened.
  const first = Math.max(0, day.slots.findIndex((s) => total(s)) - 1), data = { ...day, edges: day.edges.slice(first), slots: day.slots.slice(first) };
  player ||= new Glass($("replay-map"), { phone: true, onPick: (a) => { if (a.seq > 0) openAction(a); }, onProject: (n) => player.focus(n) });
  player.focus(null);
  player.replay(data);
  replayControls($("player"), player, data, { on: () => replaying, close: stopReplay, when });
}
function stopReplay() {
  replaying = false;
  player?.replay(null);
  render();
}

// --- History ---
const hist = { range: "today", kind: "sessions", q: "", rib: null, slots: null, act: null, rows: [], sessions: [], total: 0, more: false, understood: [], indexing: false, busy: false, problem: "", at: 0, v: 0, turn: 0 };
/** Search from anywhere: everything, across all time, filtered by the words. */
function search(q) {
  hist.q = q.trim();
  if (hist.q) { hist.kind = "all"; hist.range = "all"; }
  hist.rib = null;
  loadHistory();
}
/** An Urd from before 0.33 answers a search in its own shape. */
const fromOld = (e) => ({ seq: e.seq, t: Date.parse(e.ts), agent: e.agent, project: e.project, words: plain(e.explain || e.what || e.tool), cmd: e.explain ? e.what : "", out: e.decision === "deny" ? "blocked" : e.decision === "ask" ? "asked" : "ok", reach: 0 });
async function loadHistory(ribsToo = true, older = false) {
  const turn = ++hist.turn;
  hist.at = Date.now();
  if (ribsToo || !hist.slots) { hist.slots = slotsFor(hist.range, live?.first ? Date.parse(live.first) : 0); hist.act = null; ribsToo = true; }
  const i = hist.rib, since = hist.range === "all" && i === null ? "1970-01-01T00:00:00Z" : new Date(hist.slots.edges[i ?? 0]).toISOString(), until = i === null ? undefined : new Date(hist.slots.edges[i + 1]).toISOString();
  hist.busy = true;
  hist.problem = "";
  if (!older) { hist.rows = []; hist.sessions = []; hist.more = false; }
  render();
  try {
    const list = hist.kind === "all" ? ask("search", { q: hist.q, view: true, since, until, before: older ? hist.rows.at(-1)?.seq : undefined }) : ask("sessions", { since, until, offset: hist.sessions.length });
    if (ribsToo) ask("activity", { edges: hist.slots.edges }).then((a) => { if (turn === hist.turn) { hist.act = a; hist.v++; render(); showRibs(); } }, () => {});
    const r = await list;
    if (turn !== hist.turn) return;
    if (hist.kind === "all") {
      hist.rows.push(...(r.actions || (r.entries || []).map(fromOld)));
      hist.understood = r.understood || [];
      hist.indexing = !!r.indexing;
      hist.more = !!r.more;
    } else {
      hist.sessions.push(...r.sessions);
      hist.total = r.total;
      hist.more = hist.sessions.length < r.total;
    }
  } catch (e) {
    if (turn === hist.turn) hist.problem = e.message;
  }
  if (turn !== hist.turn) return;
  hist.busy = false;
  hist.v++;
  render();
}
function renderHistory() {
  const st = state.status || {}, words = { today: "today", "7d": "in the last 7 days", "30d": "in the last 30 days", all: "since Urd started" }[hist.range];
  for (const b of $("range").children) b.setAttribute("aria-pressed", String(b.dataset.range === hist.range));
  for (const b of $("kinds").children) b.setAttribute("aria-pressed", String(b.dataset.kind === hist.kind));
  const a = hist.act;
  if (a?.slots) {
    const n = a.slots.reduce((s, x) => s + total(x), 0);
    $("story").textContent = n ? `${plural(n, "action")} ${words}. ${num(a.needed)} needed you, and Urd blocked ${num(a.blocked)}.` : `No agent did anything ${words}.`;
  } else $("story").textContent = "";
  $("ribs").hidden = !a?.slots;
  if (a?.slots) swap($("ribs"), [hist.v, hist.rib], () => { const box = el("div"); ribs(box, a, { ...hist.slots, picked: hist.rib, onPick: (i) => { hist.rib = i; loadHistory(false); } }); return [...box.childNodes]; });
  const ws = st.watches || [], watched = ws.some((w) => w.query.toLowerCase() === hist.q.toLowerCase());
  swap($("search-said"), [hist.v, hist.busy, hist.q, hist.rib, watched], () => {
    const out = [];
    if (hist.q) {
      const p = el("p", "", hist.busy ? "Searching for " : hist.rows.length ? "Found for " : "Nothing found for ");
      p.append(el("strong", "", hist.understood.length ? hist.understood.join(", ") : `“${hist.q}”`), hist.indexing ? ". Older entries are still being indexed, so some may be missing." : ".");
      out.push(p);
    }
    if (hist.rib !== null) { const d = el("div", "acts"); d.append(el("span", "", `Only ${hist.slots.names[hist.rib]}.`), button("Show all", "link", () => { hist.rib = null; loadHistory(false); })); out.push(d); }
    if (hist.q && !hist.busy && !watched) out.push(button("Alert me when this happens", "wide", () => command({ type: "watch-add", query: hist.q }, "Saved. You'll get an alert when an agent does this.")));
    return out;
  });
  swap($("hist-list"), [hist.v, hist.busy, hist.kind], () => {
    if (hist.problem) return [el("p", "empty", hist.problem), el("p", "fine", "If your computer is on, update Urd there: this page needs version 0.33 or later. Search still works with older ones.")];
    if (hist.kind === "all") return hist.rows.length ? hist.rows.map((x) => item(x)) : [el("p", "empty", hist.busy ? "Asking your computer…" : hist.q ? "Try fewer words, or an agent's name." : `Nothing ${words}.`)];
    if (!hist.sessions.length) return [el("p", "empty", hist.busy ? "Asking your computer…" : `No sessions ${words}. Try a longer time.`)];
    return hist.sessions.map((x) => {
      const c = keyed(el("article", "session"), `${x.agent}${x.session_id}${x.cwd}`), h = el("h2", "", `${agentName(x.agent)} in ${x.name}`), first = Date.parse(x.first_ts), last = Date.parse(x.last_ts);
      h.append(el("span", "", Date.now() - last < 90_000 ? `${when(first)} to now` : clock(first) === clock(last) ? when(first) : `${when(first)} to ${sameDay(first, last) ? clock(last) : when(last)}`));
      c.append(h, el("p", "", `${[plural(x.calls, "action"), x.asked ? `${num(x.asked)} asked about` : "", x.blocked ? `${num(x.blocked)} blocked` : "", x.undoable ? `${num(x.undoable)} can be undone` : ""].filter(Boolean).join(", ")}.`), ...(x.actions.length ? x.actions.map((y) => item(y)) : [el("p", "fine", "Only everyday actions, like reading and searching files.")]));
      const acts = el("div", "acts");
      if (Date.now() - last < 1_800_000) acts.append(button("Stop…", "link bad", () => openStopSheet({ agent: x.agent, session: x.session_id, cwd: x.cwd })));
      if (acts.childNodes.length) c.append(acts);
      return c;
    });
  });
  $("search-older").hidden = !hist.more || hist.busy;
  $("search-older").textContent = hist.kind === "all" ? "Show older" : "Show more sessions";
}

// --- Settings and permissions ---
function settingRow(text, sub, ...actions) {
  const r = el("div", "row"), b = el("div", "", text);
  if (sub) { const s = el("small"); s.append(...[sub].flat()); b.append(s); }
  r.append(b, ...actions.filter(Boolean));
  return r;
}
function renderSettings(st, now) {
  const mode = st.mode || "auto";
  for (const b of document.querySelectorAll("[data-mode]")) b.setAttribute("aria-checked", String(b.dataset.mode === mode));
  $("mode-help").textContent =
    mode === "here" ? "Requests appear on your computer's screen. A few can't be asked there (Claude Code in auto or bypass mode, some of Cursor's, urd run agents, MCP tools): those still come here, and say why."
    : mode === "away" ? "Requests come to this phone. If you don't answer in time, the answer is no."
    : `Requests come to this phone once you haven't used your computer for a while. Right now they go to ${st.away ? "this phone" : "your computer"}.`;
  const muted = st.mutedUntil && st.mutedUntil > now;
  $("btn-mute").textContent = muted ? `Alerts muted until ${clock(st.mutedUntil)}` : "Mute alerts for an hour";
  $("btn-mute").disabled = !!muted;
  $("set-picture").checked = !state.openList;

  const work = (st.work || []).filter((x) => x.until > now), trusts = (st.trusts || []).filter((x) => x.until > now), grants = (st.grants || []).filter((x) => x.until > now), allow = st.allowances || [], stops = st.stops || [], ws = st.watches || [];
  const could = canCook(st);
  const sh = st.shadow && st.shadow.until > now ? st.shadow : null, decisions = st.glance?.decisions || [];
  swap($("settings"), [work, trusts, grants, allow, stops, ws, could, sh, decisions, st.lookout, st.company, state.frozen, Math.floor(now / 60_000)], () => {
    const tag = (t) => el("span", "good", t), sec = (title, note, rows) => [el("h2", "", title), note ? el("p", "sub", note) : null, ...rows];
    const can = [
      ...work.map((x) => settingRow(`${agentName(x.agent)} in ${x.project}`, [tag("Let it cook. "), `Until ${when(x.until)}${x.push ? ", and it may push to main" : ""}. ${num(x.approved)} approved without asking, ${num(x.waiting)} saved for you.`], endCook(x))),
      ...trusts.map((x) => settingRow(`${agentName(x.agent)} in ${x.project}`, [tag("Trusted session. "), `${x.plan ? `Working on its plan (#${x.plan}). ` : ""}Until ${clock(x.until)}. ${x.used} of ${x.limit} actions approved so far.`], button("End", "", () => command({ type: "end-trust", id: x.id }, "Ended. A list of what it approved is on its way.")))),
      ...grants.map((x) => settingRow(short(x.explain), [tag("Approved for a while. "), `${agentName(x.agent)} in ${x.project}, until ${clock(x.until)}.${x.covers ? ` Covers ${plain(x.covers)}.` : ""}`], button("End", "", () => command({ type: "revoke", grantId: x.id }, "Ended.")))),
      ...allow.map((x) => settingRow(short(x.explain), [tag("Always allowed. "), `${agentName(x.agent)} in ${x.project}.${x.covers ? ` Covers ${plain(x.covers)}.` : ""}`], button("Remove", "", () => command({ type: "remove-allowance", id: x.id }, "Removed. It will ask you again.")))),
      sh ? settingRow("Shadow mode", [tag("On while Urd learns how you work. "), `Until ${when(sh.until)}. ${plural(sh.quiet, "everyday action")} let through and recorded so far. Risky actions still ask; dangerous ones are still blocked.`], button("End", "", () => command({ type: "end-shadow" }, "Ended. Urd asks as usual again, and a summary is on its way."))) : null,
    ].filter(Boolean);
    return [
      could.length ? sec("Let an agent work without asking", typeof st.company?.cook === "number" ? `${st.company.name} allows at most ${plural(st.company.cook, "hour")}.` : null, could.map((r) => settingRow(`${agentName(r.agent)} in ${r.project}`, "Asks you about risky actions.", button("Let it cook…", "", () => openWorkSheet(r, r.cwd))))) : null,
      sec("What can run without asking you", null, can.length ? [...can, grants.length > 1 ? button("End everything approved for a while", "wide", () => command({ type: "revoke", grantId: "all" }, "Ended.")) : null] : [settingRow("Nothing", "Every risky action asks you.")]),
      ...companyRows(st.company, sec),
      sec("Stopped agents", null, state.frozen ? [settingRow("Every agent is stopped", "Let them run again with the button below.")] : stops.length ? stops.map((x) => settingRow(`${x.label.charAt(0).toUpperCase()}${x.label.slice(1)}`, `Stopped ${ago(Date.parse(x.at))}`, button("Let it run", "", async () => {
        if (!(await confirmIdentity())) return;
        await command({ type: "unstop", id: x.id }, "It can run again. Send the agent a new prompt to carry on.");
      }))) : [settingRow("Nothing is stopped", "Stop every agent at once, or only one.", button("Stop agents…", "danger", openStopAll))]),
      stops.length && !state.frozen ? button("Stop more agents…", "wide danger", openStopAll) : null,
      ...lookoutRows(st.lookout, sec),
      sec("Saved searches", ws.length ? "You get an alert when an agent does one of these." : null, ws.length ? ws.map((w) => settingRow(w.label, w.query, button("Remove", "", async () => {
        if (!(await confirmIdentity())) return;
        await command({ type: "watch-remove", id: w.id }, "Removed. You won't get alerts for it any more.");
      }))) : [settingRow("None yet", "Search in History, then choose Alert me when this happens.")]),
      decisions.length ? sec("Recent decisions", null, decisions.map((d) => {
        const ok = /^approved/.test(d.outcome), risky = /may have run|saved/i.test(d.outcome);
        const words = el("span", risky ? "c1" : ok ? "good" : "bad", `${d.outcome.charAt(0).toUpperCase()}${d.outcome.slice(1)}. `);
        return settingRow(short(d.explain), [words, `${agentName(d.agent)} in ${d.project}, ${ago(d.at)}.`]);
      })) : null,
    ];
  });
}

/** What the company this computer joined has stopped or requires. An Urd from before 0.38 doesn't say. */
function companyRows(c, sec) {
  if (!c) return [];
  const rows = [
    ...c.stops.map((x) => settingRow(`${c.name} stopped ${x.label}`, `${x.note ? `"${x.note}" ` : ""}${x.by}, ${ago(Date.parse(x.at))}. Only ${c.name} can lift this.`)),
    ...c.missing.map((m) => settingRow(`${c.name} requires ${m.say}`, [c.blocking ? "Agents don't run until it is. At your computer: " : "Turn it on at your computer: ", el("code", "", m.fix)])),
    c.cook === false ? settingRow("Let it cook is off", `${c.name} has turned it off.`) : null,
    c.shadow ? null : settingRow("Shadow mode is off", `${c.name} has turned it off.`),
  ].filter(Boolean);
  return [sec(c.name, `Your computer has joined ${c.name}'s control centre.`, rows.length ? rows : [settingRow("Nothing is stopped", "Everything it requires is on.")])];
}

/** What the lookout sees. An Urd from before 0.37 doesn't say. */
function lookoutRows(l, sec) {
  if (!l) return [];
  if (!l.on) return [sec("Unknown programs", null, [settingRow("Nobody is watching for them", ["The lookout spots agents that aren't connected to Urd. Turn it on at your computer with ", el("code", "", "sudo urd lookout on")])])];
  return [
    sec("Unknown programs", l.files.on ? "The lookout is watching for agents Urd doesn't know, and for programs opening your keys or a decoy." : "The lookout is watching for agents Urd doesn't know. It can't see who opens your files yet: urd lookout on your computer says why.", l.programs.length
      ? l.programs.map((p) => settingRow(p.name, `${p.what}${p.startedBy ? `. Started by ${p.startedBy}` : ""}, ${ago(p.since)}.`, button("It's fine…", "", () => programFine(p)), p.stoppable ? button(p.state === "stopping" ? "Stopping…" : "Stop…", "danger", () => stopProgram(p)) : null))
      : [settingRow("None right now", "You get an alert when one appears.")]),
    l.fine.length ? sec("Programs you said are fine", null, l.fine.map((f) => settingRow(f.name, f.key.startsWith("talks:") ? "May talk to an AI service and run commands." : f.key.startsWith("key:") ? "May open your keys." : "May open a decoy.", button("Remove", "", () => command({ type: "program-forget", id: f.key }, "Removed. It will raise an alert again."))))) : null,
  ];
}

function button(label, cls, onclick) {
  const b = el("button", "btn " + cls, label);
  b.type = "button";
  b.onclick = () => Promise.resolve(onclick()).catch((e) => error(e.message));
  return b;
}
async function dismiss(x) {
  state.alerts = (state.alerts || []).filter((y) => y !== x);
  await set("state", state);
  render();
}
async function command(obj, done) {
  await reply("command", obj);
  if (done) note(done);
  setTimeout(poll, 800);
}

// --- One action, over everything ---
function openReview(what, card) {
  const again = !!reviewing;
  if (!again && !history.state?.layer) history.pushState({ layer: 1 }, "");
  reviewing = what;
  for (const n of card.querySelector(".in")?.children || []) n.classList.add("rise");
  $("review-body").replaceChildren(card);
  document.body.classList.add("locked");
  renderReview(Date.now());
  quiet(520);
  if (again) $("review").hidden = false;
  else {
    page.open(what.key && cardFor(what.key), $("review"));
    // A second tap meant for the list can't land on an answer.
    $("review").classList.add("opening");
    setTimeout(() => $("review").classList.remove("opening"), 260);
  }
  $("review-close").focus({ preventScroll: true });
}
/** Closes it back into its card. `how`: the card then lifts off (yes) or breaks in two (no), as `then` takes it out of the list. */
async function closeReview(back = false, how = null, then = null) {
  if (!reviewing) return;
  const key = reviewing.key;
  reviewing = null;
  quiet(how ? 900 : 420);
  if (!setting) document.body.classList.remove("locked");
  if (!back && !setting && history.state?.layer) history.back();
  await settled(page.close(key && cardFor(key), $("review")), 450);
  if (!reviewing) { $("review").hidden = true; $("review-body").replaceChildren(); }
  if (!how) return;
  const c = key && cardFor(key);
  if (c) how === "no" ? snap(c) : lift(c);
  then?.();
}
/** The next card comes up as this one goes. */
const toss = (node) => lift(node);
/** An answer on its way: the button reads your finger, then ticks once it's sent. */
function answering(yes) {
  const b = yes ? $("review-body").querySelector(".yes") : null;
  b?.classList.add("reading");
  return { no: () => b?.classList.remove("reading"), async done() { if (!b) return; b.classList.replace("reading", "done"); run(b, [{ transform: "scale(.94)" }, { transform: "scale(1)" }], spring(420, 15)); if (moving()) await new Promise((ok) => setTimeout(ok, 420)); } };
}
const PRINT = ["M8 12a10 10 0 0 1 18 0", "M6 20c1-4 1-11 11-11s10 7 10 11", "M11 26c1-3 1-5 1-7a5 5 0 0 1 10 0c0 3 0 5-1 8", "M17 19c0 4-.4 7-1.6 10"], TICK = ["m8 18 6.5 6.5L26 11"];
function yesButton(onclick) {
  const b = button("", "yes", onclick);
  const draw = (cls, paths) => { const v = document.createElementNS("http://www.w3.org/2000/svg", "svg"); for (const [k, x] of [["class", cls], ["viewBox", "0 0 34 34"], ["width", "28"], ["height", "28"], ["aria-hidden", "true"]]) v.setAttribute(k, x); for (const d of paths) { const q = document.createElementNS("http://www.w3.org/2000/svg", "path"); q.setAttribute("d", d); q.setAttribute("pathLength", "1"); v.append(q); } return v; };
  b.append(el("span", "", "Approve"), draw("print", PRINT), draw("tick", TICK));
  return b;
}
function renderReview(now) {
  if (!reviewing) return;
  if (reviewing.id) cards.get(reviewing.id)?.tick(now);
  swap($("review-state"), [reviewing.out, reviewing.said], () => [dot(reviewing.out), el("span", `c${KIND[reviewing.out]}`, reviewing.said)]);
}
/** A request waiting for an answer. Its card is built once and kept, so what you opened stays open. */
function openApproval(a) {
  let c = cards.get(a.id);
  if (!c) cards.set(a.id, (c = approvalCard(a)));
  openReview({ id: a.id, key: `q${a.id}`, out: "asking", said: "Asking you now" }, c.card);
}
const steps = (a) => {
  const s = el("div", "steps");
  s.append(el("b", "", "How far it goes"), ...stepsFor(a).map(([t, c]) => { const x = el("span"), i = el("i"); i.style.color = c; x.append(i, el("span", "", t)); return x; }));
  return s;
};
const factList = (pairs) => { const d = el("dl", "facts"); for (const [k, v] of pairs) if (v) d.append(el("dt", "", k), el("dd", "", v)); return d; };

/** Something saved for you: approve it with your finger, or turn it down. */
function openSaved(x) {
  openAction({ seq: x.seq, t: x.at, agent: x.agent, project: x.project, words: plain(x.explain), cmd: x.what, out: "waiting" }, x);
}
/** Anything in a list or the map. What the list has shows at once; the rest comes from your computer. */
function openAction(a, keep) {
  const asking = [...approvals.values()].find((x) => x.seq === a.seq);
  if (asking) return openApproval(asking);
  const s = keep || saved().find((x) => x.seq === a.seq), out = s ? "waiting" : outOf(a);
  const card = el("div", "card"), body = el("div", "in"), foot = el("div", "foot");
  const draw = (b, d) => {
    const cmd = d ? d.full : a.cmd, o = s ? "waiting" : outOf(b), rest = b.words.slice(titleOf(b).length).replace(/^\. /, "");
    const why = s ? `${plain(s.why)}.` : rest ? `${plain(rest)}.` : d && b.tier !== "low" && !b.note && plain(d.summary) !== b.words ? d.summary : "";
    const parts = [el("h1", "what", titleOf(b))];
    if (why) parts.push(el("p", "", why));
    if (cmd) parts.push(el("pre", "cmd", cmd));
    parts.push(factList([["Who", `${who(b.agent)}${b.project ? `, in ${b.project}` : ""}`], ["Goes to", b.to], ["When", `${when(b.t)}, ${ago(b.t).toLowerCase()}`], ["Asked", s && s.times > 1 ? `${s.times} times` : ""], ["Why it's here", s ? (s.late ? "Nobody answered when it asked" : "Saved while you let it cook") : ""], ["Folder", d?.folder], ["Entry", `#${b.seq}`]]));
    if (d && !b.note) parts.push(steps({ ...b, out: o }));
    if (d && b.undo) {
      const p = el("p", "sub", "Urd saved the files first, so this can be undone. Undo it on your computer, in the dashboard, or with ");
      p.append(el("code", "", `urd undo ${b.seq}`));
      parts.push(p);
    } else if (KIND[o] === 2) parts.push(el("p", "sub", "Nothing changed: it never ran."));
    if (!d && b.note !== true) parts.push(el("p", "fine", "Asking your computer for the rest…"));
    body.replaceChildren(...parts);
  };
  draw(a);
  if (s) {
    const row = el("div", "answer");
    row.append(button("Don't run", "", async () => {
      await command({ type: "work-dismiss", id: String(s.seq) }, "It won't run. It stays in the record.");
      await turnedDown(s.seq, "no");
    }));
    if (s.canApprove) row.append(yesButton(async () => {
      if (sending) return;
      sending = true;
      const b = answering(true);
      try {
        if (!(await confirmIdentity())) return b.no();
        await command({ type: "work-allow", id: String(s.seq) }, s.hears ? `Approved. Urd tells ${agentName(s.agent)}, and it can run once in the next 2 hours.` : `Approved. ${s.idle ? `${agentName(s.agent)} has stopped, so tell it to try again.` : "Tell the agent to try it again."}`);
        await b.done();
      } catch (e) {
        b.no();
        throw e;
      } finally {
        sending = false;
      }
      await turnedDown(s.seq, "yes");
    }));
    else foot.append(el("p", "sub", "This can't be approved ahead of time. Tell the agent to try it again, and answer when it asks."));
    foot.prepend(row);
  } else if (a.agent && a.agent !== "urd" && a.agent !== "user" && Date.now() - a.t < 1_800_000) foot.append(button(`Stop ${agentName(a.agent)}…`, "danger", () => openStopSheet({ agent: a.agent, session: a.session, cwd: a.root })));
  card.append(body, ...(foot.childNodes.length ? [foot] : []));
  const mine = { seq: a.seq, key: String(a.seq), out, said: resultWords({ ...a, out }) || "A note from Urd" };
  openReview(mine, card);
  ask("action", { seq: a.seq }).then((d) => { if (reviewing === mine) draw({ ...d.action, held: undefined }, d); }, () => { if (reviewing === mine) body.lastElementChild.textContent = "Your computer didn't send the rest."; });
}
/** Answered: gone from here at once. If your computer didn't get it, it comes back. */
async function turnedDown(seq, how) {
  await closeReview(false, how, () => {
    turned.add(seq);
    setTimeout(() => turned.delete(seq), 15_000);
    glass.setWorld({ held: heldNow() });
    render();
  });
}
/** An answer is being sent: a second tap does nothing. */
let sending = false;

const cards = new Map();

/** A request waiting for you: what the agent wants to do, the exact command, why Urd asked, and your answer. */
function approvalCard(a) {
  const card = el("div", "card"), body = el("div", "in"), foot = el("div", "foot");
  const parts = [el("div", "odd", "That's odd."), el("h1", "what", reqTitle(a)), el("p", "who1", `${agentName(a.agent || a.tool)} in ${a.project || "a project"} is asking.`)];
  const total = Math.max(1, a.expires - (a.sentAt || a.expires - 120000));
  const tl = el("div", "timeleft"), left = el("span", "count");
  tl.append(left, "left. No answer means no.");
  parts.push(tl);
  let raw = null;
  // In plain words first, then exactly what it runs: always shown, since that's what you approve.
  if (a.what && a.plan) {
    // The plan is shown in full below; this is the same thing as the agent sent it.
    const box = el("details");
    box.append(el("summary", "", "The request itself"), el("pre", "cmd", a.what));
    raw = box;
  } else if (a.what) {
    const cmd = el("pre", "cmd clamp", a.what);
    parts.push(cmd);
    if (a.what.split("\n").length > 4 || a.what.length > 170) {
      const more = button("Show all of it", "link", () => {
        cmd.classList.toggle("clamp");
        more.textContent = cmd.classList.contains("clamp") ? "Show all of it" : "Show less";
      });
      parts.push(more);
    } else cmd.classList.remove("clamp");
  }
  // A plan waiting for a go-ahead: the plan itself.
  if (a.plan) parts.push(el("div", "plan", a.plan), ...(raw ? [raw] : []));
  // The file change itself, when it's one.
  if (a.diff) {
    const box = diffBox(a.diff);
    box.hidden = true;
    const t = button(`Show the changes (${a.diff.summary})`, "link", () => {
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
  // Drawn once your computer has said how far it goes.
  const far = el("div");
  parts.push(far);

  const also = el("div", "also");
  also.append(el("h3", "", "Or say yes to more"));
  const blank = also.childNodes.length;
  // Asked again and again: one broader yes is the better offer, so it goes first.
  if (a.canWork) {
    if (a.askHour) also.append(el("p", "s", `That's ${a.askHour} questions from ${a.project || "this project"} in an hour.`));
    also.append(button("Approve, and let it cook…", a.askHour ? "offer" : "", () => openWorkSheet(a, a.canWork, a)));
  }
  // Root access is approved one action at a time: with root, an agent could switch Urd off.
  const single = (a.rules || []).some((r) => ["admin-rights", "sudo-password", "tamper-urd", "bait-touched", "money-move", "mcp-first-use"].includes(r));
  const only = [];
  if (single) only.push(el("p", "s", "This is approved one action at a time."));
  else if (a.plan) {
    // Approve the plan once, and let the session work on it for a while.
    if (a.canTrust) also.append(button("Approve, and let it work on this plan…", "", () => openTrustSheet(a)));
  } else {
    also.append(button("Approve, and don't ask about this one for 10 minutes", "", () => answer(a, "allow", { minutes: 10 })));
    // Sending data out or touching secrets is never approved for good.
    if (a.noStanding) only.push(el("p", "s", "This kind of action can't be always allowed."));
    else also.append(button("Approve, and always allow this here", "", () => answer(a, "allow", { always: true })));
    if (a.covers) only.push(el("p", "s covers", `${a.noStanding ? "Ten minutes covers only" : "Both cover only"} ${a.covers}`));
    // An older Urd on the computer has no work time to offer.
    if (a.canTrust && !a.canWork) also.append(button("Trust this session for a while…", "", () => openTrustSheet(a)));
  }
  if (also.childNodes.length === blank) also.replaceChildren();
  also.append(...only);
  parts.push(also, button(`Stop ${agentName(a.agent)}…`, "link bad", () => openStopSheet({ agent: a.agent, session: a.session, cwd: a.cwd })));
  body.append(...parts);

  const timer = el("div", "timer"), bar = el("div"), row = el("div", "answer");
  timer.append(bar);
  row.append(button("Deny", "", () => answer(a, "deny")), yesButton(() => answer(a, "allow")));
  foot.append(timer, row);
  card.append(body, foot);
  const tick = (now) => {
    const ms = Math.max(0, a.expires - now);
    bar.style.width = `${Math.min(100, (ms / total) * 100)}%`;
    left.textContent = mmss(ms);
    const seen = !far.firstChild && live?.held.find((h) => h.seq === a.seq);
    if (seen) far.append(steps({ ...seen, out: "asking" }));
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
  openSheet();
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
  const label = el("label", "switch");
  const push = el("input");
  push.type = "checkbox";
  push.className = "sw";
  push.setAttribute("role", "switch");
  label.append(el("span", "", "It may also push to main"), push);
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
        await command({ type: "work", agent: who.agent, cwd: folder, id: `${who.agent}|${folder}`, trust }, "Sent. It shows under Now once your computer confirms.");
      } catch (e) {
        error(e.message);
      }
    };
    opts.push(b);
  }
  $("sheet-options").replaceChildren(...opts);
  openSheet();
}

// --- Programs that aren't agents Urd checks (the lookout found them) ---
async function stopProgram(p) {
  if (!(await sure(`Stop ${p.name}?`, "It and everything it started close at once, without saving. It can be opened again.", "Stop it"))) return;
  await command({ type: "program-stop", id: p.run }, "Sent. It closes in a moment.");
}
async function programFine(p) {
  if (!(await sure("Do you know this program?", `Urd won't alert you about ${p.name} doing this again. Say yes only if you know what it is.`, "Yes, it's fine"))) return false;
  await command({ type: "program-fine", id: p.key }, `${p.name} won't raise this alert again.`);
  return true;
}

// --- Stop sheet: how much to stop ---
/** Everything, or one agent. Stopping takes this second tap, and nothing more. */
function openStopAll() {
  $("sheet-title").textContent = "Stop agents";
  const all = el("button", "option all");
  all.type = "button";
  all.append(el("b", "", "Stop every agent"), el("span", "", "Nothing new they ask for runs until you let them run again. What had already started carries on."));
  all.onclick = () => { closeSheet(); freeze().catch((e) => error(e.message)); };
  const end = el("button", "option");
  end.type = "button";
  end.append(el("b", "", "Stop, and end what's running"), el("span", "", "Also ends commands they've already started, like a build or a dev server. Work can be left half done."));
  end.onclick = () => { closeSheet(); freeze(true).catch((e) => error(e.message)); };
  const seen = new Set(), list = live ? live.agents.filter((a) => a.state !== "stopped") : (state.status?.glance?.working || []);
  const one = list.filter((a) => { const k = `${a.agent}|${a.project}|${a.session || ""}`; return !seen.has(k) && seen.add(k); }).slice(0, 12).map((a) => {
    const b = el("button", "option");
    b.type = "button";
    b.append(el("b", "", `${agentName(a.agent)} in ${a.project}`), el("span", "", `${a.state === "idle" ? "Idle" : "Working"}${a.helpers ? `, with ${plural(a.helpers, "helper")}` : ""}${a.last ? `. Last action ${ago(a.last)}` : ""}.`));
    b.onclick = () => openStopSheet({ agent: a.agent, session: a.session, cwd: a.cwd });
    return b;
  });
  $("sheet-options").replaceChildren(all, end, ...(one.length ? [el("h3", "", "Or only one"), ...one] : []));
  openSheet();
}

function openStopSheet(ref) {
  $("sheet-title").textContent = `Stop ${agentName(ref.agent)}`;
  const too = el("label", "switch"), box = el("input"), opts = [];
  box.type = "checkbox";
  box.className = "sw";
  box.setAttribute("role", "switch");
  const words = el("span", "", "Also end what's running");
  words.append(el("small", "", "Otherwise a command that had already started carries on. Ending it can leave work half done."));
  too.append(words, box);
  const opt = (title, hint, body) => {
    const b = el("button", "option");
    b.type = "button";
    b.append(el("b", "", title), el("span", "", hint));
    b.onclick = async () => {
      closeSheet();
      try {
        await command({ type: "stop", ...body, ...(box.checked ? { end: true } : {}) }, "Stop sent. It shows in Settings, under Stopped agents, once your computer confirms.");
      } catch (e) {
        error(e.message);
      }
    };
    opts.push(b);
  };
  if (ref.session) opt("Just this session", "Other work by the same agent carries on.", { scope: "session", agent: ref.agent, session: ref.session, cwd: ref.cwd });
  if (ref.session) opt("This session and every agent it started", "Also any agent it starts later. Others carry on.", { scope: "family", agent: ref.agent, session: ref.session, cwd: ref.cwd });
  if (ref.agent) opt(`${agentName(ref.agent)}, everywhere`, "Nothing new it asks for runs, in any session.", { scope: "agent", agent: ref.agent });
  if (ref.cwd) opt(`Every agent in ${projectOf(ref.cwd)}`, "Agents in other projects carry on.", { scope: "project", cwd: ref.cwd });
  $("sheet-options").replaceChildren(too, ...opts);
  openSheet();
}

// --- Actions ---
// Approve, and anything that loosens Urd, is signed with this phone's fingerprint key (when it
// has one). Your computer checks the signature, so nothing can approve without your fingerprint.
const SIGNED_COMMANDS = new Set(["resume", "unstop", "trust-site", "mute", "watch-remove", "work", "work-allow", "program-stop", "program-fine"]);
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
  if (sending) return;
  sending = true;
  const yes = answering(decision === "allow" && !extra.trust && !extra.minutes && !extra.always);
  try {
    const over = () => { if (!approvals.has(a.id)) throw new Error("It's no longer asking, so nothing was approved."); };
    if (decision === "allow" && (a.burst || a.night) && !(await sure("Take a second look", `${a.burst ? `This session has asked ${a.burst} times in 10 minutes. ` : "It's late. "}Approve: ${plain(a.explain || a.summary)}?`, "Approve it"))) return yes.no();
    if (extra.always && !(await sure("Always allow this?", `Always allow ${plain(a.covers || "this")} for ${agentName(a.agent)} in ${a.project}. It won't ask again until you remove it.`, "Always allow it"))) return yes.no();
    const works = String(extra.trust || "").startsWith("work:");
    if (extra.trust && !works && !(await sure("Trust this session?", `${agentName(a.agent)} in ${a.project} won't ask for ${extra.trust} minutes, up to 40 actions.`, "Trust it"))) return yes.no();
    if (decision === "allow") over();
    if (decision === "allow" && !(await confirmIdentity())) return yes.no();
    const shown = decision === "allow" && a.signText ? { shown: await shownDigest(a) } : {};
    await reply("reply", { type: "reply", id: a.id, decision, ...extra, ...shown });
    answered.add(a.id);
    const open = reviewing?.id === a.id;
    if (open) reviewing.leaving = true;
    note(decision === "deny" ? "Denied." : works ? "Approved, and now it can cook. What needs you is saved under Waiting." : extra.trust ? `Approved, and this session is trusted for ${extra.trust} minutes. End it any time in Settings.` : extra.minutes ? `Approved, and ${a.covers || "the same kind of action"} for ${extra.minutes} minutes.` : extra.always ? "Approved, and always allowed here from now on." : "Approved.");
    await yes.done();
    const gone = () => { approvals.delete(a.id); render(); };
    if (open && reviewing?.id === a.id) await closeReview(false, decision === "deny" ? "no" : "yes", gone);
    else gone();
  } catch (e) {
    yes.no();
    error(e.message);
  } finally {
    sending = false;
  }
}

function waitForComputer(kind) {
  pending = kind;
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    if (pending !== kind) return;
    note("Your computer hasn't confirmed yet. It may be asleep or offline. The request is kept and applies when it reconnects.");
  }, 20000);
  toast(kind === "resuming" ? "Waiting for your computer to confirm…" : "Stopping all agents. Waiting for your computer to confirm…", kind === "stopping");
  render();
}

async function freeze(end) {
  await reply("command", { type: "freeze", ...(end ? { end: true } : {}) });
  waitForComputer("stopping");
}

async function resume() {
  if (!(await sure("Let all agents run again?", "They won't pick up where they left off. Send your agent a new prompt.", "Let them run"))) return;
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
  $("btn-freeze").onclick = openStopAll;
  $("btn-resume").onclick = () => resume().catch((e) => error(e.message));
  $("set-picture").onchange = () => { state.openList = !$("set-picture").checked; set("state", state).catch((e) => error(e.message)); };
  $("btn-notify").onclick = enableNotifications;
  $("toast-ok").onclick = () => toast("");
  $("review-close").onclick = () => closeReview();
  addEventListener("popstate", () => { if (!$("sheet").hidden && sheetBox?.open) closeSheet(); if (reviewing) closeReview(true); else if (setting) openSettings(false, true); });
  addEventListener("keydown", (e) => { if (e.key === "Escape") { if (sheetBox?.open) closeSheet(); else if (reviewing) closeReview(); else if (setting) openSettings(false); } });
  for (const b of document.querySelectorAll("[data-tab]")) b.onclick = () => goTab(b.dataset.tab);
  $("go-search").onclick = () => {
    const from = $("go-search").getBoundingClientRect(), form = $("search-form");
    goTab("history");
    $("search-q").focus({ preventScroll: true });
    unfurl({ getBoundingClientRect: () => from }, form, form.querySelector(".findglass"), form.querySelector("svg"));
  };
  $("day-search").onsubmit = (e) => { e.preventDefault(); $("day-q").blur(); searchDay($("day-q").value); };
  $("day-q").oninput = () => { if (!$("day-q").value && dayView.q) searchDay(""); };
  $("go-settings").onclick = $("settings-x").onclick = () => openSettings(!setting);
  for (const b of document.querySelectorAll("[data-view]")) b.onclick = () => { if (view[tab] === b.dataset.view) return; view[tab] = b.dataset.view; if (replaying) stopReplay(); quiet(300); render(); const map = b.dataset.view === "map"; if (map) run($(tab === "now" ? "map" : "ring-box"), [{ transform: "scale(.9)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(260, 24)); if (!map || tab === "day") arrive($(tab === "now" ? "now-list" : "day-list").children); };
  for (const b of document.querySelectorAll("[data-range]")) b.onclick = () => { hist.range = b.dataset.range; hist.rib = null; loadHistory(); };
  for (const b of document.querySelectorAll("[data-kind]")) b.onclick = () => { hist.kind = b.dataset.kind; if (hist.kind === "sessions") { hist.q = ""; $("search-q").value = ""; } loadHistory(false); };
  $("search-form").onsubmit = (e) => { e.preventDefault(); $("search-q").blur(); search($("search-q").value); };
  $("search-older").onclick = () => loadHistory(false, true);
  $("btn-replay").onclick = startReplay;
  $("btn-deny-all").onclick = () => command({ type: "deny-all" }, "Everything waiting was denied.").catch((e) => error(e.message));
  $("btn-mute").onclick = () => command({ type: "mute", minutes: 60 }, "Alerts are muted for an hour. A touched decoy still alerts you.").catch((e) => error(e.message));
  $("sheet-cancel").onclick = closeSheet;
  $("sheet-scrim").onclick = closeSheet;
  for (const b of document.querySelectorAll(".modes button")) b.onclick = () => setMode(b.dataset.mode).catch((e) => error(e.message));
  $("btn-unpair").onclick = async () => {
    if (!(await sure("Unpair this phone?", "It will no longer get or answer requests.", "Unpair it", true))) return;
    await clearAll();
    location.href = "/";
  };
  // A notification was tapped: show its request.
  navigator.serviceWorker?.addEventListener("message", (e) => { if (e.data?.open) wantOpen = e.data.open; poll(); });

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
