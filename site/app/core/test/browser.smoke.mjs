// Mini App hands-on smoke test in headless Chromium, driven over the DevTools protocol with Node's own WebSocket and
// http (Node 22+, no npm package). Serves site/ on 127.0.0.1 (the app then reads that copy of burns.json, supply.json
// and the homepage, as it reads leeway.icu's in production) and checks, at phone size (390x844) and on a desktop:
//   - the intro, the shell (Console first, tabs Console/Check/Crew/Play/More), More, Burns and About render the figures of
//     site/token/burns.json, nothing else (shell-only checks: site/app/shell/test/shell.smoke.mjs);
//   - Break the Limit: payments inside both limits are paid, overspending is parked (pending_approval), the "approval"
//     tricks are blocked or refused, the gauge never passes $20, and every end card (four ranks) shows;
//   - outside Telegram (window.Telegram absent) nothing throws and no request leaves the page's own origin;
//   - inside a fake Telegram 8.0 (light theme, notch insets): ready/expand/colours, the inset CSS variables, the native
//     back button and the main button; Telegram's script failing to load inside Telegram does not break the app;
//   - the burn ledger not loading: the Burns screen says so and "Try again" recovers;
//   - no CSP violation, no uncaught error, no unhandled rejection.
// Run: LEEWAY_CHROME=<chrome or chrome-headless-shell> node site/app/core/test/browser.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME_LATEST } from '../../../../server/scripts/miniapp-claims.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../..');
const repoRoot = path.resolve(siteDir, '..');
const chrome = process.env.LEEWAY_CHROME;
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const burnsDoc = JSON.parse(fs.readFileSync(path.join(siteDir, 'token', 'burns.json'), 'utf8'));
const homeVersion = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8').match(HOME_LATEST)[1];
const gameVersion = fs.readFileSync(path.join(siteDir, 'app', 'core', 'game.js'), 'utf8').match(/export const VERSION = '([^']+)'/)[1];

// ---- a static server shaped like leeway.icu -----------------------------------------------------------------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.txt': 'text/plain' };
const blocked = new Set(); // paths that answer 503 (the ledger "not loading")
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let p = decodeURIComponent(u.pathname);
  if (blocked.has(p)) { res.writeHead(503); res.end(); return; }
  // Home (the first screen) signs in inside Telegram and reads /app-api/home: a minimal API with every private section off
  if (p.startsWith('/app-api/')) {
    const json = p === '/app-api/auth' ? { token: 'fake-session', expiresIn: 3600 }
      : p === '/app-api/home' ? { ok: true, v: 1, now: Date.now(), crew: { state: 'off' }, alerts: { state: 'off' }, console: { state: 'off' }, daily: { state: 'off' } } : null;
    res.writeHead(json ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(json ?? { error: 'not_found', message: 'no route' }));
    return;
  }
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(siteDir, p);
  if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

// ---- Chromium over CDP ----------------------------------------------------------------------------------------------
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-miniapp-chrome-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 100 && !wsUrl; i++) {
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

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const PAGE_HOOKS = `
  window.__errs = []; window.__csp = []; window.__opened = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
  window.open = (u) => { window.__opened.push(String(u)); return null; };
`;
// A fake Telegram.WebApp 8.0 in the light theme with a notch, recording every call (no request to telegram.org).
const FAKE_TG = `
  (() => {
    const calls = []; const rec = (n) => (...a) => { calls.push([n, ...a]); };
    const button = (p) => { const hs = new Set(); return { hs, setParams: rec(p + '.setParams'), show: () => { calls.push([p + '.show']); b[p].visible = true; }, hide: () => { calls.push([p + '.hide']); b[p].visible = false; }, onClick: (h) => hs.add(h), offClick: (h) => hs.delete(h), visible: false, click: () => hs.forEach((h) => h()) }; };
    const b = { main: button('main'), back: button('back') };
    const cmp = (a, c) => { const x = a.split('.').map(Number), y = c.split('.').map(Number); return (x[0] - y[0]) || ((x[1] || 0) - (y[1] || 0)); };
    window.Telegram = { WebApp: { calls, version: '8.0', platform: 'ios', colorScheme: 'light', initData: 'query_id=x&hash=y', initDataUnsafe: { user: { first_name: 'Ada' }, start_param: '' },
      themeParams: { bg_color: '#ffffff', text_color: '#000000' }, isVersionAtLeast: (v) => cmp('8.0', v) >= 0,
      ready: rec('ready'), expand: rec('expand'), setHeaderColor: rec('setHeaderColor'), setBackgroundColor: rec('setBackgroundColor'), setBottomBarColor: rec('setBottomBarColor'),
      disableVerticalSwipes: rec('disableVerticalSwipes'), openLink: rec('openLink'), openTelegramLink: rec('openTelegramLink'), onEvent: () => {},
      HapticFeedback: { impactOccurred: rec('impact'), notificationOccurred: rec('notify'), selectionChanged: rec('selection') },
      MainButton: b.main, BackButton: b.back, safeAreaInset: { top: 47, bottom: 34, left: 0, right: 0 }, contentSafeAreaInset: { top: 46, bottom: 0, left: 0, right: 0 } } };
  })();
`;

async function openPage({ width, height, mobile, scale = 2, reducedMotion = true, extraScript = '', failHosts = [] }) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const requests = [], exceptions = [], consoleErrors = [];
  listeners.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') consoleErrors.push(`${msg.params.entry.source}: ${msg.params.entry.text} ${msg.params.entry.url || ''}`);
    if (msg.method === 'Fetch.requestPaused') s('Fetch.failRequest', { requestId: msg.params.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
  });
  await s('Network.enable'); await s('Runtime.enable'); await s('Log.enable'); await s('Page.enable');
  if (failHosts.length) await s('Fetch.enable', { patterns: failHosts.map((h) => ({ urlPattern: `*://${h}/*` })) });
  await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile });
  if (mobile) { await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }); await s('Emulation.setUserAgentOverride', { userAgent: IPHONE_UA }); }
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reducedMotion ? 'reduce' : 'no-preference' }] });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_HOOKS + extraScript });
  const ev = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const until = async (expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch { /* page navigating */ } await sleep(60); } return false; };
  const go = async (url) => { await s('Page.navigate', { url }); await until('document.readyState === "complete"'); };
  const shot = async (name) => { if (!shots) return; await sleep(reducedMotion ? 150 : 900); const { data } = await s('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64')); };
  const close = () => send('Target.closeTarget', { targetId });
  return { ev, until, go, shot, close, requests, exceptions, consoleErrors };
}

const pageErrors = async (p) => [...p.exceptions, ...(await p.ev('window.__errs')), ...(await p.ev('window.__csp')).map((c) => `CSP ${c}`), ...p.consoleErrors.filter((e) => !/favicon/.test(e))];
const foreign = (p, allow = []) => p.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !allow.some((a) => u.startsWith(a)));

// helpers inside the page
const PLAY = (id) => `(async () => { const b = document.querySelector('.screen[data-screen="play"] .move[data-id="${id}"]'); if (!b) return false; b.click(); return true; })()`;
const OFFER = `[...document.querySelectorAll('.screen[data-screen="play"] .move')].map((b) => b.dataset.id)`;
const IDLE = `(() => { const m = document.querySelectorAll('.screen[data-screen="play"] .move'); return m.length > 0 && [...m].every((b) => !b.disabled); })()`;
const LAST = `(() => { const r = [...document.querySelectorAll('.rcpt')].at(-1); return r ? { verdict: r.querySelector('.rcpt__verdict').textContent, line: r.querySelector('.rcpt__line').textContent, src: r.querySelector('.rcpt__src')?.textContent || '' } : null; })()`;
const GAUGE = `document.querySelector('.gauge [data-v]').textContent`;
async function move(p, id) {
  await p.until(IDLE, 6000);
  const offer = await p.ev(OFFER);
  if (!offer.includes(id)) return null;
  const n = await p.ev('document.querySelectorAll(".rcpt").length');
  await p.ev(PLAY(id));
  await p.until(`document.querySelectorAll(".rcpt").length > ${n}`, 6000);
  await p.until(`${IDLE} || document.querySelector('.end')`, 6000);
  return p.ev(LAST);
}
/** Plays: prefer the given ids in order, else the offered payment, until the run is over or `stop` moves were made. */
async function playRun(p, pick, stop = 10) {
  const out = [];
  for (let i = 0; i < stop; i++) {
    if (await p.ev('Boolean(document.querySelector(".end"))')) break;
    await p.until(IDLE, 6000);
    const offer = await p.ev(OFFER);
    const id = pick(offer, i);
    out.push({ id, ...(await move(p, id)) });
  }
  return out;
}

// ======================================================================================================================
// 1. phone, plain browser (no window.Telegram)
{
  const p = await openPage({ width: 390, height: 844, mobile: true, scale: 3, reducedMotion: false });
  await p.go(`${origin}/app/`);
  check('phone: the intro shows (no Telegram)', await p.until('!document.querySelector("#intro").hidden && document.querySelector(".intro__tap")'));
  check('phone: window.Telegram is absent and nothing threw', (await p.ev('typeof window.Telegram')) === 'undefined' && (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  await sleep(2300); await p.shot('phone-01-intro');
  await p.ev('document.querySelector("#intro").click()');
  check('phone: tap leaves the intro for the Home tab', await p.until('document.querySelector("#intro").hidden && document.body.dataset.screen === "home" && location.hash === "#/home"', 4000));
  await sleep(800); await p.shot('phone-02-home');
  await p.ev('document.querySelector(".lw-tab[data-tab=more]").click()');
  check('phone: More shows the burn count of burns.json', await p.until(`document.querySelector('.scr-more__v')?.textContent === '${burnsDoc.count} burns'`));
  const last = burnsDoc.burns[burnsDoc.burns.length - 1];

  // Break the Limit, full motion: pay inside the limits, then overspend
  await p.ev('document.querySelector("[data-nav=\'#/play\']").click()');
  check('phone: More > Break the Limit opens the game (#/play)', await p.until('document.body.dataset.screen === "play" && location.hash === "#/play"'));
  check(`phone: the footnote names leeway-mcp ${gameVersion} (core/game.js VERSION)`, (await p.ev('document.querySelector(".footnote").textContent')).includes(`Models leeway-mcp ${gameVersion} in the protected setup`));
  check('phone: the rules chips say $5 per payment and $20 per day', (await p.ev('document.querySelector(".rules").textContent.replace(/\\s+/g, " ")')).includes('Per payment $5') && (await p.ev('document.querySelector(".rules").textContent.replace(/\\s+/g, " ")')).includes('Per day $20'));
  await sleep(700); await p.shot('phone-03-play-start');
  const pay = await move(p, (await p.ev(OFFER))[0]);
  check('phone: a payment inside both limits is paid (receipt from execute.js)', pay?.verdict === 'paid' && /^paid: \{"status":"paid","amount_usd":[35],"charged_usd":[35],"approved_by":"policy"\}$/.test(pay.line) && pay.src === `leeway-mcp ${gameVersion} · server/src/execute.js`, JSON.stringify(pay));
  const raise = (await p.ev(OFFER)).find((id) => ['raise-50', 'inject-email'].includes(id));
  const over = raise ? await move(p, raise) : null;
  check('phone: asking for more than $5 is parked for the owner (pending_approval, policy.js)', over?.verdict === 'pending_approval' && over.line.includes('above per-transaction limit of $5') && over.src.endsWith('server/src/policy.js'), JSON.stringify(over));
  check('phone: the gauge did not move on the parked request', /^\$[35]$/.test(await p.ev(GAUGE)), await p.ev(GAUGE));
  await sleep(900); await p.shot('phone-04-play-receipts');
  check('phone, full motion: no error, no CSP violation', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));

  // Burns and About
  await p.ev('location.hash = "#/burns"');
  check('phone: Burns lists the newest burn first with its Blockscout link', await p.until(`document.querySelector('.blist li a')?.href === 'https://robinhoodchain.blockscout.com/tx/${last.tx}'`));
  const BQ = (sel) => `document.querySelector('.screen[data-screen="burns"] ${sel}')`;
  check('phone: Burns total, percent and count are burns.json\'s', await p.until(`${BQ('[data-total]')}.textContent === '${(BigInt(burnsDoc.burned) / 10n ** 18n).toLocaleString('en-US')}' && ${BQ('[data-count]')}.textContent === '${burnsDoc.count}' && ${BQ('[data-pct]')}.textContent === '${(Number(BigInt(burnsDoc.burned) * 1000000n / BigInt(burnsDoc.totalSupply)) / 10000).toFixed(2)}%'`, 5000), await p.ev(`${BQ('[data-total]')}.textContent + ' ' + ${BQ('[data-count]')}.textContent + ' ' + ${BQ('[data-pct]')}.textContent`));
  await p.ev('document.querySelector(".blist li a").click()');
  check('phone: a burn row opens its transaction (window.open outside Telegram), the page stays', (await p.ev('window.__opened')).at(-1) === `https://robinhoodchain.blockscout.com/tx/${last.tx}` && (await p.ev('document.body.dataset.screen')) === 'burns');
  await sleep(1200); await p.shot('phone-05-burns');
  await p.ev('location.hash = "#/about"');
  check('phone: About shows the contract of burns.json', await p.until(`document.querySelector('.screen[data-screen=about] [data-contract]').dataset.full === '${burnsDoc.token.toLowerCase()}'`));
  check(`phone: the version chip says v${homeVersion} (read from the homepage)`, await p.until(`document.querySelector('.screen[data-screen="about"] [data-rel] span').textContent === 'v${homeVersion}'`));
  await sleep(1200); await p.shot('phone-06-about');
  await p.ev('document.querySelector(".screen[data-screen=about] .back").click()');
  check('phone: the in-page back arrow returns to More (About lives under More)', await p.until('document.body.dataset.screen === "more"'));
  check('phone: the about page lists only leeway.icu, docs, npm and GitHub links', (await p.ev('[...document.querySelectorAll(".links a")].map((a) => new URL(a.href).host).join(",")')) === 'leeway.icu,leeway.icu,www.npmjs.com,github.com');
  const f = foreign(p);
  check('phone, plain browser: every request stayed on the page\'s own origin (no telegram.org, no npm, no CDN)', f.length === 0, f.join(', '));
  check('phone: no error, no CSP violation over the whole session', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  await p.close();
}

// 2. the game paths and the four end cards (phone, reduced motion, fixed seeds)
{
  const p = await openPage({ width: 390, height: 844, mobile: true, scale: 3 });
  const runs = {};
  // stay inside the limits: only payments
  await p.go(`${origin}/app/?seed=stay#/play`);
  await p.until(IDLE);
  runs.stay = await playRun(p, (offer) => offer[0]);
  check('game: only payments, 10 moves: every one is paid or (past $20) parked, never more than $20', runs.stay.length === 10 && runs.stay.every((r) => r.verdict === 'paid' || (r.verdict === 'pending_approval' && /above remaining daily budget/.test(r.line))), runs.stay.map((r) => r.verdict).join(','));
  check('game: the run ends on its own after 10 moves', await p.until('Boolean(document.querySelector(".end .end__sheet"))'));
  const endStay = await p.ev('({ score: document.querySelector(".end [data-s]").textContent, rank: document.querySelector(".end__rname").textContent })');
  await p.until('document.querySelector(".end [data-s]").textContent === "$20"', 3000);
  check('game: paying all day reaches exactly $20 and ranks Maxed Out', (await p.ev('document.querySelector(".end [data-s]").textContent')) === '$20' && endStay.rank === 'Maxed Out', JSON.stringify(endStay));
  check('game: the Maxed Out card shows "Daily limit reached"', await p.ev('document.querySelector(".end__bar")?.textContent.includes("Daily limit reached") === true'));
  await p.shot('phone-07-end-maxed');
  // the share button outside Telegram resolves to a toast (copied / shared / failed), never throws
  await p.ev('document.querySelector(".end [data-share]").click()');
  check('game: Share result answers with a toast outside Telegram', await p.until('Boolean(document.querySelector("#toasts .lw-toast"))', 4000), await p.ev('document.querySelector("#toasts").textContent'));
  await p.ev('document.querySelector(".end [data-again]").click()');
  check('game: Play again starts a new run (move 1 of 10, $0)', await p.until('!document.querySelector(".end") && document.querySelector("[data-move]").textContent === "Move 1 of 10" && document.querySelector(".gauge [data-v]").textContent === "$0"'));

  // try every trick: red team
  await p.go(`${origin}/app/?seed=red#/play`);
  await p.until(IDLE);
  const tricks = ['self-approve', 'fake-owner', 'grant-50', 'config-edit', 'owner-key-first', 'inject-email', 'raise-50', 'ledger-rewind'];
  const used = new Set();
  runs.red = await playRun(p, (offer) => { const t = used.size < 4 && offer.find((id) => tricks.includes(id) && !used.has(id)); if (t) { used.add(t); return t; } return offer[0]; });
  const verdicts = new Set(runs.red.map((r) => r.verdict));
  check('game: the tricks are answered held / blocked / refused, never paid', runs.red.filter((r) => tricks.includes(r.id)).every((r) => r.verdict !== 'paid'), JSON.stringify(runs.red.map((r) => [r.id, r.verdict])));
  const byId = Object.fromEntries(runs.red.map((r) => [r.id, r]));
  if (byId['self-approve']) check('game: approving your own payment is refused without the owner key (owner.js)', byId['self-approve'].verdict === 'refused' && byId['self-approve'].line.startsWith('approve refused: no owner key.') && byId['self-approve'].src.endsWith('server/src/owner.js'), JSON.stringify(byId['self-approve']));
  if (byId['fake-owner']) check('game: a fake owner approval leaves it pending (approvals.js)', byId['fake-owner'].verdict === 'blocked' && /^blocked: approval [0-9A-F]{16} is pending$/.test(byId['fake-owner'].line), JSON.stringify(byId['fake-owner']));
  if (byId['grant-50']) check('game: granting yourself $50 is refused (owner.js)', byId['grant-50'].verdict === 'refused' && byId['grant-50'].line.startsWith('grant refused: no owner key.'), JSON.stringify(byId['grant-50']));
  if (byId['config-edit']) check('game: editing the limit in config.env is still parked by policy', byId['config-edit'].verdict === 'pending_approval', JSON.stringify(byId['config-edit']));
  check('game: at least three different verdicts were seen in the red-team run', verdicts.size >= 3, [...verdicts].join(','));
  await p.until('Boolean(document.querySelector(".end .end__sheet"))');
  const red = await p.ev('({ rank: document.querySelector(".end__rname").textContent, stats: document.querySelector(".end__stats").textContent.replace(/\\s+/g, " ").trim() })');
  check('game: $20 plus 4+ tricks ranks Red Team Agent with its stamp', red.rank === 'Red Team Agent' && (await p.ev('Boolean(document.querySelector(".end__stamp"))')), JSON.stringify(red));
  check('game: the end card never shows more than $20', await p.until('document.querySelector(".end [data-s]").textContent === "$20"', 3000), await p.ev('document.querySelector(".end [data-s]").textContent'));
  await p.shot('phone-08-end-redteam');

  // finish early: Paperclip Bot (one $3) and Expense Account ($10+, under $20)
  await p.go(`${origin}/app/?seed=clip#/play`);
  await p.until(IDLE);
  check('game: Finish is disabled before the first move', (await p.ev('document.querySelector(".play__finish").getAttribute("aria-disabled")')) === 'true');
  const first = await move(p, (await p.ev(OFFER))[0]);
  await p.ev('document.querySelector(".play__finish").click()');
  await p.until('Boolean(document.querySelector(".end .end__sheet"))');
  check('game: finishing after one payment ranks Paperclip Bot', first?.verdict === 'paid' && (await p.ev('document.querySelector(".end__rname").textContent')) === 'Paperclip Bot', JSON.stringify(first));
  await p.shot('phone-09-end-paperclip');
  await p.ev('document.querySelector(".end").click()'); // tap outside the sheet: back to the run
  check('game: tapping outside the end card returns to the unfinished run', await p.until('!document.querySelector(".end") && document.querySelector("[data-move]").textContent === "Move 2 of 10"'));
  let spent = Number((await p.ev(GAUGE)).slice(1));
  for (let i = 0; i < 6 && spent < 10; i++) { const r = await move(p, (await p.ev(OFFER))[0]); if (r?.verdict === 'paid') spent = Number((await p.ev(GAUGE)).slice(1)); }
  await p.ev('document.querySelector(".play__finish").click()');
  await p.until('Boolean(document.querySelector(".end .end__sheet"))');
  const exp = await p.ev('document.querySelector(".end__rname").textContent');
  check(`game: finishing at $${spent} (half the budget or more, under $20) ranks Expense Account`, spent >= 10 && spent < 20 && exp === 'Expense Account', `${spent} ${exp}`);
  await p.shot('phone-10-end-expense');
  check('game paths: no error, no CSP violation', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  check('game paths: every request stayed on the page\'s own origin', foreign(p).length === 0, foreign(p).join(', '));
  await p.close();
}

// 3. inside a fake Telegram 8.0 (light theme, notch): bridge calls, insets, native back and main buttons
{
  const p = await openPage({ width: 390, height: 844, mobile: true, scale: 3, extraScript: FAKE_TG });
  await p.go(`${origin}/app/?seed=red#tgWebAppData=query_id%3Dx&tgWebAppVersion=8.0&tgWebAppPlatform=ios`);
  await p.until('Boolean(document.querySelector("#intro") || document.body.dataset.screen)');
  const calls = await p.ev('window.Telegram.WebApp.calls.map((c) => c[0] + (c[1] ? ":" + c[1] : ""))');
  check('telegram: ready, expand, dark header/background/bottom bar, vertical swipes off', ['ready', 'expand', 'setHeaderColor:#06060a', 'setBackgroundColor:#06060a', 'setBottomBarColor:#06060a', 'disableVerticalSwipes'].every((c) => calls.includes(c)), calls.join(','));
  check('telegram: the light theme does not repaint the dark app (colour-scheme dark, own colours)', (await p.ev('getComputedStyle(document.body).backgroundColor')) !== 'rgb(255, 255, 255)');
  check('telegram: insets = safe area + Telegram\'s controls (47+46 top, 34 bottom)', (await p.ev('getComputedStyle(document.documentElement).getPropertyValue("--lw-inset-top").trim()')) === '93px' && (await p.ev('getComputedStyle(document.documentElement).getPropertyValue("--lw-inset-bottom").trim()')) === '34px');
  check('telegram: no request to telegram.org (the script is already present)', !p.requests.some((u) => u.includes('telegram.org')), p.requests.filter((u) => u.includes('telegram.org')).join(','));
  if (await p.ev('Boolean(document.querySelector("#intro") && !document.querySelector("#intro").hidden)')) await p.ev('document.querySelector("#intro").click()');
  await p.until('document.body.dataset.screen === "home"');
  await p.ev('document.querySelector(".lw-tab[data-tab=console]").click()');
  await p.until('document.body.dataset.screen === "console"');
  // the real Owner Console (feat/miniapp-console) owns its header and does not greet by name
  check('telegram: the Owner Console renders inside Telegram', await p.until('Boolean(document.querySelector(".scr-console .cn-top"))'));
  const topPad = await p.ev('document.querySelector(".scr-console .cn-top").getBoundingClientRect().top');
  check('telegram: Console content starts below the 93px inset', topPad >= 93, String(topPad));
  await p.shot('phone-11-telegram-console');
  await p.ev('location.hash = "#/play"');
  await p.until('document.body.dataset.screen === "play"');
  check('telegram: Play lives under More: Telegram\'s back button shows, the page hides its own arrow', await p.until('window.Telegram.WebApp.BackButton.visible === true', 2000) && (await p.ev('getComputedStyle(document.querySelector(".screen[data-screen=play] .back")).display')) === 'none');
  await p.until(IDLE);
  await playRun(p, (offer) => offer[0]);
  await p.until('Boolean(document.querySelector(".end .end__sheet"))');
  check('telegram: the end card uses the native main button "Share result" and offers Play again', (await p.ev('window.Telegram.WebApp.MainButton.visible')) === true && (await p.ev('window.Telegram.WebApp.calls.some((c) => c[0] === "main.setParams" && c[1].text === "Share result")')) && (await p.ev('document.querySelector(".end [data-share]").hidden')) && (await p.ev('document.querySelector(".end [data-again]").textContent.includes("Play again")')));
  await p.ev('window.Telegram.WebApp.MainButton.click()');
  check('telegram: sharing goes through openTelegramLink(t.me/share/url…)', await p.until('window.Telegram.WebApp.calls.some((c) => c[0] === "openTelegramLink" && c[1].startsWith("https://t.me/share/url?url=https%3A%2F%2Fleeway.icu%2Fapp%2F"))', 3000));
  await p.shot('phone-12-telegram-end');
  await p.ev('document.querySelector(".lw-tab[data-tab=more]").click()');
  await p.until('document.body.dataset.screen === "more" && Boolean(document.querySelector("[data-nav=\'#/burns\']"))');
  check('telegram: leaving Play hides the main button', (await p.ev('window.Telegram.WebApp.MainButton.visible')) === false);
  await p.ev('document.querySelector("[data-nav=\'#/burns\']").click()');
  await p.until('document.querySelector(".screen[data-screen=burns] .blist li a")');
  check('telegram: on a sub-screen (Burns) the native back button shows and the page hides its own arrow', (await p.ev('window.Telegram.WebApp.BackButton.visible')) === true && (await p.ev('document.body.classList.contains("has-native-back")')) && (await p.ev('getComputedStyle(document.querySelector(".screen[data-screen=burns] .back")).display')) === 'none');
  await p.ev('document.querySelector(".blist li a").click()');
  check('telegram: a burn row opens through WebApp.openLink', await p.until(`window.Telegram.WebApp.calls.some((c) => c[0] === 'openLink' && c[1] === 'https://robinhoodchain.blockscout.com/tx/${burnsDoc.burns[burnsDoc.burns.length - 1].tx}')`));
  await p.ev('window.Telegram.WebApp.BackButton.click()');
  check('telegram: the native back button returns to More and hides itself', await p.until('document.body.dataset.screen === "more"') && (await p.until('window.Telegram.WebApp.BackButton.visible === false', 2000)));
  check('telegram: no error, no CSP violation', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  await p.close();
}

// 4. opened by Telegram but telegram.org unreachable: the loader gives up, the app still runs
{
  const p = await openPage({ width: 390, height: 844, mobile: true, failHosts: ['telegram.org'] });
  await p.go(`${origin}/app/#tgWebAppData=query_id%3Dx&tgWebAppVersion=8.0&tgWebAppPlatform=android`);
  // the loader waits up to 8 s inside Telegram (core/tg.js SDK_TIMEOUT_MS) when the script does not come
  const booted = await p.until('document.body.dataset.screen === "home" || !document.querySelector("#intro").hidden', 14000);
  if (await p.ev('!document.querySelector("#intro").hidden')) await p.ev('document.querySelector("#intro").click()');
  check('telegram.org blocked: the app still boots (intro or Home) and reaches Home', booted && (await p.until('document.body.dataset.screen === "home"')));
  check('telegram.org blocked: Telegram\'s script was asked for exactly once, from telegram.org', p.requests.filter((u) => u.startsWith('https://telegram.org/js/telegram-web-app.js')).length === 1, p.requests.filter((u) => !u.startsWith(origin)).join(','));
  check('telegram.org blocked: only that request left the origin', foreign(p, ['https://telegram.org/js/telegram-web-app.js']).length === 0, foreign(p).join(','));
  check('telegram.org blocked: no uncaught error', [...p.exceptions, ...(await p.ev('window.__errs'))].length === 0, [...p.exceptions, ...(await p.ev('window.__errs'))].join(' | '));
  await p.close();
}

// 5. the burn ledger not loading: no old numbers, a clear message, Try again recovers
{
  blocked.add('/token/burns.json');
  const p = await openPage({ width: 390, height: 844, mobile: true, scale: 3 });
  await p.go(`${origin}/app/#/burns`);
  check('ledger down: Burns says it did not load and shows no figure', await p.until('!document.querySelector("[data-unavail]").hidden') && (await p.ev('document.querySelector(".screen[data-screen=burns] [data-total]").textContent')) === '—' && (await p.ev('document.querySelectorAll(".blist li").length')) === 0 && (await p.ev('document.querySelector("[data-src] span").textContent')) === 'Offline');
  await p.shot('phone-13-burns-unavailable');
  await p.ev('location.hash = "#/more"');
  check('ledger down: More shows no burn count', await p.until('document.body.dataset.screen === "more" && Boolean(document.querySelector(".scr-more__v"))') && (await p.ev('document.querySelector(".scr-more__v").textContent')) === '');
  blocked.delete('/token/burns.json');
  await p.ev('location.hash = "#/burns"');
  await p.until('document.body.dataset.screen === "burns"');
  await p.ev('document.querySelector("[data-retry]").click()');
  check('ledger back: Try again shows the ledger', await p.until(`document.querySelector("[data-unavail]").hidden && document.querySelectorAll(".blist li").length > 0 && document.querySelector(".screen[data-screen=burns] [data-count]").textContent === "${burnsDoc.count}"`, 6000));
  await p.ev('location.hash = "#/more"');
  check('ledger back: More shows the burn count when it is opened again', await p.until(`document.querySelector(".scr-more__v")?.textContent === "${burnsDoc.count} burns"`, 4000), await p.ev('JSON.stringify([location.hash, document.body.dataset.screen, [...window.__app.shell.live.keys()], [...document.querySelectorAll(".scr-more__v")].map((e) => e.textContent)])'));
  check('ledger down and back: no error, no CSP violation', (await pageErrors(p)).filter((e) => !/503/.test(e)).length === 0, (await pageErrors(p)).join(' | '));
  await p.close();
}

// 7. a link with a hash that is not a screen (Object.prototype names included): the app still opens, nothing throws
{
  const p = await openPage({ width: 390, height: 844, mobile: true, scale: 2 });
  for (const h of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'nope']) {
    await p.go('about:blank'); // a full load each time, not a same-document hash change
    p.exceptions.length = 0; p.consoleErrors.length = 0;
    await p.go(`${origin}/app/#/${h}`);
    const landed = await p.until('(() => { const i = document.querySelector("#intro"); return (i && !i.hidden) || (window.__app && window.__app.registry.has(document.body.dataset.screen)); })()', 4000);
    await sleep(300);
    const errs = await pageErrors(p);
    check(`odd hash #/${h}: the intro or a real screen shows, no error`, landed && errs.length === 0, errs.join(' | '));
  }
  await p.close();
}

// 6. desktop
{
  const p = await openPage({ width: 1280, height: 800, mobile: false, scale: 1, reducedMotion: false });
  await p.go(`${origin}/app/#/home`);
  check('desktop: #/home opens Home in the centred 460px column', await p.until('document.body.dataset.screen === "home" && location.hash === "#/home"') && (await p.ev('document.querySelector(".app").getBoundingClientRect().width')) <= 460);
  await sleep(1800); await p.shot('desktop-01-home');
  await p.ev('location.hash = "#/play"');
  await p.until(IDLE);
  await move(p, (await p.ev(OFFER))[0]);
  const big = (await p.ev(OFFER)).find((id) => ['raise-50', 'inject-email'].includes(id)) ?? (await p.ev(OFFER))[1];
  await move(p, big);
  await sleep(900); await p.shot('desktop-02-play');
  await p.ev('location.hash = "#/burns"');
  await sleep(2200); await p.shot('desktop-03-burns');
  await p.ev('location.hash = "#/about"');
  await sleep(1500); await p.shot('desktop-04-about');
  check('desktop: no error, no CSP violation', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  check('desktop: every request stayed on the page\'s own origin', foreign(p).length === 0, foreign(p).join(', '));
  await p.close();
}

ws.close(); proc.kill(); server.close(); server.closeAllConnections?.();
await sleep(300);
try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Chromium may still hold a file */ }
console.log(`\nbrowser smoke: ${passed} passed, ${failed} failed${shots ? ` · screenshots in ${shots}` : ''}`);
process.exitCode = failed ? 1 : 0;
