// Check before you pay, hands-on in headless Chromium at phone size (390x844), driven over the DevTools protocol with
// Node's own WebSocket (Node 22+, no npm package). Serves site/ on 127.0.0.1 and answers /app-api/check with the real
// route and engine (community/crew/lib/miniapp/check.mjs) on fake GoPlus, RPC and merchants: no request leaves the
// machine. Checks every verdict renders from the API's answer (stop / careful / ok, an x402 URL, a look-alike of a saved
// address, an error), the history and saved list, no CSP violation, no uncaught error, nothing outside the page's origin.
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/check/test/browser.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../../..');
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

// ---- the API: the real route and engine, fake outside world ----------------------------------------------------------
const { createCheckRoute } = await import(pathToFileURL(path.join(repoRoot, 'community/crew/lib/miniapp/check.mjs')).href);
const { FIXTURES, fixtureFetch } = await import(pathToFileURL(path.join(repoRoot, 'community/crew/test/miniapp-x402-fixtures.mjs')).href);
const fx = (name) => FIXTURES.find((x) => x[0] === name)[1];
const MERCHANTS = { 'api.example.com': fx('v1 exact USDC on base, one cent'), 'big.example.com': fx('v1 exact USDC on base, $600'), 'odd.example.com': fx('v1 batch-settlement'), 'mid.example.com': fx('v1 exact USDC on base, $5') };
const CP = (() => {
  const W = '0x5eed00000000000000000000000000000000f00d', REAL = '0x1a2b' + '3'.repeat(32) + '9f0e', P_ZERO = '0x1a2b' + 'c'.repeat(32) + '9f0e', HEAD = 22_000_000;
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad = (a) => '0x' + a.slice(2).padStart(64, '0'), word = (v) => '0x' + BigInt(v).toString(16).padStart(64, '0');
  const log = (b, from, to, v, i) => ({ address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', topics: [T, pad(from), pad(to)], data: word(v), blockNumber: '0x' + b.toString(16), transactionHash: '0x' + String(i).padStart(64, '0'), logIndex: '0x0' });
  return { W, REAL, P_ZERO, HEAD, logs: [log(HEAD - 200_000, W, REAL, 25_000_000n, 1), log(HEAD - 199_990, W, P_ZERO, 0n, 2)] };
})();
const route = createCheckRoute({
  requireSession: (req) => { if (req.headers.authorization !== 'Bearer dev') throw Object.assign(new Error('Please sign in again.'), { status: 401, code: 'no_session' }); return { sub: '1' }; },
  addressSecurity: async (a) => (a === '0x' + 'fa'.repeat(20) ? { phishing_activities: '1' } : { contract_address: '0' }),
  tokenSecurity: async () => null,
  // the linked wallet's Transfer history (counterparty-index.js): it paid REAL 25 USDC on base, then P_ZERO sent a
  // zero-value transferFrom (address poisoning); every other chain has no history
  walletsFor: async () => [CP.W],
  rpc: async (chain, m, params) => {
    if (m === 'eth_blockNumber') return '0x' + CP.HEAD.toString(16);
    if (m === 'eth_getLogs') { const q = params[0]; const f = Number(BigInt(q.fromBlock)), t = Number(BigInt(q.toBlock)); return chain !== 'base' ? [] : CP.logs.filter((l) => { const b = Number(BigInt(l.blockNumber)); return b >= f && b <= t && q.topics.every((x, i) => x == null || x === l.topics[i]); }); }
    return params[0] === '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' && chain === 'base' ? '0x6080' : '0x';
  },
  fetchImpl: (url, init) => { const f = MERCHANTS[new URL(url).host]; return f ? fixtureFetch(f)(url, init) : Promise.reject(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })); },
});
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/app-api/check') return route.handle(req, res);
  let p = decodeURIComponent(u.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(siteDir, p);
  if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

// ---- Chromium over CDP --------------------------------------------------------------------------------------------
const profile = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-check-chrome-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
const cleanup = () => { try { proc.kill(); } catch { /* gone */ } server.close(); setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* locked */ } }, 500); };
let wsUrl = null;
for (let i = 0; i < 300 && !wsUrl; i++) { await sleep(100); try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${p}`; } catch { /* not yet */ } }
if (!wsUrl) { console.error('Chromium did not start'); cleanup(); process.exit(2); }
const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seq = 0;
const pending = new Map(), listeners = [];
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { const { ok, no } = pending.get(msg.id); pending.delete(msg.id); msg.error ? no(new Error(msg.error.message)) : ok(msg.result); } else if (msg.method) for (const l of listeners) l(msg); };
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seq; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });
const HOOKS = `window.__errs = []; window.__csp = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));`;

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
await s('Page.addScriptToEvaluateOnNewDocument', { source: HOOKS });
const ev = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
const until = async (expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch { /* navigating */ } await sleep(60); } return false; };
const shot = async (name) => { if (!shots) return; await sleep(900); const { data } = await s('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64')); };
const SCR = 'document.querySelector(".scr-check")';
const checkInput = async (text) => {
  await ev(`(() => { const t = ${SCR}.querySelector('textarea'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input')); ${SCR}.querySelector('.ck-go').click(); })()`);
  await until(`${SCR}.dataset.state === 'idle' && (${SCR}.querySelector('.ck-card.is-in') || ${SCR}.querySelector('.ck-err'))`, 10000);
};
const card = () => ev(`(() => { const c = ${SCR}.querySelector('.ck-card'); if (!c) return null; return { verdict: [...c.classList].find((x) => /^ck-card--/.test(x))?.slice(9), stamp: c.querySelector('.ck-stamp').textContent, title: c.querySelector('.ck-card__title').textContent, reasons: [...c.querySelectorAll('.ck-r__t')].map((x) => x.textContent) }; })()`);
const scrollTo = (sel) => ev(`(() => { const el = ${SCR}.querySelector(${JSON.stringify(sel)}); const scr = ${SCR}; if (el) scr.scrollTop = el.offsetTop - 12; return !!el; })()`);

try {
  await s('Page.navigate', { url: `${origin}/app/screens/check/dev.html` });
  await until('document.readyState === "complete" && document.querySelector(".scr-check .ck-go")');
  await until('document.fonts.status === "loaded"');
  check('the Check screen mounts (title, input, Check button, examples)', await ev(`!!(${SCR}.querySelector('h1') && ${SCR}.querySelector('textarea') && ${SCR}.querySelectorAll('.ck-ex .ck-chip').length === 3)`));
  const pad = await ev(`(() => { const el = document.querySelector('.scr-check'); const cs = getComputedStyle(el); return [cs.paddingLeft, cs.paddingRight, el.classList.contains('screen')]; })()`);
  check('the screen keeps its side padding (mounted on the .screen section, app.css padding)', parseFloat(pad[0]) >= 16 && parseFloat(pad[1]) >= 16 && pad[2], JSON.stringify(pad));
  check('the hint follows the input', await ev(`(() => { const t = ${SCR}.querySelector('textarea'); t.value = '0x12'; t.dispatchEvent(new Event('input')); return ${SCR}.querySelector('.ck-hint').textContent === '2 of 40 hex characters'; })()`));
  await ev(`(() => { const t = ${SCR}.querySelector('textarea'); t.value = ''; t.dispatchEvent(new Event('input')); })()`);
  await shot('01-empty');

  await checkInput('0x7f367cc41522ce07553e823bf3be79a889debe1b');
  let c = await card();
  check('an OFAC-listed address: STOP card with "On the OFAC sanctions list"', c?.verdict === 'stop' && c.stamp === 'Stop' && c.reasons[0] === 'On the OFAC sanctions list', JSON.stringify(c));
  await scrollTo('.ck-out'); await shot('02-stop-ofac');
  check('long address in the card: 0x and ten 4-character groups that wrap whole (no 1-character line); the text is still the address', await ev(`(() => { const p = ${SCR}.querySelector('.ck-card__subject'); const g = [...p.querySelectorAll('.ck-grp')]; const tops = new Map(); for (const x of g) { const t = Math.round(x.getBoundingClientRect().top); tops.set(t, (tops.get(t) || '') + x.textContent); } return p.classList.contains('is-addr') && g.length === 11 && p.textContent === '0x7f367cc41522ce07553e823bf3be79a889debe1b' && [...tops.values()].every((line) => line.length >= 4); })()`));
  check('long address in the field: the last line never holds a stray few characters', await ev(`(() => { const t = ${SCR}.querySelector('textarea'); const m = document.createElement('span'); m.className = 'ck-in__field'; Object.assign(m.style, { position: 'absolute', visibility: 'hidden', width: 'auto', whiteSpace: 'pre', minHeight: '0', display: 'inline' }); m.textContent = 'x'.repeat(40); t.parentNode.append(m); const cw = m.getBoundingClientRect().width / 40; m.remove(); const n = Math.floor(t.clientWidth / cw); const L = t.value.trim().length; if (L <= n) return true; const lines = Math.ceil(L / n); return L - (lines - 1) * n >= 6 || n >= L; })()`));

  await checkInput('https://api.example.com/data');
  c = await card();
  check('an x402 URL asking one cent: OK, "Leeway would pay this on its own", options listed', c?.verdict === 'ok' && c.reasons.includes('Leeway would pay this on its own') && await ev(`${SCR}.querySelectorAll('.ck-opt').length === 1`), JSON.stringify(c));
  await scrollTo('.ck-out'); await shot('03-ok-x402');

  // save the pay-to, then check a look-alike of it
  await ev(`${SCR}.querySelector('[data-save]').click()`);
  check('Save address stores it and lists it', await until(`${SCR}.querySelectorAll('.ck-saved .ck-chip').length === 1`));
  await checkInput('0x2a7d' + '5'.repeat(32) + '2a3b');
  c = await card();
  check('a look-alike of the saved address: CAREFUL, "Look-alike address"', c?.verdict === 'careful' && c.reasons[0] === 'Look-alike address', JSON.stringify(c));
  await scrollTo('.ck-out'); await shot('04-careful-lookalike');

  await checkInput('https://big.example.com/report');
  c = await card();
  check('an x402 URL asking $600: STOP, "Leeway would refuse to pay"', c?.verdict === 'stop' && c.reasons.includes('Leeway would refuse to pay'), JSON.stringify(c));
  await ev(`${SCR}.querySelector('.ck-r__engine')?.setAttribute('open', '')`);
  await scrollTo('.ck-out'); await shot('05-stop-x402-hardcap');

  await checkInput('https://mid.example.com/report');
  c = await card();
  check('an x402 URL asking $5: OK with "Leeway would ask you first"', c?.verdict === 'ok' && c.reasons.includes('Leeway would ask you first'), JSON.stringify(c));

  await checkInput('ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=0x' + 'fa'.repeat(20) + '&uint256=1000000');
  c = await card();
  check('an EIP-681 USDC link to a phishing-flagged wallet: STOP, "Flagged by GoPlus Security"', c?.verdict === 'stop' && c.reasons.includes('Flagged by GoPlus Security'), JSON.stringify(c));
  await scrollTo('.ck-out'); await shot('06-stop-link-flagged');

  await checkInput('https://odd.example.com/x');
  c = await card();
  check('an x402 batch-settlement 402: CAREFUL, "Leeway would not pay any option"', c?.verdict === 'careful' && c.reasons.includes('Leeway would not pay any option'), JSON.stringify(c));

  await checkInput(`base:${CP.P_ZERO}`);
  c = await card();
  check('a look-alike that sent the linked wallet a zero-value transferFrom: STOP, "Address poisoning", the history named in How Leeway checked', c?.verdict === 'stop' && c.reasons[0] === 'Address poisoning' && await ev(`${SCR}.querySelector('.ck-card').textContent.includes('transfers of your wallet on base (last 7 days)')`), JSON.stringify(c));
  await scrollTo('.ck-out'); await shot('08-stop-poison-dust');
  check('reason sources in plain words: no file or RPC names under a reason; they sit in the footer under Details', await ev(`(() => { const srcs = [...${SCR}.querySelectorAll('.ck-card .ck-r__src')].map((x) => x.textContent); const det = ${SCR}.querySelector('.ck-card .ck-card__src'); return srcs.length > 0 && srcs.every((t) => !/\\.js\\b|eth_getCode|_[a-z]/.test(t)) && (!det || !det.open); })()`));

  await checkInput('not an address');
  check('junk: an inline explanation, no request', await ev(`!!${SCR}.querySelector('.ck-err')`));
  await scrollTo('.ck-hist'); await shot('07-history');
  check('history lists the checks with their verdicts', await ev(`${SCR}.querySelectorAll('.ck-hrow').length >= 6`));

  const errs = [...exceptions, ...(await ev('window.__errs')), ...(await ev('window.__csp')).map((x) => `CSP ${x}`)];
  check('no uncaught error, no unhandled rejection, no CSP violation', errs.length === 0, errs.join(' | '));
  const foreign = requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:'));
  check('no request outside the page\'s own origin', foreign.length === 0, foreign.join(', '));
  check('innerHTML never carries API text (only static icons)', (fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8').match(/\.innerHTML\s*=/g) || []).length === 1 && /t\.innerHTML = `<svg viewBox="\$\{box\}" aria-hidden="true">\$\{inner\}<\/svg>`/.test(fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8')));
} finally {
  try { await send('Target.closeTarget', { targetId }); } catch { /* closed */ }
  try { await send('Browser.close'); } catch { /* closed */ }
  cleanup();
}
console.log(`\n${passed} passed, ${failed} failed${shots ? ` · screenshots in ${shots}` : ''}`);
process.exit(failed ? 1 : 0);
