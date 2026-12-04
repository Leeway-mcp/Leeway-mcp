// Site tour: the live landing inside a browser frame, deterministic time, eased scroll between sections.
//   node tour-capture.mjs <outDir> <seconds> [testTimes]
import { chromium } from 'playwright';
import fs from 'node:fs';
const [outDir, durS, only] = process.argv.slice(2);
const FPS = 30;
const b = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu', '--use-angle=d3d11', '--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1920, height: 1080 } });
const errs = []; p.on('pageerror', (e) => errs.push(e.message));
await p.addInitScript(() => {
  let s = 20261129; Math.random = () => { s |= 0; s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let VT = 0; const base = 1795990000000;
  performance.now = () => VT; Date.now = () => base + VT;
  const q = new Map(); let id = 0;
  window.requestAnimationFrame = (cb) => { q.set(++id, cb); return id; };
  window.cancelAnimationFrame = (i) => q.delete(i);
  window.__advance = (ms) => { VT += ms; const cbs = [...q.values()]; q.clear(); for (const cb of cbs) cb(VT); };
});
const wrapper = fs.readFileSync(new URL('./tour-wrapper.html', import.meta.url), 'utf8');
await p.route('http://localhost:8787/__tour.html', (r) => r.fulfill({ contentType: 'text/html', body: wrapper }));
await p.goto('http://localhost:8787/__tour.html', { waitUntil: 'load' });
await p.waitForFunction(() => document.getElementById('fr').contentDocument?.readyState === 'complete', null, { timeout: 30000 });
await p.evaluate(() => document.fonts.ready);
await p.waitForTimeout(2500);
const step = () => p.evaluate(() => { window.__advance(1000 / 30); document.getElementById('fr').contentWindow.__advance(1000 / 30); });
for (let i = 0; i < 60; i++) await step();   // warm-up: hero intro animations settle
fs.mkdirSync(outDir, { recursive: true });
const N = Math.round(+durS * FPS);
const want = only ? new Set(only.split(',').map((x) => Math.round(+x * FPS))) : null;
let shot = 0; const t0 = Date.now();
for (let f = 0; f < N; f++) {
  const t = f / FPS;
  await p.evaluate((t) => window.__tour(t), t);
  await step();
  if (!want || want.has(f)) await p.screenshot({ path: `${outDir}/${only ? 'test-' + t.toFixed(2) : 'f' + String(++shot).padStart(4, '0')}.jpg`, type: 'jpeg', quality: 92 });
}
console.log('frames', N, 'secs', ((Date.now() - t0) / 1000).toFixed(1), errs.length ? 'ERR ' + errs.slice(0, 3).join(' | ') : 'no errors');
await b.close();
