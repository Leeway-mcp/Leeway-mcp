// The integrated app (site/miniapp-next: the shell with the real Console, Check, Daily, Crew and Play screens) at phone
// size (390x844). Static server shaped like leeway.icu; /app-api/* answers 503 auth_off (no crew service here). Two runs:
// ?demo=1 on 127.0.0.1 (shell/demo.js: sample data, every tab works) and a plain browser (Telegram gates). Checks: no
// uncaught error, no CSP violation, no request off the origin, the engine bundle loads only when Play or Daily opens.
// Run: LEEWAY_CHROME=<chrome or chrome-headless-shell> node site/app/shell/test/screens.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../..');
const chrome = process.env.LEEWAY_CHROME;
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.txt': 'text/plain' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/app-api/')) { req.resume(); res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'auth_off', message: 'Sign-in is not available right now.' })); return; }
  let p = decodeURIComponent(u.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(siteDir, p);
  if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-next-chrome-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
const cleanup = () => { try { proc.kill(); } catch { /* gone */ } server.close(); setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* locked */ } }, 600); };
let wsUrl = null;
for (let i = 0; i < 300 && !wsUrl; i++) { await sleep(100); try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${p}`; } catch { /* not yet */ } }
if (!wsUrl) { console.error('Chromium did not start'); cleanup(); process.exit(2); }
const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seq = 0;
const pending = new Map(), listeners = [];
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { const { ok, no } = pending.get(msg.id); pending.delete(msg.id); msg.error ? no(new Error(msg.error.message)) : ok(msg.result); } else if (msg.method) for (const l of listeners) l(msg); };
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seq; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });
const HOOKS = `window.__errs = []; window.__csp = []; window.__opened = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
  window.open = (u) => { window.__opened.push(String(u)); return null; };`;

async function openPage() {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const requests = [], exceptions = [];
  listeners.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
  });
  await s('Network.enable'); await s('Runtime.enable'); await s('Page.enable');
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: HOOKS });
  const ev = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const until = async (expr, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch { /* navigating */ } await sleep(80); } return false; };
  const go = async (url) => { await s('Page.navigate', { url }); await until('document.readyState === "complete"'); };
  const shot = async (name) => { if (!shots) return; await sleep(500); const { data } = await s('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64')); };
  const close = () => send('Target.closeTarget', { targetId });
  return { ev, until, go, shot, close, requests, exceptions };
}
const errorsOf = async (p) => [...p.exceptions, ...(await p.ev('window.__errs')), ...(await p.ev('window.__csp')).map((c) => `CSP ${c}`)];
const foreign = (p) => p.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:'));
const engineLoaded = (p) => p.requests.some((u) => u.includes('/app/engine/leeway-engine.js'));
const tab = (id) => `document.querySelector('.lw-tab[data-tab="${id}"]').click()`;
const SCR = (id) => `document.querySelector('.screen[data-screen="${id}"]')`;
const visible = (id) => `(() => { const s = ${SCR(id)}; return Boolean(s && !s.hidden && document.body.dataset.screen === '${id}'); })()`;

try {
  // ---- 1. demo mode: every tab with sample data -------------------------------------------------------------------
  {
    const p = await openPage();
    await p.go(`${origin}/app/?demo=1`);
    // a first open with no hash shows the intro; a tap hands over to the default screen, Home
    if (await p.until(`!document.querySelector('#intro').hidden`, 3000)) await p.ev(`document.querySelector('#intro').click(), true`);
    check('demo: Home opens first (no hash, after the intro)', await p.until(visible('home'), 8000));
    await p.until('document.fonts.status === "loaded"');
    const tabs = await p.ev(`[...document.querySelectorAll('.lw-tab')].map((b) => b.dataset.tab).join(',')`);
    check('the tab bar: Home, Console, Check, Crew, More', tabs === 'home,console,check,crew,more', tabs);
    check('demo: the "Demo · sample data" tag shows', await p.ev(`document.querySelector('.lw-demo-tag')?.textContent.startsWith('Demo') === true`));
    check('Home: the signed-in feed from the sample session (pass, console, Daily Break)', await p.until(`${SCR('home')}.querySelectorAll('.hm-card__k').length >= 3 && /Console/i.test(${SCR('home')}.textContent) && /Daily Break/.test(${SCR('home')}.textContent)`, 15000), await p.ev(`${SCR('home')}.textContent.slice(0, 240)`));
    check('the engine bundle is not loaded on Home', !engineLoaded(p));
    await sleep(1200); await p.shot('00-home');

    await p.ev(tab('console'));
    check('Console opens from its tab', await p.until(visible('console')));
    check('Owner Console runs its demo', await p.until(`/Demo Leeway/.test(${SCR('console')}.textContent) && ${SCR('console')}.querySelector('.cn-appr')`, 15000), await p.ev(`${SCR('console')}.textContent.slice(0, 200)`));
    check('the engine bundle is not loaded at start', !engineLoaded(p));
    await sleep(1200);
    await p.shot('01-console');

    await p.ev(tab('check'));
    check('Check opens (input, examples)', await p.until(`${visible('check')} && ${SCR('check')}.querySelector('.ck-go') && ${SCR('check')}.querySelectorAll('.ck-ex .ck-chip').length === 3`));
    await p.shot('02-check');
    await p.ev(`${SCR('check')}.querySelector('.ck-ex .ck-chip').click()`);
    check('Check: the OFAC example gets the real engine\'s "stop" (demo sample)', await p.until(`${SCR('check')}.querySelector('.ck-card.ck-card--stop.is-in')`, 8000), await p.ev(`${SCR('check')}.querySelector('.ck-out')?.textContent.slice(0, 160)`));
    await p.ev(`${SCR('check')}.scrollTop = 0`);
    await p.shot('02b-check-stop');
    const saveBtn = `${SCR('check')}.querySelector('[data-save]')`;
    if (await p.ev(`!!${saveBtn}`)) await p.ev(`${saveBtn}.click()`);
    check('Check: a saved address is kept in the tab outside Telegram (not on the server)', await p.until(`/Kept in this browser tab only/.test(${SCR('check')}.querySelector('.ck-hist')?.textContent || '')`, 3000));

    await p.ev(`location.hash = '#/daily'`);
    check('Daily Break (More > Play) opens and deals today\'s scenario (the engine loads now)', await p.until(`${visible('daily')} && ${SCR('daily')}.querySelector('.dy-move')`, 20000), await p.ev(`${SCR('daily')}.textContent.slice(0, 160)`));
    await p.shot('03-daily');
    await p.ev(`${SCR('daily')}.querySelector('.dy-move').click()`);
    await sleep(700);
    await p.shot('03b-daily-move');

    await p.ev(tab('crew'));
    check('Crew Pass opens with the sample pass', await p.until(`${visible('crew')} && /You're crew/.test(${SCR('crew')}.textContent)`, 10000), await p.ev(`${SCR('crew')}.textContent.slice(0, 160)`));
    await sleep(1200);
    await p.shot('04-crew');
    await p.ev(`${SCR('crew')}.querySelector('.cw-seg__btn[data-sub="watch"]')?.click()`);
    check('Crew: its sub-page goes in the hash (#/crew/watch)', await p.until(`location.hash === '#/crew/watch'`, 3000), await p.ev('location.hash'));
    await sleep(900); await p.shot('04b-crew-watch');

    await p.ev(`location.hash = '#/play'`);
    check('Break the Limit (More > Play) opens with the engine (lazily)', await p.until(`${visible('play')} && document.querySelector('[data-engine="on"]') !== null`, 15000), await p.ev(`document.querySelector('[data-engine]')?.dataset.engine || 'none'`));
    await p.until(`document.querySelectorAll('.screen[data-screen="play"] .move').length > 0`);
    await p.ev(`document.querySelector('.screen[data-screen="play"] .move').click()`);
    check('Play: a move gets a receipt', await p.until(`document.querySelectorAll('.rcpt').length > 0`, 8000));
    await p.shot('05-play');

    await p.ev(tab('more'));
    check('More opens', await p.until(visible('more')));
    await sleep(700); await p.shot('06-more');
    await p.ev(`location.hash = '#/burns'`);
    check('Burns opens from More', await p.until(visible('burns')));
    await sleep(900); await p.shot('07-burns');
    await p.ev(`location.hash = '#/about'`);
    check('About opens', await p.until(visible('about')));
    await sleep(700); await p.shot('08-about');
    // Policy Builder (More > Tools): a shared setup link (#/policy/p1.<token>, here the Team preset) opens it with that setup
    await p.ev(`location.hash = '#/more'`);
    check('More lists the Policy Builder under Tools', await p.until(`${visible('more')} && [...${SCR('more')}.querySelectorAll('[data-nav="#/policy"]')].length === 1`));
    await p.ev(`location.hash = '#/policy/p1.eyJwIjoidGVhbSJ9'`);
    check('Policy Builder opens from a share link with its setup (Team)', await p.until(`${visible('policy')} && ${SCR('policy')}.querySelector('.pb-preset.is-on')?.dataset.preset === 'team'`, 15000), await p.ev(`${SCR('policy')}?.textContent.slice(0, 160)`));
    check('Policy Builder: the address bar keeps the path, not the token', await p.ev(`location.hash === '#/policy'`), await p.ev('location.hash'));
    await sleep(900); await p.shot('11-policy-team');
    // Merchants (More > Tools): a merchant's "Check this …" opens Check with the endpoint filled in (#/check?url=…)
    await p.ev(`location.hash = '#/merchants'`);
    check('x402 Market opens with its live list (the sample week in the demo)', await p.until(`${visible('merchants')} && ${SCR('merchants')}.querySelectorAll('.xp-rrow').length > 5`, 15000));
    await sleep(700); await p.shot('12-merchants');
    await p.ev(`${SCR('merchants')}.querySelector('.xp-row').click(), true`);
    check('Merchants: a merchant view offers a check', await p.until(`[...${SCR('merchants')}.querySelectorAll('button')].some((b) => /^Check this/.test(b.textContent.trim()))`, 8000));
    await sleep(700); await p.shot('12b-merchant');
    await p.ev(`[...${SCR('merchants')}.querySelectorAll('button')].find((b) => /^Check this/.test(b.textContent.trim())).click(), true`);
    check('Merchants -> Check: the endpoint is filled in, the address bar keeps #/check', await p.until(`${visible('check')} && /^https:\\/\\//.test(${SCR('check')}.querySelector('textarea').value) && location.hash === '#/check'`, 8000), await p.ev(`(${SCR('check')}?.querySelector('textarea')?.value || '') + ' ' + location.hash`));
    await sleep(500); await p.shot('12c-check-prefilled');
    // Verify (More > Tools): the clean sample verifies on the phone
    await p.ev(`location.hash = '#/verify'`);
    check('Verify opens', await p.until(`${visible('verify')} && ${SCR('verify')}.querySelector('.xp-chip--ico')`, 15000));
    await p.ev(`${SCR('verify')}.querySelector('.xp-chip--ico').click(), true`);
    await p.until(`!${SCR('verify')}.querySelector('.xp-go')?.disabled`, 15000);
    await p.ev(`${SCR('verify')}.querySelector('.xp-go').click(), true`);
    check('Verify: the clean sample is "Hash chain intact"', await p.until(`/Hash chain intact/.test(${SCR('verify')}.textContent)`, 20000), await p.ev(`${SCR('verify')}.textContent.slice(0, 200)`));
    check('Verify and Merchants use the shell\'s Instrument Serif', await p.ev(`(() => { const e = ${SCR('verify')}.querySelector('.xp-title em'); return Boolean(e) && getComputedStyle(e).fontFamily.trim().startsWith('"Instrument Serif"') && document.fonts.check('italic 30px "Instrument Serif"'); })()`));
    await sleep(700); await p.shot('13-verify');

    const errs = await errorsOf(p);
    check('demo: no uncaught error, no CSP violation', errs.length === 0, errs.join(' | '));
    check('demo: no request off the origin', foreign(p).length === 0, foreign(p).join(' '));
    await p.close();
  }

  // ---- 2. a plain browser: no demo, no Telegram, the API is not here ---------------------------------------------------
  {
    const p = await openPage();
    await p.go(`${origin}/app/#/check`);
    check('plain browser: #/check opens Check behind the Telegram gate', await p.until(`${visible('check')} && ${SCR('check')}.querySelector('.lw-empty')`, 8000));
    await p.shot('09-check-outside-telegram');
    await p.ev(tab('console'));
    check('plain browser: Console opens on its welcome (it needs no session to show it)', await p.until(`${visible('console')} && /Pair with my Leeway/.test(${SCR('console')}.textContent)`, 8000));
    await sleep(900); await p.shot('10-console-welcome');
    await p.ev(`location.hash = '#/daily'`);
    check('plain browser: Daily Break plays without a session', await p.until(`${visible('daily')} && ${SCR('daily')}.querySelector('.dy-move')`, 20000));
    await p.ev(tab('home'));
    check('plain browser: Home shows the public cards and the way into Telegram, with no /app-api call', await p.until(`${visible('home')} && /Open in Telegram/.test(${SCR('home')}.textContent)`, 10000) && !p.requests.some((u) => u.includes('/app-api/')), await p.ev(`${SCR('home')}?.textContent.slice(0, 200)`));
    await sleep(900); await p.shot('10b-home-outside-telegram');
    check('plain browser: no Demo tag', !(await p.ev(`!!document.querySelector('.lw-demo-tag')`)));
    const errs = await errorsOf(p);
    check('plain browser: no uncaught error, no CSP violation', errs.length === 0, errs.join(' | '));
    check('plain browser: no request off the origin', foreign(p).length === 0, foreign(p).join(' '));
    await p.close();
  }
} catch (e) { check('the run finished', false, e.stack); }
finally { cleanup(); }
console.log(`\nscreens smoke: ${passed} passed, ${failed} failed`);
setTimeout(() => process.exit(failed ? 1 : 0), 700);
