// Sound in a real browser: headless Chromium over the DevTools protocol (Node 22+, no npm package; the same approach
// as browser.smoke.mjs next door). Serves site/ on 127.0.0.1 and checks:
//   - no AudioContext before the first (trusted) tap, with Chrome's real autoplay policy (user gesture required);
//   - the tap unlocks it; every sound effect and every mood builds and plays with no error, no CSP violation, no request
//     off the page's origin;
//   - hidden page: suspended; visible: running again; mute: suspended; the settings sheet and the mood picker work;
//   - CPU: Chromium's total CPU time while each mood plays, against a muted baseline;
//   - an offline render works; real-time captures of each mood, the effects reel and the in-app mix are not silent,
//     have no gaps, no clipping, no NaN.
// --previews <dir> writes those captures (45 s moods) as WAV, and MP3 when ffmpeg is on PATH; --shots <dir> screenshots.
// Run: LEEWAY_CHROME=<chrome> node site/app/core/test/sound.browser.mjs [--previews <dir>] [--shots <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../..');
const chrome = process.env.LEEWAY_CHROME;
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? path.resolve(process.argv[i + 1]) : null; };
const previews = arg('--previews'), shots = arg('--shots');
const PREVIEW_SECONDS = Number(process.env.SOUND_PREVIEW_SECONDS) || 45;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
for (const d of [previews, shots]) if (d) fs.mkdirSync(d, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { cpu: {}, renders: {} };

// ---- static server (+ POST /__preview/<name>.wav when --previews) ---------------------------------------------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const m = u.pathname.match(/^\/__preview\/([a-z0-9-]{1,40}\.wav)$/);
  if (req.method === 'POST' && m && previews) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { fs.writeFileSync(path.join(previews, m[1]), Buffer.concat(chunks)); res.writeHead(204); res.end(); });
    return;
  }
  if (req.method === 'POST' && m) { req.resume(); res.writeHead(204); res.end(); return; }
  let p = decodeURIComponent(u.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(siteDir, p);
  if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

// ---- Chromium over CDP ------------------------------------------------------------------------------------------------
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-sound-chrome-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox',
  '--mute-audio', '--autoplay-policy=user-gesture-required', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 300 && !wsUrl; i++) {
  await sleep(100);
  try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${p}`; } catch { /* not yet */ }
}
if (!wsUrl) { console.error('Chromium did not start'); proc.kill(); process.exit(2); }
const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seq = 0;
const pending = new Map(), listeners = [];
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { const { ok, no } = pending.get(msg.id); pending.delete(msg.id); msg.error ? no(new Error(`${msg.error.message}`)) : ok(msg.result); }
  else if (msg.method) for (const l of listeners) l(msg);
};
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seq; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });

const HOOKS = `
  window.__errs = []; window.__csp = []; window.__acs = []; window.__vis = 'visible';
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
  (() => { const O = window.AudioContext; if (O) window.AudioContext = class extends O { constructor(...a) { super(...a); window.__acs.push(this); } }; })();
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__vis === 'hidden' });
`;

async function openPage({ width = 390, height = 844 } = {}) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const requests = [], exceptions = [], consoleErrors = [];
  listeners.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
    if (msg.method === 'Log.entryAdded' && (msg.params.entry.level === 'error' || msg.params.entry.level === 'warning')) consoleErrors.push(`${msg.params.entry.level} ${msg.params.entry.source}: ${msg.params.entry.text} ${msg.params.entry.url || ''}`);
  });
  // maxPostDataSize: the WAV uploads must not be copied into DevTools events (an 8 MB body there stalls the session)
  await s('Network.enable', { maxPostDataSize: 1024 }); await s('Runtime.enable'); await s('Log.enable'); await s('Page.enable'); await s('Performance.enable');
  await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true });
  await s('Emulation.setFocusEmulationEnabled', { enabled: true });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: HOOKS });
  const ev = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const until = async (expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch { /* navigating */ } await sleep(60); } return false; };
  const go = async (url) => { await s('Page.navigate', { url }); await until('document.readyState === "complete"'); await sleep(200); };
  const shot = async (name) => { if (!shots) return; await sleep(600); const { data } = await s('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64')); };
  /** A trusted tap (Input domain): what webviews count as a user gesture. */
  const tap = async (sel) => {
    const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    if (!r) return false;
    for (const type of ['mousePressed', 'mouseReleased']) await s('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
    return true;
  };
  const metrics = async () => Object.fromEntries((await s('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const close = () => send('Target.closeTarget', { targetId });
  return { ev, until, go, shot, tap, metrics, close, requests, exceptions, consoleErrors };
}
const pageErrors = async (p) => [...p.exceptions, ...(await p.ev('window.__errs')), ...(await p.ev('window.__csp')).map((c) => `CSP ${c}`),
  ...p.consoleErrors.filter((e) => !/favicon/.test(e) && !/^warning (?:other|intervention)?.*(?:deprecat)/i.test(e))];
const foreign = (p) => p.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:'));
const cpuTotal = async () => { const { processInfo } = await send('SystemInfo.getProcessInfo'); return processInfo.reduce((s, x) => s + x.cpuTime, 0); };
// CPU seconds per process type (renderer = the page and its audio thread, utility = the audio service, gpu, browser)
const cpuByType = async () => { const { processInfo } = await send('SystemInfo.getProcessInfo'); const o = {}; for (const x of processInfo) o[x.type] = (o[x.type] || 0) + x.cpuTime; return o; };
const pct = (a, b, secs) => Object.fromEntries(Object.keys(b).map((k) => [k, Math.round(((b[k] - (a[k] || 0)) / secs) * 1000) / 10]));
const ST = 'window.__lwSound.state()';
const AC = 'window.__acs[0] && window.__acs[0].state';

// =======================================================================================================================
// 1. the sound board (core/sound/dev/)
{
  const p = await openPage();
  await p.go(`${origin}/app/core/sound/dev/`);
  check('board: loads with the CSP (script-src self), no error', (await p.until('Boolean(window.__lwSound)')) && (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  check('before any tap: no AudioContext was created', (await p.ev('window.__acs.length')) === 0 && (await p.ev(`${ST}.context`)) === 'none');
  check('before any tap: play() is silent and does not throw', (await p.ev(`window.__lwSound.play('paid')`)) === false && (await p.ev('window.__acs.length')) === 0);
  await p.tap('.sb-lead');
  check('first trusted tap: one AudioContext, running', (await p.until(`${AC} === 'running'`, 3000)) && (await p.ev('window.__acs.length')) === 1);
  check('first tap: no music yet (off by default)', (await p.ev(`${ST}.music`)) === null);
  await p.ev(`window.__lwSound.music.set({ on: true })`);
  check('music on: Night shift fades in', await p.until(`${ST}.music === 'night'`, 3000));
  await p.shot('board-01');

  // every effect, through its button (trusted taps)
  const names = await p.ev('window.__lwSound.names');
  let played = 0;
  for (const n of names) { if (await p.tap(`[data-sound="${n}"]`)) played++; await sleep(n === 'approve' ? 1400 : 260); }
  check(`all ${names.length} effects play through their buttons with no error`, played === names.length && (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));

  // hold to approve: the rising voice through 21 progress steps, then the confirm chime
  await p.ev(`(async () => { const h = window.__lwSound.hold('approve'); for (let i = 0; i <= 20; i++) { h.progress(i / 20); await new Promise((r) => setTimeout(r, 60)); } h.complete(); return true; })()`);
  check('hold to approve: progress + complete, no error', (await pageErrors(p)).length === 0);

  // each mood: plays, and what Chromium spends on it
  await p.ev(`window.__lwSound.mute(true)`);
  await sleep(1200);
  const c0 = await cpuTotal(); await sleep(6000); const base = (await cpuTotal() - c0) / 6;
  report.cpu.baselineMuted = Math.round(base * 1000) / 10;
  await p.ev(`window.__lwSound.mute(false)`);
  await p.tap('.sb-lead');
  for (const mood of ['night', 'glass', 'deep']) {
    await p.ev(`window.__lwSound.music.set({ on: true, mood: '${mood}' })`);
    const ok = await p.until(`${ST}.music === '${mood}' && ${AC} === 'running'`, 8000);
    await sleep(5000); // past the cross-fade
    const m0 = await p.metrics(); const t0 = await cpuTotal(); const b0 = await cpuByType();
    await sleep(8000);
    const used = (await cpuTotal() - t0) / 8, m1 = await p.metrics(), b1 = await cpuByType();
    const script = (m1.ScriptDuration - m0.ScriptDuration) / 8;
    report.cpu[mood] = { allProcessesPct: Math.round(used * 1000) / 10, byProcessPct: pct(b0, b1, 8), mainThreadScriptPct: Math.round(script * 1000) / 10 };
    check(`mood ${mood}: plays (running, no error); all of Chromium ${report.cpu[mood].allProcessesPct}% of a core (muted: ${report.cpu.baselineMuted}%), page script ${report.cpu[mood].mainThreadScriptPct}%`,
      ok && (await pageErrors(p)).length === 0 && used < 0.5 && script < 0.03, `${ok ? '' : 'not playing; '}${(await pageErrors(p)).join(' | ')} ${JSON.stringify(report.cpu[mood])}`);
  }

  // hidden → suspended; visible → running
  await p.ev(`(window.__vis = 'hidden', document.dispatchEvent(new Event('visibilitychange')), true)`);
  check('hidden: the context is suspended', await p.until(`${AC} === 'suspended'`, 8000));
  check('hidden: play() is silent', (await p.ev(`window.__lwSound.play('paid')`)) === false);
  await p.ev(`(window.__vis = 'visible', document.dispatchEvent(new Event('visibilitychange')), true)`);
  check('visible: running again, same mood', (await p.until(`${AC} === 'running' && ${ST}.music === 'deep'`, 8000)), JSON.stringify(await p.ev(ST)));

  // the header mute button
  await p.tap('.lw-sound-mute');
  check('mute button: pressed, muted, context suspended', (await p.until(`document.querySelector('.lw-sound-mute').getAttribute('aria-pressed') === 'true' && ${AC} === 'suspended'`, 8000)));
  await p.tap('.lw-sound-mute');
  check('mute button again: sound back on', await p.until(`${AC} === 'running' && ${ST}.music === 'deep'`, 8000), JSON.stringify(await p.ev(ST)));

  // one offline render (OfflineAudioContext, chunked with suspend()): the synth runs there too
  const off = await p.ev(`(async () => { const R = window.__lwRender; const t = performance.now(); const x = await R.renderOffline(R.PLANS.mood({ mood: 'glass', seconds: 8 })); return { ms: Math.round(performance.now() - t), stats: R.stats(x.buffer) }; })()`);
  report.renders.offlineGlass8s = off;
  check(`offline render (8 s of Glass) in ${off.ms} ms · peak ${off.stats.peakDb} dBFS · rms ${off.stats.rmsDb} dBFS`, off.stats.nan === 0 && off.stats.clip === 0 && off.stats.rmsDb > -50);

  // the previews: real-time captures of the limiter's output (exactly what the app plays)
  await p.ev(`window.__lwSound.mute(true)`);
  const secs = previews ? PREVIEW_SECONDS : 12;
  const jobs = [
    ['leeway-night-shift.wav', 'mood', { mood: 'night', seconds: secs }],
    ['leeway-glass.wav', 'mood', { mood: 'glass', seconds: secs }],
    ['leeway-deep.wav', 'mood', { mood: 'deep', seconds: secs }],
    ['leeway-sfx-reel.wav', 'reel', {}],
    ['leeway-app-mix.wav', 'mix', {}],
  ];
  for (const [file, kind, opts] of jobs) {
    const r = await p.ev(`(async () => {
      const R = window.__lwRender, t = performance.now();
      const x = await R.renderRealtime(R.PLANS['${kind}'](${JSON.stringify(opts)}));
      const ms = performance.now() - t;
      const s = R.stats(x.buffer);
      const res = await fetch('/__preview/${file}', { method: 'POST', body: R.encodeWav(x.buffer) });
      return { ms: Math.round(ms), seconds: Math.round(x.buffer.duration * 10) / 10, stats: s, cues: x.cues || null, scheduled: x.scheduled || null, posted: res.status };
    })()`);
    report.renders[file] = r;
    const inner = r.stats.windowsDb.slice(1, -1);
    const gapOk = kind !== 'mood' || inner.every((d) => d > -50);
    check(`capture ${file}: ${r.seconds} s · peak ${r.stats.peakDb} dBFS · rms ${r.stats.rmsDb} dBFS · no NaN, no clip${kind === 'mood' ? ', no gap' : ''}`,
      r.stats.nan === 0 && r.stats.clip === 0 && r.stats.peakDb < -1 && r.stats.rmsDb > -50 && gapOk && r.posted === 204, JSON.stringify({ windows: r.stats.windowsDb }));
  }
  check('board: no request left the page\'s origin', foreign(p).length === 0, foreign(p).join(' '));
  check('board: no CSP violation, no error at the end', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  await p.ev(`window.__lwSound.dispose()`);
  // the board's settings live in this origin's localStorage (it ends muted): the app section starts from defaults
  await p.ev(`(localStorage.removeItem('lw_sound_v1'), true)`);
  await p.close();
}

// =======================================================================================================================
// 2. the app itself (main.js: createSound into the shell; mute in the tab headers, Sound under More)
{
  const p = await openPage();
  await p.go(`${origin}/app/`);
  check('app: the intro is up, no AudioContext yet', (await p.until('Boolean(window.__lwSound && document.querySelector(".intro__tap"))')) && (await p.ev('window.__acs.length')) === 0);
  await sleep(2400);
  await p.tap('.intro__tap');
  check('app: the intro tap unlocks audio; the music stays off (off by default)', (await p.until(`${AC} === 'running'`, 3000)) && (await p.ev(`${ST}.music`)) === null);
  await p.until('!document.querySelector("#intro") || document.querySelector("#intro").hidden', 4000);
  check('app: Home opens with a mute button in its header', await p.until('Boolean(document.querySelector(".scr-home .lw-sound-mute"))', 4000));
  await p.tap('.lw-tab[data-tab="check"]'); await sleep(500);
  await p.tap('.lw-tab[data-tab="crew"]'); await sleep(500);
  await p.tap('.lw-tab[data-tab="more"]'); await sleep(600);
  check('app: tabs switch with sound, no error', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  await p.shot('app-01-more');
  await p.ev(`(location.hash = '#/play', true)`); await sleep(900); await p.shot('app-01b-play');
  await p.ev(`(location.hash = '#/more', true)`);
  check('app: More > App opens Settings, which holds the Sound row', await p.until('Boolean(document.querySelector(\'.scr-more [data-nav="#/settings"]\'))', 3000));
  await p.ev(`(location.hash = '#/settings', true)`);
  await p.until('Boolean(document.querySelector("[data-sound-settings]"))', 3000); await sleep(600);
  await p.tap('[data-sound-settings]');
  check('app: the Sound row opens a sheet with the mood picker', await p.until('document.querySelector(".lw-sheet .lw-sound-moods")', 2000));
  await sleep(700); // the sheet's 480 ms slide-in, so taps land where the cards end up
  await p.shot('app-02-sound-sheet');
  await p.tap('.lw-sheet .lw-sound-mood[data-mood="glass"]');
  check('app: picking Glass switches the music', await p.until(`${ST}.music === 'glass' && document.querySelector('.lw-sound-mood[data-mood="glass"]').getAttribute('aria-checked') === 'true'`, 2000));
  await p.shot('app-03-glass');
  await p.tap('.lw-sheet .lw-sound-row:nth-of-type(1) .lw-sound-switch');
  check('app: the effects switch turns effects off (and is remembered)', await p.until(`window.__lwSound.get().sfx === false && JSON.parse(localStorage.getItem('lw_sound_v1')).p.sfx === false`, 2000));
  await p.ev(`(dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
  check('app: the sheet closes', await p.until('!document.querySelector(".lw-sheet")', 2000));
  await p.go(`${origin}/app/#/more`);
  check('app: after a reload the settings are back (Glass, effects off)', (await p.until('Boolean(window.__lwSound)')) && (await p.ev(`JSON.stringify([window.__lwSound.get().mood, window.__lwSound.get().sfx])`)) === '["glass",false]');
  await p.ev(`localStorage.removeItem('lw_sound_v1')`);
  check('app: no request left the page\'s origin', foreign(p).length === 0, foreign(p).join(' '));
  check('app: no CSP violation, no error', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  await p.close();
}

ws.close(); proc.kill(); server.close();
await sleep(300);
try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Chromium still holds a file */ }

// ---- MP3 copies of the previews (ffmpeg, when installed) ---------------------------------------------------------------
if (previews) {
  const ff = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (ff.status === 0) {
    for (const f of fs.readdirSync(previews).filter((x) => x.endsWith('.wav'))) {
      const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', path.join(previews, f), '-codec:a', 'libmp3lame', '-q:a', '2', path.join(previews, f.replace(/\.wav$/, '.mp3'))], { encoding: 'utf8' });
      check(`mp3 ${f.replace(/\.wav$/, '.mp3')}`, r.status === 0, r.stderr);
    }
  } else console.log('(ffmpeg not on PATH: WAV only)');
  fs.writeFileSync(path.join(previews, 'render-report.json'), `${JSON.stringify(report, null, 2)}\n`);
}
console.log(`\nCPU: ${JSON.stringify(report.cpu)}`);
console.log(`\nsound browser: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
