// render roadmap-motion.html with a time warp: output time tau -> source time via monotone cubic through knots [[out, src], ...]
import { chromium } from 'playwright';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
const [page, outDir, knotsFile, only] = process.argv.slice(2);
const K = JSON.parse(fs.readFileSync(knotsFile, 'utf8'));
const xs = K.map(r => r[0]), ys = K.map(r => r[1]), n = xs.length, d = [], m = [];
for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
m[0] = d[0]; m[n - 1] = d[n - 2];
for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : 3 * (xs[i + 1] - xs[i - 1]) / ((2 * xs[i + 1] - xs[i] - xs[i - 1]) / d[i - 1] + (xs[i + 1] + xs[i] - 2 * xs[i - 1]) / d[i]);
const warp = (t) => { t = Math.min(xs[n - 1], Math.max(xs[0], t)); let i = 0; while (i < n - 2 && t > xs[i + 1]) i++;
  const h = xs[i + 1] - xs[i], s = (t - xs[i]) / h, h00 = 2*s*s*s - 3*s*s + 1, h10 = s*s*s - 2*s*s + s, h01 = -2*s*s*s + 3*s*s, h11 = s*s*s - s*s;
  return h00 * ys[i] + h10 * h * m[i] + h01 * ys[i + 1] + h11 * h * m[i + 1]; };
const b = await chromium.launch({ channel: 'chrome', args: ['--allow-file-access-from-files'] });
const p = await b.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1.2 });
const errs = []; p.on('pageerror', e => errs.push(e.message));
await p.goto(pathToFileURL(page).href);
await p.waitForFunction('window.__ready===true', null, { timeout: 30000 });
fs.mkdirSync(outDir, { recursive: true });
const N = Math.round(xs[n - 1] * 30);
const taus = only ? only.split(',').map(Number) : Array.from({ length: N }, (_, i) => i / 30);
let i = 0;
for (const tau of taus) {
  await p.evaluate(([t, u]) => window.renderAt(t, u), [warp(tau), tau]);
  await p.screenshot({ path: `${outDir}/${only ? 'test-' + tau : 'w' + String(++i).padStart(4, '0')}.jpg`, type: 'jpeg', quality: 94 });
  if (!only && i % 100 === 0) console.log('frame', i);
}
await b.close(); console.log('frames', taus.length, errs.length ? 'ERR ' + errs.join(' | ') : 'no errors');
