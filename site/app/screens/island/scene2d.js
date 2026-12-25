// Island (Home hero), the light version: the same island, lighthouses and simulated ships on a 2D canvas, for phones
// without WebGL, weak or data-saving devices, and (drawn once, standing still) for prefers-reduced-motion.
// A plain perspective projection of the same world the 3D scene uses (model.js LIGHTHOUSES, createSim), so the labels
// and windows line up the same way in both.

const TAU = Math.PI * 2;
const hash = (n) => { const s = Math.sin(n * 127.1) * 43758.5453; return s - Math.floor(s); };
const rim = (a) => 1 + 0.09 * Math.sin(a * 3 + 1.3) + 0.06 * Math.sin(a * 5 + 4.1) + 0.035 * Math.sin(a * 9 + 2.2) + 0.02 * Math.sin(a * 17 + 0.7);

/** createScene2D({ canvas, sim, lighthouses, still }) -> the same interface as scene3d.js. */
export function createScene2D({ canvas, sim, lighthouses, still = false }) {
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('no 2d canvas');
  let W = 1, H = 1, DPR = 1, az = 0.18, userAz = 0, zoom = 1, focusI = null, off = 0, offNow = 0, idle = false;
  const flashes = lighthouses.map(() => null);
  const beams = lighthouses.map((_, i) => i * 1.1);
  const wakes = sim.ships.map((s) => Array.from({ length: 16 }, () => ({ x: s.x, z: s.z })));
  let wakeT = 0;
  let back = null; // the sky and sea, drawn once per size

  // camera: distance D behind the island centre on +z', height HC, horizon at hy
  const D = 31, HC = 14;
  let F = 1, hy = 1, cx = 1;
  function proj(x, y, z) {
    const c = Math.cos(az + userAz), s = Math.sin(az + userAz);
    const xr = x * c - z * s, zr = x * s + z * c; // rotate the world by the camera angle
    const d = (D * zoom) - zr;
    if (d < 1) return null;
    return { x: cx + (F * xr) / d, y: hy - offNow + (F * (HC - y)) / d, k: F / d, depth: d };
  }

  function setSize(w, h, dpr) {
    W = Math.max(1, Math.round(w)); H = Math.max(1, Math.round(h)); DPR = Math.min(dpr || 1, 2);
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    F = Math.max(W, H * 0.62) * 1.05; hy = H * 0.27; cx = W / 2;
    back = null;
  }
  function drawBack() {
    const c = document.createElement('canvas'); c.width = canvas.width; c.height = canvas.height;
    const g = c.getContext('2d'); g.scale(DPR, DPR);
    const horizon = hy;
    let gr = g.createLinearGradient(0, 0, 0, horizon);
    gr.addColorStop(0, '#04060f'); gr.addColorStop(0.7, '#0a1024'); gr.addColorStop(1, '#2a1c10');
    g.fillStyle = gr; g.fillRect(0, 0, W, horizon + 1);
    // stars: a fixed pattern (hash), brighter high up
    for (let i = 0; i < 140; i++) {
      const x = hash(i + 1) * W, y = hash(i + 101) * horizon * 0.9, a = 0.25 + hash(i + 201) * 0.6 * (1 - y / horizon);
      g.fillStyle = `rgba(220, 226, 255, ${a.toFixed(2)})`; g.fillRect(x, y, hash(i + 301) > 0.92 ? 1.6 : 1, hash(i + 301) > 0.92 ? 1.6 : 1);
    }
    // the low light behind the island and its glow
    const ox = W * 0.58, oy = horizon - H * 0.035;
    gr = g.createRadialGradient(ox, oy, 0, ox, oy, W * 0.55);
    gr.addColorStop(0, 'rgba(255, 214, 150, 0.55)'); gr.addColorStop(0.08, 'rgba(255, 190, 110, 0.22)'); gr.addColorStop(0.35, 'rgba(200, 120, 50, 0.07)'); gr.addColorStop(1, 'rgba(0, 0, 0, 0)');
    g.fillStyle = gr; g.fillRect(0, 0, W, horizon + 2);
    g.fillStyle = '#fff1d0'; g.beginPath(); g.arc(ox, oy, Math.max(6, W * 0.022), 0, TAU); g.fill();
    // sea
    gr = g.createLinearGradient(0, horizon, 0, H);
    gr.addColorStop(0, '#0c1222'); gr.addColorStop(0.25, '#060b18'); gr.addColorStop(1, '#03050b');
    g.fillStyle = gr; g.fillRect(0, horizon, W, H - horizon);
    // glitter path toward the viewer
    gr = g.createLinearGradient(0, horizon, 0, H);
    gr.addColorStop(0, 'rgba(255, 200, 120, 0.32)'); gr.addColorStop(0.5, 'rgba(255, 190, 110, 0.08)'); gr.addColorStop(1, 'rgba(255, 190, 110, 0)');
    g.fillStyle = gr;
    g.beginPath(); g.moveTo(ox - 6, horizon); g.lineTo(ox + 6, horizon); g.lineTo(ox + W * 0.28, H); g.lineTo(ox - W * 0.28, H); g.closePath(); g.fill();
    // horizon haze
    gr = g.createLinearGradient(0, horizon - 14, 0, horizon + 18);
    gr.addColorStop(0, 'rgba(120, 80, 40, 0)'); gr.addColorStop(0.5, 'rgba(150, 100, 50, 0.18)'); gr.addColorStop(1, 'rgba(120, 80, 40, 0)');
    g.fillStyle = gr; g.fillRect(0, horizon - 14, W, 32);
    return c;
  }

  function polyAt(rFrac, y, steps = 48) {
    const out = [];
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * TAU;
      const r = 7.6 * rim(a) * rFrac;
      const p = proj(Math.cos(a) * r, y, Math.sin(a) * r);
      if (p) out.push(p);
    }
    return out;
  }
  const fillPoly = (pts, style) => { if (pts.length < 3) return; ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (const p of pts) ctx.lineTo(p.x, p.y); ctx.closePath(); ctx.fillStyle = style; ctx.fill(); };

  function drawIsland(t) {
    // shore foam, then the land in three tiers (low rock, slope, the green-black hilltop)
    const foam = polyAt(1.04, 0.02);
    if (foam.length > 2) { ctx.beginPath(); ctx.moveTo(foam[0].x, foam[0].y); for (const p of foam) ctx.lineTo(p.x, p.y); ctx.closePath(); ctx.strokeStyle = `rgba(255, 220, 170, ${(0.16 + 0.05 * Math.sin(t * 0.8)).toFixed(3)})`; ctx.lineWidth = 1.2; ctx.stroke(); }
    fillPoly(polyAt(1, 0), '#11141c');
    fillPoly(polyAt(0.82, 0.55), '#181c26');
    fillPoly(polyAt(0.55, 1.5), '#1d212c');
    const top = polyAt(0.28, 2.3);
    fillPoly(top, '#1f2b2b');
    // warm light on the far rim of the hilltop (the low light sits behind the island)
    if (top.length > 2) { ctx.save(); ctx.beginPath(); ctx.moveTo(top[0].x, top[0].y); for (const p of top) ctx.lineTo(p.x, p.y); ctx.closePath(); ctx.strokeStyle = 'rgba(255, 200, 120, 0.18)'; ctx.lineWidth = 1; ctx.stroke(); ctx.restore(); }
    // the monument: a small gold Drift mark on the hilltop
    const p = proj(0, 2.55, 0);
    if (p) {
      const s = p.k * 1.6;
      const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, s * 2.4);
      g.addColorStop(0, 'rgba(255, 200, 110, 0.45)'); g.addColorStop(1, 'rgba(255, 200, 110, 0)');
      ctx.fillStyle = g; ctx.fillRect(p.x - s * 2.4, p.y - s * 2.4, s * 4.8, s * 4.8);
      drift(p.x, p.y, s, 1);
    }
  }
  function drift(x, y, s, face) {
    // the Drift mark: main sail, jib, hull (40-unit box, base at y)
    const u = s / 40;
    ctx.fillStyle = '#f1c35e';
    ctx.beginPath(); ctx.moveTo(x + (10 - 20) * u * face, y - 33 * u); ctx.lineTo(x + (10 - 20) * u * face, y - 6.7 * u); ctx.lineTo(x + (25 - 20) * u * face, y - 6.7 * u); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(x + (14.6 - 20) * u * face, y - 28.8 * u); ctx.lineTo(x + (28.4 - 20) * u * face, y - 6.7 * u); ctx.lineTo(x + (33 - 20) * u * face, y - 6.7 * u); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#c8922f';
    ctx.beginPath(); ctx.moveTo(x - 15 * u, y - 3 * u); ctx.lineTo(x + 15 * u, y - 3 * u); ctx.lineTo(x + 12.4 * u, y); ctx.lineTo(x - 12.4 * u, y); ctx.closePath(); ctx.fill();
  }

  function lampColor(i) {
    const f = flashes[i];
    if (!f) return i === focusI ? [255, 246, 220] : [255, 226, 170];
    return f.ok ? [80, 255, 160] : [255, 80, 70];
  }
  function drawLighthouse(i, t) {
    const d = lighthouses[i], s = d.h || 1;
    const base = proj(d.x, 0.1, d.z), lamp = proj(d.x, 0.15 + 3.12 * s, d.z);
    if (!base || !lamp) return;
    const k = base.k;
    // rock pad
    ctx.fillStyle = '#12141b';
    ctx.beginPath(); ctx.ellipse(base.x, base.y, k * 1.6, k * 0.45, 0, 0, TAU); ctx.fill();
    // beam: two wedges swept round in the world, projected
    const f = flashes[i]; const fI = f ? Math.max(0, 1 - f.t / 1.4) : 0;
    const [r, g, b] = lampColor(i);
    const I = (i === focusI ? 1.5 : 1) + fI * 1.5;
    for (const side of [0, Math.PI]) {
      const ang = beams[i] + side, L = 14;
      const e1 = proj(d.x + Math.cos(ang - 0.13) * L, 0.15 + 3.12 * s, d.z + Math.sin(ang - 0.13) * L);
      const e2 = proj(d.x + Math.cos(ang + 0.13) * L, 0.15 + 3.12 * s, d.z + Math.sin(ang + 0.13) * L);
      if (!e1 || !e2) continue;
      const mx = (e1.x + e2.x) / 2, my = (e1.y + e2.y) / 2;
      const gr = ctx.createLinearGradient(lamp.x, lamp.y, mx, my);
      gr.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${(0.3 * I).toFixed(3)})`); gr.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = gr;
      ctx.beginPath(); ctx.moveTo(lamp.x, lamp.y); ctx.lineTo(e1.x, e1.y); ctx.lineTo(e2.x, e2.y); ctx.closePath(); ctx.fill();
    }
    // tower: a tapered dark body with two gold bands
    const tw = k * 0.4, tt = k * 0.27, hgt = base.y - lamp.y;
    ctx.fillStyle = '#1d1e27';
    ctx.beginPath(); ctx.moveTo(base.x - tw, base.y); ctx.lineTo(base.x + tw, base.y); ctx.lineTo(lamp.x + tt, lamp.y + hgt * 0.07); ctx.lineTo(lamp.x - tt, lamp.y + hgt * 0.07); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#e7b94f';
    for (const q of [0.33, 0.66]) { const y = base.y - hgt * q, w = tw - (tw - tt) * q; ctx.fillRect(base.x - w, y - k * 0.05, w * 2, Math.max(1, k * 0.1)); }
    ctx.fillRect(lamp.x - k * 0.42, lamp.y + hgt * 0.06, k * 0.84, Math.max(1, k * 0.07));
    // cap
    ctx.beginPath(); ctx.moveTo(lamp.x - k * 0.3, lamp.y - k * 0.18); ctx.lineTo(lamp.x + k * 0.3, lamp.y - k * 0.18); ctx.lineTo(lamp.x, lamp.y - k * 0.55); ctx.closePath(); ctx.fill();
    // lamp glow
    const gl = ctx.createRadialGradient(lamp.x, lamp.y, 0, lamp.x, lamp.y, k * (1.6 + fI));
    gl.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1, 0.9 * I).toFixed(3)})`); gl.addColorStop(0.2, `rgba(${r}, ${g}, ${b}, ${(0.5 * I).toFixed(3)})`); gl.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = gl; ctx.fillRect(lamp.x - k * 3, lamp.y - k * 3, k * 6, k * 6);
    // the chosen one: a gold ring on the water
    if (i === focusI) {
      const ring = still ? 0.4 : (t * 0.35) % 1;
      ctx.strokeStyle = `rgba(255, 205, 120, ${(0.6 * (1 - ring)).toFixed(3)})`; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.ellipse(base.x, base.y, k * (1.8 + ring * 3.5), k * (0.5 + ring * 1), 0, 0, TAU); ctx.stroke();
    }
  }
  function drawShip(j) {
    const s = sim.ships[j];
    const p = proj(s.x, 0, s.z);
    if (!p) return;
    // wake
    const wk = wakes[j];
    ctx.lineWidth = Math.max(0.6, p.k * 0.08);
    let prev = p;
    for (let q = 0; q < wk.length; q++) {
      const w = proj(wk[q].x, 0, wk[q].z); if (!w) break;
      const a = (1 - q / wk.length) * 0.5;
      ctx.strokeStyle = s.state === 'blocked' && q < 6 ? `rgba(255, 70, 60, ${a.toFixed(3)})` : `rgba(255, 197, 106, ${a.toFixed(3)})`;
      ctx.beginPath(); ctx.moveTo(prev.x, prev.y); ctx.lineTo(w.x, w.y); ctx.stroke(); prev = w;
    }
    // facing: which way the ship goes across the screen
    const ahead = proj(s.x + Math.cos(s.heading), 0, s.z + Math.sin(s.heading));
    const face = ahead && ahead.x < p.x ? -1 : 1;
    drift(p.x, p.y, p.k * 1.3 * s.scale, face);
  }

  function render(t, dt) {
    if (!back) back = drawBack();
    if (!still) {
      for (let i = 0; i < beams.length; i++) beams[i] += (0.38 + hash(i + 11) * 0.22) * (i % 2 ? -1 : 1) * dt;
      for (let i = 0; i < flashes.length; i++) if (flashes[i]) { flashes[i].t += dt; if (flashes[i].t > 1.4) flashes[i] = null; }
      wakeT += dt;
      if (wakeT > 0.12) { wakeT = 0; sim.ships.forEach((s, j) => { const w = wakes[j]; const o = w.pop(); o.x = s.x; o.z = s.z; w.unshift(o); }); }
      if (!idle && focusI === null) az = 0.18 + 0.28 * Math.sin(t * 0.045);
    }
    offNow += (off - offNow) * (still ? 1 : Math.min(1, dt * 6));
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = '#03050b'; ctx.fillRect(0, 0, W, H);
    ctx.drawImage(back, 0, -offNow, W, H);
    // moving shimmer on the sea
    if (!still) {
      ctx.strokeStyle = 'rgba(255, 205, 130, 0.08)'; ctx.lineWidth = 1;
      for (let i = 0; i < 26; i++) {
        const y = hy - offNow + 6 + Math.pow(hash(i + 7), 1.6) * (H - hy), x = (hash(i + 3) * W + t * (6 + hash(i) * 10)) % (W + 60) - 30, len = 8 + (y - hy) * 0.08;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + len, y); ctx.stroke();
      }
    }
    // painter's order: everything sorted far to near, the island at its centre's depth
    const items = [];
    const c = Math.cos(az + userAz), sn = Math.sin(az + userAz);
    const depthOf = (x, z) => -(x * sn + z * c);
    items.push({ d: depthOf(0, 0), f: () => drawIsland(t) });
    lighthouses.forEach((l, i) => items.push({ d: depthOf(l.x, l.z), f: () => drawLighthouse(i, t) }));
    sim.ships.forEach((s, j) => items.push({ d: depthOf(s.x, s.z), f: () => drawShip(j) }));
    items.sort((a, b) => b.d - a.d);
    for (const it of items) it.f();
  }

  return {
    kind: still ? 'still' : '2d',
    setSize,
    render,
    project(i) {
      const d = lighthouses[i];
      const p = proj(d.x, 0.15 + 3.12 * (d.h || 1) + 0.95, d.z);
      return p ? { x: p.x, y: p.y, vis: p.x > -20 && p.x < W + 20 && p.y > -20 && p.y < H + 20 } : { x: 0, y: 0, vis: false };
    },
    flash(i, ok) { if (i >= 0 && i < flashes.length) flashes[i] = { ok, t: 0 }; },
    focus(i) { focusI = Number.isInteger(i) && lighthouses[i] ? i : null; },
    setOffset(px) { off = Number(px) || 0; },
    orbit(dx) { userAz -= dx * 0.005; },
    zoom(f) { zoom = Math.min(1.3, Math.max(0.75, zoom * f)); },
    idle(v) { idle = !!v; },
    destroy() { back = null; },
  };
}
