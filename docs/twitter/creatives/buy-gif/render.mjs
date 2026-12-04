// Frame renderer: node render.mjs page.html outDir seconds [testTimes]
// env: VW VH (viewport), DSF (device scale), FPS (default 25)
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
const PW = process.env.PW_DIR || 'C:/Users/50CENT~1/AppData/Local/Temp/claude/32a1986ea7eae9af/6f887aac-5e57-407b-a62e-2b216aad4d5d/scratchpad/';
const { chromium } = createRequire(PW)('playwright');
const [page, outDir, dur, only] = process.argv.slice(2);
const FPS = +(process.env.FPS || 25);
const b = await chromium.launch({ channel: 'chrome', args: ['--allow-file-access-from-files'] });
const p = await b.newPage({ viewport: { width: +(process.env.VW || 512), height: +(process.env.VH || 512) }, deviceScaleFactor: +(process.env.DSF || 1) });
const errs = []; p.on('pageerror', e => errs.push(e.message));
await p.goto(pathToFileURL(page).href);
await p.waitForFunction('window.__ready===true', null, { timeout: 30000 });
fs.mkdirSync(outDir, { recursive: true });
const times = only ? only.split(',').map(Number) : Array.from({ length: Math.round(+dur * FPS) }, (_, i) => i / FPS);
let i = 0;
for (const t of times) {
  await p.evaluate((t) => window.renderAt(t), t);
  await p.screenshot({ path: `${outDir}/${only ? 'test-' + t : 'f' + String(i++).padStart(4, '0')}.png`, type: 'png' });
}
await b.close(); console.log('frames', times.length, errs.length ? 'ERR ' + errs.join(' | ') : 'no errors');
