// Island, hands-on in headless Chromium at phone size (390x844, touch), over the DevTools protocol with Node's own
// WebSocket (Node 22+, no npm package). Serves site/ on 127.0.0.1 and opens the dev page (dev.html: the screen on a
// stub ctx, fixture API answers; burns and the release read live from this server's own files).
// Covers: 3D (WebGL through SwiftShader), 2D and still renderers, each lighthouse window and its live figures, the
// browser (no Telegram) gates, empty and error states, the CTA routes, Back, pause when hidden or scrolled away,
// unmount, CSP violations, uncaught errors, requests off the origin, the JS weight.
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/island/test/browser.smoke.mjs [--shots <dir>] [--video] [--only 1,3]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scrDir = path.resolve(here, '..');
const siteDir = path.resolve(here, '../../../..');
const chrome = process.env.LEEWAY_CHROME;
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
const video = process.argv.includes('--video') && shots;
const onlyAt = process.argv.indexOf('--only');
const only = onlyAt > 0 ? new Set(process.argv[onlyAt + 1].split(',').map(Number)) : null;
const want = (n) => !only || only.has(n);
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const burnsDoc = JSON.parse(fs.readFileSync(path.join(siteDir, 'token/burns.json'), 'utf8'));
const homeVersion = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8').match(/<b>v(\d+\.\d+\.\d+)<\/b>\s*<span>[^<]*<a[^>]*>\s*latest release/i)?.[1];

// ---- the JS weight: everything the screen ships (tests and dev excluded), three not counted -------------------------
const shipped = fs.readdirSync(scrDir).filter((f) => /\.(js|css)$/.test(f)).map((f) => fs.statSync(path.join(scrDir, f)).size);
const kb = shipped.reduce((a, b) => a + b, 0) / 1024;
check(`the screen's own JS + CSS is under 300 KB (${kb.toFixed(1)} KB, three.js not counted)`, kb < 300);

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let p = decodeURIComponent(u.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(siteDir, p);
  if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

// ---- Chromium over CDP: one fresh browser per section (SwiftShader state does not carry over) ------------------------
const ARGS = ['--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox',
  '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--disable-accelerated-2d-canvas'];
const live = new Set();
const cleanup = () => { for (const k of live) k(); server.close(); };
async function launch() {
  const profile = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-island-chrome-'));
  const proc = spawn(chrome, [...ARGS, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let ws = null;
  const kill = () => { live.delete(kill); try { ws?.close(); } catch { /* closed */ } try { proc.kill(); } catch { /* gone */ } setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* locked */ } }, 800); };
  live.add(kill);
  let wsUrl = null;
  for (let i = 0; i < 300 && !wsUrl; i++) { await sleep(100); try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${p}`; } catch { /* not yet */ } }
  if (!wsUrl) { kill(); throw new Error('Chromium did not start'); }
  ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const pending = new Map(), listeners = [];
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { const { ok, no } = pending.get(msg.id); pending.delete(msg.id); msg.error ? no(new Error(msg.error.message)) : ok(msg.result); } else if (msg.method) for (const l of listeners) l(msg); };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    const id = ++seq;
    const t = setTimeout(() => { if (pending.has(id)) { pending.delete(id); no(new Error(`${method} timed out`)); } }, 45000);
    pending.set(id, { ok: (v) => { clearTimeout(t); ok(v); }, no: (e) => { clearTimeout(t); no(e); } });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
  });
  return { send, listeners, kill };
}
const HOOKS = `window.__errs = []; window.__csp = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));`;

async function page({ reduced = false } = {}) {
  const B = await launch();
  const send = B.send, listeners = B.listeners;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const requests = [], exceptions = [];
  listeners.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
  });
  await s('Page.enable'); await s('Runtime.enable'); await s('Network.enable');
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }] });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: HOOKS });
  const ev = async (expr) => { if (process.env.SMOKE_DEBUG) console.log('    ev', expr.slice(0, 90)); const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const until = async (expr, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await ev(expr)) return true; } catch { /* not yet */ } await sleep(100); } return false; };
  // headless Chromium is slow to capture while a 2D canvas animates: hold the loop for the capture (the picture stays)
  const shot = async (name) => {
    if (!shots) return;
    await ev('window.__scr && window.__scr.hide()');
    try { const { data } = await s('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64')); }
    catch (e) { console.log(`  · screenshot ${name} skipped: ${e.message}`); }
    finally { await ev('window.__scr && window.__scr.show()'); }
  };
  const go = async (q) => { await s('Page.navigate', { url: `${origin}/app/screens/island/test/dev.html${q}` }); await until('document.readyState === "complete" && !!window.__root && !!window.__root.__island'); };
  const tap = async (x, y) => {
    await s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  // tap an element's centre once it is the top element there (labels drift with the camera; wait for a clear shot)
  const tapSel = async (sel) => {
    let r = null;
    for (let k = 0; k < 20; k++) {
      r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const b = e.getBoundingClientRect(); const x = b.left + b.width / 2, y = b.top + b.height / 2; const t = document.elementFromPoint(x, y); return { x, y, top: !!(t && t.closest(${JSON.stringify(sel)})) }; })()`);
      if (!r) throw new Error(`no ${sel}`);
      if (r.top) break;
      await sleep(150);
    }
    await tap(r.x, r.y);
  };
  const close = async () => { B.kill(); };
  const on = (fn) => listeners.push(fn);
  // the labels stop moving (the camera has flown where it was going)
  const settle = async (ms = 12000) => { const t0 = Date.now(); let prev = ''; let still = 0; while (Date.now() - t0 < ms) { const cur = await ev('[...document.querySelectorAll(".isl-pin")].map((p) => p.style.transform + p.className).join("|")'); still = cur === prev ? still + 1 : 0; prev = cur; if (still >= 3) return true; await sleep(150); } return false; };
  // a point on open water: far from every label and tower, above the window
  const water = () => ev(`(() => { const w = document.querySelector(".isl-win"); const top = w.classList.contains("is-on") ? w.getBoundingClientRect().top : innerHeight * 0.7; const ps = [...document.querySelectorAll(".isl-pin:not(.is-hidden)")].map((p) => p.getBoundingClientRect()); let best = null, bd = 0; for (let y = 140; y < top - 20; y += 20) for (let x = 30; x < 360; x += 20) { const d = Math.min(...ps.map((r) => Math.min(Math.hypot(x - (r.left + r.right) / 2, y - r.bottom), Math.hypot(x - (r.left + r.right) / 2, y - r.bottom - 40))), 999); if (d > bd) { bd = d; best = { x, y, d }; } } return best; })()`);
  return { s, ev, until, shot, go, tap, tapSel, close, settle, water, on, requests, exceptions };
}
const winText = 'document.querySelector(".isl-win").innerText';
const offOrigin = (reqs) => reqs.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:'));

try {
  /* ---------- 1. Telegram, 3D, every window ---------- */
  if (want(1)) {
    const P = await page();
    await P.go('?tg=1&fx=full&tier=3d&nogov=1&q=1&seed=7');
    check('3D: three.js loads from the site itself and the 3D renderer takes over', await P.until('window.__root.__island.renderer === "3d"', 30000), await P.ev('document.querySelector(".isl-hero").dataset.fallback || ""'));
    check('3D: three.js is the site\'s own copy (/assets/three.module.min.js)', P.requests.some((u) => u === `${origin}/assets/three.module.min.js`));
    check('3D: the loop runs', await P.ev('window.__root.__island.running'));
    await P.until('[...document.querySelectorAll(".isl-pin")].filter((p) => !p.classList.contains("is-hidden")).length >= 5', 8000);
    const visPins = await P.ev('[...document.querySelectorAll(".isl-pin")].filter((p) => !p.classList.contains("is-hidden")).length');
    check(`3D: lighthouse labels are placed on the scene (${visPins} of 6 in view)`, visPins >= 5);
    await P.until('!document.querySelector(".isl-rows").innerText.includes("Reading")', 8000);
    await sleep(2500);
    await P.shot('phone-01-home-3d');
    const want = {
      console: [/2 approvals/, /Paired\s+1 machine/, /STOP\s+Off/],
      watch: [/Alerts, last 7 days\s+3/, /Watched wallets\s+2/, /Last alert\s+2 h ago/],
      crew: [/Counting down/, /Crew in\s+19 h \d+ min/],
      check: [/Last check\s+Careful/, /This session\s+2 checks/],
      daily: [/Daily Break #\d+/, /Your streak\s+4 days/],
      ledger: [new RegExp(`Burns on record\\s+${burnsDoc.count}\\b`), new RegExp(`leeway-mcp\\s+v${homeVersion.replace(/\./g, '\\.')}`)],
    };
    const navs = { console: 'console', watch: 'crew/alerts', crew: 'crew/pass', check: 'check', daily: 'daily', ledger: 'burns' };
    let n = 2;
    for (const id of Object.keys(want)) {
      if (await P.ev('document.querySelector(".isl-win").classList.contains("is-on")')) { await P.tapSel('.isl-win .isl-iconbtn[aria-label="Close"]'); await P.until('!document.querySelector(".isl-win").classList.contains("is-on")', 2000); await sleep(900); }
      await P.settle();
      await P.until(`!document.querySelector('.isl-pin[data-id="${id}"]').classList.contains("is-hidden")`, 3000);
      const isOpen = `document.querySelector(".isl-win").dataset.id === "${id}" && document.querySelector(".isl-win").classList.contains("is-on")`;
      await P.tapSel(`.isl-pin[data-id="${id}"]`);
      if (!(await P.until(isOpen, 4000))) { console.log(`  · ${id}: the first tap did not land (label moving), tapping again`); await P.settle(); await P.tapSel(`.isl-pin[data-id="${id}"]`); await P.until(isOpen, 4000); }
      await P.settle(); await sleep(300);
      const txt = await P.ev(winText);
      for (const re of want[id]) check(`window ${id}: ${re.source}`, re.test(txt), txt.replace(/\s+/g, ' ').slice(0, 220));
      await P.shot(`phone-${String(n++).padStart(2, '0')}-win-${id}`);
      await P.ev('window.__navs.length = 0');
      const at = await P.ev('(() => { const b = document.querySelector(".isl-win .isl-btn--gold").getBoundingClientRect(); const e = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return (e && e.closest(".isl-btn--gold") ? "ok " : "covered by " + (e && e.className)) + " " + Math.round(b.top); })()');
      await P.tapSel('.isl-win .isl-btn--gold');
      check(`window ${id}: the button opens #/${navs[id]}`, (await P.until(`window.__navs[0] === ${JSON.stringify(navs[id])}`, 1500)), at);
    }
    check('Back is taken while a window is open, and closes it', await P.ev('typeof window.__back === "function" && (window.__back(), !document.querySelector(".isl-win").classList.contains("is-on"))'));
    check('Back is released after closing', await P.ev('window.__back === null'));
    check('haptics and sounds fire on taps', await P.ev('(window.__haptics || []).includes("select") && (window.__sounds || []).includes("sheetOpen")'));
    // tap on the sea, near a lighthouse's tower: opens it
    await P.settle();
    // a lighthouse whose tower is clear of every label: tap the water at its foot
    const pos = await P.ev(`(() => { const r = document.querySelector(".isl-hero").getBoundingClientRect(); for (let i = 0; i < 6; i++) { const a = window.__root.__island.anchor(i); if (!a || !a.vis) continue; const x = r.left + a.x, y = r.top + a.y + 30; const t = document.elementFromPoint(x, y); if (t && t.tagName === 'CANVAS') { let near = true; for (let j = 0; j < 6; j++) { const b = window.__root.__island.anchor(j); if (j !== i && b && b.vis && Math.hypot(b.x - a.x, b.y + 30 - a.y - 30) < 60) near = false; } if (near) return { x, y, id: ['console', 'watch', 'crew', 'ledger', 'daily', 'check'][i] }; } } return null; })()`);
    if (pos) await P.tap(pos.x, pos.y);
    check(`a tap on the sea at a lighthouse's foot opens its window (${pos?.id})`, !!pos && await P.until(`document.querySelector(".isl-win").dataset.id === "${pos?.id}" && document.querySelector(".isl-win").classList.contains("is-on")`, 3000));
    await P.settle();
    const wp = await P.water();
    await P.tap(wp.x, wp.y);
    check(`a tap on open water closes the window (${wp.x},${wp.y}, ${Math.round(wp.d)} px from any label)`, await P.until('!document.querySelector(".isl-win").classList.contains("is-on")', 3000));
    // a horizontal drag orbits, does not open anything
    await P.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 300, y: 420 }] });
    for (let k = 1; k <= 8; k++) await P.s('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 300 - k * 22, y: 422 }] });
    await P.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    check('a sideways drag turns the view and opens no window', !(await P.ev('document.querySelector(".isl-win").classList.contains("is-on")')));
    // pause: screen hidden by the shell (keep), hero scrolled away
    await P.ev('window.__scr.hide()');
    check('the loop stops when the shell hides the screen', !(await P.ev('window.__root.__island.running')));
    await P.ev('window.__scr.show()');
    check('and runs again when shown', await P.until('window.__root.__island.running', 2000));
    await P.ev('document.querySelector(".isl-list").style.paddingBottom = "1400px"; window.scrollTo(0, 1300)');
    check('the loop stops when the hero is scrolled out of view', await P.until('!window.__root.__island.running', 3000));
    await P.ev('window.scrollTo(0, 0)');
    check('and runs again when it is back', await P.until('window.__root.__island.running', 3000));
    // frame rate here is SwiftShader (CPU), not a phone GPU: reported, not judged
    const fps = await P.ev('new Promise((r) => { let n = 0; const t0 = performance.now(); const f = () => { n++; if (performance.now() - t0 < 2000) requestAnimationFrame(f); else r(Math.round(n / ((performance.now() - t0) / 1000))); }; requestAnimationFrame(f); })');
    console.log(`  · rAF rate on SwiftShader at 390x844 @2x, quality ${await P.ev('window.__root.__island.quality')}: ${fps} fps (CPU rendering; a phone GPU is far faster)`);
    if (video) {
      // a short recording: the home scene, then a window
      const dir = path.join(shots, 'frames'); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
      let k = 0;
      P.on(async (msg) => { if (msg.method !== 'Page.screencastFrame') return; fs.writeFileSync(path.join(dir, `f${String(k++).padStart(4, '0')}.jpg`), Buffer.from(msg.params.data, 'base64')); try { await P.s('Page.screencastFrameAck', { sessionId: msg.params.sessionId }); } catch { /* closed */ } });
      await P.s('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 780, maxHeight: 1688, everyNthFrame: 1 });
      await sleep(3500);
      await P.tapSel('.isl-pin[data-id="console"]'); await sleep(3000);
      await P.tapSel('.isl-win .isl-iconbtn[aria-label="Next lighthouse"]'); await sleep(2500);
      await P.tapSel('.isl-win .isl-iconbtn[aria-label="Next lighthouse"]'); await sleep(2500);
      await P.tapSel('.isl-win .isl-iconbtn[aria-label="Close"]'); await sleep(2500);
      await P.s('Page.stopScreencast');
      await sleep(300);
      const out = path.join(shots, 'island-3d.mp4');
      const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(Math.max(8, Math.round(k / 14))), '-i', path.join(dir, 'f%04d.jpg'), '-vf', 'scale=390:-2', '-pix_fmt', 'yuv420p', out], { stdio: 'inherit' });
      console.log(`  · recording: ${k} frames${r.status === 0 ? ` -> ${out}` : ' (ffmpeg not available: frames kept)'}`);
      if (r.status === 0) fs.rmSync(dir, { recursive: true, force: true });
    }
    await P.ev('window.__scr.unmount()');
    check('unmount: the DOM is gone and the loop stopped', await P.ev('!document.querySelector(".scr-island") && !document.querySelector(".isl-canvas")'));
    const errs = await P.ev('window.__errs'), csp = await P.ev('window.__csp');
    check('no uncaught error', !errs.length && !P.exceptions.length, JSON.stringify([...errs, ...P.exceptions]).slice(0, 300));
    check('no CSP violation', !csp.length, JSON.stringify(csp));
    check('no request leaves the origin', !offOrigin(P.requests).length, offOrigin(P.requests).slice(0, 4).join(' '));
    await P.close();
  }

  /* ---------- 2. Governor on (no lock): it may step down on SwiftShader; it must never break ---------- */
  if (want(2)) {
    const P = await page();
    await P.go('?tg=1&fx=full&tier=3d&seed=3');
    await P.until('window.__root.__island.renderer === "3d"', 30000);
    const stepped = await P.until('window.__root.__island.renderer === "2d" || window.__root.__island.quality < 1.5', 40000);
    const r = await P.ev('({ renderer: window.__root.__island.renderer, q: window.__root.__island.quality })');
    console.log(`  · governor on SwiftShader: renderer ${r.renderer}, quality ${r.q}`);
    check('governor: slow frames (SwiftShader) step the resolution down', stepped);
    check('governor: still drawing (3D at a lower step, or the 2D sea)', (r.renderer === '3d' || r.renderer === '2d') && (await P.ev('window.__root.__island.running')));
    check('governor: no uncaught error', !(await P.ev('window.__errs.length')) && !P.exceptions.length, P.exceptions.join(' ').slice(0, 300));
    await P.close();
  }

  /* ---------- 2b. three.js only once the island is on screen (review 18ba F11) ---------- */
  if (want(2)) {
    const P = await page();
    await P.go('?tg=1&fx=full&tier=3d&seed=4&below=1');
    await sleep(2500);
    check('F11: below the fold, three.js is not fetched and the 2D sea stands in', !P.requests.some((u) => u.includes('three.module')) && !P.requests.some((u) => u.includes('scene3d')) && (await P.ev('document.querySelector(".isl-hero").dataset.three')) === 'waiting', P.requests.filter((u) => /three|scene3d/.test(u)).join(' '));
    await P.ev('document.querySelector(".isl-hero").scrollIntoView({ block: "center" })');
    check('F11: scrolled into view, three.js loads after a short dwell and the 3D scene takes over', await P.until('window.__root.__island.renderer === "3d"', 30000) && P.requests.some((u) => u.includes('three.module')));
    check('F11: no uncaught error', !(await P.ev('window.__errs.length')) && !P.exceptions.length, P.exceptions.join(' ').slice(0, 300));
    await P.close();
  }

  /* ---------- 3. A plain browser (no Telegram), 2D ---------- */
  if (want(3)) {
    const P = await page();
    await P.go('?tg=0&fx=full&tier=2d&seed=5');
    check('2D: the light renderer draws', (await P.ev('window.__root.__island.renderer')) === '2d' && (await P.ev('window.__root.__island.running')));
    check('2D: three.js is not loaded', !P.requests.some((u) => u.includes('three.module')));
    await sleep(1800);
    await P.shot('phone-08-home-2d-browser');
    for (const id of ['console', 'watch', 'crew']) {
      if (await P.ev('document.querySelector(".isl-win").classList.contains("is-on")')) { await P.tapSel('.isl-win .isl-iconbtn[aria-label="Close"]'); await sleep(700); }
      await P.tapSel(`.isl-pin[data-id="${id}"]`);
      await P.until(`document.querySelector(".isl-win").dataset.id === "${id}"`, 3000);
      await sleep(600);
      const txt = await P.ev(winText);
      check(`browser: ${id} asks to open in Telegram`, /Open in Telegram/.test(txt) && (await P.ev('document.querySelector(".isl-win").dataset.state')) === 'gate', txt.slice(0, 160));
      if (id === 'console') await P.shot('phone-09-win-gate-browser');
    }
    await P.tapSel('.isl-win .isl-btn--gold');
    check('browser: the gate button opens the bot in Telegram', /openTelegramLink https:\/\/t\.me\/LeewayProBot/.test(await P.ev('document.getElementById("devbar").textContent')));
    await P.tapSel('.isl-win .isl-iconbtn[aria-label="Close"]'); await sleep(700);
    await P.tapSel('.isl-pin[data-id="ledger"]');
    await P.until('document.querySelector(".isl-win").dataset.id === "ledger"', 3000);
    await sleep(700);
    check('browser: the ledger is public and live', new RegExp(`Burns on record\\s+${burnsDoc.count}\\b`).test(await P.ev(winText)));
    await P.shot('phone-10-win-ledger-2d');
    check('browser: no Mini App API call without Telegram', !P.requests.some((u) => u.includes('/app-api/')));
    check('browser: no uncaught error, no CSP violation', !(await P.ev('window.__errs.length + window.__csp.length')) && !P.exceptions.length);
    await P.close();
  }

  /* ---------- 4. Empty and error states ---------- */
  if (want(4)) {
    const P = await page();
    await P.go('?tg=1&fx=empty&tier=2d&seed=2');
    await sleep(900);
    const exp = { console: /Pair your\s+Leeway/, watch: /Watch a\s+wallet/, crew: /Join the\s+crew/, check: /Check\s+before you pay/ };
    for (const [id, re] of Object.entries(exp)) {
      if (await P.ev('document.querySelector(".isl-win").classList.contains("is-on")')) { await P.tapSel('.isl-win .isl-iconbtn[aria-label="Close"]'); await sleep(700); }
      await P.tapSel(`.isl-pin[data-id="${id}"]`); await P.until(`document.querySelector(".isl-win").dataset.id === "${id}"`, 3000); await sleep(400);
      check(`empty: ${id} shows its first step`, re.test(await P.ev(winText)), (await P.ev(winText)).slice(0, 120));
      if (id === 'watch') await P.shot('phone-11-win-empty-watch');
    }
    await P.go('?tg=1&fx=error&tier=2d&seed=2');
    await sleep(1200);
    await P.tapSel('.isl-pin[data-id="watch"]'); await P.until('document.querySelector(".isl-win").dataset.id === "watch"', 3000); await sleep(400);
    check('error: Wallet Watch says no signal and offers a retry', /No signal/.test(await P.ev(winText)) && /Try again/.test(await P.ev(winText)));
    await P.shot('phone-12-win-error');
    check('empty/error: no uncaught error', !(await P.ev('window.__errs.length')) && !P.exceptions.length);
    await P.close();
  }

  /* ---------- 5. Home feed (/app-api/home) when it is there ---------- */
  if (want(5)) {
    const P = await page();
    await P.go('?tg=1&fx=homefeed&tier=2d&seed=4');
    await sleep(900);
    await P.tapSel('.isl-pin[data-id="crew"]'); await P.until('document.querySelector(".isl-win").dataset.id === "crew"', 3000); await sleep(400);
    check('home feed: crew reads /app-api/home', /You're\s+crew\./.test(await P.ev(winText)));
    await P.tapSel('.isl-win .isl-iconbtn[aria-label="Close"]'); await sleep(700);
    await P.tapSel('.isl-pin[data-id="daily"]'); await P.until('document.querySelector(".isl-win").dataset.id === "daily"', 3000); await sleep(400);
    check('home feed: daily shows the scenario and the players', /The polite drainer/.test(await P.ev(winText)) && /14 players/.test(await P.ev(winText)));
    check('home feed: no crew/* fallback calls when home answered', !P.requests.some((u) => u.includes('/app-api/crew/')));
    await P.close();
  }

  /* ---------- 6. Reduced motion: one still frame ---------- */
  if (want(6)) {
    const P = await page({ reduced: true });
    await P.go('?tg=1&fx=full&seed=7');
    await sleep(800);
    check('reduced motion: a still picture, no loop, no three.js', (await P.ev('window.__root.__island.renderer')) === 'still' && !(await P.ev('window.__root.__island.running')) && !P.requests.some((u) => u.includes('three.module')));
    await P.tapSel('.isl-pin[data-id="daily"]');
    check('reduced motion: windows still open', await P.until('document.querySelector(".isl-win").classList.contains("is-on")', 2000));
    await sleep(400);
    await P.shot('phone-13-still-reduced-motion');
    await P.close();
  }
} catch (e) {
  failed++; console.log(`✕ smoke aborted: ${e.message}`);
} finally {
  cleanup();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
