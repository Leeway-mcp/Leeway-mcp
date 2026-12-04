// Real footage of https://leeway.icu, frame by frame under virtual time.
//   node capture.mjs <clip> [testFramesCsv]
// Every frame: advance virtual clock 1/30 s (rAF, timers, Date, performance, CSS/Web animations), then screenshot.
// Mouse moves/clicks are real Playwright input events; their positions are logged to cursor.json for the overlay cursor.
import { chromium } from 'playwright';
import fs from 'node:fs';
const [clip, only] = process.argv.slice(2);
const FPS = 30, DT = 1000 / FPS, VW = 1600, VH = 900, DSF = +(process.env.DSF || 1.25);
const OUT = `cap/${clip}`;
const want = only ? new Set(only.split(',').map(Number)) : null;

const b = await chromium.launch({ channel: 'chrome' });
const ctx = await b.newContext({ viewport: { width: VW, height: VH }, deviceScaleFactor: DSF });
const p = await ctx.newPage();
const errs = []; p.on('pageerror', (e) => errs.push(e.message));
await p.addInitScript(() => {
  let s = 20261204; Math.random = () => { s |= 0; s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let VT = 0; const base = Date.now(); const rS = window.setTimeout.bind(window);
  performance.now = () => VT; Date.now = () => base + VT;
  const raf = new Map(); let rid = 0;
  window.requestAnimationFrame = (cb) => { raf.set(++rid, cb); return rid; };
  window.cancelAnimationFrame = (i) => raf.delete(i);
  const tm = new Map(); let tid = 0;
  window.setTimeout = (cb, ms = 0, ...a) => { const id = ++tid; tm.set(id, { at: VT + Math.max(0, +ms || 0), cb, a }); return id; };
  window.setInterval = (cb, ms = 0, ...a) => { const id = ++tid; tm.set(id, { at: VT + Math.max(1, +ms || 0), cb, a, iv: Math.max(1, +ms || 0) }); return id; };
  window.clearTimeout = window.clearInterval = (id) => tm.delete(id);
  window.__realTimeout = rS;
  window.__advance = (ms) => {
    const end = VT + ms;
    for (let guard = 0; guard < 5000; guard++) {
      let nid = null, nat = Infinity;
      for (const [id, t] of tm) if (t.at <= end && t.at < nat) { nat = t.at; nid = id; }
      if (nid === null) break;
      const t = tm.get(nid); VT = Math.max(VT, t.at);
      if (t.iv) t.at += t.iv; else tm.delete(nid);
      try { typeof t.cb === 'function' ? t.cb(...t.a) : 0; } catch (e) { console.error(e); }
    }
    VT = end;
    const cbs = [...raf.values()]; raf.clear();
    for (const cb of cbs) { try { cb(VT); } catch (e) { console.error(e); } }
    for (const an of document.getAnimations()) {
      if (!an.__v) { an.__v = 1; an.__t = 0; try { an.pause(); } catch {} }
      an.__t += ms; try { an.currentTime = an.__t; } catch {}
    }
  };
});
await p.goto('https://leeway.icu/', { waitUntil: 'networkidle', timeout: 90000 });
await p.addStyleTag({ content: 'html{scroll-behavior:auto!important} .cur,#cursorGlow,.cur__in{display:none!important} *{cursor:none!important}' });
await p.evaluate(() => document.fonts.ready);
fs.mkdirSync(OUT, { recursive: true });

const step = () => p.evaluate((dt) => window.__advance(dt), DT);
const y0 = (id, off = 0) => p.evaluate(([id, off]) => Math.round(document.getElementById(id).getBoundingClientRect().top + scrollY + off), [id, off]);
const scrollTo = (y) => p.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), y);
const center = (sel, dx = 0.5, dy = 0.5) => p.evaluate(([sel, dx, dy]) => { const r = document.querySelector(sel).getBoundingClientRect(); return [r.left + r.width * dx, r.top + r.height * dy]; }, [sel, dx, dy]);
const ease = (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
let frame = 0, mouse = [VW * 0.7, VH + 60], clickAt = -99; const log = [];
async function shot() {
  await step();
  if (!want || want.has(frame)) await p.screenshot({ path: `${OUT}/${only ? 'test-' + frame : 'f' + String(frame).padStart(4, '0')}.jpg`, type: 'jpeg', quality: 88 });
  log.push([+mouse[0].toFixed(1), +mouse[1].toFixed(1), frame - clickAt]);
  frame++;
}
async function hold(n) { for (let i = 0; i < n; i++) await shot(); }
async function scroll(from, to, n) { for (let i = 1; i <= n; i++) { await scrollTo(from + (to - from) * ease(i / n)); await shot(); } }
async function move(to, n, scrollFn) {  // eased mouse travel with a slight arc
  const [x0, yy0] = mouse;
  for (let i = 1; i <= n; i++) {
    const u = ease(i / n), arc = Math.sin(Math.PI * u) * -26;
    mouse = [x0 + (to[0] - x0) * u, yy0 + (to[1] - yy0) * u + arc];
    await p.mouse.move(mouse[0], mouse[1]);
    if (scrollFn) await scrollFn(i / n);
    await shot();
  }
}
async function click() { clickAt = frame; await p.mouse.down(); await shot(); await p.mouse.up(); await shot(); }
async function setRange(sel, v) { await p.evaluate(([sel, v]) => { const e = document.querySelector(sel); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }, [sel, v]); }
async function waitReal(fn, ms = 15000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await p.evaluate(fn)) return true; await new Promise((r) => setTimeout(r, 150)); } return false; }

// warm-up: let load-time timers/animations settle (except for the hero intro)
const WARM = clip === 'hero' ? 3 : 45;
for (let i = 0; i < WARM; i++) await step();

const C = {
  async hero() {
    await scrollTo(0); await hold(20);
    await move([360, 655], 40);         // towards "Try it live"
    await hold(30);
    await scroll(0, 140, 50);
  },
  async sim() {   // playground: simulate_tx on the drainer preset, real eth_simulateV1
    const top = await y0('playground', 300); await scrollTo(top); await hold(8);
    const tool = await p.evaluate(() => { const el = [...document.querySelectorAll('#pgTools button')].find((e) => e.innerText.includes('simulate_tx')); el.id = 'cap-sim'; return 1; });
    await move(await center('#cap-sim', 0.35, 0.5), 26); await click(); await hold(14);
    await move(await center('#pgRun', 0.5, 0.55), 26); await click();
    await hold(12);
    const ok = await waitReal(() => document.querySelector('#playground').innerText.includes('DO NOT SIGN'), 25000);
    if (!ok) console.log('WARN: no simulate result');
    await waitReal(() => true, 400);
    await hold(14);
    await move([1500, 520], 24, null);
    const res = await y0('pgResult', -330);
    await scroll(top, Math.max(top, Math.min(res, top + 330)), 50);
    await hold(26);
  },
  async policy() {   // policy simulator: slide spend, toggle prompt injection
    const top = await y0('simResult', -170); await scrollTo(top); await hold(10);
    const knob = async (v) => { const r = await p.evaluate(() => { const e = document.querySelector('#simValue').getBoundingClientRect(); return [e.left, e.top + e.height / 2, e.width]; }); return [r[0] + 10 + (r[2] - 20) * v / 1200, r[1]]; };
    await move(await knob(40), 24); clickAt = frame;
    for (const [a, z, n, h] of [[40, 1, 18, 26], [1, 180, 26, 26], [180, 640, 26, 30]]) {
      for (let i = 1; i <= n; i++) { const v = Math.round(a + (z - a) * ease(i / n)); await setRange('#simValue', v); mouse = await knob(v); await p.mouse.move(...mouse); await shot(); }
      await hold(h);
    }
    await move(await center('#simInject + i', 0.5, 0.5), 24); clickAt = frame;
    await p.evaluate(() => { const e = document.querySelector('#simInject'); e.checked = true; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
    await hold(40);
    await move(await center('#simDecision', 0.5, 0.5), 26); await hold(30);
  },
  async install() {
    const top = await y0('install', -10); await scrollTo(top); await hold(10);
    await move(await center('#ib-t-cursor', 0.5, 0.55), 22); await hold(18);
    await move(await center('#ib-t-vscode', 0.5, 0.55), 18); await click(); await hold(22);
    await move(await center('#ib-t-code', 0.5, 0.55), 18); await click(); await hold(30);
    await move(await center('#ib-t-cursor', 0.5, 0.55), 18); await click(); await hold(24);
  },
  async guard() {   // site's own Guard demo loop (its built-in cursor clicks "Approve & swap")
    const top = await y0('gdMock', -190); await scrollTo(top - 120);
    await scroll(top - 120, top, 30);
    await hold(150);
  },
  async burns() {
    const top = await y0('burns', -150); await scrollTo(top - 160);
    await scroll(top - 160, top + 40, 100);
    await hold(20);
  },
};
const t0 = Date.now();
await C[clip]();
fs.writeFileSync(`${OUT}/cursor.json`, JSON.stringify({ fps: FPS, vw: VW, vh: VH, frames: log }));
console.log(clip, 'frames', frame, 'secs', ((Date.now() - t0) / 1000).toFixed(0), errs.length ? 'ERR ' + errs.slice(0, 3).join(' | ') : 'no errors');
await b.close();
