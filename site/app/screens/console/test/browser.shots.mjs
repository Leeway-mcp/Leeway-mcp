// Owner Console in headless Chromium at phone size (390x844), driven over the DevTools protocol with Node's own
// WebSocket and http (Node 22+, no npm package), like site/app/core/test/browser.smoke.mjs. Serves site/ and mounts the
// real relay (community/crew/lib/miniapp/console-relay.mjs) at /app-api/console with a test session rule
// ("Bearer dev-<id>"); a mock Leeway in this process (the phone's protocol.js machine helpers) pairs with the page.
// Checks and screenshots: welcome, the demo (inbox, detail, hold + PIN approve, swipe deny, STOP, budgets, ledger,
// history, this phone), live pairing (paste, PIN twice, the confirmation code), live inbox, approve sent then
// confirmed, relay down, Leeway offline, a WebView without WebCrypto. No CSP violation, no uncaught error, no request
// off this origin.
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/console/test/browser.shots.mjs [--shots <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const consoleDir = path.resolve(here, '..');
const siteDir = path.resolve(consoleDir, '../../..');
const repo = path.resolve(siteDir, '..');
const chrome = process.env.LEEWAY_CHROME;
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the phone's protocol file as a module for the mock Leeway (site/ has no package.json)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-console-shots-'));
fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}\n');
fs.copyFileSync(path.join(consoleDir, 'protocol.js'), path.join(tmp, 'protocol.js'));
const P = await import(pathToFileURL(path.join(tmp, 'protocol.js')).href);
const { createConsoleRelay } = await import(pathToFileURL(path.join(repo, 'community/crew/lib/miniapp/console-relay.mjs')).href);

// ---- site + relay -------------------------------------------------------------------------------------------------
const relay = createConsoleRelay({ authUser: (req) => { const m = /^Bearer dev-(\d+)$/.exec(String(req.headers.authorization || '')); return m ? { userId: m[1] } : null; }, file: null, log: () => {}, allowedOrigin: () => true, limits: { onlineMs: 4000 } });
let relayDown = false;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/app-api/')) {
    if (relayDown) { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"down"}'); return; }
    if (await relay.handle(req, res, u)) return;
    res.writeHead(404); res.end(); return;
  }
  let p = decodeURIComponent(u.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(siteDir, p);
  if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const DEV = `${origin}/app/screens/console/dev/dev.html`;

// ---- Chromium over CDP --------------------------------------------------------------------------------------------
// Chrome (not Leeway) gets the real USERPROFILE back: with a scratch one it refuses remote debugging on Windows; its
// data stays in the throwaway --user-data-dir below. HOME, APPDATA, TEMP and the rest stay as the test run set them.
const chromeEnv = { ...process.env, ...(process.platform === 'win32' && { USERPROFILE: os.userInfo().homedir }) };
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-console-chrome-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore', env: chromeEnv });
const stopChrome = () => { try { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); else proc.kill(); } catch { /* gone */ } };
let wsUrl = null;
for (let i = 0; i < 300 && !wsUrl; i++) { await sleep(100); try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${p}`; } catch { /* not yet */ } }
if (!wsUrl) { console.error('Chromium did not start'); stopChrome(); process.exit(2); }
const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seqId = 0;
const pending = new Map(), listeners = [];
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { const { ok, no } = pending.get(msg.id); pending.delete(msg.id); msg.error ? no(new Error(msg.error.message)) : ok(msg.result); } else if (msg.method) for (const l of listeners) l(msg); };
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seqId; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });
const HOOKS = `window.__errs = []; window.__csp = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));`;

async function openPage({ extra = '' } = {}) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const requests = [];
  listeners.push((msg) => { if (msg.sessionId === sessionId && msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url); });
  await s('Network.enable'); await s('Runtime.enable'); await s('Page.enable');
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: HOOKS + extra });
  const ev = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const until = async (expr, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch { /* navigating */ } await sleep(60); } return false; };
  const go = async (url) => { await s('Page.navigate', { url }); await until('document.readyState === "complete"'); await until('!!window.__console', 5000); };
  const shot = async (name) => { if (!shots) return; await sleep(450); const { data } = await s('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64')); };
  const center = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const press = async (sel, holdMs = 0) => {
    const c = await center(sel); if (!c) throw new Error(`no ${sel}`);
    await sleep(80);
    const c2 = await center(sel);
    await s('Input.dispatchMouseEvent', { type: 'mousePressed', x: c2.x, y: c2.y, button: 'left', clickCount: 1 });
    if (holdMs) await sleep(holdMs);
    await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c2.x, y: c2.y, button: 'left', clickCount: 1 });
  };
  const drag = async (sel, dx) => {
    const c = await center(sel); await sleep(80);
    await s('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 12; i++) { await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x + (dx * i) / 12, y: c.y + i * 0.4, button: 'left', buttons: 1 }); await sleep(16); }
    await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x + dx, y: c.y + 5, button: 'left', clickCount: 1 });
  };
  const type = async (digits) => { for (const d of digits) { await s('Input.dispatchKeyEvent', { type: 'keyDown', key: d, text: d }); await s('Input.dispatchKeyEvent', { type: 'keyUp', key: d }); await sleep(30); } };
  const clickText = (text) => ev(`(() => { const b = [...document.querySelectorAll('button, [role=button]')].find((x) => x.textContent.trim().includes(${JSON.stringify(text)})); if (!b) return false; b.click(); return true; })()`);
  const close = () => send('Target.closeTarget', { targetId });
  return { s, ev, until, go, shot, press, drag, type, clickText, close, requests };
}
const health = async (pg, name) => {
  const errs = await pg.ev('window.__errs'), csp = await pg.ev('window.__csp');
  check(`${name}: no uncaught error`, errs.length === 0, errs.join(' | '));
  check(`${name}: no CSP violation`, csp.length === 0, csp.join(' | '));
  const off = pg.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && u !== 'about:blank');
  check(`${name}: no request leaves the origin`, off.length === 0, off.join(' '));
};

try {
  // ---- welcome + demo ---------------------------------------------------------------------------------------------
  const pg = await openPage();
  await pg.go(DEV);
  check('welcome: shown with no pairing', await pg.until('document.querySelector(".cn-welcome") && document.body.textContent.includes("Pair with my Leeway")'));
  await pg.shot('01-welcome');
  await pg.clickText('Try the demo');
  check('demo: the inbox fills from the simulated Leeway', await pg.until('document.querySelectorAll(".cn-appr").length >= 2', 8000));
  check('demo: clearly labelled Demo', await pg.ev('document.querySelector(".cn-demo")?.textContent.includes("simulated Leeway") && document.querySelector(".cn-pill--demo")?.textContent === "Demo"'));
  await pg.ev('document.querySelector(".cn-scroll").scrollTop = 0');
  await pg.shot('02-demo-home');
  await pg.ev('document.querySelector(".cn-scroll").scrollTop = 99999');
  await pg.shot('03-demo-home-tiles');
  await pg.ev('document.querySelector(".cn-scroll").scrollTop = 0');
  // detail
  await pg.press('.cn-appr');
  check('detail: the CLI lines (Value, Chain, Why held, Expires)', await pg.until('[...document.querySelectorAll(".cn-line dt")].map((x) => x.textContent).join("|").match(/Value.*Chain.*Why held.*Expires/)'));
  await pg.shot('04-demo-detail');
  // hold to approve -> PIN
  await pg.press('.cn-hold', 1100);
  check('hold to approve opens the PIN pad', await pg.until('!!document.querySelector(".cn-sheet .cn-pin")'));
  await pg.type('2468');
  await pg.shot('05-demo-pin');
  await pg.type('10');
  await pg.ev('document.querySelector(".cn-pin__ok").click()');
  check('approve: sent, then confirmed by the simulated Leeway (signed result)', await pg.until('document.querySelector(".cn-toast")?.textContent.includes("Approved. Confirmed")', 8000));
  check('approve: the request leaves the inbox', await pg.until('document.querySelectorAll(".cn-appr").length === 1', 6000));
  await pg.shot('06-demo-approved');
  // swipe left = deny
  await pg.drag('.cn-appr', -150);
  check('swipe left opens the deny sheet', await pg.until('!!document.querySelector(".cn-sheet .cn-confirm") && document.querySelector(".cn-sheet h3").textContent === "Deny it?"'));
  await pg.shot('07-demo-swipe-deny');
  await pg.clickText('Deny this request');
  check('deny: confirmed (no PIN needed)', await pg.until('document.querySelector(".cn-toast")?.textContent.includes("Denied. Confirmed")', 8000));
  // wait for the third request (arrives after 9 s, can_approve false)
  check('a new request arrives on its own (deny-only, above the cap)', await pg.until('document.querySelector(".cn-appr.is-denyonly")', 12000));
  await pg.shot('08-demo-new-request');
  // STOP
  await pg.press('.cn-stop');
  check('STOP opens the confirm sheet with hold', await pg.until('!!document.querySelector(".cn-sheet--stop .cn-hold--stop")'));
  await pg.shot('09-demo-stop-sheet');
  await pg.press('.cn-hold--stop', 1500);
  check('STOP: "sent, not confirmed yet" with the fallbacks, until the answer', await pg.until('document.body.textContent.includes("STOP sent, not confirmed yet") || !!document.querySelector(".cn-stopped")', 3000));
  check('STOP: confirmed, the state shows spending stopped', await pg.until('!!document.querySelector(".cn-stopped")', 8000));
  await pg.ev('document.querySelector(".cn-scroll").scrollTop = 0');
  await pg.shot('10-demo-stopped');
  // the other views
  for (const [tile, name, test] of [['Budgets', '11-demo-budgets', '.cn-stats'], ['Ledger', '12-demo-ledger', '.cn-ledger'], ['History', '13-demo-history', '.cn-hist'], ['This phone', '14-demo-device', '.cn-dev']]) {
    await pg.ev('window.__console.back(); window.__console.back();');
    await pg.ev('document.querySelector(".cn-scroll").scrollTop = 99999');
    await pg.clickText(tile);
    check(`${tile}: renders`, await pg.until(`!!document.querySelector(${JSON.stringify(test)})`));
    await pg.shot(name);
  }
  await health(pg, 'demo');
  await pg.close();

  // ---- live: pairing with a mock Leeway through the relay ---------------------------------------------------------
  const machine = await P.newKeys({ extractable: true });
  const pair = P.randomB64u(16), secret = P.random(16), mbox = P.randomB64u(16), tok = P.randomB64u(32);
  const tokenHash = (await import('node:crypto')).createHash('sha256').update(tok, 'utf8').digest('hex');
  const rc = async (method, p, body) => { const r = await fetch(`${origin}/app-api/console/v1${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, ...(body && { body: JSON.stringify(body) }) }); return r.json(); };
  await rc('POST', '/pair/open', { pair, mbox, tokenHash, exp: Date.now() + 9 * 60_000 });
  const str = P.pairingString({ pair, P: secret, machine });
  // ---- pairing by QR inside Telegram (no startapp link): the scanner is offered first, other codes keep it open ----
  {
    const FAKE_TG = `window.Telegram = { WebApp: { initData: 'query_id=x&hash=y', platform: 'ios', version: '8.0', isVersionAtLeast: (v) => Number(v) <= 8,
      showScanQrPopup: (p, cb) => { window.__scan = { text: p.text, cb }; }, closeScanQrPopup: () => { window.__scanClosed = true; },
      HapticFeedback: { impactOccurred() {}, notificationOccurred() {}, selectionChanged() {} } } };`;
    const tgp = await openPage({ extra: FAKE_TG });
    await tgp.go(`${DEV}?api=1&user=1002`);
    await tgp.clickText('Pair with my Leeway');
    check('pair in Telegram: "Scan QR code" is offered first', await tgp.until('document.querySelector(".cn-cta .cn-btn")?.dataset.scan === ""'));
    await tgp.ev('document.querySelector("[data-scan]").click()');
    check('pair in Telegram: the button opens Telegram\'s scanner', await tgp.until('!!window.__scan'));
    check('pair in Telegram: a QR without a pairing string keeps the scanner open', (await tgp.ev('window.__scan.cb("https://leeway.icu/")')) === false && (await tgp.ev('window.__scan.cb("lc1_short")')) === false);
    check('pair in Telegram: a scanned lc1_ string closes the scanner and is checked like a pasted one (PIN step)', (await tgp.ev(`window.__scan.cb(${JSON.stringify(`https://t.me/LeewayProBot/app?startapp=${str}`)})`)) === true && await tgp.until('!!document.querySelector(".cn-pin") && document.querySelector(".cn-pairm code")'));
    await tgp.close();
    const brw = await openPage();
    await brw.go(`${DEV}?api=1&user=1003`);
    await brw.clickText('Pair with my Leeway');
    check('pair in a browser: no scanner, paste only', await brw.until('!!document.querySelector("textarea.cn-input")') && !(await brw.ev('!!document.querySelector("[data-scan]")')));
    await brw.close();
  }
  const live = await openPage();
  await live.go(`${DEV}?api=1&user=1001`);
  await live.clickText('Pair with my Leeway');
  check('pair: the paste step', await live.until('!!document.querySelector("textarea.cn-input")'));
  await live.shot('15-pair-paste');
  await live.ev(`document.querySelector("textarea.cn-input").value = ${JSON.stringify(str)}`);
  await live.clickText('Continue');
  check('pair: the machine is recognised, PIN step', await live.until('!!document.querySelector(".cn-pin") && document.querySelector(".cn-pairm code")'));
  await live.type('4829');
  await live.shot('16-pair-pin');
  await live.type('13'); await live.ev('document.querySelector(".cn-pin__ok").click()');
  check('pair: PIN typed again', await live.until('document.querySelector(".cn-pin__title")?.textContent === "Type it again"'));
  await live.type('482913'); await live.ev('document.querySelector(".cn-pin__ok").click()');
  check('pair: the confirmation code shows', await live.until('!!document.querySelector(".cn-bigcode")', 15000));
  const code = await live.ev('document.querySelector(".cn-bigcode").textContent');
  await live.shot('17-pair-code');
  // the mock Leeway reads the hello, checks the code the owner "types", answers
  let hello = null, cursor = null;
  for (let i = 0; i < 20 && !hello; i++) { const r = await rc('GET', `/m/${mbox}/inbox?wait=1${cursor ? `&after=${cursor}` : ''}`); cursor = r.cursor || cursor; hello = r.items.map((x) => x.env).find((e) => e.kind === 'pair-hello') || null; }
  const h = await P.machineOpen(machine, hello, { pair });
  const dev = { id: hello.from, signPub: h.body.signPub, boxPub: h.body.boxPub, pinKey: h.body.pinKey, label: h.body.label };
  const want = await P.confirmationCode({ pair, P: secret, machine }, dev);
  check('pair: the terminal computes the same code as the phone shows', want === code, `${want} vs ${code}`);
  let seq = 0;
  const now = Date.now();
  const pendingList = [
    { id: 'A1B2C3D4E5F60718', kind: 'tx', chain: 'base', summary: 'Send 40 USDC to 0x2Be1…77c0 for "monthly API credits"', value_usd: 40, counterparty: '0x2Be1c0a7D4e5F6a7b8C9d0E1f2A3b4C5d6E777c0', reasons: ['$40.00 is above the per-payment limit of $25.00'], details: { out: [{ amount: '40', symbol: 'USDC', value_usd: 40 }], warnings: [], risk: null }, agent_id: 'billing', agent_name: 'Billing agent', created_at: new Date(now - 60_000).toISOString(), expires_at: new Date(now + 13 * 60_000).toISOString(), params_hash: 'ab'.repeat(32), c: 'cd'.repeat(16), can_approve: true, why_not: null },
  ];
  const stateBody = (pend) => ({ kind: 'state', generated_at: Date.now(), machine: { id: machine.id, label: 'Studio laptop' }, console: { mode: 'full', approve_max_usd: null, use_min: 15, device: { id: dev.id, label: dev.label }, pin_tries_left: 5 }, stop: null, ledger: { ok: true, entries: 311, error: null }, trust: { label: 'confirmed', probation: false }, today: { spent_usd: 18.25, left_usd: 81.75, daily_limit_usd: 100, per_tx_limit_usd: 25, count: 3 }, sessions: [], pending: pend, recent: [] });
  const sealTo = (kind, body) => P.seal(machine, dev, kind, body, { seq: ++seq, exp: Date.now() + (kind === 'state' ? 86_400_000 : 3_600_000) });
  await rc('POST', `/m/${mbox}/outbox`, { env: await sealTo('result', { ref: hello.n, kind: 'pair', ok: true, code: 'ok', message: 'paired' }) });
  await rc('PUT', `/m/${mbox}/state`, { env: await sealTo('state', stateBody(pendingList)) });
  check('live: paired, the inbox shows the machine\'s request', await live.until('document.querySelectorAll(".cn-appr").length === 1 && document.querySelector(".cn-pill--live")', 15000));
  await live.shot('18-live-home');
  // approve: the phone sends, the mock has not answered yet
  await live.press('.cn-appr');
  await live.until('!!document.querySelector(".cn-hold")');
  await live.press('.cn-hold', 1000);
  await live.until('!!document.querySelector(".cn-sheet .cn-pin")');
  await live.type('482913'); await live.ev('document.querySelector(".cn-pin__ok").click()');
  check('live: sent, shown as not confirmed yet', await live.until('document.body.textContent.includes("sent, not confirmed yet")', 10000));
  await live.shot('19-live-sent-waiting');
  let cmd = null;
  for (let i = 0; i < 20 && !cmd; i++) { const r = await rc('GET', `/m/${mbox}/inbox?wait=1${cursor ? `&after=${cursor}` : ''}`); cursor = r.cursor || cursor; cmd = r.items.map((x) => x.env).find((e) => e.kind === 'decision') || null; }
  const o = await P.machineOpen(machine, cmd, { devices: new Map([[dev.id, dev]]) });
  check('live: the decision verifies on the machine (signature + PIN tag)', (await P.machineCheckDecision(o.dev, cmd, o.body)) === 'ok');
  check('live: it names the request, its params hash and content digest', o.body.d.approval === pendingList[0].id && o.body.d.paramsHash === pendingList[0].params_hash && o.body.d.c === pendingList[0].c && typeof o.body.d.useBy === 'string');
  await rc('POST', `/m/${mbox}/outbox`, { env: await sealTo('result', { ref: cmd.n, kind: 'decision', ok: true, code: 'ok', message: 'approved', approval: { id: pendingList[0].id, status: 'approved' } }) });
  await rc('PUT', `/m/${mbox}/state`, { env: await sealTo('state', stateBody([])) });
  check('live: confirmed by the Leeway, inbox empty', await live.until('document.querySelector(".cn-empty") && document.body.textContent.includes("Nothing is waiting")', 15000));
  await live.shot('20-live-confirmed-empty');
  // Leeway offline: the mock stops calling the relay (online window 4 s in this test)
  check('live: Leeway offline is shown when the machine stops polling', await live.until('document.body.textContent.includes("Your Leeway is offline")', 20000));
  await live.ev('document.querySelector(".cn-scroll").scrollTop = 0');
  await live.shot('21-live-leeway-offline');
  // relay down
  relayDown = true;
  check('live: relay down is shown, with what still works', await live.until('document.body.textContent.includes("The relay does not answer")', 20000));
  await live.ev('document.querySelector(".cn-scroll").scrollTop = 0');
  await live.shot('22-live-relay-down');
  relayDown = false;
  await health(live, 'live');
  await live.close();

  // ---- a WebView without WebCrypto -----------------------------------------------------------------------------------
  const old = await openPage({ extra: 'try { Object.defineProperty(window.crypto, "subtle", { value: undefined }); } catch (e) {}' });
  await old.go(DEV);
  check('no WebCrypto: says so, nothing breaks', await old.until('document.body.textContent.includes("can\'t hold a console key")'));
  await old.shot('23-unsupported');
  await old.close();
} finally {
  try { ws.close(); } catch { /* */ }
  stopChrome();
  await sleep(300);
  server.close(); relay.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* chrome may hold it a moment */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
}
console.log(`\nconsole browser: ${passed} passed, ${failed} failed${shots ? ` · shots in ${shots}` : ''}`);
process.exitCode = failed ? 1 : 0;
