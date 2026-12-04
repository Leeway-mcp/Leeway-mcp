// Leeway promo: shared deterministic runtime. Everything visible is f(t). renderAt(t) returns a Promise (image decodes).
const cl = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a, b, u) => a + (b - a) * u;
const seg = (t, a, b) => cl((t - a) / (b - a));
const eio = (u) => (u < .5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
const eo3 = (u) => 1 - Math.pow(1 - u, 3), eo5 = (u) => 1 - Math.pow(1 - u, 5), ei3 = (u) => u * u * u, ei2 = (u) => u * u;
const bo = (u, s = 1.5) => { u = cl(u); const c = s + 1; return 1 + c * Math.pow(u - 1, 3) + s * Math.pow(u - 1, 2); };
const expo = (u) => (u >= 1 ? 1 : 1 - Math.pow(2, -10 * u));
const $ = (s, r = document) => r.querySelector(s);
const mk = (tag, cls, html, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; if (parent) parent.appendChild(e); return e; };
function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// piecewise linear [[t, v], ...]
function pw(K, t) { if (t <= K[0][0]) return K[0][1]; for (let i = 0; i < K.length - 1; i++) if (t <= K[i + 1][0]) return K[i][1] + (K[i + 1][1] - K[i][1]) * (t - K[i][0]) / (K[i + 1][0] - K[i][0]); return K[K.length - 1][1]; }
// eased keyframes [[t, {a:..}], ...], ease per segment (default in-out cubic)
function kf(K, t, ease = eio) {
  if (t <= K[0][0]) return { ...K[0][1] };
  for (let i = 0; i < K.length - 1; i++) if (t <= K[i + 1][0]) {
    const u = (K[i + 1][2] || ease)((t - K[i][0]) / (K[i + 1][0] - K[i][0])), o = {};
    for (const k in K[i + 1][1]) o[k] = lerp(K[i][1][k] ?? K[i + 1][1][k], K[i + 1][1][k], u);
    return o;
  }
  return { ...K[K.length - 1][1] };
}
const PEND = [];
function setSrc(img, src) { if (img.__s !== src) { img.__s = src; img.src = src; PEND.push(img.decode().catch(() => {})); } }
const pad4 = (n) => String(n).padStart(4, '0');
const frameSrc = (clip, f) => `cap/${clip}/f${pad4(Math.round(cl(f, 0, NFR[clip] - 1)))}.jpg`;
const CURSOR_ON = { hero: true, sim: true, policy: true, install: true, guard: false, burns: false };
const CURSOR_SVG = '<svg viewBox="0 0 28 34" width="28" height="34"><path d="M2 2 L2 27 L8.2 21.4 L12.6 31.2 L17.2 29.2 L12.9 19.6 L21.4 19.4 Z" fill="#fff" stroke="#0b0b10" stroke-width="1.8" stroke-linejoin="round"/></svg>';

// ---------- floating browser window ----------
function makeWin(parent, { url, w = 1280, live = true }) {
  const h = Math.round(w * 900 / 1600);
  const el = mk('div', 'win', null, parent); el.style.width = w + 'px';
  mk('div', 'bar', `<i></i><i></i><i></i><span class="url"><svg viewBox="0 0 12 14" width="10" height="12"><path d="M3 6V4a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="1.5" y="6" width="9" height="7" rx="1.5" fill="currentColor"/></svg>${url}</span>${live ? '<b class="live">LIVE SITE</b>' : ''}`, el);
  const vp = mk('div', 'vp', null, el); vp.style.height = h + 'px';
  const img = mk('img', 'ft', null, vp); img.alt = '';
  const cur = mk('div', 'cur', CURSOR_SVG, vp), rip = mk('div', 'rip', null, vp);
  mk('div', 'sheen', null, el);
  return { el, vp, img, cur, rip, w, h, k: w / 1600 };
}
// show source frame f of clip, cropped: crop.x/y = top-left in capture CSS px, crop.s = zoom
function showFrame(W, clip, f, crop = { x: 0, y: 0, s: 1 }) {
  setSrc(W.img, frameSrc(clip, f));
  const k = W.k * crop.s;
  W.img.style.width = 1600 * k + 'px';
  W.img.style.transform = `translate(${-crop.x * k}px,${-crop.y * k}px)`;
  const fi = Math.round(cl(f, 0, NFR[clip] - 1)), c = CURSORS[clip][fi];
  if (CURSOR_ON[clip] && c && c[1] < 905) {
    const press = c[2] >= 0 && c[2] < 4 ? 0.86 : 1, cs = 1.55 * Math.max(1, crop.s * 0.85);
    W.cur.style.display = 'block';
    W.cur.style.transform = `translate(${(c[0] - crop.x) * k - 3}px,${(c[1] - crop.y) * k - 3}px) scale(${cs * press})`;
    const age = c[2];
    if (age >= 0 && age < 16) { const u = age / 16; W.rip.style.display = 'block'; W.rip.style.opacity = (1 - u) * .9; W.rip.style.transform = `translate(${(c[0] - crop.x) * k}px,${(c[1] - crop.y) * k}px) translate(-50%,-50%) scale(${.3 + eo3(u) * 1.6})`; }
    else W.rip.style.display = 'none';
  } else { W.cur.style.display = 'none'; W.rip.style.display = 'none'; }
}
function place(el, x, y, z = 0, ry = 0, rx = 0, s = 1) { el.style.transform = `translate(-50%,-50%) translate3d(${x}px,${y}px,${z}px) rotateY(${ry}deg) rotateX(${rx}deg) scale(${s})`; }
function vis(el, o) { el.style.opacity = o; el.style.visibility = o <= 0.001 ? 'hidden' : 'visible'; }

// ---------- kinetic type ----------
// spec "Your AI agent *can move money.*" -> words; *...* = serif italic gold accent; `...` = mono
function kline(parent, spec, cls = '') {
  const L = mk('div', 'kl ' + cls, null, parent); let mode = '';
  spec.split(/(\*|`)/).forEach((part) => {
    if (part === '*') { mode = mode === 'acc' ? '' : 'acc'; return; }
    if (part === '`') { mode = mode === 'mono' ? '' : 'mono'; return; }
    part.split(/(\s+)/).forEach((w) => { if (!w) return; if (/^\s+$/.test(w)) { L.appendChild(document.createTextNode(' ')); return; }
      const s = mk('span', 'w ' + mode, null, L); mk('i', null, w, s); });
  });
  L.words = [...L.querySelectorAll('.w > i')];
  return L;
}
function kin(L, t, tIn, tOut = 1e9, { st = .055, dur = .6, out = .38, dy = 105 } = {}) {
  const n = L.words.length; let any = false;
  L.words.forEach((i, k) => {
    const u = eo5(seg(t, tIn + k * st, tIn + k * st + dur)), v = ei3(seg(t, tOut + k * st * .5, tOut + k * st * .5 + out));
    const y = (1 - u) * dy - v * 70, o = Math.min(u, 1 - v);
    i.style.transform = `translateY(${y}%)`; i.style.opacity = o; i.style.filter = (1 - u) + v > .02 ? `blur(${((1 - u) + v) * 7}px)` : 'none';
    if (o > 0) any = true;
  });
  L.style.visibility = any ? 'visible' : 'hidden';
}
// typing: show first n chars of text
const typed = (txt, t, t0, cps = 38) => txt.slice(0, Math.max(0, Math.floor((t - t0) * cps)));

// ---------- background: glows, motes with parallax, grain ----------
function makeBG(canvas, W, H, DSF, seed = 7) {
  canvas.width = Math.round(W * DSF); canvas.height = Math.round(H * DSF);
  const g = canvas.getContext('2d'); g.scale(DSF, DSF);
  const r = rng(seed), motes = Array.from({ length: 140 }, () => ({ x: r() * 1, y: r(), z: .15 + r() * .85, s: .6 + r() * 1.8, a: .15 + r() * .5, ph: r() * 6.28 }));
  const nz = document.createElement('canvas'); nz.width = nz.height = 192; const ng = nz.getContext('2d'), id = ng.createImageData(192, 192);
  for (let i = 0; i < id.data.length; i += 4) { const v = r() * 255; id.data[i] = id.data[i + 1] = id.data[i + 2] = v; id.data[i + 3] = 255; }
  ng.putImageData(id, 0, 0);
  return function draw(t, camx = 0, glow = 1, gx = .5, gy = .45, flare = 0) {
    g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
    g.fillStyle = '#07070b'; g.fillRect(0, 0, W, H);
    let rg = g.createRadialGradient(W * gx, H * gy, 0, W * gx, H * gy, Math.max(W, H) * .75);
    rg.addColorStop(0, `rgba(231,185,79,${.16 * glow})`); rg.addColorStop(.35, `rgba(138,90,23,${.08 * glow})`); rg.addColorStop(1, 'rgba(7,7,11,0)');
    g.fillStyle = rg; g.fillRect(0, 0, W, H);
    rg = g.createRadialGradient(W * (1 - gx) , H * .95, 0, W * (1 - gx), H * .95, W * .6);
    rg.addColorStop(0, `rgba(70,80,190,${.10 * glow})`); rg.addColorStop(1, 'rgba(7,7,11,0)');
    g.fillStyle = rg; g.fillRect(0, 0, W, H);
    // horizon floor line
    const hy = H * .80; const lg = g.createLinearGradient(0, 0, W, 0);
    lg.addColorStop(0, 'rgba(231,185,79,0)'); lg.addColorStop(.5, `rgba(255,226,150,${.22 * glow + flare * .6})`); lg.addColorStop(1, 'rgba(231,185,79,0)');
    g.fillStyle = lg; g.fillRect(0, hy, W, 1.2 + flare * 2);
    // motes
    g.globalCompositeOperation = 'lighter';
    for (const m of motes) {
      const x = ((m.x * W * 1.4 - camx * m.z * .35 + t * 6 * m.z) % (W * 1.4) + W * 1.4) % (W * 1.4) - W * .2;
      const y = m.y * H + Math.sin(t * .4 + m.ph) * 6 * m.z;
      g.globalAlpha = m.a * glow * (.5 + .5 * m.z); g.fillStyle = '#f3d27a';
      g.beginPath(); g.arc(x, y, m.s * m.z, 0, 6.283); g.fill();
    }
    g.globalCompositeOperation = 'source-over';
    // vignette
    const vg = g.createRadialGradient(W / 2, H / 2, Math.min(W, H) * .35, W / 2, H / 2, Math.max(W, H) * .75);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,.62)');
    g.globalAlpha = 1; g.fillStyle = vg; g.fillRect(0, 0, W, H);
    // grain
    g.globalAlpha = .045; const q = Math.floor(t * 30), ox = (q * 73) % 192, oy = (q * 151) % 192;
    g.save(); g.translate(-ox, -oy); g.fillStyle = g.createPattern(nz, 'repeat'); g.fillRect(0, 0, W + 192, H + 192); g.restore();
    g.globalAlpha = 1;
  };
}
