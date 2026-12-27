// The live picture on the home page: the dashboard's own drawing code (relay/public/glass.js, copied
// in when the site is built), fed with made-up work. Nothing is loaded from anywhere else.
import { agentName, dot, Glass, KIND, keyOf, RESULT, stepsFor } from "./glass.js";
import { arrive, flow, lift, pill, press, run, snap, spring } from "./motion.js";
import { HELD, PROJECTS, SAMPLE } from "./sample.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, ...kids) => { const e = document.createElement(tag); if (cls) e.className = cls; e.append(...kids); return e; };
const canvas = $("glass");
const held = HELD.map((h, i) => ({ ...h, seq: i + 1, session: "s", t: Date.now(), held: "saved" }));
const agents = [["claude-code", "shop", 3], ["codex", "api", 0], ["gemini", "mobile", 0], ["claude-code", "api", 2]].map(([agent, project, helpers], i) => ({ key: keyOf(agent, i === 3 ? "s2" : "s"), agent, session: i === 3 ? "s2" : "s", project, parent: null, helpers, state: "working" }));
const picture = new Glass(canvas, { phone: canvas.clientWidth < 620, onPick: say, onProject: (n) => { picture.focus(picture.want === n ? null : n); } });
picture.setWorld({ projects: PROJECTS.map((name) => ({ name })), agents, held, passing: [{ a: agents[0].key, b: agents[3].key }] });

let seq = 100, turn = 0, recent = [];
function next() {
  if (document.hidden || (picture.away && !canvas.hidden) || picture.paused) return;
  const a = { ...SAMPLE[turn++ % SAMPLE.length], seq: seq++, session: "s", t: Date.now() };
  picture.push([a]);
  recent = [a, ...recent].slice(0, 5);
  list();
}
const line = (a) => { const b = el("button", "", dot(a.out), el("span", "", a.words, el("small", "", `${agentName(a.agent)} in ${a.project}`)), el("span", `c${KIND[a.out]}`, RESULT[a.out])); b.type = "button"; b.onclick = () => say(a); return el("li", "", b); };
function list() { flow($("glass-list"), () => $("glass-list").replaceChildren(...[...held, ...recent].map((a) => { const l = line(a); l.dataset.key = a.seq; return l; }))); }
/** What you pointed at, in the words Urd uses. */
function say(a) {
  const words = stepsFor(a.held ? { ...a, out: "waiting" } : a).map(([t]) => t).join(". ");
  $("glass-say").replaceChildren(el("strong", "", `${a.words}. `), `${words}.`);
}
for (const b of document.querySelectorAll("[data-show]")) b.onclick = () => {
  for (const x of document.querySelectorAll("[data-show]")) x.setAttribute("aria-pressed", String(x === b));
  const map = b.dataset.show === "map", changed = canvas.hidden === map;
  canvas.hidden = !map;
  $("glass-list").hidden = map;
  if (changed) map ? run(canvas, [{ transform: "scale(.93)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(260, 24)) : arrive($("glass-list").children);
};
$("glass-pause").onclick = () => { picture.paused = !picture.paused; $("glass-pause").textContent = picture.paused ? "Play" : "Pause"; };
// Only Urd's own screens move, the way they do in the app. The page around them stays still.
pill(document.querySelector(".live-seg"));
press(document.body, ".live button, .pbtn, .famopt");
document.addEventListener("click", (e) => { const b = e.target.closest?.("#deny, #approve, #held-deny, #held-approve"); if (b) (/deny/.test(b.id) ? snap : lift)(b.closest(".ask")); }, true);
const first = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { first.unobserve(e.target); arrive(e.target.children, { gap: 45 }); } }, { threshold: 0.35 });
document.querySelectorAll(".phone").forEach((n) => first.observe(n));
list();
next();
setInterval(next, 1700);
