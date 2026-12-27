// The live picture on the home page: the dashboard's own drawing code (relay/public/glass.js, copied
// in when the site is built), fed with made-up work. Nothing is loaded from anywhere else.
import { agentName, dot, Glass, KIND, keyOf, RESULT, stepsFor } from "./glass.js";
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
  if (document.hidden || picture.away || picture.paused) return;
  const a = { ...SAMPLE[turn++ % SAMPLE.length], seq: seq++, session: "s", t: Date.now() };
  picture.push([a]);
  recent = [a, ...recent].slice(0, 5);
  list();
}
const line = (a) => { const b = el("button", "", dot(a.out), el("span", "", a.words, el("small", "", `${agentName(a.agent)} in ${a.project}`)), el("span", `c${KIND[a.out]}`, RESULT[a.out])); b.type = "button"; b.onclick = () => say(a); return el("li", "", b); };
function list() { $("glass-list").replaceChildren(...[...held, ...recent].map(line)); }
/** What you pointed at, in the words Urd uses. */
function say(a) {
  const words = stepsFor(a.held ? { ...a, out: "waiting" } : a).map(([t]) => t).join(". ");
  $("glass-say").replaceChildren(el("strong", "", `${a.words}. `), `${words}.`);
}
for (const b of document.querySelectorAll("[data-show]")) b.onclick = () => {
  for (const x of document.querySelectorAll("[data-show]")) x.setAttribute("aria-pressed", String(x === b));
  const map = b.dataset.show === "map";
  canvas.hidden = !map;
  $("glass-list").hidden = map;
};
$("glass-pause").onclick = () => { picture.paused = !picture.paused; $("glass-pause").textContent = picture.paused ? "Play" : "Pause"; };
list();
next();
setInterval(next, 1700);
