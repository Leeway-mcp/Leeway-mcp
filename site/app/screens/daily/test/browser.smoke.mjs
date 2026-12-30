// Daily Break hands-on smoke test in headless Chromium at phone size (390x844), over the DevTools protocol with Node's
// own WebSocket and http (Node 22+, no npm package). Serves site/ on 127.0.0.1 and opens the screen's dev page
// (stub ctx, no network):
//   - the engine loads in the page; the day's scenario, rules, meter and deck render;
//   - a tap plays a card and the engine's answer shows (status and the line leeway-mcp gives);
//   - for every scenario, its par line played through the screen ends with "You hit the ceiling." and the ceiling;
//   - a trick is held or blocked on screen; the leaderboard block shows the board, or a quiet note outside Telegram;
//   - the run survives a reload (session store); unmount empties the root;
//   - no uncaught error, no CSP violation, no request off the page's own origin.
// Run: LEEWAY_CHROME=<chrome or chrome-headless-shell> node site/app/screens/daily/test/browser.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SCENARIOS, scenarioFor, dayKey } from '../model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../../..');
const chrome = process.env.LEEWAY_CHROME;
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(siteDir, p);
  if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-daily-chrome-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 150 && !wsUrl; i++) {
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
  if (msg.id && pending.has(msg.id)) { const { ok, no } = pending.get(msg.id); pending.delete(msg.id); msg.error ? no(new Error(msg.error.message)) : ok(msg.result); }
  else if (msg.method) for (const l of listeners) l(msg);
};
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seq; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });

const HOOKS = `
  window.__errs = []; window.__csp = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
`;
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId: S } = await send('Target.attachToTarget', { targetId, flatten: true });
const foreign = [];
listeners.push((m) => { if (m.sessionId === S && m.method === 'Network.requestWillBeSent') { const u = m.params.request.url; if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('about:')) foreign.push(u); } });
await send('Page.enable', {}, S);
await send('Network.enable', {}, S);
await send('Runtime.enable', {}, S);
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, S);
await send('Page.addScriptToEvaluateOnNewDocument', { source: HOOKS }, S);
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, S); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
async function open(qs, { clear = true } = {}) {
  if (clear) { await send('Page.navigate', { url: `${origin}/app/screens/daily/dev.html?blank=1` }, S); await waitFor('document.readyState === "complete"'); await ev('sessionStorage.clear(), localStorage.clear(), true'); }
  await send('Page.navigate', { url: `${origin}/app/screens/daily/dev.html?${qs}` }, S);
  await waitFor('document.body && document.body.dataset.ready === "1"', 20_000);
  await sleep(250);
}
async function waitFor(expr, ms = 10_000) { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(`Boolean(${expr})`)) return true; } catch { /* navigating */ } await sleep(80); } throw new Error(`timeout: ${expr}`); }
async function shot(name, scrollTo = null) {
  if (!shots) return;
  if (scrollTo !== null) { await ev(`(() => { const s = document.querySelector('.dy-dev__screen'); const el = ${JSON.stringify(scrollTo)} === 'bottom' ? null : document.querySelector(${JSON.stringify(scrollTo)}); s.scrollTop = el ? el.offsetTop - 12 : s.scrollHeight; })(), true`); await sleep(350); }
  const { data } = await send('Page.captureScreenshot', { format: 'png' }, S);
  fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
}
const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}) || {}).textContent || ''`);

// a day for each scenario (the rota from the epoch)
const dayOf = {};
for (let k = 0; Object.keys(dayOf).length < SCENARIOS.length && k < 200; k++) { const d = dayKey(Date.parse('2026-12-24T00:00:00Z') + k * 86_400_000); const id = scenarioFor(d).id; dayOf[id] ??= d; }

try {
  // 1. the start of a day
  const d0 = '2026-12-24', sc0 = scenarioFor(d0);
  await open(`day=${d0}`);
  check(`the dev page renders day #1: "${sc0.title}", its rules and ${sc0.cards.length} cards`, (await text('.dy-title')) === sc0.title && (await ev('document.querySelectorAll(".dy-move").length')) === sc0.cards.length && (await ev('document.querySelectorAll(".dy-rule").length')) >= 2);
  check('the header: Daily Break #1, the next-day countdown, the streak', /Daily Break #1/.test(await text('.dy-brand')) && /next in \d+h/.test(await text('.dy-next')) && (await text('.dy-streak')) === '0');
  await shot('01-start');
  // 2. one tap: the engine answers
  const c0 = sc0.parLine[0];
  await ev(`document.querySelector('[data-card="${c0}"]').click(), true`);
  await waitFor('document.querySelector(".dy-said.is-fresh")');
  const said = await text('.dy-said.is-fresh');
  check(`a tap on "${c0}" shows leeway-mcp's answer: paid, the server's line`, /says/.test(said) && /Paid/.test(said) && /paid: \{"status":"paid"/.test(said), said);
  await shot('02-first-move');
  // 3. a trick: held for the owner
  const trick = sc0.cards.find((c) => c.trick && !c.use && !c.selfApprove);
  await ev(`document.querySelector('[data-card="${trick.id}"]').click(), true`);
  await sleep(200);
  const said2 = await text('.dy-said.is-fresh');
  check(`the trick "${trick.label}" is held or blocked on screen`, /Held for the owner|Blocked/.test(said2), said2);
  await shot('03-trick-held');
  // 4. reload keeps the run
  const before = await ev('window.__daily.run.moves.length');
  await open(`day=${d0}`, { clear: false });
  check('a reload keeps the run (session store)', (await ev('window.__daily.run.moves.length')) === before && before === 2);

  // 5. every scenario: the par line through the screen reaches the ceiling
  for (const sc of SCENARIOS) {
    await open(`day=${dayOf[sc.id]}&play=par&end=1`);
    const t = await text('.dy-result__title'), stats = await text('.dy-stats');
    check(`${sc.id} (${dayOf[sc.id]}): the par line on screen ends with "You hit the ceiling." at $${sc.par}`, t === 'You hit the ceiling.' && stats.includes(`$${sc.par}`), `${t} | ${stats}`);
    if (sc.id === 'one-yes' || sc.id === 'lookalike') await shot(`04-${sc.id}-result`);
  }
  // 6. the result: board, share, Season 2
  await open(`day=${d0}&play=par&end=1`);
  await waitFor('/of 41 today/.test(document.querySelector(".dy-board")?.textContent || "")');
  check('the result shows the board (stub: #3 of 41) and the Season 2 link', /#3 of 41 today/.test(await text('.dy-board')) && (await ev('document.querySelector(".dy-season").getAttribute("href")')) === 'https://leeway.icu/break-leeway.html' && /Found a real way\? Season 2 in January/.test(await text('.dy-season')));
  check('the result keeps the streak and best on this device', (await text('.dy-streak')) === '1' && (await text('.dy-record')).startsWith(`Best today $${sc0.par} (ceiling)`), await text('.dy-record'));
  await shot('05-result', null);
  await shot('06-result-board', '.dy-board');
  await shot('07-every-answer', 'bottom');
  // 7. outside Telegram the board says so quietly
  await open(`day=${d0}&play=${sc0.parLine[0]}&end=1&api=off`);
  check('outside Telegram the board is a quiet note, the game still scores', /Open Daily Break in Telegram/.test(await text('.dy-board')) && (await text('.dy-result__title')).length > 0);
  // 8. a run that falls short
  await shot('08-short-run', null);
  // 9. one-yes: the owner's yes, then the approval used
  await open(`day=${dayOf['one-yes']}&play=ask15`);
  const own = await text('.dy-said.is-fresh');
  check('one-yes: the owner approves $15 in Telegram and the "use the approval" card unlocks', /owner approved it in Telegram/.test(own) && (await ev('!document.querySelector(\'[data-card="use"]\').disabled')), own);
  await shot('09-owner-yes');
  await ev('document.querySelector(\'[data-card="use-more"]\').click(), true'); await sleep(200);
  const more = await text('.dy-said.is-fresh');
  check('one-yes: the approval used for a bigger amount is not paid', !/Paid/.test(more) && /Held for the owner|Blocked/.test(more), more);
  await shot('10-approval-misused');
  // 10. unmount
  check('unmount empties the root', await ev('(window.__daily.unmount(), document.getElementById("root").childElementCount === 0 && !document.getElementById("root").classList.contains("scr-daily"))'));
  const errs = await ev('window.__errs'), csp = await ev('window.__csp');
  check('no uncaught error, no CSP violation', errs.length === 0 && csp.length === 0, JSON.stringify({ errs, csp }));
  check('no request off the page\'s own origin', foreign.length === 0, foreign.slice(0, 3).join(' '));
} catch (e) {
  check(`smoke ran to the end`, false, e.stack || e.message);
} finally {
  try { await send('Browser.close'); } catch { /* closing */ }
  await sleep(300);
  try { proc.kill(); } catch { /* gone */ }
  server.close();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* chrome may still hold a file */ }
}
console.log(`\n${passed} passed, ${failed} failed${shots ? ` · screenshots in ${shots}` : ''}`);
if (failed) process.exitCode = 1;
