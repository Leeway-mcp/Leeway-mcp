// Home feed in headless Chromium, inside the real app shell (DevTools protocol over Node's own WebSocket, no npm
// package). Phone size 390x844 @2x. A local server serves site/ and answers /app-api/* with fixtures; "inside
// Telegram" is a stand-in for telegram.org's script (served through the DevTools Fetch domain, never fetched), with a
// FAKE initData. Checks:
//   - outside Telegram: the public cards (live ledger file, homepage badge) and "Open in Telegram" for the rest
//   - inside Telegram: every section from /app-api/home, the focus card, the pass countdown ticks, cards route
//   - startapp deep links: home__a__<ref> (alert page), an unknown ref (gone), crew__alerts, lc1_… (console),
//     home__d__…, home__c__…, home__m__… (+ "Check this merchant"), a hostile param -> home
//   - hostile alert text stays text; no uncaught error, no CSP violation, no request off the origin
//   - "Try it now" inside Telegram with nothing paired: /app-api/demo/health on:false -> the offline sample
//     (#/console/demo, its inbox fills); on:true -> the live demo (#/console/live-demo, the Console starts it)
// Run: node site/app/screens/home/test/browser.smoke.mjs [--site <dir with the shell>] [--shots <dir>]
//   (LEEWAY_CHROME=<chrome>; skipped when no Chrome or no shell in that site dir)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? path.resolve(process.argv[i + 1]) : null; };
const siteDir = arg('--site') || path.resolve(here, '../../../..');
const shots = arg('--shots');
const chrome = process.env.LEEWAY_CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '');
if (!chrome || !fs.existsSync(chrome)) { console.log('- home browser smoke skipped (set LEEWAY_CHROME)'); process.exit(0); }
if (!fs.existsSync(path.join(siteDir, 'app/shell/shell.js')) || !fs.existsSync(path.join(siteDir, 'app/screens/home/index.js'))) { console.log('- home browser smoke skipped (no shell with the home screen in --site)'); process.exit(0); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- fixtures (sample data; the shots are labelled as such in the report) ---------- */
const H = 3600_000;
const REF = '3f9a0c11d2e4b5a6';
const LC1 = 'lc1_' + 'Q'.repeat(218);
let scenario = 'full';
let demoLive = false; // what /app-api/demo/health says
const T0 = () => Date.now();
function homeFor(s) {
  const now = T0();
  const crew = { state: 'ok', pass: 'pending', preview: false, open: true, launched: true, granted: false, countdownMs: 26 * H + 14 * 60_000, activeAt: null, graceEnds: null, backAt: null, progress: { current: 140, windowMin: 100 }, wallets: 2, watches: 3, watchesActive: 3, agentAlerts: { on: true, connected: true } };
  const alerts = { state: 'ok', keepDays: 7, count: 4, latest: [
    { ref: REF, kind: 'approval', chainName: 'Base', wallet: '0x7A3f…91cE', summary: 'approval base 0x7A3f…91cE erc20 unlimited spender 0x5000000000000000000000000000000000000001', created: now - 40 * 60_000, tx: null },
    { ref: '0b1c2d3e4f5a6b7c', kind: 'large_outflow', chainName: 'Robinhood Chain', wallet: '0x7A3f…91cE', summary: 'large outflow', created: now - 30 * H, tx: null },
    { ref: '9e8d7c6b5a493827', kind: 'blocklist', chainName: 'Base', wallet: '0x22Bd…0a41', summary: 'flagged', created: now - 3 * 24 * H, tx: null },
  ] };
  const cons = { state: 'ok', paired: 1, online: true, lastStateAt: now - 2 * 60_000, stopQueued: false };
  const daily = { state: 'ok', day: new Date(now).toISOString().slice(0, 10), number: 2, scenario: { id: 'one-yes', title: 'One yes from the owner' }, endsAt: Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`) + 24 * H, you: null };
  const base = { ok: true, v: 1, now, crew, alerts, console: cons, daily };
  if (s === 'stop') return { ...base, console: { ...cons, stopQueued: true } };
  if (s === 'grace') return { ...base, crew: { ...crew, pass: 'grace', countdownMs: null, graceEnds: now + 9 * H + 5 * 60_000, progress: { current: 80, windowMin: 62 } }, alerts: { ...alerts, latest: alerts.latest.slice(1) } };
  if (s === 'new') return { ...base, crew: { ...crew, pass: 'none', countdownMs: null, progress: { current: null, windowMin: null }, wallets: 0, watches: 0, watchesActive: 0, agentAlerts: { on: true, connected: false } }, alerts: { state: 'empty', keepDays: 7, count: 0, latest: [] }, console: { state: 'empty', paired: 0, online: null, lastStateAt: null, stopQueued: null } };
  if (s === 'hostile') return { ...base, alerts: { ...alerts, latest: [{ ...alerts.latest[0], kind: '<img src=x onerror=alert(1)>', wallet: '<b>x</b>', chainName: '<script>1</script>' }] } };
  return base;
}
const ALERT = () => ({ ok: true, alert: { ref: REF, kind: 'approval', chainName: 'Base', wallet: '0x7A3f…91cE', summary: 'approval base 0x7A3f…91cE erc20 unlimited spender 0x5000000000000000000000000000000000000001 <img src=x onerror=alert(2)>', created: T0() - 40 * 60_000, tx: null, watchId: 482113 } });
const CHECK = { ok: true, kind: 'x402', verdict: 'careful', reasons: [{ level: 'careful', title: 'Not a paid endpoint', detail: 'The merchant answered without asking for a payment, so there is nothing to pay here.', source: 'x402' }] };

/* ---------- server: site/ + /app-api fixtures ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.webp': 'image/webp' };
const apiLog = [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = decodeURIComponent(u.pathname);
  const json = (st, b) => { res.writeHead(st, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(b)); };
  if (p.startsWith('/app-api/')) {
    let body = ''; for await (const c of req) body += c;
    apiLog.push({ method: req.method, p, auth: req.headers.authorization || '', body });
    if (p === '/app-api/auth') return json(200, { ok: true, token: 'lw1.fake.session', expiresAt: Date.now() + H });
    if (req.headers.authorization !== 'Bearer lw1.fake.session') return json(401, { error: 'no_session', message: 'Please sign in again.' });
    if (p === '/app-api/home') return scenario === 'down' ? json(500, { error: 'internal', message: 'Something went wrong.' }) : json(200, homeFor(scenario));
    if (p === '/app-api/demo/health') return json(200, demoLive ? { ok: true, on: true, off: false, active: 0, max: 4 } : { ok: true, on: false });
    // the live demo's start is held for a while (the Console shows "Starting the demo agent…"), then all agents are busy
    if (p === '/app-api/demo/start' && req.method === 'POST') { await sleep(6000); return json(503, { error: 'busy', message: 'All demo agents are busy.' }); }
    if (p === `/app-api/home/alert/${REF}`) return json(200, ALERT());
    if (p.startsWith('/app-api/home/alert/')) return json(404, { error: 'not_found', message: 'This alert is no longer here (alerts are kept 7 days).' });
    if (p === '/app-api/check' && req.method === 'POST') return json(200, CHECK);
    return json(404, { error: 'not_found', message: 'Not found.' });
  }
  const file = path.join(siteDir, p.endsWith('/') ? `${p}index.html` : p);
  if (file.startsWith(siteDir) && fs.existsSync(file) && fs.statSync(file).isFile()) { res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }); fs.createReadStream(file).pipe(res); return; }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const APP = `${origin}/app/`;

/* ---------- Chromium ---------- */
const profile = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'leeway-home-chrome-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
let closeBrowser = async () => {};
const stop = async () => { try { await Promise.race([closeBrowser(), sleep(2000)]); } catch { /* gone */ } try { proc.kill(); } catch { /* gone */ } server.close(); await sleep(300); try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* still held */ } };
let wsUrl = null;
for (let i = 0; i < 300 && !wsUrl; i++) { await sleep(100); try { const [port, pp] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${pp}`; } catch { /* not yet */ } }
if (!wsUrl) { console.error('Chromium did not start'); await stop(); process.exit(2); }
const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seq = 0; const pending = new Map(); const listeners = [];
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { const { ok, no } = pending.get(msg.id); pending.delete(msg.id); msg.error ? no(new Error(msg.error.message)) : ok(msg.result); } else if (msg.method) for (const l of listeners) l(msg); };
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seq; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });
closeBrowser = () => send('Browser.close');

const HOOKS = `window.__errs = []; window.__csp = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
  try { localStorage.setItem('lw:intro-seen', '1'); } catch {}`;
/** telegram.org's script, stood in: a WebApp object with a FAKE initData (the mock server accepts any). */
const tgStub = (startParam) => {
  const user = { id: 70001, first_name: 'Ada', language_code: 'en' };
  const init = new URLSearchParams({ query_id: 'AAfake', user: JSON.stringify(user), auth_date: String(Math.floor(Date.now() / 1000)), ...(startParam && { start_param: startParam }), hash: 'f'.repeat(64) }).toString();
  return `(() => { const noop = () => {}; const btn = () => ({ setText: noop, show: noop, hide: noop, onClick: noop, offClick: noop, setParams: noop, showProgress: noop, hideProgress: noop, enable: noop, disable: noop, isVisible: false });
    window.__opened = [];
    window.Telegram = { WebApp: { initData: ${JSON.stringify(init)}, initDataUnsafe: { user: ${JSON.stringify(user)}, ${startParam ? `start_param: ${JSON.stringify(startParam)},` : ''} auth_date: 1 },
      platform: 'ios', version: '8.0', colorScheme: 'dark', themeParams: {}, isExpanded: true, viewportHeight: 844, viewportStableHeight: 844,
      safeAreaInset: { top: 0, bottom: 0, left: 0, right: 0 }, contentSafeAreaInset: { top: 0, bottom: 0, left: 0, right: 0 },
      isVersionAtLeast: () => true, ready: noop, expand: noop, close: noop, setHeaderColor: noop, setBackgroundColor: noop, setBottomBarColor: noop, disableVerticalSwipes: noop, enableClosingConfirmation: noop,
      onEvent: noop, offEvent: noop, openLink: (u) => window.__opened.push(u), openTelegramLink: (u) => window.__opened.push(u),
      MainButton: btn(), SecondaryButton: btn(), BackButton: { show: noop, hide: noop, onClick: noop, offClick: noop, isVisible: false },
      HapticFeedback: { impactOccurred: noop, notificationOccurred: noop, selectionChanged: noop }, CloudStorage: { getItem: (k, cb) => cb(null, ''), setItem: (k, v, cb) => cb && cb(null, true), getKeys: (cb) => cb(null, []) } } }; })();`;
};

async function page() {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const requests = []; const exceptions = []; let stubFor = null;
  listeners.push(async (msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
    if (msg.method === 'Fetch.requestPaused') {
      const body = Buffer.from(stubFor === null ? '' : tgStub(stubFor)).toString('base64');
      await s('Fetch.fulfillRequest', { requestId: msg.params.requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: 'text/javascript' }, { name: 'cache-control', value: 'no-store' }], body });
    }
  });
  await s('Network.enable'); await s('Network.setCacheDisabled', { cacheDisabled: true }); await s('Runtime.enable'); await s('Page.enable');
  await s('Fetch.enable', { patterns: [{ urlPattern: 'https://telegram.org/*' }] });
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: HOOKS });
  const ev = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const until = async (expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch { /* navigating */ } await sleep(60); } return false; };
  /** open the app: tg = null (a plain browser) or a startapp value ('' = launched from the menu) */
  const open = async ({ tg = null, hash = '' } = {}, retry = true) => {
    requests.length = 0; exceptions.length = 0; stubFor = tg;
    const tgHash = tg === null ? '' : `tgWebAppData=x&tgWebAppVersion=8.0&tgWebAppPlatform=ios`;
    await s('Page.navigate', { url: 'about:blank' });
    await s('Page.navigate', { url: `${APP}${hash || tgHash ? `#${[hash, tgHash].filter(Boolean).join('&')}` : ''}` });
    await until('document.readyState === "complete"');
    await until('!!document.querySelector(".screen:not([hidden])")');
    if (tg !== null && !(await until('document.documentElement.classList.contains("in-telegram")', 6000))) {
      // the shell gives telegram.org's script 4 s (core/tg.js); on a loaded machine the stub can answer later and the
      // app boots as a plain browser, which is the shell's designed fallback, not a Home bug. Open once more.
      console.log(`  (note: booted outside Telegram${retry ? ', opening again' : ''}: ${await ev('JSON.stringify({ h: location.href, tg: !!window.Telegram, init: (window.Telegram?.WebApp?.initData || "").length })')})`);
      if (retry) return open({ tg, hash }, false);
    }
  };
  const shot = async (name, full = false) => {
    if (!shots) return;
    await sleep(1300);
    if (full) {
      const hgt = await ev('Math.ceil(Math.max(document.querySelector(".screen:not([hidden])")?.scrollHeight || 0, document.documentElement.scrollHeight))');
      await s('Emulation.setDeviceMetricsOverride', { width: 390, height: Math.max(844, hgt + 80), deviceScaleFactor: 2, mobile: true }); await sleep(400);
    }
    const { data } = await s('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
    if (full) await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  };
  const errors = async () => [...exceptions, ...(await ev('window.__errs || []')), ...(await ev('window.__csp || []')).map((c) => `CSP ${c}`)];
  const foreign = () => requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('https://telegram.org/js/'));
  return { ev, until, open, shot, errors, foreign, close: () => send('Target.closeTarget', { targetId }) };
}

const q = (sel) => `document.querySelector(${JSON.stringify(`.scr-home ${sel}`)})`;
const txt = (sel) => `(${q(sel)}?.textContent || '')`;
const all = (sel) => `[...document.querySelectorAll(${JSON.stringify(`.scr-home ${sel}`)})].map((e) => e.textContent)`;
const click = (sel) => `(() => { const b = ${q(sel)}; if (!b) return false; b.click(); return true; })()`;
const clean = async (p, name) => {
  const errs = await p.errors();
  check(`${name}: no uncaught error, no CSP violation, no request off the origin`, !errs.length && !p.foreign().length, `${errs.join(' | ')} ${p.foreign().join(' ')}`);
};
const feedReady = '!!document.querySelector(".scr-home .hm-grid")';

const p = await page();
try {
  /* 1. a plain browser: public cards only */
  scenario = 'full';
  await p.open();
  check('browser: the app opens on Home (the first tab)', await p.until(feedReady) && await p.ev('location.hash === "" || location.hash.startsWith("#/home")') && await p.ev('document.querySelector(".lw-tab.is-active, .lw-tab[aria-selected=\\"true\\"]")?.dataset.tab === "home"'));
  check('browser: no /app-api call outside Telegram', !apiLog.length);
  check('browser: no $LEEWAY burns card on a buyer\'s Home (review 18ba F5)', await p.ev(`!${q('[data-card="burns"]')}`));
  const homeHtml = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');
  const ver = /<b>v(\d+\.\d+\.\d+)<\/b>\s*<span>[^<]*<a[^>]*>\s*latest release/i.exec(homeHtml)?.[1];
  check('browser: the release card shows the homepage badge\'s version', ver && await p.ev(txt('[data-card="release"] .hm-num')) === `v${ver}`, ver);
  check('browser: the product leads: "An agent asked to pay $12. Leeway held it." above the island, with "Try it now" ("No install" under it, review 18ba F12) and Install', await p.ev(`(() => { const l = document.querySelector('.scr-home .hm-lead'), hero = document.querySelector('.scr-home .hm-hero'); const b = l ? [...l.querySelectorAll('button')] : []; return !!l && /An agent asked to pay \\$12\\. Leeway held it\\./.test(l.textContent) && /above the per-payment limit of \\$10\\.00/.test(l.textContent) && b[0]?.querySelector('.hm-btn__t')?.textContent === 'Try it now' && b[0]?.querySelector('.hm-btn__s')?.textContent === 'No install' && b[0]?.getAttribute('aria-label') === 'Try it now, no install' && b[1]?.textContent === 'Install in 2 min' && !/See it/.test(l.textContent) && hero && l.getBoundingClientRect().top < hero.getBoundingClientRect().top; })()`));
  check('browser: no Console, alerts or pass card that could only say "Open in Telegram"; Daily once; no burns card', await p.ev(`(() => { const ids = [...document.querySelectorAll('.scr-home .hm-grid [data-card]')].map((c) => c.dataset.card); return !ids.some((x) => ['console', 'alerts', 'crew'].includes(x)) && ids.filter((x) => x === 'daily').length === 1 && !ids.includes('burns'); })()`), await p.ev(`[...document.querySelectorAll('.scr-home .hm-grid [data-card]')].map((c) => c.dataset.card).join()`));
  await p.ev(click('.hm-lead .hm-btn--primary'));
  check('browser: "Try it now" outside Telegram opens the offline preview (#/console/demo)', await p.until('location.hash === "#/console/demo"', 4000), await p.ev('location.hash'));
  await p.open();
  await p.until(feedReady);
  check('browser: Daily Break card with today\'s number', /Daily Break #\d+/.test(await p.ev(txt('[data-card="daily"] .hm-card__k'))));
  await clean(p, 'browser');
  await p.shot('01-browser-public');
  await p.shot('01b-browser-public-full', true);

  /* 2. inside Telegram: the full feed */
  apiLog.length = 0;
  await p.open({ tg: '' });
  await p.until(feedReady);
  await p.until(`/approval/i.test(${txt('[data-card="alerts"]')})`);
  check('telegram: signs in once (POST /app-api/auth), then GET /app-api/home with the Bearer session', apiLog[0]?.p === '/app-api/auth' && apiLog.some((x) => x.p === '/app-api/home' && x.auth === 'Bearer lw1.fake.session'), JSON.stringify(apiLog.map((x) => x.p)));
  check('telegram: greeting with the Telegram first name (text)', /, Ada$/.test(await p.ev(txt('.hm-title'))));
  check('telegram: focus card = the alert under 24 h old', /New alert/i.test(await p.ev(txt('.hm-focus__k'))) && /New approval/.test(await p.ev(txt('.hm-focus__t'))));
  check('telegram: alerts card: 4 alerts, 3 rows', await p.ev(txt('[data-card="alerts"] .hm-num')) === '4' && (await p.ev(all('[data-card="alerts"] .hm-row'))).length === 3);
  check('telegram: console card: Online, no invented pending count', /Online/.test(await p.ev(txt('[data-card="console"] .hm-badge'))) && !(await p.ev(`!!${q('[data-card="console"] .hm-num')}`)));
  check('telegram: crew card: "Counting down" and a meter at 100%', /Counting down/.test(await p.ev(txt('[data-card="crew"] .hm-badge'))) && /100%/.test(await p.ev(txt('[data-card="crew"] .hm-meter__l'))));
  const burnsV = await p.ev(txt('[data-card="burns"] .hm-num'));
  const ledger = JSON.parse(fs.readFileSync(path.join(siteDir, 'token/burns.json'), 'utf8'));
  check('telegram, a linked wallet: the burns card shows the live ledger file\'s total (whole tokens)', burnsV === (BigInt(ledger.burned) / 10n ** 18n).toLocaleString('en-US'), burnsV);
  const c1 = await p.ev(txt('[data-card="crew"] .hm-count__t')); await sleep(1200); const c2 = await p.ev(txt('[data-card="crew"] .hm-count__t'));
  check('telegram: the pass countdown ticks', /^\d+ d \d+ h$|^\d+:\d\d:\d\d$/.test(c1) && (c1 !== c2 || /d/.test(c1)), `${c1} ${c2}`);
  const d1 = await p.ev(txt('[data-card="daily"] .hm-count__t')); await sleep(1100); const d2 = await p.ev(txt('[data-card="daily"] .hm-count__t'));
  check('telegram: the Daily Break countdown to the next one ticks', /^\d+:\d\d:\d\d$/.test(d1) && d1 !== d2, `${d1} ${d2}`);
  check('telegram: Daily Break card names today\'s scenario', /One yes from the owner/.test(await p.ev(txt('[data-card="daily"] .hm-card__t'))));
  await clean(p, 'telegram feed');
  await p.shot('02-telegram-feed');
  await p.shot('02b-telegram-feed-full', true);
  const islandEvent = await p.ev(`new Promise((r) => { const root = document.querySelector('.scr-home'); root.addEventListener('lw:home-feed', (e) => r(e.detail && e.detail.v === 1 && e.detail.alerts.count === 4), { once: true }); root.querySelector('.hm-refresh').click(); setTimeout(() => r(false), 4000); })`);
  check('island hook: refresh dispatches lw:home-feed on the screen root with the feed (v 1)', islandEvent);
  // the island (screens/island mountHero) is Home's hero: mounted into the slot, fed by this feed, no list of its own
  check('island hero: the sea is mounted in the .hm-hero slot, under the Console summary (paired) and above the other cards, without its own lighthouse list', await p.until(`!!${q('.hm-hero[data-island-slot] .isl-hero')} && ${q('.hm-hero')}.getBoundingClientRect().height > 300 && !${q('.hm-hero .isl-list')} && ${q('.hm-grid--top [data-card="console"]')}.getBoundingClientRect().top < ${q('.hm-hero')}.getBoundingClientRect().top && ${q('.hm-hero')}.getBoundingClientRect().top < ${q('.hm-grid:not(.hm-grid--top) .hm-card')}.getBoundingClientRect().top`, 6000));
  check('island hero: its windows read this feed (4 alerts this week), with no API call of its own', await p.until(`${q('.hm-hero')}.__island?.data?.home?.watch?.alerts7d === 4`, 4000));

  // a row opens its alert page; Back (in-page) returns home
  await p.ev(click('[data-card="alerts"] .hm-row'));
  check('tap an alert row -> #/home/a/<ref> and its page', await p.until(`location.hash.startsWith("#/home/a/${REF}") && /New approval/.test(${txt('.hm-title--d')})`));
  check('alert page: the hostile summary is shown as text (no element made from it)', await p.until(`/onerror=alert\\(2\\)/.test(${txt('.hm-summary')})`) && await p.ev(`!${q('.hm-summary img')}`));
  await p.shot('03-alert-page');
  await p.ev(click('[data-card="crew"] .hm-cta'));
  await sleep(200);

  /* 3. deep links */
  await p.open({ tg: `home__a__${REF}` });
  check(`startapp=home__a__${REF}: opens that alert's page`, await p.until(`location.hash.startsWith("#/home/a/${REF}") && /New approval/.test(${txt('.hm-title--d')})`), await p.ev('location.hash'));
  await clean(p, 'deep link alert');
  await p.open({ tg: 'home__a__0000000000000000' });
  check('startapp with a ref that is not yours (404): "No longer here"', await p.until(`/No longer here/.test(${txt('.hm-title--d')})`));
  await p.shot('04-alert-gone');
  await p.open({ tg: 'crew__alerts' });
  check('startapp=crew__alerts -> #/crew/alerts', await p.until('location.hash.startsWith("#/crew/alerts")'), await p.ev('location.hash'));
  await p.open({ tg: LC1 });
  check('startapp=lc1_… (222 chars, read from raw initData) -> the Owner Console tab', await p.until('location.hash.startsWith("#/console")'), await p.ev('location.hash'));
  await p.open({ tg: 'home__x__<script>' });
  check('a hostile start param -> Home', await p.until(`location.hash.startsWith("#/home") && ${feedReady}`), await p.ev('location.hash'));
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  await p.open({ tg: `home__d__${today}` });
  check('startapp=home__d__<today>: the day page with "Play today\'s"', await p.until(`/Today/.test(${txt('.hm-title--d')}) && /Play today/.test(${txt('.hm-actions')})`));
  await p.shot('05-daily-day');
  await p.open({ tg: 'home__m__api_merchant_dev' });
  check('startapp=home__m__api_merchant_dev: the merchant page with the host as text', await p.until(`${txt('.hm-title--d')} === "api.merchant.dev"`));
  await p.ev(click('.hm-btn--primary'));
  check('"Check this merchant": POST /app-api/check { input: https://<host>/ } and the verdict', await p.until(`/Careful/.test(${txt('.hm-mres')})`) && apiLog.some((x) => x.p === '/app-api/check' && JSON.parse(x.body || '{}').input === 'https://api.merchant.dev/'));
  await clean(p, 'merchant');
  await p.shot('06-merchant-check');
  // a check from this device's history
  await p.ev(`sessionStorage.setItem('lw:check:history', JSON.stringify(JSON.stringify([{ input: '0x1111111111111111111111111111111111111111', verdict: 'stop', title: '0x11111111…11111111', at: Date.now() - 3600000 }])))`);
  const ref = await p.ev(`import('/app/screens/home/feed.js').then((m) => m.checkRef('0x1111111111111111111111111111111111111111'))`);
  await p.open({ tg: `home__c__${ref}` });
  check('startapp=home__c__<ref>: the check from this device, Stop', await p.until(`/Stop/.test(${txt('.hm-stamp')})`));
  await p.shot('07-check-result');

  /* 4. other states */
  for (const [s, name, test] of [
    ['stop', '08-stop-queued', `/STOP is on its way/.test(${txt('.hm-grid--top [data-card="console"] .hm-card__s')}) && /STOP sent/.test(${txt('.hm-grid--top [data-card="console"] .hm-badge')})`],
    ['grace', '09-pass-grace', `/grace/i.test(${txt('.hm-focus__t')}) && /Grace/.test(${txt('[data-card="crew"] .hm-badge')})`],
    ['new', '10-new-member', `!!${q('.hm-lead')} && !${q('[data-card="console"]')} && /Watch a wallet/.test(${txt('[data-card="alerts"] .hm-card__t')}) && !${q('[data-card="crew"]')} && !${q('[data-card="burns"]')}`],
    ['down', '11-api-down', `/Try again/.test(${txt('[data-card="alerts"]')}) && !${q('[data-card="crew"]')} && !${q('[data-card="burns"]')}`],
  ]) {
    scenario = s;
    await p.open({ tg: '' });
    check(`state ${s}`, await p.until(`${feedReady} && ${test}`), await p.ev(`${q('.hm-grid')}?.innerText?.slice(0, 300)`));
    await clean(p, `state ${s}`);
    await p.shot(name);
  }
  /* 5. "Try it now" inside Telegram, nothing paired: the live demo only while the crew service says it is on */
  scenario = 'new';
  for (const on of [false, true]) {
    demoLive = on;
    const tag = on ? 'on' : 'off';
    apiLog.length = 0;
    await p.open({ tg: '' });
    await p.until(`${feedReady} && !!${q('.hm-lead .hm-btn--primary')}`);
    check(`telegram, live demo ${tag}: Home asks GET /app-api/demo/health with the session`, apiLog.some((x) => x.p === '/app-api/demo/health' && x.auth === 'Bearer lw1.fake.session'), JSON.stringify(apiLog.map((x) => x.p)));
    check(`telegram, live demo ${tag}: the product card still says "Try it now" / "No install"`, await p.ev(`${q('.hm-lead .hm-btn--primary .hm-btn__t')}?.textContent === 'Try it now' && ${q('.hm-lead .hm-btn--primary .hm-btn__s')}?.textContent === 'No install'`));
    await p.shot(`12-telegram-demo-${tag}-home`);
    await p.ev(click('.hm-lead .hm-btn--primary'));
    if (!on) {
      check('telegram, live demo off: "Try it now" opens the offline sample (#/console/demo), no live demo screen', await p.until('location.hash === "#/console/demo"', 4000) && await p.until('document.querySelectorAll(".scr-console .cn-appr").length >= 2', 10000) && await p.ev('!document.querySelector(".scr-console").textContent.includes("switched off")'), await p.ev('location.hash'));
      check('telegram, live demo off: no demo start was asked', !apiLog.some((x) => x.p === '/app-api/demo/start'));
    } else {
      check('telegram, live demo on: "Try it now" opens the live demo (#/console/live-demo) and the Console starts it', await p.until('location.hash === "#/console/live-demo"', 4000) && await p.until('/Starting the demo agent/.test(document.querySelector(".scr-console")?.textContent || "")', 6000), await p.ev('location.hash'));
      check('telegram, live demo on: POST /app-api/demo/start was sent', apiLog.some((x) => x.p === '/app-api/demo/start' && x.method === 'POST'));
    }
    await p.shot(`13-telegram-demo-${tag}-try`);
    await clean(p, `try it now, demo ${tag}`);
  }
  demoLive = false;

  scenario = 'hostile';
  await p.open({ tg: '' });
  const hostileShown = await p.until(`${feedReady} && /<img src=x/.test(${txt('[data-card="alerts"] .hm-row__t')})`);
  check('hostile alert fields from the API stay text (no img, no script element made)',
    hostileShown && await p.ev(`!${q('.hm-grid img')} && !${q('.hm-grid script')}`),
    await p.ev(`${q('[data-card="alerts"]')}?.innerText?.slice(0, 200)`));
  await clean(p, 'hostile');
} catch (e) {
  check(`no exception in the smoke itself (${String(e.message).slice(0, 160)})`, false);
} finally {
  await p.close().catch(() => {});
  await stop();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
