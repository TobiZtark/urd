// Urd's motion, in one small file, shared by the phone app, the dashboard and the website. It only
// moves what's already there: nothing here decides, sends or waits for anything. Two rules keep it smooth:
//  1. Only `transform` and `opacity` move, so the browser's compositor runs it apart from the page's
//     own work: a busy picture or a long list can't make it stutter.
//  2. Everything starts from where it is now, so a second tap or a swipe takes over mid-way.
const still = matchMedia("(prefers-reduced-motion: reduce)");
export const moving = () => !still.matches && !!document.body.animate;

/** A real spring, sampled once. `v` is the speed it starts with, in distances a second. */
const made = new Map();
export function spring(k = 420, c = 32, v = 0) {
  v = Math.max(-25, Math.min(25, Math.round(v * 2) / 2));
  const id = `${k}|${c}|${v}`;
  if (made.has(id)) return made.get(id);
  const out = [0];
  let x = 0, s = v, t = 0;
  const dt = 1 / 480;
  for (let i = 1; t < 1.1; i++) {
    s += (-k * (x - 1) - c * s) * dt;
    x += s * dt;
    t += dt;
    if (i % 8 === 0) out.push(+x.toFixed(4));
    if (t > 0.12 && Math.abs(x - 1) < 0.0015 && Math.abs(s) < 0.03) break;
  }
  out.push(1);
  const r = { ms: Math.round(t * 1000), points: out, easing: `linear(${out.join(",")})` };
  made.set(id, r);
  return r;
}
const FALL = "cubic-bezier(.2,.9,.3,1)", LINEAR = CSS.supports("animation-timing-function", "linear(0,1)");
export function run(node, frames, s = spring(), more = {}) {
  if (!moving() || !node) return { finished: Promise.resolve(), cancel() {} };
  const a = node.animate(frames, { duration: s.ms, easing: LINEAR ? s.easing : FALL, fill: "both", ...more });
  a.finished.then(() => a.cancel(), () => {});
  return a;
}
const at = (node) => { const m = new DOMMatrixReadOnly(getComputedStyle(node).transform); return { x: m.m41, y: m.m42, sx: m.a }; };

// ---- The highlight under a row of choices ----------------------------------------------------------
/** One drop of glass that flows to the choice you make. Its front edge leaves first, so it stretches. */
const CHOSEN = (b) => b.getAttribute("aria-current") === "page" || b.getAttribute("aria-pressed") === "true" || b.getAttribute("aria-checked") === "true";
export function pill(seg, { drag: slides = true, chosen = CHOSEN } = {}) {
  const drop = document.createElement("span");
  drop.className = "drop";
  drop.setAttribute("aria-hidden", "true");
  seg.classList.add("flows");
  const buttons = () => [...seg.querySelectorAll("button")];
  let here = null;
  const box = (b) => ({ l: b.offsetLeft, r: b.offsetLeft + b.offsetWidth });
  const put = (p) => { here = p; drop.style.width = `${p.r - p.l}px`; drop.style.transform = `translateX(${p.l}px)`; };
  let drag = null;
  const go = (now = false) => {
    if (drop.parentNode !== seg) seg.prepend(drop);
    if (drag?.moved) return;
    const b = buttons().find(chosen);
    if (!b || !b.offsetWidth) { drop.style.opacity = b ? "" : 0; return; }
    drop.style.opacity = 1;
    const to = box(b);
    if (here && Math.abs(here.l - to.l) < 0.5 && Math.abs(here.r - to.r) < 0.5) return;
    let from = here;
    if (from && drop.getAnimations().length) { const m = at(drop), w = drop.offsetWidth * m.sx; from = { l: m.x, r: m.x + w }; }
    drop.getAnimations().forEach((a) => a.cancel());
    put(to);
    if (!from || now || !moving()) return;
    const w = to.r - to.l, right = to.l > from.l, quick = spring(520, 34).points, slow = spring(300, 27).points, n = Math.max(quick.length, slow.length), frames = [];
    for (let i = 0; i < n; i += 2) {
      const f = quick[Math.min(i, quick.length - 1)], b2 = slow[Math.min(i, slow.length - 1)], l = from.l + (to.l - from.l) * (right ? b2 : f), r = from.r + (to.r - from.r) * (right ? f : b2);
      frames.push({ transform: `translateX(${l}px) scaleX(${(r - l) / w})` });
    }
    frames.push({ transform: `translateX(${to.l}px) scaleX(1)` });
    drop.animate(frames, { duration: (n * 1000) / 60, easing: "linear" });
  };
  // Slide along it with a finger: the drop follows, and lands on the nearest choice.
  if (slides) seg.addEventListener("pointerdown", (e) => { const c = buttons().find(chosen); if (c && here && c.contains(e.target) && moving()) drag = { x: e.clientX, l: here.l, moved: false }; });
  seg.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const d = e.clientX - drag.x;
    if (!drag.moved && Math.abs(d) < 6) return;
    if (!drag.moved) seg.setPointerCapture(e.pointerId);
    drag.moved = true;
    const max = seg.clientWidth - drop.offsetWidth - 3;
    drag.now = Math.max(3, Math.min(max, drag.l + d));
    drop.style.transform = `translateX(${drag.now}px) scale(1.04)`;
  });
  const end = () => {
    if (!drag) return;
    const { moved, now } = drag;
    drag = null;
    if (!moved) return;
    const mid = now + drop.offsetWidth / 2, near = buttons().sort((a, b) => Math.abs(a.offsetLeft + a.offsetWidth / 2 - mid) - Math.abs(b.offsetLeft + b.offsetWidth / 2 - mid))[0];
    here = { l: now, r: now + drop.offsetWidth };
    const eat = (e) => { if (e.isTrusted) { e.stopPropagation(); e.preventDefault(); } };
    seg.addEventListener("click", eat, { capture: true });
    setTimeout(() => { seg.removeEventListener("click", eat, { capture: true }); near.click(); }, 0);
    setTimeout(go, 20);
  };
  seg.addEventListener("pointerup", end);
  seg.addEventListener("pointercancel", end);
  new ResizeObserver(() => go(true)).observe(seg);
  new MutationObserver(() => go()).observe(seg, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current", "aria-pressed", "aria-checked"] });
  go(true);
  return go;
}

// ---- The drawer ----------------------------------------------------------------------------------------
/** Comes up like something with weight, follows your finger, and closes at the speed you throw it. */
export function drawer(sheet, scrim, { behind, onMove, thrown } = {}) {
  let open = false, long = false, h = 0, grab = null, turn = 0;
  const back = (p) => { scrim.style.opacity = p; };
  const show = () => {
    turn++;
    const from = sheet.hidden ? null : at(sheet).y, was = open;
    sheet.getAnimations().forEach((a) => a.cancel());
    sheet.hidden = scrim.hidden = false;
    open = true;
    h = sheet.offsetHeight;
    long = sheet.scrollHeight > sheet.clientHeight + 2;
    sheet.style.touchAction = long ? "" : "none"; // short ones can be pulled from anywhere, long ones from the top
    sheet.style.transform = "";
    back(1);
    onMove?.(true);
    if (!was) run(scrim, [{ opacity: 0 }, { opacity: 1 }], { ms: 220, easing: "ease-out" });
    if (behind && !was) { behind.style.transformOrigin = `50% ${innerHeight / 2 - behind.getBoundingClientRect().top}px`; behind.style.transform = moving() ? "scale(.955)" : ""; run(behind, [{ transform: "scale(1)" }, { transform: "scale(.955)" }], spring(300, 32)); }
    [...sheet.querySelectorAll(".rise")].forEach((n, i) => run(n, [{ transform: "translateY(26px)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(360, 28), { delay: 50 + i * 28 }));
    run(sheet, [{ transform: `translateY(${from ?? h}px)` }, { transform: "translateY(0)" }], spring(340, 29)).finished.then(() => onMove?.(false), () => {});
  };
  const close = (speed = 0) => {
    if (!open) return;
    open = false;
    const mine = ++turn, y = at(sheet).y;
    onMove?.(true);
    if (behind) { behind.style.transform = ""; run(behind, [{ transform: "scale(.955)" }, { transform: "scale(1)" }], spring(300, 32)); }
    const o = scrim.style.opacity || 1;
    run(scrim, [{ opacity: o }, { opacity: 0 }], { ms: 200, easing: "ease-in" });
    const ms = Math.max(110, Math.min(240, ((h - y) / Math.max(1.6, speed)) * 1));
    run(sheet, [{ transform: `translateY(${y}px)` }, { transform: `translateY(${h + 30}px)` }], { ms, easing: speed > 0.4 ? "cubic-bezier(.3,.6,.6,1)" : "cubic-bezier(.4,0,.9,.6)" }).finished.then(() => { if (mine === turn) { sheet.hidden = scrim.hidden = true; sheet.style.transform = ""; onMove?.(false); } }, () => {});
  };
  sheet.addEventListener("pointerdown", (e) => { if (!open || (long && !e.target.closest(".grip, h2")) || !moving()) return; grab = { y: e.clientY, base: at(sheet).y, last: e.clientY, t: e.timeStamp, v: 0, moved: false }; });
  sheet.addEventListener("pointermove", (e) => {
    if (!grab) return;
    const d = e.clientY - grab.y;
    if (!grab.moved) { if (Math.abs(d) < 7) return; grab.moved = true; sheet.setPointerCapture(e.pointerId); sheet.getAnimations().forEach((a) => a.cancel()); onMove?.(true); }
    const dt = Math.max(1, e.timeStamp - grab.t);
    grab.v = grab.v * 0.6 + ((e.clientY - grab.last) / dt) * 0.4;
    grab.last = e.clientY;
    grab.t = e.timeStamp;
    let y = grab.base + d;
    if (y < 0) y = -(1 - 1 / ((-y * 0.5) / 90 + 1)) * 90; // pulls back harder the further you go
    grab.at = y;
    sheet.style.transform = `translateY(${y}px)`;
    back(Math.max(0, 1 - Math.max(0, y) / h));
  });
  const let_go = () => {
    if (!grab) return;
    const g = grab;
    grab = null;
    if (!g.moved) return;
    // The finger that dragged it doesn't also press what's under it.
    const eat = (e) => { e.stopPropagation(); e.preventDefault(); };
    sheet.addEventListener("click", eat, { capture: true, once: true });
    setTimeout(() => sheet.removeEventListener("click", eat, { capture: true }), 60);
    if (g.v > 0.5 || g.at > h * 0.38) return thrown ? thrown(g.v) : close(g.v);
    sheet.style.transform = "";
    back(1);
    run(sheet, [{ transform: `translateY(${g.at}px)` }, { transform: "translateY(0)" }], spring(380, 28)).finished.then(() => onMove?.(false), () => {});
  };
  sheet.addEventListener("pointerup", let_go);
  sheet.addEventListener("pointercancel", let_go);
  return { show, close, get open() { return open; } };
}

// ---- A page that opens out of its button ------------------------------------------------------------------
/** A drop of light grows from the button until it is the page. It shrinks back into the button. */
export function bloom(button, page, frame) {
  const drop = document.createElement("div");
  drop.className = "bloom";
  drop.hidden = true;
  drop.setAttribute("aria-hidden", "true");
  frame.append(drop);
  let turn = 0;
  const place = () => {
    const b = button.getBoundingClientRect(), f = frame.getBoundingClientRect(), z = f.width / frame.offsetWidth || 1, x = (b.left - f.left) / z + b.width / z / 2, y = (b.top - f.top) / z + b.height / z / 2;
    drop.style.left = `${x - 500}px`;
    drop.style.top = `${y - 500}px`;
    return { small: b.width / z / 1000, big: (Math.hypot(Math.max(x, frame.offsetWidth - x), Math.max(y, frame.offsetHeight - y)) * 2.08) / 1000 };
  };
  return async (open, instant = false) => {
    const mine = ++turn;
    if (!moving() || instant) { drop.getAnimations().forEach((a) => a.cancel()); page.hidden = !open; drop.hidden = true; return; }
    const { small, big } = place(), now = drop.hidden ? null : at(drop).sx;
    drop.getAnimations().forEach((a) => a.cancel());
    drop.hidden = false;
    drop.style.transform = `scale(${open ? big : small})`;
    if (open) {
      page.hidden = false;
      [...page.querySelectorAll(".rise")].forEach((n, i) => run(n, [{ transform: "translateY(30px)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(330, 28), { delay: 90 + i * 32 }));
      await run(drop, [{ transform: `scale(${now ?? small})` }, { transform: `scale(${big})` }], { ms: 420, easing: "cubic-bezier(.3,.05,.15,1)" }).finished.catch(() => {});
    } else {
      run(page, [{ opacity: 1 }, { opacity: 0 }], { ms: 130, easing: "ease-out" });
      setTimeout(() => { if (mine === turn) page.hidden = true; }, 120);
      await run(drop, [{ transform: `scale(${now ?? big})` }, { transform: `scale(${small})` }], { ms: 340, easing: "cubic-bezier(.5,0,.2,1)" }).finished.catch(() => {});
      if (mine === turn) drop.hidden = true;
    }
  };
}

// ---- A card that becomes the screen it opens ----------------------------------------------------------------
export function grow(frame) {
  const slab = document.createElement("div");
  slab.className = "slab";
  slab.hidden = true;
  frame.append(slab);
  const rect = (n) => { const a = n.getBoundingClientRect(), f = frame.getBoundingClientRect(), z = f.width / frame.offsetWidth || 1; return { x: (a.left - f.left) / z, y: (a.top - f.top) / z, w: a.width / z, h: a.height / z }; };
  const as = (r) => `translate(${r.x}px,${r.y}px) scale(${r.w / frame.offsetWidth},${r.h / frame.offsetHeight})`;
  let turn = 0;
  return {
    async open(card, page) {
      const mine = ++turn;
      if (!moving() || !card) { page.hidden = false; run(page, [{ transform: "translateY(46px)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(340, 32)); return; }
      const r = rect(card);
      slab.hidden = false;
      page.hidden = false;
      run(page, [{ opacity: 0 }, { opacity: 0, offset: 0.4 }, { opacity: 1 }], { ms: 320, easing: "ease-out" });
      [...page.querySelectorAll(".rise")].forEach((n, i) => run(n, [{ transform: "translateY(24px)" }, { transform: "none" }], spring(340, 28), { delay: 40 + i * 22 }));
      await run(slab, [{ transform: as(r) }, { transform: "none" }], spring(330, 34)).finished.catch(() => {});
      if (mine === turn) slab.hidden = true;
    },
    async close(card, page) {
      const mine = ++turn;
      if (!moving() || !card?.isConnected || !card.offsetWidth) { await run(page, [{ transform: "none", opacity: 1 }, { transform: "translateY(40px)", opacity: 0 }], { ms: 150, easing: "ease-in" }).finished.catch(() => {}); if (mine === turn) page.hidden = true; return; }
      const r = rect(card);
      slab.hidden = false;
      run(page, [{ opacity: 1 }, { opacity: 0 }], { ms: 110, easing: "ease-out" }).finished.then(() => { if (mine === turn) page.hidden = true; }, () => {});
      await run(slab, [{ transform: "none", opacity: 1 }, { transform: as(r), opacity: 1, offset: 0.8 }, { transform: as(r), opacity: 0 }], { ms: 300, easing: "cubic-bezier(.3,.1,.2,1)" }).finished.catch(() => {});
      if (mine === turn) slab.hidden = true;
    },
  };
}

// ---- Lists ---------------------------------------------------------------------------------------------------
/** Change a list, and let every row slide from where it was to where it is. */
export function flow(list, change) {
  if (!moving() || !list.offsetWidth || list.children.length > 80) return change();
  const key = (n) => n.dataset?.key, was = new Map([...list.children].filter(key).map((n) => [key(n), n.offsetTop]));
  change();
  if (!was.size) return;
  let i = 0;
  const top = list.getBoundingClientRect().top - list.offsetTop;
  for (const n of list.children) {
    if (!key(n)) continue;
    const y = was.get(key(n)), now = n.offsetTop, at_ = top + now;
    if ((at_ > innerHeight + 80 || at_ < -200) && (y === undefined || top + y > innerHeight + 80)) continue; // nobody would see it
    if (y === undefined) run(n, [{ transform: "translateY(-10px) scale(.97)", opacity: 0 }, { transform: "none", opacity: 1 }], spring(380, 30), { delay: Math.min(8, i++) * 22 });
    else if (y !== now) run(n, [{ transform: `translateY(${y - now}px)` }, { transform: "none" }], spring(380, 32));
  }
}
/** A copy of something that's about to go, left exactly where it is on the screen. */
function ghost(node) {
  const r = node.getBoundingClientRect(), g = node.cloneNode(true);
  for (const n of [g, ...g.querySelectorAll("[id]")]) n.removeAttribute("id");
  g.setAttribute("aria-hidden", "true");
  g.inert = true;
  Object.assign(g.style, { position: "fixed", left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, margin: "0", zIndex: "20", pointerEvents: "none", boxSizing: "border-box", transform: "none", backgroundColor: "#101a33" });
  document.body.append(g);
  return g;
}
const seen = (node) => { if (!moving() || !node?.isConnected) return false; const r = node.getBoundingClientRect(); return r.width > 0 && r.bottom > 0 && r.top < innerHeight; };
/** Approved: it lifts off to the right. Call it just before the real one is taken away. */
export function lift(node) {
  if (!seen(node)) return;
  const g = ghost(node), end = () => g.remove();
  run(g, [{ transform: "none", opacity: 1 }, { transform: "translateX(76%) rotate(2deg)", opacity: 0 }], { ms: 260, easing: "cubic-bezier(.4,0,.8,.6)" }).finished.then(end, end);
}
/** Turned down: it breaks in two, the way a blocked command does in the picture. */
export function snap(node) {
  if (!seen(node)) return;
  const go = { ms: 440, easing: "cubic-bezier(.3,0,.8,.7)" };
  for (const [cut, d] of [["polygon(0 0,56% 0,58% 48%,52% 100%,0 100%)", -1], ["polygon(56% 0,100% 0,100% 100%,52% 100%,58% 48%)", 1]]) {
    const g = ghost(node), end = () => g.remove();
    g.style.clipPath = cut;
    run(g, [{ transform: "none", opacity: 1 }, { transform: `translate(${3 * d}px,${2 * d}px) rotate(${0.6 * d}deg)`, opacity: 1, offset: 0.25 }, { transform: `translate(${32 * d}px,64px) rotate(${8 * d}deg)`, opacity: 0 }], go).finished.then(end, end);
  }
}
/** Things arriving, one just after the other. */
export function arrive(nodes, { from = "translateY(24px)", gap = 28, wait = 0 } = {}) {
  [...nodes].slice(0, 14).forEach((n, i) => run(n, [{ transform: from, opacity: 0 }, { transform: "none", opacity: 1 }], spring(340, 28), { delay: wait + i * gap }));
}

// ---- Touch ------------------------------------------------------------------------------------------------------
/** Buttons give a little, and light gathers under your finger. A press that turns into a scroll shows nothing. */
export function press(root, which = ".btn, .option, .round, .item") {
  const glow = document.createElement("span");
  glow.className = "glow";
  glow.setAttribute("aria-hidden", "true");
  root.addEventListener("pointerdown", (e) => {
    const b = e.target.closest?.(which);
    if (!b || b.disabled || !moving()) return;
    const row = b.matches(".item, .tr, .row-btn"), r = b.getBoundingClientRect(), x = e.clientX - r.left - 90, y = e.clientY - r.top - 90;
    let down = null, on = false;
    const start = () => {
      on = true;
      glow.style.left = `${x}px`;
      glow.style.top = `${y}px`;
      b.append(glow);
      glow.animate([{ transform: "scale(.2)", opacity: 0.9 }, { transform: "scale(1)", opacity: 0.55 }], { duration: 260, easing: "ease-out", fill: "forwards" });
      if (!row) down = b.animate([{ transform: "scale(1)" }, { transform: "scale(.965)" }], { duration: 90, easing: "ease-out", fill: "forwards" });
    };
    const wait = setTimeout(start, e.pointerType === "touch" ? 55 : 0);
    const end = (go) => () => {
      removeEventListener("pointerup", up); removeEventListener("pointercancel", off);
      clearTimeout(wait);
      if (!on && go) start();
      if (!on) return;
      if (!row) run(b, [{ transform: "scale(.965)" }, { transform: "scale(1)" }], spring(520, 17));
      down?.cancel();
      glow.animate([{ opacity: 0.55 }, { opacity: 0 }], { duration: go ? 320 : 120, easing: "ease-out", fill: "forwards" });
    }, up = end(true), off = end(false);
    addEventListener("pointerup", up); addEventListener("pointercancel", off);
  });
}
/** A number that runs up to its value. */
export function count(node, to) {
  if (!moving() || to < 3) { node.textContent = to.toLocaleString(); return; }
  const t0 = performance.now(), step = (t) => { if (!node.isConnected) return; const p = Math.max(0, Math.min(1, (t - t0) / 520)), v = Math.round(to * (1 - (1 - p) ** 4)); node.textContent = v.toLocaleString(); if (p < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
/** A search box that grows out of the button you pressed. `glass` is the box's own background. */
export function unfurl(button, box, glass, icon) {
  if (!moving()) return;
  const b = button.getBoundingClientRect(), r = box.getBoundingClientRect(), s = spring(330, 29);
  run(glass, [{ transform: `translate(${b.left - r.left}px,${b.top - r.top}px) scale(${b.width / r.width},${b.height / r.height})` }, { transform: "none" }], s);
  run(icon, [{ transform: `translate(${b.left - r.left}px,${b.top - r.top}px)` }, { transform: "none" }], s);
}
