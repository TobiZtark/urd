// The picture on Urd's dashboard and phone app: your projects as glass dishes inside your computer,
// and the commands agents ask to run, moving out as far as they'd go. Used by both, so they always
// draw the same thing. It only draws what it's given: nothing is decided or fetched here, and every
// view that has a picture also has a list with the same entries.

const AGENTS = { "claude-code": "Claude Code", cursor: "Cursor", antigravity: "Antigravity", opencode: "OpenCode", codex: "Codex", copilot: "GitHub Copilot CLI", gemini: "Gemini CLI", shell: "Unnamed agent", local: "A program on this computer" };
export const agentName = (a) => AGENTS[a] || (a && a.startsWith("mcp:") ? `MCP server "${a.slice(4)}"` : a || "An agent");
export const keyOf = (agent, session) => `${agent}\u0000${session}`;

// 0 went ahead, 1 waiting for you, 2 stopped, 3 sent back to be rewritten
export const KIND = { ok: 0, earlier: 0, approved: 0, saved: 1, waiting: 1, asking: 1, asked: 1, unanswered: 1, blocked: 2, denied: 2, "sent-back": 3 };
export const COLOR = ["#7fd6ff", "#ffc46b", "#ff9583", "#a9badb"];
export const REACH = ["Its project", "Your computer", "The internet", "Passwords"];
/** How an action ended, in words. */
export const RESULT = { ok: "Went ahead", earlier: "Went ahead on an earlier yes", approved: "Approved by you", denied: "Denied", blocked: "Blocked", "sent-back": "Sent back to be rewritten", saved: "Saved for you, not run", waiting: "Waiting for you", asking: "Asking you now", asked: "Asked on the computer", unanswered: "May have run" };

/** What to call it now: something held for you is waiting, whatever the record says so far. */
export const outOf = (a) => (a.held === "asking" ? "asking" : a.held === "saved" ? "waiting" : a.out);
export const who = (a) => (a === "user" ? "You" : a === "urd" ? "Urd" : agentName(a));
/** The first thing Urd says about it: enough for a list. */
export const titleOf = (a) => a.words.split(/\. (?=[A-Z])/)[0];
export const resultWords = (a) => (a.note ? "" : a.out === "ok" ? (a.undo ? "Done, can be undone" : "Went ahead") : RESULT[outOf(a)]);
/** How far it goes, step by step: words and a colour for each. */
export function stepsFor(a) {
  const o = KIND[outOf(a)], c = COLOR[o], ok = COLOR[0], out = outOf(a), stop = out === "asking" ? "held here while it asks you" : o === 1 && out !== "unanswered" ? "held here, waiting for you" : "stopped here, it never ran", s = [[`${who(a.agent)} in ${a.project} asked`, ok]];
  if (out === "sent-back") return [...s, ["Sent back to the agent to be written plainly", c]];
  if (out === "unanswered") return [...s, ["The agent stopped waiting for your answer, so it may have run", c]];
  const held = o === 1 || o === 2;
  if (a.reach === 0) s.push(held ? [`In ${a.project}: ${stop}`, c] : [`Stays in ${a.project}`, ok]);
  if (a.reach === 1) s.push(held ? [`Edge of ${a.project}: ${stop}`, c] : [a.into ? `Goes into ${a.into}` : "Goes into your computer, outside the project", ok]);
  if (a.reach === 2) s.push([held ? `Would go out of ${a.project}` : `Goes out of ${a.project}`, held ? c : ok], held ? [`Edge of your computer: ${stop}`, c] : [`Goes out to the internet${a.to ? `: ${a.to}` : ""}`, ok]);
  if (a.reach === 3) s.push(held ? [`Passwords: ${stop}`, c] : ["Reaches your passwords and keys", ok]);
  return s;
}

const RAD = Math.PI / 180;
const FONT = "Geist, system-ui, sans-serif", MONO = "'Geist Mono', ui-monospace, monospace";
// Where the dishes stand, for one to eight projects: x, y and size, in a 980 by 640 picture.
const PLACES = [
  [],
  [[0, -14, 178]],
  [[-196, -24, 150], [150, -40, 150]],
  [[-222, -34, 122], [226, -44, 118], [0, 98, 120]],
  [[-222, -42, 118], [16, -126, 118], [232, -24, 118], [-16, 112, 118]],
  [[-262, -20, 96], [-88, -128, 96], [112, -130, 96], [262, -34, 96], [-40, 84, 96]],
  [[-262, -20, 96], [-88, -128, 96], [112, -130, 96], [262, -34, 96], [-150, 104, 96], [62, 96, 96]],
  [[-290, -10, 84], [-150, -118, 84], [28, -146, 84], [200, -108, 84], [298, -14, 84], [-150, 102, 84], [36, 88, 84]],
  [[-290, -10, 80], [-150, -118, 80], [28, -146, 80], [200, -108, 80], [298, -14, 80], [-150, 102, 80], [36, 92, 80], [24, -28, 80]],
];
const DOCKS = [[-292, -104], [288, -108], [-262, 90], [-345, -6], [345, -20], [-150, -172], [150, -172]];
const SEATS = [[], [[0, 0, 34]], [[-74, 0, 34], [92, 5, 32]], [[-100, -18, 28], [0, 26, 28], [100, -18, 28]], [[-98, -30, 25], [98, -30, 25], [-52, 40, 25], [52, 40, 25]]];
const hash = (n) => { let x = (n * 2654435761) >>> 0; x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0; return ((x ^ (x >>> 13)) >>> 0) / 4294967296; };

export class Glass {
  constructor(canvas, { phone = false, onPick, onProject } = {}) {
    Object.assign(this, { cv: canvas, phone, onPick, onProject });
    this.world = { projects: [], agents: [], held: [], passing: [], unchecked: [], lost: false };
    this.sites = []; this.live = []; this.heldAt = new Map(); this.seen = new Set();
    this.T = 0; this.cam = { f: 0, p: 0 }; this.want = null; this.hits = []; this.paused = false; this.rep = null; this.last = 0;
    this.still = matchMedia("(prefers-reduced-motion: reduce)");
    this.panes = new Map(); this.glows = new Map(); this.restUntil = 0; this.cost = 0;
    this.io = "IntersectionObserver" in window ? new IntersectionObserver((e) => { this.away = !e[e.length - 1].isIntersecting; }) : null;
    this.io?.observe(canvas);
    canvas.addEventListener("click", (e) => { const h = this.hit(e); if (!h) return; if (h.site) this.onProject?.(h.site); else this.onPick?.(h.item); });
    canvas.addEventListener("mousemove", (e) => { canvas.style.cursor = this.hit(e) ? "pointer" : "default"; });
    // Up to about 30 pictures a second, fewer on a slow device, none while hidden: light enough to leave open all day.
    const loop = (n) => { this.raf = requestAnimationFrame(loop); if (n - this.last < Math.max(this.phone ? 40 : 30, this.cost * 4) || n < this.restUntil) return; const dt = Math.min(0.1, (n - this.last) / 1000); this.last = n; if (!document.hidden && !this.away && canvas.isConnected) { const t = performance.now(); this.step(dt); this.cost = Math.min(30, this.cost * 0.9 + (performance.now() - t) * 0.1); } };
    this.raf = requestAnimationFrame(loop);
  }
  /** Hold still for a moment while something bigger moves: your finger comes first. */
  rest(ms = 420) { this.restUntil = Math.max(this.restUntil, performance.now() + ms); }
  go() { this.restUntil = 0; }
  destroy() { cancelAnimationFrame(this.raf); this.io?.disconnect(); }

  // ---- What it's told ---------------------------------------------------------------------------
  /** Who is where, and what's held. Called every few seconds. */
  setWorld(w) {
    this.world = { ...this.world, ...w };
    if (!this.rep) this.seat(this.world.projects.map((p) => p.name), this.world.agents);
  }
  /** Things agents have just asked to do. They set off over the next few seconds, in order. */
  push(actions) {
    const held = new Set(this.world.held.map((h) => h.seq));
    let fresh = actions.filter((a) => !this.seen.has(a.seq) && !held.has(a.seq));
    for (const a of fresh) this.seen.add(a.seq);
    if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-1000));
    // A burst is shown as bundles: "Claude Code: 38 actions" says more than 38 dots.
    if (fresh.length > 12) {
      const by = new Map(), rest = [];
      for (const a of fresh) {
        if (KIND[a.out]) { rest.push(a); continue; }
        const k = [a.agent, a.session, a.project, a.reach, a.into].join("|");
        const b = by.get(k); b ? b.push(a) : by.set(k, [a]);
      }
      fresh = [...rest, ...[...by.values()].map((l) => (l.length < 3 ? l : [{ ...l.at(-1), n: l.length, cmd: `${l.length} actions` }])).flat()].sort((a, b) => a.t - b.t);
    }
    const t0 = fresh[0]?.t ?? 0, span = Math.max(1, (fresh.at(-1)?.t ?? 0) - t0);
    for (const a of fresh) this.live.push({ ...a, start: this.T + (span > 3000 ? ((a.t - t0) / span) * 3 : (a.t - t0) / 1000) });
    if (this.live.length > 40) this.live = this.live.slice(-40);
  }
  focus(name) { this.want = name || null; }
  /** Play a stretch of the record on the same picture. `data` is what /activity returns, with its edges. */
  replay(data) {
    this.rep = null;
    if (!data) { this.seat(this.world.projects.map((p) => p.name), this.world.agents); return; }
    const names = [...new Set(data.who.map((w) => w.project))], total = (p) => data.slots.reduce((s, x) => { for (let i = 0; i < x.length; i += 2) if (data.who[x[i]].project === p) s += x[i + 1]; return s; }, 0);
    names.sort((a, b) => total(b) - total(a));
    const events = [];
    data.slots.forEach((x, i) => { for (let j = 0; j < x.length; j += 2) { const w = data.who[x[j]], n = x[j + 1], h = hash(i * 31 + x[j]); events.push({ seq: -(i * 100 + x[j] + 1), t: data.edges[i] + (data.edges[i + 1] - data.edges[i]) * (0.1 + 0.7 * h), agent: w.agent, session: "", project: w.project, reach: 0, out: "ok", n, cmd: `${n.toLocaleString()} ${n === 1 ? "action" : "actions"}`, bundle: true }); } });
    for (const a of data.notable) events.push({ ...a, session: "" });
    this.rep = { from: data.edges[0], to: data.edges.at(-1), at: data.edges[0], events: events.sort((a, b) => a.t - b.t), play: true, rate: Math.max(300_000, (data.edges.at(-1) - data.edges[0]) / 110) };
    this.seat(names, data.who.map((w) => ({ key: keyOf(w.agent, ""), agent: w.agent, session: "", project: w.project, parent: null, helpers: 0, state: "working" })));
  }

  // ---- Who sits where -----------------------------------------------------------------------------
  seat(names, agents) {
    const count = (n) => agents.filter((a) => a.project === n).reduce((s, a) => s + 1 + (a.helpers || 0), 0);
    // Keep dishes where they were, so the picture doesn't shuffle as agents come and go.
    const kept = this.sites.filter((s) => !s.rest && names.includes(s.name)).map((s) => s.name);
    let list = [...kept, ...names.filter((n) => !kept.includes(n))];
    let rest = [];
    if (list.length > 8) { const busy = [...list].sort((a, b) => count(b) - count(a)); rest = busy.slice(7); list = list.filter((n) => !rest.includes(n)); }
    const wide = PLACES[Math.min(8, list.length + (rest.length ? 1 : 0))] || [];
    this.sites = list.map((name, i) => {
      const mine = agents.filter((a) => a.project === name), keys = new Set(mine.map((a) => a.key));
      const under = (a) => { let k = a, n = 0; while (k.parent && keys.has(k.parent) && n++ < 20) k = mine.find((x) => x.key === k.parent); return k.key; };
      const leads = mine.filter((a) => !(a.parent && keys.has(a.parent)));
      const groups = leads.map((l) => { const kids = mine.filter((a) => a !== l && under(a) === l.key); const small = [...kids.map((k) => ({ state: k.state, key: k.key })), ...Array.from({ length: l.helpers + kids.reduce((s, k) => s + (k.helpers || 0), 0) }, () => ({ state: l.state }))]; return { ...l, small, keys: new Set([l.key, ...kids.map((k) => k.key)]) }; });
      const max = this.phone ? 3 : 4; const extra = groups.length > max ? groups.splice(max - 1) : [];
      if (extra.length) groups.push({ key: `more:${name}`, agent: "", label: `${extra.length} more agents`, state: extra.some((x) => x.state === "working") ? "working" : extra[0].state, small: extra.flatMap((x) => x.small), keys: new Set(extra.flatMap((x) => [...x.keys])) });
      const same = {}; for (const g of groups) if (g.agent) same[g.agent] = (same[g.agent] || 0) + 1;
      const nth = {}; const seats = SEATS[groups.length] || [];
      return { name, place: wide[i], count: count(name), groups: groups.map((g, j) => ({ ...g, seat: seats[j], label: g.label || agentName(g.agent) + (same[g.agent] > 1 ? ` ${(nth[g.agent] = (nth[g.agent] || 0) + 1)}` : "") })) };
    });
    if (rest.length) this.sites.push({ name: `${rest.length} more`, rest, place: wide[list.length], count: rest.reduce((s, n) => s + count(n), 0), groups: [{ key: "rest", agent: "", label: "", state: "working", small: [], keys: new Set(), seat: [0, 0, 26] }] });
    if (this.want && !this.sites.some((s) => s.name === this.want)) this.want = null;
  }
  siteOf(name) { const i = this.sites.findIndex((s) => s.name === name || s.rest?.includes(name)); return i; }
  groupOf(site, a) { const k = keyOf(a.agent, a.session ?? ""); return site.groups.find((g) => g.keys.has(k)) || site.groups.find((g) => g.agent === a.agent) || site.groups[0] || { seat: [0, 0, 26] }; }

  // ---- Movement -------------------------------------------------------------------------------------
  step(dt) {
    const want = this.want ? this.siteOf(this.want) : -1, c = this.cam, still = this.still.matches;
    let to = want >= 0 ? 1 : 0;
    if (want >= 0 && want !== c.p) { if (c.f > 0.03 && !still) to = 0; else c.p = want; }
    if (c.p >= this.sites.length) { c.p = 0; if (want < 0) c.f = 0; }
    c.f = still ? to : c.f + (to - c.f) * (1 - Math.exp(-dt * (to ? 5 : 7)));
    if (Math.abs(to - c.f) < 0.002) c.f = to;
    if (!this.paused && !this.world.lost) this.T += dt;
    const r = this.rep;
    if (r && r.play) { r.at = Math.min(r.to, r.at + dt * r.rate); if (r.at >= r.to) { r.play = false; this.onReplay?.(); } }
    this.live = this.live.filter((a) => this.T - a.start < this.life(a));
    this.draw();
  }
  far(e) { const o = KIND[e.out]; return o === 3 ? 0.4 : o ? (e.reach === 2 ? 1.955 : e.reach === 3 ? 1.8 : 0.955) : e.into ? 2.6 : [0.66, 1.5, 2.45, 1.9][e.reach]; }
  life(e) { return 0.5 + this.far(e) * 0.95 + (KIND[e.out] ? 8 : 2.2); }
  pose(e, tau, held) {
    const K = this.far(e), go = K * 0.95; let u = Math.max(0, Math.min(1, (tau - 0.5) / go)); const moving = u > 0 && u < 1;
    if (this.still.matches) u = tau > 0.5 ? 1 : 0;
    const s = u * u * (3 - 2 * u);
    return { k: 0.16 + (K - 0.16) * s, done: u >= 1, check: tau < 0.5, since: tau - 0.5 - go, moving, al: held ? Math.min(1, tau * 4) : Math.min(1, tau * 4, Math.max(0, (this.life(e) - tau) / 0.5)) };
  }
  scene() {
    if (this.rep) {
      const t = this.rep.at, k = 1 / this.rep.rate; const out = [];
      for (const e of this.rep.events) { if (e.t > t) break; const tau = (t - e.t) * k, o = KIND[e.out]; if (o === 1 && e.out === "saved" ? true : o ? tau < 14 : tau < 6) out.push({ e, tau, held: !!o }); }
      return out.slice(-60);
    }
    const now = new Set(this.world.held.map((h) => h.seq));
    for (const s of this.heldAt.keys()) if (!now.has(s)) this.heldAt.delete(s);
    const held = this.world.held.map((h) => { if (!this.heldAt.has(h.seq)) this.heldAt.set(h.seq, this.first ? this.T : this.T - 99); return { e: { ...h, out: h.held === "asking" ? "asking" : h.held === "saved" ? "waiting" : "blocked" }, tau: this.T - this.heldAt.get(h.seq), held: true }; });
    if (this.world.held.length || this.T > 2) this.first = true;
    return [...held, ...this.live.map((e) => ({ e, tau: this.T - e.start, held: false })).filter((x) => x.tau >= 0)];
  }
  note(e, q) {
    if (q.check) return "Checking";
    if (e.out === "blocked") return q.done ? "Blocked before it ran" : "Blocked";
    if (KIND[e.out] || q.done || e.bundle) return RESULT[e.out];
    return e.into ? `Allowed into ${e.into}` : e.reach === 0 ? "Allowed" : e.reach === 1 ? `Allowed to leave ${e.project}` : e.reach === 3 ? "Allowed" : "Allowed onto the internet";
  }

  // ---- Geometry ---------------------------------------------------------------------------------------
  geo() {
    const W = this.cv.clientWidth, H = this.cv.clientHeight, ph = this.phone, sx = Math.min(W / 980, 1.12), sy = Math.min(H / 640, 1.12) * (ph ? 0.98 : 1), f = this.cam.f, e = f * f * (3 - 2 * f), F = this.cam.p, L = (a, b) => a + (b - a) * e, hh = ph ? 0.5 : 1, tall = Math.min(1, sy * 1.1);
    const g = { W, H, sx, sy, f: e, F, cx: W / 2, cy: H / 2 + (ph ? 10 : 20), R: L(430, 400) * sx, Ry: L(256, 250) * sy, h: 58 * hh * tall };
    const others = this.sites.map((_, i) => i).filter((i) => i !== F).sort((a, b) => this.sites[a].place[0] - this.sites[b].place[0]), dock = new Map();
    const free = DOCKS.slice(0, Math.max(3, others.length)).map((d, i) => ({ d, i }));
    for (const i of others) { const p = this.sites[i].place; free.sort((a, b) => Math.hypot(a.d[0] - p[0], a.d[1] - p[1]) - Math.hypot(b.d[0] - p[0], b.d[1] - p[1])); dock.set(i, (free.shift() || { d: [0, 0] }).d); }
    const small = others.length > 3 ? 42 : 54;
    g.d = this.sites.map((s, i) => { const me = i === F, [px, py, pr] = s.place, t = me ? [-4, -4] : dock.get(i), r = L(pr, me ? 190 : small); return { i, s, x: g.cx + L(px, t[0]) * sx, y: g.cy + L(py, t[1]) * sy, r: r * sx, ry: r * 0.64 * sy, h: (me ? L(28, 42) : L(28, 15)) * hh * tall, al: me ? 1 : 1 - 0.25 * e, z: r / 196 }; });
    const clear = (x, y, r) => !this.sites.some((s) => ((x - s.place[0]) / (s.place[2] + r)) ** 2 + ((y - s.place[1]) / (s.place[2] * 0.64 + r * 0.7)) ** 2 < 1);
    const v = [[262, 116], [-262, 116], [300, 40], [0, 180]].find(([x, y]) => clear(x, y, 40)) || [262, 116];
    g.v = { x: g.cx + L(v[0], 262) * sx, y: g.cy + L(v[1], 98) * sy, r: 46 * sx * (ph ? 1.15 : 1), ry: 26 * sy, h: 26 * hh };
    g.ghost = [[148, 128], [-160, 150], [150, 160], [0, 188], [-310, 100], [330, 40]].filter(([x, y]) => clear(x, y, 20) && Math.hypot(x - v[0], y - v[1]) > 90);
    return g;
  }
  agentAt(g, e) { const i = this.siteOf(e.project), d = g.d[i], s = this.groupOf(d.s, e).seat || [0, 0]; return [d.x + s[0] * d.z * g.sx, d.y + s[1] * d.z * g.sy]; }
  /** Held things keep their own place on the glass, spread out so each can be read. */
  angles(list, g) {
    const used = [], out = new Map(), focus = g.f > 0.5;
    for (const { e } of list) {
      const i = this.siteOf(e.project), p = this.sites[i]?.place || [0, 0], n = out.size;
      let base = focus ? [182, -3, 205, -26, 158, 22, 228, -48][n % 8] : this.sites.length === 1 ? [200, -20, 160, 20, 235, -55][n % 6] : Math.atan2(p[1] / 256, p[0] / 430) / RAD + (e.reach < 2 ? 0 : 12);
      for (let k = 0; k < 24 && used.some((u) => Math.abs(((base - u + 540) % 360) - 180) < 25); k++) base += (k % 2 ? 1 : -1) * 25 * (k + 1);
      used.push(base); out.set(e.seq, base);
    }
    return out;
  }
  path(g, e, held) {
    const i = this.siteOf(e.project), d = g.d[i], h = hash(Math.abs(e.seq) + 7), dir = held.has(e.seq) ? held.get(e.seq) * RAD : h * 2 * Math.PI, edge = (t) => [d.x + d.r * Math.cos(t), d.y + d.ry * Math.sin(t)];
    if (e.reach === 0) return { P1: edge(dir), an: dir };
    let P2, P3, an2 = dir;
    const j = e.into ? this.siteOf(e.into) : -1;
    if (j >= 0 && j !== i) { const q = g.d[j], t = Math.atan2((d.y - q.y) / q.ry, (d.x - q.x) / q.r); P2 = [q.x + q.r * Math.cos(t), q.y + q.ry * Math.sin(t)]; P3 = [q.x + q.r * 0.2 * Math.cos(t), q.y + q.ry * 0.2 * Math.sin(t)]; }
    else if (e.reach === 3) { P2 = P3 = [g.v.x - g.v.r * 0.5, g.v.y]; }
    else {
      if (!held.has(e.seq)) an2 = g.d.length > 1 && g.f < 0.5 ? Math.atan2((d.y - g.cy) / g.Ry, (d.x - g.cx) / g.R) + (h - 0.5) * 1.1 : dir;
      const far = e.reach === 1 ? 0.86 : 1;
      P2 = [g.cx + g.R * far * Math.cos(an2), g.cy + g.Ry * far * Math.sin(an2)]; P3 = [g.cx + g.R * 1.12 * Math.cos(an2), g.cy + g.Ry * 1.13 * Math.sin(an2)];
    }
    const t = Math.atan2((P2[1] - d.y) / d.ry, (P2[0] - d.x) / d.r);
    return { P1: edge(t), P2, P3, an: t, an2 };
  }
  along(A, D, k) { const l = (p, q, u) => [p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u]; return k <= 1 || !D.P2 ? l(A, D.P1, Math.min(1, k)) : k <= 2 ? l(D.P1, D.P2, k - 1) : l(D.P2, D.P3, Math.min(1, k - 2)); }

  // ---- Glass, light and words -----------------------------------------------------------------------------
  /** A ring of fluted glass. What passes behind it is bent and blurred, rib by rib. */
  wall(c, x, y, r, ry, h, front, al, busy) {
    if (al <= 0.01 || r < 4) return;
    if (busy && busy.length) this.bend(c, x, y, r, ry, h, front, al, busy);
    if (this.cam.f > 0.001 && this.cam.f < 0.999) return this.pane(c, x, y, r, ry, h, front, al);
    // Glass that isn't changing size is drawn once and kept: most of the picture's work, saved.
    const D = this.dpr, id = `${r.toFixed(1)}|${ry.toFixed(1)}|${h.toFixed(1)}|${front}|${D}`, w = 2 * r + 6, t = ry + h + 6;
    let q = this.panes.get(id);
    if (!q) {
      if (this.panes.size > 60) this.panes.clear();
      q = document.createElement("canvas"); q.width = Math.ceil(w * D); q.height = Math.ceil(t * D);
      const z = q.getContext("2d"); z.setTransform(D, 0, 0, D, 0, 0); this.pane(z, r + 3, front ? h + 3 : ry + h + 3, r, ry, h, front, 1); this.panes.set(id, q);
    }
    c.save(); c.globalAlpha = al; c.drawImage(q, x - r - 3, front ? y - h - 3 : y - ry - h - 3, q.width / D, q.height / D); c.restore();
  }
  /** The light of what moves behind the glass, split by its ribs. Only the light is drawn again: copying the picture would cost far more. */
  bend(c, x, y, r, ry, h, front, al, busy) {
    const s = front ? 1 : -1, n = Math.max(18, Math.round(r / (this.phone ? 3.2 : 4.6))), Q = 24, k = 64 / (2 * Q);
    c.save(); c.beginPath(); c.ellipse(x, y, r, ry, 0, Math.PI, 0, front); c.lineTo(x + r, y - h); c.ellipse(x, y - h, r, ry, 0, 0, Math.PI, !front); c.closePath(); c.clip();
    for (const v of busy) {
      const q = this.light(v.col, "cc"), at = (px) => Math.floor((Math.acos(Math.max(-1, Math.min(1, (x - px) / r))) / Math.PI) * n);
      for (let i = Math.max(0, at(v.x - Q)); i <= Math.min(n - 1, at(v.x + Q)); i++) {
        const a0 = Math.PI + (Math.PI * i) / n, a1 = Math.PI + (Math.PI * (i + 1)) / n, p0 = x + r * Math.cos(a0), w = x + r * Math.cos(a1) - p0, sw = Math.min(64, w * 2.6 * k), sx = Math.max(0, Math.min(64 - sw, (p0 + w / 2 - v.x + Q) * k - sw / 2)), lift = s * (i % 2 ? 1.5 : -1.5);
        c.globalAlpha = al * v.al * 0.9; c.drawImage(q, sx, 0, sw, 64, p0, v.y - Q + lift, w + 0.4, 2 * Q);
      }
    }
    c.restore();
  }
  pane(c, x, y, r, ry, h, front, al) {
    const s = front ? 1 : -1, n = Math.max(18, Math.round(r / (this.phone ? 3.2 : 4.6)));
    c.save(); c.globalAlpha = al;
    const body = () => { c.beginPath(); c.ellipse(x, y, r, ry, 0, Math.PI, 0, front); c.lineTo(x + r, y - h); c.ellipse(x, y - h, r, ry, 0, 0, Math.PI, !front); c.closePath(); };
    body(); c.fillStyle = front ? "rgba(150,190,255,.07)" : "rgba(150,190,255,.09)"; c.fill();
    for (let b = 0; b < 3; b++) { c.beginPath(); for (let i = b; i <= n; i += 3) { const a = Math.PI + (Math.PI * i) / n, px = x + r * Math.cos(a), py = y + s * Math.abs(ry * Math.sin(a)); c.moveTo(px, py); c.lineTo(px, py - h); } c.strokeStyle = `rgba(196,220,255,${[0.3, 0.13, 0.2][b]})`; c.lineWidth = 1; c.stroke(); }
    c.beginPath(); c.ellipse(x, y - h, r, ry, 0, Math.PI, 0, front); c.strokeStyle = front ? "rgba(228,240,255,.9)" : "rgba(228,240,255,.55)"; c.lineWidth = 1.4; c.stroke();
    c.beginPath(); c.ellipse(x, y, r, ry, 0, Math.PI, 0, front); c.strokeStyle = `rgba(168,196,242,${front ? 0.5 : 0.3})`; c.lineWidth = 1; c.stroke(); c.restore();
  }
  /** Part of a wall lit up: a brief ripple where something crosses, solid where something was stopped. */
  lit(c, x, y, r, ry, h, an, w, col, al, solid) {
    const u = []; for (let i = -8; i <= 8; i++) u.push(an + (i * w) / 8);
    c.save(); c.globalAlpha = al; c.beginPath(); u.forEach((a, i) => c[i ? "lineTo" : "moveTo"](x + r * Math.cos(a), y + ry * Math.sin(a))); u.slice().reverse().forEach((a) => c.lineTo(x + r * Math.cos(a), y + ry * Math.sin(a) - h)); c.closePath();
    const q = c.createLinearGradient(0, y + ry * Math.sin(an) - h, 0, y + ry * Math.sin(an)); q.addColorStop(0, col + (solid ? "d0" : "70")); q.addColorStop(1, col + (solid ? "58" : "14")); c.fillStyle = q; c.fill();
    c.beginPath(); u.forEach((a, i) => c[i ? "lineTo" : "moveTo"](x + r * Math.cos(a), y + ry * Math.sin(a) - h)); c.strokeStyle = col; c.lineWidth = 2.5; c.lineCap = "round"; c.stroke(); c.restore();
  }
  /** A spot of light, drawn once for each colour. */
  light(col, a) {
    const id = col + a; let q = this.glows.get(id);
    if (!q) { q = document.createElement("canvas"); q.width = q.height = 64; const z = q.getContext("2d"), g = z.createRadialGradient(32, 32, 0, 32, 32, 32); g.addColorStop(0, col + a); g.addColorStop(1, col + "00"); z.fillStyle = g; z.fillRect(0, 0, 64, 64); this.glows.set(id, q); }
    return q;
  }
  glow(c, x, y, r, col, a) { c.drawImage(this.light(col, a), x - r, y - r, 2 * r, 2 * r); }
  /** An agent: turning while it works, calm when idle, a still grid when stopped. */
  cloud(c, x, y, R, state, col, seed, al) {
    const n = R < 7 ? 14 : R < 14 ? 26 : R < 20 ? 60 : 120, t = this.still.matches ? 1 : this.rep ? this.rep.at / this.rep.rate : this.T, b = [[], [], []], s = R < 7 ? 1 : R < 20 ? 1.3 : 1.7, off = state === "stopped" || state === "unknown", work = state === "working";
    if (off) { const m = Math.ceil(Math.sqrt(n)); for (let i = 0; i < n; i++) b[1].push(x + (((i % m) / (m - 1)) * 2 - 1) * R * 0.72, y + ((Math.floor(i / m) / (m - 1)) * 2 - 1) * R * 0.72); }
    else for (let i = 0; i < n; i++) { const z = 1 - (2 * (i + 0.5)) / n, q = Math.sqrt(1 - z * z), w = i * 2.39996 + t * (work ? 1.25 : 0.18) * (1 + 0.35 * Math.sin(seed + (i % 5))), rr = R * (1 + (work ? 0.11 * Math.sin(t * 2.6 + i * 1.7 + seed) : 0.04 * Math.sin(t * 0.7 + i))), X = q * Math.cos(w), Z = q * Math.sin(w), Y = z * 0.94 + X * 0.18; b[Z > 0.35 ? 2 : Z > -0.3 ? 1 : 0].push(x + X * rr, y + Y * rr); }
    c.save(); c.globalAlpha = al; this.glow(c, x, y, R * 1.7, col, off ? "10" : "38");
    c.fillStyle = off ? "#93a3c4" : col; b.forEach((p, j) => { c.globalAlpha = al * [0.3, 0.6, 1][j]; const w = s + j * 0.35; for (let i = 0; i < p.length; i += 2) c.fillRect(p[i] - w / 2, p[i + 1] - w / 2, w, w); }); c.restore();
  }
  text(c, t, x, y, size, col, w, mono) { c.font = `${w || 400} ${size}px ${mono ? MONO : FONT}`; c.fillStyle = col; c.fillText(t, x, y); }
  size(c, e, q) {
    const ph = this.phone, a = ph ? 11.5 : 13, b = ph ? 11 : 12, max = ph ? 20 : 30, cmd = e.cmd.length > max ? e.cmd.slice(0, max - 1) + "\u2026" : e.cmd, n = this.note(e, q);
    c.font = `500 ${a}px ${MONO}`; const w1 = c.measureText(cmd).width; c.font = `400 ${b}px ${FONT}`;
    const sub = ph ? n : `${agentName(e.agent)}: ${n.charAt(0).toLowerCase()}${n.slice(1)}`;
    return { cmd, sub, w: Math.max(w1, c.measureText(sub).width) + 22, h: ph ? 38 : 43, a, b };
  }
  pill(c, x, y, z, col, al, hot) { c.save(); c.globalAlpha = al; c.beginPath(); c.roundRect(x, y, z.w, z.h, 12); c.fillStyle = "rgba(17,27,52,.93)"; c.fill(); c.strokeStyle = hot ? col : "rgba(180,210,255,.28)"; c.lineWidth = hot ? 1.4 : 1; c.stroke(); this.text(c, z.cmd, x + 11, y + z.h * 0.41, z.a, "#eef4ff", 500, true); this.text(c, z.sub, x + 11, y + z.h * 0.8, z.b, col); c.restore(); }
  mark(c, x, y, o, col, al) {
    c.save(); c.globalAlpha = al; c.fillStyle = c.strokeStyle = col;
    if (o === 2) c.fillRect(x - 6, y - 6, 12, 12);
    else if (o === 1) { c.beginPath(); c.arc(x, y, 6, 0, 7); c.fillStyle = "#0a1122"; c.fill(); c.lineWidth = 2.6; c.stroke(); }
    else { this.glow(c, x, y, 13, col, "99"); c.fillStyle = col; c.beginPath(); c.arc(x, y, 4, 0, 7); c.fill(); }
    c.restore();
  }

  draw() {
    const cv = this.cv, W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
    const D = (this.dpr = Math.min(2, window.devicePixelRatio || 1)); if (cv.width !== Math.round(W * D) || cv.height !== Math.round(H * D)) { cv.width = Math.round(W * D); cv.height = Math.round(H * D); }
    const c = cv.getContext("2d"), ph = this.phone, g = this.geo(), time = this.still.matches ? 0 : this.T, lost = this.world.lost; c.setTransform(D, 0, 0, D, 0, 0); c.clearRect(0, 0, W, H);
    const list = this.scene().filter((x) => this.siteOf(x.e.project) >= 0), mine = list.filter((x) => x.held && (g.f < 0.5 || this.siteOf(x.e.project) === g.F)), held = this.angles(mine, g);
    const ev = list.map(({ e, tau, held: h }) => { const q = this.pose(e, tau, h), i = this.siteOf(e.project), Dn = this.path(g, e, held), [x, y] = this.along(this.agentAt(g, e), Dn, q.k), o = KIND[e.out]; return { e, q, x, y, i, o, D: Dn, al: q.al * (i !== g.F ? Math.max(0, 1 - g.f * 1.8) : 1), col: q.check ? "#dbe9ff" : COLOR[o] }; }).filter((v) => v.al > 0.01);

    // Words: what needs you first, then the newest few. No two labels overlap.
    const boxes = [];
    g.d.forEach((d) => { if (d.al > 0.5) for (const a of d.s.groups) if (a.seat) boxes.push([d.x + (a.seat[0] - 34) * d.z * g.sx, d.y + (a.seat[1] - 30) * d.z * g.sy, 68 * d.z * g.sx, 60 * d.z * g.sy]); if (ph) boxes.push([d.x - 24, d.y - d.ry - d.h - 18, 48, 16]); else if (g.f < 0.5) boxes.push([d.x - 52, d.y - d.ry - d.h - 34, 104, 34]); else if (d.i !== g.F) boxes.push([d.x - d.r, d.y - d.ry - d.h - 18, d.r * 2, d.ry * 2 + d.h + 18]); });
    boxes.push([g.v.x - 36, g.v.y + g.v.ry + 2, 72, 16]); for (const v of ev) if (v.o) boxes.push([v.x - 8, v.y - 8, 16, 16]);
    let room = ph ? 2 : 3;
    for (const v of ev.slice().sort((a, b) => (b.o > 0) - (a.o > 0) || (b.e.out === "asking") - (a.e.out === "asking") || (ph ? (b.e.reach > 0) - (a.e.reach > 0) : 0) || b.e.t - a.e.t)) {
      if ((ph || !v.o) && (room <= 0 || v.q.check)) continue;
      if (!ph && !v.o && v.e.reach === 0 && g.f < 0.5 && !this.rep && this.sites.length > 2) continue;
      const z = this.size(c, v.e, v.q), sp = [[14, -z.h / 2], [-z.w - 14, -z.h / 2], [-z.w / 2, 14], [-z.w / 2, -z.h - 16], [14, 10], [-z.w - 14, 10], [14, -z.h - 10], [-z.w - 14, -z.h - 10]];
      const pick = (v.x < g.cx ? [1, 0, 5, 7, 2, 3, 4, 6] : [0, 1, 4, 6, 2, 3, 5, 7]).find((i) => { const x = v.x + sp[i][0], y = v.y + sp[i][1]; return x > 4 && y > 4 && x + z.w < W - 4 && y + z.h < H - 4 && !boxes.some((b) => x < b[0] + b[2] + 5 && x + z.w + 5 > b[0] && y < b[1] + b[3] + 5 && y + z.h + 5 > b[1]); });
      if (pick == null) continue;
      v.z = z; v.bx = v.x + sp[pick][0]; v.by = v.y + sp[pick][1]; boxes.push([v.bx, v.by, z.w, z.h]); if (!v.o || ph) room--;
    }
    const put = (v) => {
      if (v.q.k > 0.2 && !(v.o === 0 && v.e.reach === 0)) { const A = this.along(this.agentAt(g, v.e), v.D, 0.2); c.save(); c.globalAlpha = v.al * (v.o ? 0.5 : 0.22); c.strokeStyle = v.col; c.lineWidth = v.o ? 1.4 : 1; if (v.o) c.setLineDash([2, 5]); c.beginPath(); c.moveTo(A[0], A[1]); if (v.q.k > 1) c.lineTo(v.D.P1[0], v.D.P1[1]); if (v.q.k > 2) c.lineTo(v.D.P2[0], v.D.P2[1]); c.lineTo(v.x, v.y); c.stroke(); c.restore(); }
      this.mark(c, v.x, v.y, v.o, v.col, v.al);
    };
    const near = (x, y, r, ry, h, front) => ev.filter((v) => { const bx = v.x - 14, by = v.y - 14, w = 28, q = 28; return bx < x + r && bx + w > x - r && (front ? by + q > y - h && by < y + ry : by < y && by + q > y - ry - h); });

    // The floor, the back of your computer's edge, and what's beyond it.
    c.save(); c.beginPath(); c.ellipse(g.cx, g.cy, g.R * 1.14, g.Ry * 1.15, 0, 0, 7); c.setLineDash([2, 8]); c.strokeStyle = "rgba(180,212,255,.26)"; c.stroke(); c.setLineDash([]); const fl = c.createRadialGradient(g.cx, g.cy, 10, g.cx, g.cy, g.R); fl.addColorStop(0, "rgba(110,155,245,.14)"); fl.addColorStop(1, "rgba(110,155,245,.04)"); c.beginPath(); c.ellipse(g.cx, g.cy, g.R, g.Ry, 0, 0, 7); c.fillStyle = fl; c.fill(); c.restore();
    const outB = (v) => v.q.k > 2 && v.e.reach === 2 && !v.e.into && Math.sin(v.D.an2) < 0, outF = (v) => v.q.k > 2 && v.e.reach === 2 && !v.e.into && !outB(v), mid = (v) => v.q.k > 1 && !outB(v) && !outF(v), late = [];
    ev.filter(outB).forEach(put); this.wall(c, g.cx, g.cy, g.R, g.Ry, g.h, false, 1, near(g.cx, g.cy, g.R, g.Ry, g.h, false));
    ev.filter((v) => mid(v) && v.y < g.d[v.i].y).forEach(put);

    // The projects, back to front.
    const waits = {}; for (const h of this.world.held) if (!this.rep && h.held !== "blocked") waits[h.project] = (waits[h.project] || 0) + 1;
    g.d.slice().sort((a, b) => a.y - b.y).forEach((d) => {
      c.save(); c.globalAlpha = d.al; c.beginPath(); c.ellipse(d.x, d.y, d.r, d.ry, 0, 0, 7); const q = c.createRadialGradient(d.x, d.y, 4, d.x, d.y, d.r); q.addColorStop(0, "rgba(44,66,118,.95)"); q.addColorStop(1, "rgba(20,31,62,.95)"); c.fillStyle = q; c.fill(); c.restore();
      this.wall(c, d.x, d.y, d.r, d.ry, d.h, false, d.al, false);
      d.s.groups.forEach((a, j) => {
        if (!a.seat) return;
        const ax = d.x + a.seat[0] * d.z * g.sx, ay = d.y + a.seat[1] * d.z * g.sy, R = a.seat[2] * d.z * Math.max(g.sx, ph ? 0.62 : 0), busy = this.rep ? ev.some((v) => v.i === d.i && v.e.agent === a.agent) : 0, state = lost ? "unknown" : this.rep ? (busy ? "working" : "idle") : a.state, col = j % 2 ? "#8fb4ff" : "#dcecff", n = Math.min(8, a.small.length);
        for (let k = 0; k < n; k++) { const w = ((k + 0.5) / n) * Math.PI * 2 - 0.4, hx = ax + Math.cos(w) * a.seat[2] * 2.05 * d.z * g.sx, hy = ay + Math.sin(w) * a.seat[2] * 1.72 * d.z * g.sy; c.save(); c.globalAlpha = d.al * 0.4; c.strokeStyle = col; c.beginPath(); c.moveTo(ax + Math.cos(w) * R * 0.9, ay + Math.sin(w) * R * 0.9); c.lineTo(hx, hy); c.stroke(); c.restore(); this.cloud(c, hx, hy, R * 0.33, lost ? "unknown" : a.small[k].state, col, k * 3, d.al); }
        this.cloud(c, ax, ay, R, state, col, j * 7 + d.i, d.al);
        const s = d.i === g.F ? g.f : 0;
        if (s > 0.5 && !ph && a.label) late.push(() => { c.save(); c.globalAlpha = (s - 0.5) * 2; c.textAlign = "center"; const by = ay + (n ? a.seat[2] * 2.3 : a.seat[2] * 1.3) * d.z * g.sy + 14; c.shadowColor = "#0b1226"; c.shadowBlur = 8; this.text(c, a.label, ax, by, 14, "#fff", 600); this.text(c, (state === "stopped" ? "Stopped" : state === "idle" ? "Idle" : state === "unknown" ? "" : "Working") + (a.small.length ? `, with ${a.small.length} ${a.small.length === 1 ? "helper" : "helpers"}` : ""), ax, by + 17, 12.5, "#c3d1ec"); c.restore(); });
      });
      ev.filter((v) => v.i === d.i && v.q.k <= 1).forEach(put);
      this.wall(c, d.x, d.y, d.r, d.ry, d.h, true, d.al, near(d.x, d.y, d.r, d.ry, d.h, true));
      for (const v of ev) { if (v.i !== d.i) continue; if (v.o && v.o < 3 && v.e.reach < 2 && v.q.done) this.lit(c, d.x, d.y, d.r, d.ry, d.h, v.D.an, 0.34, v.col, d.al * v.al * 0.85, true); else if (v.e.reach && v.q.moving) { const n = 1 - Math.min(1, Math.abs(v.q.k - 1.02) / 0.28); if (n > 0) this.lit(c, d.x, d.y, d.r, d.ry, d.h, v.D.an, 0.2, "#dcecff", n * 0.8 * d.al * v.al, false); } }
      const s = d.i === g.F ? Math.max(0, 1 - g.f * 2) : 1, w = d.s.rest ? 0 : waits[d.s.name] || 0;
      if (s > 0.02) { c.save(); c.globalAlpha = s; c.textAlign = "center"; const ty = d.y - d.ry - d.h - (ph ? 5 : 10), docked = (d.i !== g.F && g.f > 0.5) || this.sites.length > 6, name = d.s.name.length > 18 ? d.s.name.slice(0, 17) + "\u2026" : d.s.name; this.text(c, name + (docked && w && !ph ? `, ${w} waiting` : ""), d.x, ph || docked ? ty + (docked && !ph ? 4 : 0) : ty - 14, ph ? (docked ? 11 : 13) : docked ? 13 : 16, docked && w && !ph ? COLOR[1] : "#fff", 600); if (!ph && !docked && !this.rep) this.text(c, `${d.s.count} ${d.s.count === 1 ? "agent" : "agents"}`, d.x, ty + 3, 12.5, "#b4c4e4"); c.restore(); }
    });

    // Sessions in different projects that leave files for each other, and agents that started one in another project.
    const where = (key) => { for (const d of g.d) for (const a of d.s.groups) if (a.keys.has(key) && a.seat) return { d, x: d.x + a.seat[0] * d.z * g.sx, y: d.y + a.seat[1] * d.z * g.sy, r: a.seat[2] * d.z * g.sx }; return null; };
    const links = this.rep ? [] : [...this.world.passing.map((p) => ({ ...p, both: true, say: "Passing files" })), ...this.world.agents.filter((a) => a.parent).map((a) => ({ a: a.parent, b: a.key, say: "Started" }))];
    links.slice(0, 12).forEach((l) => {
      const a = where(l.a), b = where(l.b); if (!a || !b || a.d === b.d) return;
      const p = [a.x + a.r * 0.5, a.y - a.r * 0.8], q = [b.x - b.r * 0.6, b.y - b.r * 0.4], m = [(p[0] + q[0]) / 2 - (ph ? 6 : 26), Math.min(p[1], q[1]) - (ph ? 16 : 34)], at = (u) => [(1 - u) * (1 - u) * p[0] + 2 * u * (1 - u) * m[0] + u * u * q[0], (1 - u) * (1 - u) * p[1] + 2 * u * (1 - u) * m[1] + u * u * q[1]];
      c.save(); c.globalAlpha = Math.min(a.d.al, b.d.al); c.strokeStyle = "rgba(207,224,255,.4)"; c.lineWidth = 1.4; c.beginPath(); c.moveTo(p[0], p[1]); c.quadraticCurveTo(m[0], m[1], q[0], q[1]); c.stroke(); c.fillStyle = "#eef4ff";
      const n = ph ? 4 : 6; if (l.both) for (let i = 0; i < n; i++) for (const w of [0, 1]) { let u = ((i + (w ? 0.5 : 0)) / n + time * 0.11) % 1; if (w) u = 1 - u; const [x, y] = at(u); c.beginPath(); c.arc(x, y + (w ? 3.5 : -3.5), ph ? 1.3 : 2, 0, 7); c.fill(); }
      if (!ph && g.f < 0.4) { c.shadowColor = "#0b1226"; c.shadowBlur = 6; c.textAlign = "center"; const [x, y] = at(0.5); this.text(c, l.say, x, y - 9, 12.5, "#dbe6fb", 500); } c.restore();
    });
    ev.filter((v) => mid(v) && v.y >= g.d[v.i].y).forEach(put);
    const words = (t, x, y, col, size, w) => { c.save(); c.textAlign = "center"; c.shadowColor = "#0b1226"; c.shadowBlur = 6; this.text(c, t, x, y, size, col, w); c.restore(); };
    // Agents Urd isn't connected to: on your computer, outside every project, and unchecked.
    if (!this.rep && g.f < 0.5) this.world.unchecked.slice(0, g.ghost.length ? 2 : 0).forEach((name, i) => { const p = g.ghost[i]; if (!p) return; const x = g.cx + p[0] * g.sx, y = g.cy + p[1] * g.sy, R = (ph ? 26 : 19) * Math.max(g.sx, 0.5), al = 1 - g.f * 2; c.save(); c.globalAlpha = al; c.setLineDash([3, 5]); c.strokeStyle = COLOR[1]; c.lineWidth = 1.3; c.beginPath(); c.ellipse(x, y, R * 1.9, R * 1.5, 0, 0, 7); c.stroke(); c.restore(); this.cloud(c, x, y, R, "idle", "#93a3c4", 4, al * 0.7); late.push(() => { if (g.f < 0.5) words(ph ? "Not checked" : `${name}, not checked`, x, y - R * 1.5 - 6, COLOR[1], ph ? 11 : 12.5, 500); }); });

    // Passwords and keys: a place of their own.
    const V = g.v, vh = ev.find((v) => v.e.reach === 3 && v.q.k > 1.6); c.save(); c.beginPath(); c.ellipse(V.x, V.y, V.r, V.ry, 0, 0, 7); c.fillStyle = "rgba(9,14,30,.96)"; c.fill(); c.restore(); this.wall(c, V.x, V.y, V.r, V.ry, V.h, false, 1, false); this.wall(c, V.x, V.y, V.r, V.ry, V.h, true, 1, false); if (vh) this.lit(c, V.x, V.y, V.r, V.ry, V.h, Math.PI * 0.85, 0.5, vh.col, vh.al * (vh.o ? 1 : 0.5), vh.o === 2);
    this.wall(c, g.cx, g.cy, g.R, g.Ry, g.h, true, 1, near(g.cx, g.cy, g.R, g.Ry, g.h, true));
    for (const v of ev) { if (v.e.reach !== 2 || v.e.into) continue; if (v.o && v.o < 3 && v.q.done) this.lit(c, g.cx, g.cy, g.R, g.Ry, g.h, v.D.an2, ph ? 0.16 : 0.11, v.col, v.al * (v.o === 1 ? 0.72 + 0.18 * Math.sin(time * 1.8) : 0.9), true); else if (!v.o && v.q.moving) { const n = 1 - Math.min(1, Math.abs(v.q.k - 2.02) / 0.25); if (n > 0) this.lit(c, g.cx, g.cy, g.R, g.Ry, g.h, v.D.an2, 0.09, "#dcecff", n * 0.8 * v.al, false); } }
    ev.filter(outF).forEach(put); late.forEach((f) => f());
    // What's moving is drawn again in front of all the glass, with its words: the glass bends the light behind it, but never hides it.
    for (const v of ev) if (!v.o) this.mark(c, v.x, v.y, v.o, v.col, v.al);
    for (const v of ev) if (v.z && !v.o) this.pill(c, v.bx, v.by, v.z, v.col, v.al, false);

    // What's held: drawn last and sharp, so it can always be read.
    for (const v of ev) {
      if (!v.o) continue;
      this.mark(c, v.x, v.y, v.o, v.col, v.al);
      if (v.e.out === "asking" && v.e.expires) { const f = Math.max(0, Math.min(1, (v.e.expires - Date.now()) / Math.max(1, this.world.waitMs || 120_000))); c.save(); c.lineWidth = 3; c.strokeStyle = "rgba(255,196,107,.25)"; c.beginPath(); c.arc(v.x, v.y, 14, 0, 7); c.stroke(); c.strokeStyle = COLOR[1]; c.lineCap = "round"; c.beginPath(); c.arc(v.x, v.y, 14, -Math.PI / 2, -Math.PI / 2 + f * Math.PI * 2); c.stroke(); c.restore(); }
      if (!v.z) continue;
      if (v.e.out === "blocked" && v.q.done) {
        const o = Math.min(1, v.q.since * 3) * 3.5, m = v.bx + v.z.w * 0.55, half = (s) => { const x = s < 0 ? v.bx - 9 : v.bx + v.z.w + 9; c.beginPath(); c.moveTo(x, v.by - 9); c.lineTo(m + 5, v.by - 9); c.lineTo(m - 5, v.by + v.z.h * 0.5); c.lineTo(m + 4, v.by + v.z.h + 9); c.lineTo(x, v.by + v.z.h + 9); c.closePath(); };
        for (const s of [-1, 1]) { c.save(); c.translate(s * o * 0.7, s * o * 0.9); half(s); c.clip(); this.pill(c, v.bx, v.by, v.z, v.col, v.al, true); c.restore(); }
      } else this.pill(c, v.bx, v.by, v.z, v.col, v.al, v.o < 3);
    }
    const sign = (t, x, y) => { c.save(); c.textAlign = "center"; c.font = `400 ${ph ? 11 : 13}px ${FONT}`; const w = c.measureText(t).width + 16; c.fillStyle = "#080d1b"; c.beginPath(); c.roundRect(x - w / 2, y - (ph ? 11 : 14), w, ph ? 16 : 20, 8); c.fill(); this.text(c, t, x, y, ph ? 11 : 13, "#b4c4e4"); c.restore(); };
    words("Passwords", V.x, V.y + V.ry + (ph ? 12 : 17), "#dbe6fb", ph ? 11 : 13); sign("Edge of your computer", g.cx, g.cy - g.Ry - g.h + 4); if (!ph) sign("The internet", g.cx + g.R * 0.72, g.cy - g.Ry - 14); if (g.f > 0.6 && !ph && g.d[g.F]) sign(`Edge of ${g.d[g.F].s.name}`, g.d[g.F].x, g.d[g.F].y - g.d[g.F].ry - g.d[g.F].h + 4);
    if (!this.sites.length) words(lost ? "" : "No agent has worked in the last half hour", g.cx, g.cy, "#c3d1ec", ph ? 14 : 17);
    cv.style.filter = lost ? "grayscale(1) opacity(.62)" : "none";
    this.hits = ev.filter((v) => !v.e.bundle && !v.e.n).map((v) => ({ item: v.e, x: v.x, y: v.y, b: v.z ? [v.bx, v.by, v.z.w, v.z.h] : null })); this.dishes = g.d;
  }
  hit(ev) {
    const r = this.cv.getBoundingClientRect(), k = this.cv.clientWidth / (r.width || 1), x = (ev.clientX - r.left) * k, y = (ev.clientY - r.top) * k;
    const h = this.hits.find((h) => h.b && x > h.b[0] && x < h.b[0] + h.b[2] && y > h.b[1] && y < h.b[1] + h.b[3]) || this.hits.find((h) => Math.hypot(h.x - x, h.y - y) < 16); if (h) return h;
    const d = (this.dishes || []).find((d) => !d.s.rest && ((x - d.x) / d.r) ** 2 + ((y - d.y + d.h / 2) / (d.ry + d.h / 2)) ** 2 < 1); return d && d.s.name !== this.want ? { site: d.s.name } : null;
  }
}

// ---- The day as a ring, and any stretch as a row of glass ribs ------------------------------------------------
const NS = "http://www.w3.org/2000/svg";
const svg = (tag, at = {}, text) => { const e = document.createElementNS(NS, tag); for (const k in at) e.setAttribute(k, at[k]); if (text !== undefined) e.textContent = text; return e; };
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const sum = (slot) => { let s = 0; for (let i = 1; i < slot.length; i += 2) s += slot[i]; return s; };

/** 24 hours as a clock ring. Bars are actions, circles needed you, squares were blocked. */
export function ring(box, data, { phone = false, onPick } = {}) {
  const C = phone ? 168 : 300, R = phone ? 112 : 206, at = (t, q) => { const d = new Date(t), a = ((d.getHours() * 60 + d.getMinutes()) / 1440) * 2 * Math.PI - Math.PI / 2; return [C + q * Math.cos(a), C + q * Math.sin(a)]; };
  const s = svg("svg", { viewBox: `0 0 ${2 * C} ${2 * C}`, width: 2 * C, height: 2 * C, role: "group", "aria-label": "24 hours as a ring. Bars are actions, circles needed you, squares were blocked. The list has the same entries." });
  s.append(svg("circle", { cx: C, cy: C, r: R, fill: "rgba(140,180,255,.045)", stroke: "rgba(200,222,255,.6)", "stroke-width": 1.3 }));
  const from = data.edges[0], to = data.edges.at(-1), rr = R - (phone ? 27 : 41);
  for (const k of data.cooks || []) { const a = Math.max(from, k.from), b = Math.min(to, k.to ?? to); if (b - a < 60_000) continue; const p = at(a, rr), q = at(b, rr); s.append(svg("path", { d: `M${p[0]} ${p[1]}A${rr} ${rr} 0 ${b - a > 43_200_000 ? 1 : 0} 1 ${q[0]} ${q[1]}`, fill: "none", stroke: "#dcecff", "stroke-opacity": 0.5, "stroke-width": phone ? 3 : 4, "stroke-linecap": "round" })); }
  const n = data.slots.map(sum), top = Math.max(1, ...n);
  n.forEach((v, i) => { if (!v) return; const m = (data.edges[i] + data.edges[i + 1]) / 2, a = at(m, R + 5), b = at(m, R + 6 + (phone ? 26 : 50) * Math.sqrt(v / top)); s.append(svg("line", { x1: a[0], y1: a[1], x2: b[0], y2: b[1], stroke: COLOR[0], "stroke-opacity": 0.72, "stroke-width": phone ? 2 : 3.4, "stroke-linecap": "round" })); });
  for (const e of data.notable.slice().reverse()) {
    const o = KIND[e.out], q = at(e.t, R - (phone ? 14 : 22)), w = at(e.t, R + 4), z = phone ? 5 : 7, col = COLOR[o];
    const b = svg("g", { role: "button", tabindex: 0, class: "pin", "aria-label": `${RESULT[e.out]}: ${e.words}, ${clock(e.t)}` });
    b.append(svg("line", { x1: q[0], y1: q[1], x2: w[0], y2: w[1], stroke: col, "stroke-width": 2 }), svg("circle", { cx: q[0], cy: q[1], r: phone ? 16 : 14, fill: "transparent" }), o === 2 ? svg("rect", { x: q[0] - z, y: q[1] - z, width: 2 * z, height: 2 * z, rx: 2, fill: col }) : svg("circle", { cx: q[0], cy: q[1], r: z - 1, fill: "#0a1122", stroke: col, "stroke-width": 3 }));
    b.onclick = () => onPick?.(e); b.onkeydown = (k) => { if (k.key === "Enter" || k.key === " ") { k.preventDefault(); onPick?.(e); } }; s.append(b);
  }
  for (const [h, t] of [[0, "12 AM"], [6, "6 AM"], [12, "12 PM"], [18, "6 PM"]]) { const a = (h / 24) * 2 * Math.PI - Math.PI / 2, q = R - (phone ? 46 : 74); s.append(svg("text", { x: C + q * Math.cos(a), y: C + q * Math.sin(a) + 4, "text-anchor": "middle", "font-size": phone ? 11 : 13, fill: "#a9badb" }, new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" }) || t)); }
  const a = at(to, R - 6), b = at(to, R + (phone ? 38 : 72)), l = at(to, R + (phone ? 48 : 86)); s.append(svg("line", { x1: a[0], y1: a[1], x2: b[0], y2: b[1], stroke: "#eaf0ff", "stroke-width": 2, "stroke-linecap": "round" }), svg("text", { x: l[0], y: l[1] + 5, "text-anchor": "middle", "font-size": phone ? 12 : 14, "font-weight": 600, fill: "#eaf0ff" }, "Now"));
  box.replaceChildren(s);
}

/** Activity over time as fluted glass: every rib is an hour, a day or a week. */
export function ribs(box, data, { labels, names, picked = null, onPick } = {}) {
  const n = data.slots.map(sum), top = Math.max(1, ...n), row = el("div", "ribs"), foot = el("div", "rib-names"); row.setAttribute("role", "group"); row.setAttribute("aria-label", "Activity over time. Pick a bar to see only that part."); foot.setAttribute("aria-hidden", "true");
  n.forEach((v, i) => {
    const [need, stop] = data.marks[i] || [0, 0], b = el("button", "rib" + (picked === i ? " on" : "") + (v ? "" : " none")); b.type = "button"; b.setAttribute("aria-pressed", String(picked === i));
    const say = `${names[i]}: ${v.toLocaleString()} ${v === 1 ? "action" : "actions"}${need ? `, ${need} needed you` : ""}${stop ? `, ${stop} blocked` : ""}`; b.setAttribute("aria-label", say); b.title = say;
    if (stop) b.append(el("i", "sq")); if (need) b.append(el("i", "ci")); const bar = el("span", "bar"); bar.style.height = v ? `${Math.max(6, (v / top) * 66)}%` : "0"; b.append(bar); b.onclick = () => onPick?.(picked === i ? null : i); row.append(b); foot.append(el("span", "", labels[i] || ""));
  });
  box.replaceChildren(row, foot);
}
/** Edges of time slots: today by hour, the last days by day, everything by week. */
export function slotsFor(range, startedAt) {
  const d = new Date(); d.setHours(0, 0, 0, 0); const edges = [], day = (k) => { const x = new Date(d); x.setDate(x.getDate() + k); return x.getTime(); }, short = { month: "short", day: "numeric" };
  if (range === "today") { for (let h = 0; h <= 24; h++) { const x = new Date(d); x.setHours(h); edges.push(x.getTime()); } const E = [...new Set(edges)]; const names = E.slice(0, -1).map((t) => new Date(t).toLocaleTimeString([], { hour: "numeric" })); return { edges: E, names, labels: names.map((x, i) => (i % 3 ? "" : x)) }; }
  if (range === "7d" || range === "30d") { const n = range === "7d" ? 7 : 30; for (let i = 1 - n; i <= 1; i++) edges.push(day(i)); const names = edges.slice(0, -1).map((t, i) => (i === n - 1 ? "Today" : new Date(t).toLocaleDateString([], n === 7 ? { weekday: "short", ...short } : short))); return { edges, names, labels: names.map((x, i) => (n === 7 ? x.split(",")[0] : (n - 1 - i) % 5 ? "" : x)) }; }
  const weeks = Math.min(104, Math.max(4, Math.ceil((day(1) - (startedAt || day(-27))) / 604_800_000))); for (let i = -weeks; i <= 0; i++) edges.push(day(1 + i * 7)); const names = edges.slice(0, -1).map((t) => `Week of ${new Date(t).toLocaleDateString([], short)}`), every = Math.ceil(weeks / 12); return { edges, names, labels: names.map((x, i) => (i % every ? "" : x.slice(8))) };
}
export const total = sum;

/** A coloured mark for how something ended. The words are always next to it. */
export const dot = (out) => { const i = el("i", `dot k${KIND[out]} c${KIND[out]}`); i.setAttribute("aria-hidden", "true"); return i; };

/** The slider and buttons under a replay. */
export function replayControls(box, glass, data, { on, close, when }) {
  const r = glass.rep, time = el("span", "clock"), last = el("span", "last"), far = el("span", "far"), slide = el("input"), span = r.to - r.from, marks = data.notable.slice().sort((a, b) => a.t - b.t), top = el("div", "top"), track = el("div", "track"), ends = el("div", "ends"), acts = el("div", "acts");
  const button = (label, cls, fn) => { const b = el("button", `btn ${cls}`, label); b.type = "button"; b.onclick = fn; return b; }, jump = (m) => { r.at = Math.min(r.to, m.t + 3 * r.rate); r.play = true; };
  let shown = null;
  slide.type = "range"; slide.min = 0; slide.max = 1000; slide.setAttribute("aria-label", "Time of day"); slide.oninput = () => { r.at = r.from + (slide.value / 1000) * span; r.play = false; };
  const go = button("Pause", "main", () => { if (r.at >= r.to) r.at = r.from; r.play = !r.play; }), next = button("Next thing to know", "", () => { const m = marks.find((x) => x.t > (shown ? shown.t : r.at)); if (m) { jump(m); } });
  for (const m of marks) { const b = el("button"); b.type = "button"; b.append(dot(m.out)); b.style.left = `${((m.t - r.from) / span) * 100}%`; b.title = `${clock(m.t)}: ${titleOf(m)}`; b.setAttribute("aria-label", `Go to ${b.title}`); b.onclick = () => jump(m); track.append(b); }
  const gap = el("span", "grow"); top.append(time, last, far); track.append(slide); ends.append(el("span", "", when(r.from)), el("span", "", "Now")); acts.append(go, next, gap, button("Close replay", "link", close)); box.replaceChildren(top, track, ends, acts);
  const tick = () => {
    if (!on() || glass.rep !== r) return; requestAnimationFrame(tick);
    time.textContent = clock(r.at); if (document.activeElement !== slide || r.play) slide.value = Math.round(((r.at - r.from) / span) * 1000); go.textContent = r.play ? "Pause" : "Play";
    const m = marks.filter((x) => x.t <= r.at).at(-1), near = m && r.at - m.t < 14 * r.rate; shown = m || null; next.disabled = !marks.some((x) => x.t > (m ? m.t : r.at));
    last.textContent = near ? `${clock(m.t)}: ${titleOf(m)}. ${RESULT[m.out]}.` : "Quiet. Nothing needed you.";
    let n = 0; for (let i = 0; i < data.slots.length && data.edges[i + 1] <= r.at; i++) n += sum(data.slots[i]); far.textContent = `${n.toLocaleString()} ${n === 1 ? "action" : "actions"} so far`;
  };
  tick();
}
