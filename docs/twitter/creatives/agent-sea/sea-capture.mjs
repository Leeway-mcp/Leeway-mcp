// Deterministic capture of site/sea.html: virtual time + seeded random, cinematic push-in, overlay titles.
//   node sea-capture.mjs <outDir> <seconds> [testTimes]
import { chromium } from 'playwright';
import fs from 'node:fs';
const [outDir, durS, only] = process.argv.slice(2);
const FPS = 30, W = 1920, H = 1080, WARM = 4.0;
const gpu = process.env.SWIFT ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--enable-gpu', '--use-angle=d3d11', '--ignore-gpu-blocklist'];
const b = await chromium.launch({ channel: 'chrome', args: gpu });
const p = await b.newPage({ viewport: { width: W, height: H } });
const errs = []; p.on('pageerror', (e) => errs.push(e.message));
await p.addInitScript(() => {
  let s = 20261128; Math.random = () => { s |= 0; s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let VT = 0; const base = 1795900000000;
  performance.now = () => VT; Date.now = () => base + VT;
  const q = new Map(); let id = 0;
  window.requestAnimationFrame = (cb) => { q.set(++id, cb); return id; };
  window.cancelAnimationFrame = (i) => q.delete(i);
  window.__advance = (ms) => { VT += ms; const cbs = [...q.values()]; q.clear(); for (const cb of cbs) cb(VT); };
});
await p.goto('http://localhost:8787/sea.html', { waitUntil: 'load' });
await p.waitForTimeout(1500);
const overlay = fs.readFileSync(new URL('./sea-overlay.html', import.meta.url), 'utf8');
await p.evaluate((html) => { document.body.insertAdjacentHTML('beforeend', html); for (const sc of document.querySelectorAll('#ov-script')) eval(sc.textContent); }, overlay);
await p.evaluate(() => document.fonts.ready);
// warm-up so ships are out at sea
for (let i = 0; i < WARM * FPS; i++) await p.evaluate(() => window.__advance(1000 / 30));
fs.mkdirSync(outDir, { recursive: true });
const N = Math.round(+durS * FPS);
const want = only ? new Set(only.split(',').map((x) => Math.round(+x * FPS))) : null;
const canvas = await p.$('canvas');
const box = await canvas.boundingBox();
let shot = 0, t0 = Date.now();
for (let f = 0; f < N; f++) {
  const t = f / FPS;
  // cinematic push-in: small wheel steps keep the camera gliding closer (radius ~38 -> ~21)
  if (t > 0.3 && t < 10.5) await p.mouse.move(box.x + W / 2, box.y + 18), await p.mouse.wheel(0, -1.75);
  await p.evaluate((t) => { window.__advance(1000 / 30); window.__ov && window.__ov(t); }, t);
  if (!want || want.has(f)) await p.screenshot({ path: `${outDir}/${only ? 'test-' + t.toFixed(2) : 'f' + String(++shot).padStart(4, '0')}.jpg`, type: 'jpeg', quality: 93 });
}
console.log('frames', N, 'secs', ((Date.now() - t0) / 1000).toFixed(1), errs.length ? 'ERR ' + errs.slice(0, 3).join(' | ') : 'no errors');
await b.close();
