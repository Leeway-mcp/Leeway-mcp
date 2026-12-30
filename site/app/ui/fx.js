// Motion helpers: Web Animations API, count-up, ember canvas, tilt. Transform and opacity only.
export const reduced = matchMedia('(prefers-reduced-motion: reduce)');
export const EASE = { out: 'cubic-bezier(.22,1,.36,1)', inOut: 'cubic-bezier(.65,0,.35,1)', spring: 'cubic-bezier(.34,1.5,.64,1)', in: 'cubic-bezier(.55,0,1,.45)' };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** el.animate with fill both; under reduced motion keeps only the opacity of the first/last frame. */
export function anim(el, frames, opts = {}) {
  if (!el) return Promise.resolve();
  let f = frames, o = { duration: 400, easing: EASE.out, fill: 'both', ...opts };
  if (reduced.matches) {
    const op = (k) => (k && k.opacity != null ? k.opacity : 1);
    f = [{ opacity: op(frames[0]) }, { opacity: op(frames[frames.length - 1]) }];
    o = { ...o, duration: Math.min(o.duration, 180), delay: 0, easing: 'linear' };
  }
  const a = el.animate(f, o);
  return a.finished.catch(() => {});
}

/** Commit the final animated styles and drop the animations so later CSS transitions still work. */
export function settle(el) {
  for (const a of el.getAnimations()) { try { a.commitStyles(); } catch { /* not rendered */ } a.cancel(); }
}

export const fmt = (n, d = 0) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

/** Count a number up into el (text). */
export function countUp(el, to, { dur = 1400, from = 0, decimals = 0, prefix = '', suffix = '' } = {}) {
  if (reduced.matches || dur <= 0) { el.textContent = prefix + fmt(to, decimals) + suffix; return Promise.resolve(); }
  return new Promise((res) => {
    const t0 = performance.now();
    const step = (t) => {
      const p = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(2, -10 * p);
      el.textContent = prefix + fmt(from + (to - from) * (p === 1 ? 1 : e), decimals) + suffix;
      p < 1 ? requestAnimationFrame(step) : res();
    };
    requestAnimationFrame(step);
  });
}

/** Rising embers on a canvas. Capped DPR and particle count; runs only while started and visible. */
export function embers(canvas, { count = 46, heat = 1, floor = 0.92 } = {}) {
  const g = canvas.getContext('2d', { alpha: true });
  const dpr = Math.min(1.5, window.devicePixelRatio || 1);
  let w = 0, h = 0, raf = 0, on = false, vis = true, last = 0;
  const P = [];
  const pal = [[255, 170, 80], [255, 120, 40], [255, 214, 150], [255, 95, 30]].map((c) => c.join(', '));
  const spawn = (p, init) => {
    p.x = Math.random() * w; p.y = init ? Math.random() * h : h + 10;
    p.r = 0.6 + Math.random() * 1.9; p.vy = 14 + Math.random() * 38; p.vx = (Math.random() - 0.5) * 10;
    p.ph = Math.random() * 6.28; p.life = 0; p.max = 2.5 + Math.random() * 4; p.c = pal[(Math.random() * pal.length) | 0];
    return p;
  };
  const resize = () => {
    const r = canvas.getBoundingClientRect(); w = Math.max(1, r.width); h = Math.max(1, r.height);
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  const base = () => {
    // heat from below, painted every frame under the particles
    const gr = g.createRadialGradient(w * 0.5, h * 1.08, 0, w * 0.5, h * 1.08, h * 0.95);
    gr.addColorStop(0, `rgba(255,110,30,${0.34 * heat})`); gr.addColorStop(0.45, `rgba(200,60,15,${0.12 * heat})`); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  };
  const frame = (t) => {
    raf = 0;
    if (!on || !vis) return;
    const dt = Math.min(0.05, last ? (t - last) / 1000 : 0.016); last = t;
    g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, w, h); base();
    g.globalCompositeOperation = 'lighter';
    for (const p of P) {
      p.life += dt; p.y -= p.vy * dt; p.x += (p.vx + Math.sin(p.ph + p.life * 2.2) * 9) * dt;
      if (p.y < -10 || p.life > p.max) spawn(p, false);
      const fade = Math.min(1, p.life * 2) * Math.max(0, 1 - p.life / p.max) * Math.min(1, (p.y / h) / (1 - floor + 0.08));
      if (fade <= 0.01) continue;
      g.fillStyle = `rgba(${p.c},${0.16 * fade})`; g.beginPath(); g.arc(p.x, p.y, p.r * 3.4, 0, 6.283); g.fill();
      g.fillStyle = `rgba(${p.c},${0.9 * fade})`; g.beginPath(); g.arc(p.x, p.y, p.r, 0, 6.283); g.fill();
    }
    raf = requestAnimationFrame(frame);
  };
  const io = new IntersectionObserver((e) => { vis = e[0].isIntersecting; if (vis && on && !raf) { last = 0; raf = requestAnimationFrame(frame); } });
  io.observe(canvas);
  const onVis = () => { if (document.hidden) { cancelAnimationFrame(raf); raf = 0; } else if (on && !raf) { last = 0; raf = requestAnimationFrame(frame); } };
  document.addEventListener('visibilitychange', onVis);
  let ro = new ResizeObserver(() => { resize(); if (!on) still(); });
  ro.observe(canvas);
  const still = () => { // one static frame (reduced motion or paused)
    g.clearRect(0, 0, w, h); base(); g.globalCompositeOperation = 'lighter';
    for (const p of P) { g.fillStyle = `rgba(${p.c},.6)`; g.beginPath(); g.arc(p.x, p.y, p.r, 0, 6.283); g.fill(); }
    g.globalCompositeOperation = 'source-over';
  };
  resize();
  for (let i = 0; i < count; i++) P.push(spawn({}, true));
  still();
  return {
    start() { if (reduced.matches) { still(); return; } on = true; if (!raf) { last = 0; raf = requestAnimationFrame(frame); } },
    stop() { on = false; cancelAnimationFrame(raf); raf = 0; },
    burst(n = 18) { for (let i = 0; i < n; i++) { const p = spawn({}, false); p.y = h * (0.55 + Math.random() * 0.4); p.vy *= 2.2; P.push(p); } setTimeout(() => P.splice(count), 4000); },
  };
}

/** Pointer / device-motion tilt for a set of cards. Lerped in rAF; writes CSS vars only. */
export function tilt(root, cards) {
  if (reduced.matches) return { start() {}, stop() {} };
  let tx = 0, ty = 0, x = 0, y = 0, raf = 0, on = false;
  const loop = () => {
    x += (tx - x) * 0.08; y += (ty - y) * 0.08;
    for (const c of cards) {
      c.style.setProperty('--rx', `${(-y * 4).toFixed(2)}deg`); c.style.setProperty('--ry', `${(x * 5).toFixed(2)}deg`);
      c.style.setProperty('--gx', `${(x * 40).toFixed(1)}px`); c.style.setProperty('--gy', `${(y * 40).toFixed(1)}px`);
    }
    raf = on && (Math.abs(tx - x) > 0.001 || Math.abs(ty - y) > 0.001) ? requestAnimationFrame(loop) : 0;
  };
  const kick = () => { if (!raf && on) raf = requestAnimationFrame(loop); };
  const onPtr = (e) => { const r = root.getBoundingClientRect(); tx = ((e.clientX - r.left) / r.width - 0.5) * 2; ty = ((e.clientY - r.top) / r.height - 0.5) * 2; tx = Math.max(-1, Math.min(1, tx)); ty = Math.max(-1, Math.min(1, ty)); kick(); };
  const onLeave = () => { tx = 0; ty = 0; kick(); };
  let gyro = false;
  const onOri = (e) => { if (e.gamma == null) return; gyro = true; tx = Math.max(-1, Math.min(1, e.gamma / 25)); ty = Math.max(-1, Math.min(1, (e.beta - 45) / 25)); kick(); };
  return {
    start() {
      on = true;
      // device motion only where it needs no permission prompt (Android); iOS would ask, so it falls back to pointer
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission !== 'function') addEventListener('deviceorientation', onOri);
      root.addEventListener('pointermove', onPtr); root.addEventListener('pointerleave', onLeave);
    },
    stop() { on = false; removeEventListener('deviceorientation', onOri); root.removeEventListener('pointermove', onPtr); root.removeEventListener('pointerleave', onLeave); cancelAnimationFrame(raf); raf = 0; void gyro; },
  };
}

export const ICON = {
  arrow: '<svg viewBox="0 0 24 24"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
  share: '<svg viewBox="0 0 24 24"><path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>',
  ext: '<svg viewBox="0 0 24 24"><path d="M7 17 17 7"/><path d="M9 7h8v8"/></svg>',
  replay: '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="m5 12 5 5 9-10"/></svg>',
};

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
