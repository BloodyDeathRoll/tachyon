/* Rosa motion kit: shared by the six films. Every frame is a pure function of t (spine/render.py
   calls window.__film.seek(t)); no clocks, no rAF. Safe box: x 65..1015, y SAFE.top..1248. */
const K = (() => {
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const lerp = (a, b, k) => a + (b - a) * k;
  const seg = (t, a, b) => clamp((t - a) / (b - a));
  const ease = {
    inOut: (k) => (k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2),
    inOutSine: (k) => -(Math.cos(Math.PI * k) - 1) / 2,
    outCubic: (k) => 1 - Math.pow(1 - k, 3),
    outQuart: (k) => 1 - Math.pow(1 - k, 4),
    inQuart: (k) => k * k * k * k,
    inCubic: (k) => k * k * k,
    outExpo: (k) => (k >= 1 ? 1 : 1 - Math.pow(2, -10 * k)),
    inExpo: (k) => (k <= 0 ? 0 : Math.pow(2, 10 * k - 10)),
    outBack: (k, s = 1.70158) => 1 + (s + 1) * Math.pow(k - 1, 3) + s * Math.pow(k - 1, 2),
    // a damped spring settling on 1: f = wobbles, d = damping
    spring: (k, f = 2.2, d = 6) => (k <= 0 ? 0 : 1 - Math.exp(-d * k) * Math.cos(2 * Math.PI * f * k)),
  };
  function hash(s) { let h = 2166136261; s = String(s); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; }
  function rng(seed) { let a = Math.floor(hash(seed) * 4294967296) >>> 0; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, html, parent) => { const d = document.createElement(tag); if (cls) d.className = cls; if (html != null) d.innerHTML = html; (parent || document.body).appendChild(d); return d; };
  const variant = new URLSearchParams(location.search).get("variant") || "reel";
  const SAFE = { top: variant === "story" ? 269 : 285, bottom: 1248, left: 65, right: 1015, w: 950 };
  const RATING = { FLAT: ["Flat", "#5d6880"], POOR: ["Poor", "#92b9e8"], FAIR: ["Fair", "#11b7f2"], GOOD: ["Good", "#24b161"], FIRING: ["Epic", "#0c6733"] };
  const WIND = { offshore: "#24b161", "cross-shore": "#e48022", onshore: "#d0574a" };
  const show = (e, on) => { e.style.visibility = on ? "visible" : "hidden"; };

  /* split an element's text into per-character spans (spaces kept) for kinetic type */
  function split(e) {   // keeps <br> line breaks; other tags are flattened to text
    const lines = e.innerHTML.split(/<br\s*\/?>/i).map((h) => { const d = document.createElement("div"); d.innerHTML = h; return d.textContent; });
    e.innerHTML = lines.map((l) => l.split(" ").map((w) => `<span class="w" style="display:inline-block;white-space:nowrap">${[...w].map((c) => `<span class="c" style="display:inline-block">${c}</span>`).join("")}</span>`).join(" ")).join("<br>");
    return [...e.querySelectorAll(".c")];
  }
  /* characters rise in, one after another */
  function rise(chars, t, t0, { stagger = .025, dur = .55, dy = 70, blur = 10, rot = 0 } = {}) {
    chars.forEach((c, i) => {
      const k = ease.outExpo(seg(t, t0 + i * stagger, t0 + i * stagger + dur));
      c.style.opacity = k; c.style.transform = `translateY(${(1 - k) * dy}px) rotate(${(1 - k) * rot}deg)`;
      c.style.filter = k < 1 ? `blur(${(1 - k) * blur}px)` : "none";
    });
  }
  /* a line pops in (and out) */
  function pop(e, t, a, z = 1e9, { dy = 60, blur = 8, dur = .7 } = {}) {
    const k = ease.outExpo(seg(t, a, a + dur)) * (1 - ease.inCubic(seg(t, z - .35, z)));
    e.style.opacity = k; e.style.transform = `translateY(${(1 - k) * dy}px)`; e.style.filter = k < 1 ? `blur(${(1 - k) * blur}px)` : "none";
    show(e, k > .001);
    return k;
  }

  /* the closing card, same on all six: logo, one line, the glowing button, "link in bio" */
  function endCard({ line, button = "Free at rosa.surf", theme = "dark", btn = "#032afa" }) {
    const ink = theme === "dark" ? "#f5f0e8" : "#0d1225";
    const root = el("div", "", `<img src="rosa-icon.svg" style="width:190px;height:190px">
      <div class="e1" style="font-size:96px;font-weight:800;letter-spacing:-.035em;line-height:1.06;margin-top:56px;text-wrap:balance">${line}</div>
      <div class="e2" style="margin-top:76px;padding:30px 74px;border-radius:999px;background:${btn};color:#fff;font-weight:800;font-size:58px;letter-spacing:-.01em">${button}</div>
      <div class="e3" style="font-size:52px;font-weight:600;margin-top:44px">link in bio</div>`);
    Object.assign(root.style, { position: "absolute", left: SAFE.left + "px", width: SAFE.w + "px", top: SAFE.top + 90 + "px", display: "flex",
      flexDirection: "column", alignItems: "center", textAlign: "center", color: ink, visibility: "hidden", zIndex: 50 });
    const [logo, e1, e2, e3] = root.children;
    return (t, E) => {
      show(root, t >= E);
      if (t < E) return;
      const lg = seg(t, E, E + .8);
      logo.style.transform = `scale(${lerp(.4, 1, ease.outBack(lg))}) rotate(${(1 - ease.outExpo(lg)) * -20}deg)`; logo.style.opacity = clamp(lg * 3);
      pop(e1, t, E + .2); pop(e2, t, E + .5); pop(e3, t, E + .85);
      const g = 30 + 10 * Math.sin(t * 2.6);
      e2.style.boxShadow = `0 0 ${g}px ${btn}aa, 0 0 ${g * 2.4}px ${btn}55`;
    };
  }

  /* a phone body around a screen element (930 wide inside, 64 px corners) */
  function phone(parent, { w = 620, h = 1340, dark = true } = {}) {
    const p = el("div", "", "", parent);
    Object.assign(p.style, { position: "absolute", width: w + "px", height: h + "px", padding: "12px", borderRadius: w * .12 + "px",
      background: "linear-gradient(145deg,#2a3243,#05070c 38%,#111827 70%,#323c52)",
      boxShadow: "0 80px 160px rgba(0,0,0,.55), 0 0 0 2px #3a4558 inset", transformStyle: "preserve-3d" });
    const s = el("div", "", "", p);
    Object.assign(s.style, { position: "relative", width: "100%", height: "100%", borderRadius: w * .105 + "px", overflow: "hidden", background: dark ? "#000" : "#f4f3f3" });
    const notch = el("div", "", "", p);
    Object.assign(notch.style, { position: "absolute", left: "50%", top: "26px", width: w * .3 + "px", height: w * .06 + "px", marginLeft: -w * .15 + "px", borderRadius: "99px", background: "#000", zIndex: 5 });
    return { body: p, screen: s };
  }

  const ready = () => Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode().catch(() => {}))]);
  function film(seekFn) {
    let r = null;
    window.__film = { seek: async (t) => { r = r || ready(); await r; await seekFn(t); } };
  }
  return { clamp, lerp, seg, ease, hash, rng, $, el, variant, SAFE, RATING, WIND, show, split, rise, pop, endCard, phone, film };
})();
