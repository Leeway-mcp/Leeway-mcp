// Owner Console in headless Chromium at phone size (390x844), driven over the DevTools protocol with Node's own
// WebSocket and http (Node 22+, no npm package), like site/app/core/test/browser.smoke.mjs. Serves site/ and mounts the
// real relay (community/crew/lib/miniapp/console-relay.mjs) at /app-api/console with a test session rule
// ("Bearer dev-<id>"); a mock Leeway in this process (the phone's protocol.js machine helpers) pairs with the page.
// Checks and screenshots: welcome, the demo (inbox, detail, hold + PIN approve, swipe deny, STOP, budgets, ledger,
// history, this phone), live pairing string v2 / exchange v3 (paste, the machine key to compare, commit, Leeway's nonce,
// reveal, the phone's code, the terminal's code typed into the phone (a wrong one first), the PIN chosen after both codes,
// pair-confirm, Leeway's answer to it), live inbox with the machine chip, approve sent then confirmed, a STOP confirmed and
// an earlier answer that confirms nothing (hands-on review F4), relay down, Leeway offline, a pairing link while a console
// exists ("Add another machine?") that turns out to be a phishing machine (F1), a WebView without WebCrypto. Hands-on
// review v3: a second machine paired beside the first (N1: which one to show, both on home with their STOP, a STOP to
// the machine not shown, "Stop all", the choice kept by a new session), 50 pending requests and "+7 more" (N2), the
// console running beside a pairing and a pairing nobody answers, also one built from this phone's own machine keys (N3),
// the current machine named by its label (N4), the code2 warning and the full fingerprint (N5). No CSP violation, no
// uncaught error, no request off this origin.
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/console/test/browser.shots.mjs [--shots <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SINCE_ON_NPM } from '../../../core/versions.js';
import { HIT } from '../../../shell/test/_browser.mjs'; // review 18ba F13: the shared tap-area probe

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
// Chrome runs with the scratch USERPROFILE the test run set (on Windows it needs AppData\Local and AppData\Roaming in it,
// made here when missing); without a scratch one set, the real profile folder is left alone. Its data stays in the
// throwaway --user-data-dir below.
if (process.platform === 'win32' && process.env.USERPROFILE && path.resolve(process.env.USERPROFILE) !== path.resolve(os.userInfo().homedir)) for (const d of ['AppData/Local', 'AppData/Roaming']) fs.mkdirSync(path.join(process.env.USERPROFILE, d), { recursive: true });
const chromeEnv = { ...process.env };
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
  check('welcome: one way in to try it ("Try it now"), no opt-in footnote', await pg.ev('[...document.querySelectorAll(".cn-welcome button")].filter((b) => /Try it now|Offline preview|demo agent/.test(b.textContent)).length === 1 && !document.body.textContent.includes("unless you turn it on")'));
  check('F12: outside Telegram "Try it now" (No install) is the gold first button; pairing is second, not gold, and opens in Telegram on the pairing step', await pg.ev(`(() => { const b = [...document.querySelectorAll('.cn-welcome .cn-cta > button')]; return b.length === 2 && b[0].classList.contains('cn-try') && b[0].classList.contains('cn-btn--gold') && /Try it now/.test(b[0].textContent) && /No install/.test(b[0].textContent) && b[1].classList.contains('cn-pairbtn') && !b[1].classList.contains('cn-btn--gold') && /Opens in Telegram/.test(b[1].textContent) && b[1].dataset.link === 'https://t.me/LeewayProBot/app?startapp=console__pair'; })()`));
  await pg.shot('01b-welcome-browser');
  await pg.clickText('Try it now');
  check('Try it now (outside Telegram): "Open in Telegram" for the live demo (a t.me link), the sample second', await pg.until('!!document.querySelector(".cn-trysheet")') && (await pg.ev('(() => { const b = [...document.querySelectorAll(".cn-trysheet button")]; return b[0]?.textContent.includes("Open in Telegram") && /^https:\\/\\/t\\.me\\/LeewayProBot\\/app\\?startapp=console__live-demo$/.test(b[0].dataset.link || "") && b[1]?.textContent.includes("look at a sample"); })()')));
  await pg.shot('01b-try-choice');
  await pg.clickText('look at a sample');
  check('demo: the inbox fills from the simulated Leeway', await pg.until('document.querySelectorAll(".cn-appr").length >= 2', 8000));
  check('demo: clearly labelled Demo', await pg.ev('document.querySelector(".cn-demo")?.textContent.includes("simulated Leeway") && document.querySelector(".cn-pill--demo")?.textContent === "Demo"'));
  check('F7: the risk chip is the short tag ("new recipient"), never cut with an ellipsis', await pg.ev('(() => { const c = [...document.querySelectorAll(".cn-chip--risk")]; return c.length > 0 && c.every((x) => !x.textContent.includes("\u2026") && x.scrollWidth <= x.clientWidth + 1) && c.some((x) => x.textContent === "new recipient"); })()'), await pg.ev('[...document.querySelectorAll(".cn-chip--risk")].map((x) => x.textContent).join(" | ")'));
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
  const holdAt = await pg.ev('(() => { const e = document.querySelector(".cn-hold"); if (!e) return null; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
  await pg.press('.cn-hold', 1100);
  check('hold to approve opens the PIN pad', await pg.until('!!document.querySelector(".cn-sheet .cn-pin")'), await pg.ev(`(() => { const p = ${JSON.stringify(holdAt)}; const at = p && document.elementFromPoint(p.x, p.y); return JSON.stringify({ holdAt: p, at: at ? at.className || at.tagName : null, hold: !!document.querySelector('.cn-hold'), holdNow: (() => { const r = document.querySelector('.cn-hold')?.getBoundingClientRect(); return r ? [Math.round(r.top), Math.round(r.bottom)] : null; })(), sheets: document.querySelectorAll('.cn-sheet').length, toast: document.querySelector('.cn-toast')?.textContent || null, vh: innerHeight }); })()`));
  check('demo: the PIN pad names the demo PIN (the offline preview only)', await pg.until('(document.querySelector(".cn-sheet .cn-pin")?.textContent || "").includes("Demo PIN: 246810")'));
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
    if (tile === 'Budgets') check('F7: budgets show no session id, and the per-payment maximum is labelled', await pg.ev('(() => { const t = [...document.querySelectorAll(".cn-sess")].map((x) => x.innerText).join(" "); return t.length > 0 && !/S-demo|\\bS-[a-z0-9]/i.test(t) && /max \\$[\\d.]+ per payment/.test(t); })()'), await pg.ev('[...document.querySelectorAll(".cn-sess")].map((x) => x.innerText).join(" | ")'));
    await pg.shot(name);
  }
  await health(pg, 'demo');
  await pg.close();

  // ---- live: pairing (exchange v3) with a mock Leeway through the relay ------------------------------------------
  const machine = await P.newKeys({ extractable: true });
  const pair = P.randomB64u(16), mbox = P.randomB64u(16), tok = P.randomB64u(32);
  const sha = async (t) => (await import('node:crypto')).createHash('sha256').update(t, 'utf8').digest('hex');
  const rcFor = (token) => async (method, p, body) => { const r = await fetch(`${origin}/app-api/console/v1${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body && { body: JSON.stringify(body) }) }); return r.json(); };
  const rc = rcFor(tok);
  await rc('POST', '/pair/open', { pair, mbox, tokenHash: await sha(tok), exp: Date.now() + 9 * 60_000 });
  const str = P.pairingString({ pair, machine }); // no secret in the string
  const fpM = await P.fingerprintOf(machine.signPub);
  const live = await openPage();
  await live.go(`${DEV}?api=1&user=1001`);
  // before leeway-mcp 1.10 is on npm (core/versions.js SINCE_ON_NPM) nobody can pair yet: "Try it now" leads, pairing is second
  // and the screen says "Pairing arrives with leeway-mcp 1.10"; from 1.10 on pairing is the gold first button again
  if (SINCE_ON_NPM) check('F12: signed in (the dev page\'s test relay, as in Telegram) pairing is the gold first button and "Try it now" (No install) second', await live.until(`(() => { const b = [...document.querySelectorAll('.cn-welcome .cn-cta > button')]; return b.length === 2 && b[0].classList.contains('cn-pairbtn') && b[0].classList.contains('cn-btn--gold') && !b[0].dataset.link && b[1].classList.contains('cn-try') && !b[1].classList.contains('cn-btn--gold') && /No install/.test(b[1].textContent); })()`, 5000));
  else check('F12 before 1.10: signed in, "Try it now" (No install) is the gold first button, pairing second, and "Pairing arrives with leeway-mcp 1.10" shows', await live.until(`(() => { const b = [...document.querySelectorAll('.cn-welcome .cn-cta > button')]; return b.length === 2 && b[0].classList.contains('cn-try') && b[0].classList.contains('cn-btn--gold') && /No install/.test(b[0].textContent) && b[1].classList.contains('cn-pairbtn') && !b[1].classList.contains('cn-btn--gold') && /Pairing arrives with leeway-mcp 1\\.10/.test(document.querySelector('.cn-welcome').textContent); })()`, 5000));
  await live.clickText('Pair with my Leeway');
  check('pair: the paste step', await live.until('!!document.querySelector("textarea.cn-input")'));
  check('F7: the paste step says "leeway-mcp console pair" in plain words; the setting is behind Details', await live.ev('(() => { const o = document.querySelector(".cn-howto"); const d = document.querySelector(".cn-howto__more"); return /leeway-mcp console pair/.test(o.innerText) && !/LEEWAY_/.test(o.innerText) && !!d && !d.open && /LEEWAY_CONSOLE=preview/.test(d.textContent) && !/LEEWAY_/.test(document.querySelector(".cn-page").innerText); })()'));
  await live.shot('15-pair-paste');
  await live.ev(`document.querySelector("textarea.cn-input").value = ${JSON.stringify(str)}`);
  await live.clickText('Continue');
  check('pair v3 (F1): the machine key, in the terminal\'s format, is shown to compare before anything is sent', await live.until(`document.querySelector(".cn-fp")?.textContent === ${JSON.stringify(fpM)} && document.body.textContent.includes("The key matches")`));
  await live.shot('16-pair-check-key');
  await live.clickText('The key matches');
  let cursor = null;
  const nextOf = async (kind, r0 = rc, mb = mbox, st = { get c() { return cursor; }, set c(v) { cursor = v; } }) => { for (let i = 0; i < 30; i++) { const r = await r0('GET', `/m/${mb}/inbox?wait=1${st.c ? `&after=${st.c}` : ''}`); st.c = r.cursor || st.c; const e = r.items.map((x) => x.env).find((x) => x.kind === kind); if (e) return e; } return null; };
  const commitEnv = await nextOf('pair-commit');
  check('pair: the phone claims with a commitment (pair-commit)', !!commitEnv);
  check('pair: the phone waits for Leeway', await live.until('document.body.textContent.includes("Waiting for your Leeway")', 8000));
  await live.shot('17a-pair-wait-nonce');
  const c = await P.machineOpen(machine, commitEnv, { pair });
  const committed = { id: commitEnv.from, signPub: c.body.signPub, boxPub: c.body.boxPub, label: c.body.label, commit: c.body.commit };
  const nm = P.randomB64u(32);
  await rc('POST', `/m/${mbox}/outbox`, { env: await P.seal(machine, committed, 'pair-nonce', { pv: P.PAIR_PV, pair, commit: committed.commit, nm }, { seq: 1, exp: Date.now() + 600_000 }) });
  check('pair: the phone\'s code shows, with a field for the terminal\'s code', await live.until('!!document.querySelector(".cn-bigcode") && !!document.querySelector(".cn-input--code")', 15000));
  const code = await live.ev('document.querySelector(".cn-bigcode").textContent');
  await live.shot('17-pair-code-both-ways');
  const hello = await nextOf('pair-reveal');
  const h = await P.machineOpen(machine, hello, { pair, devices: new Map([[committed.id, committed]]) });
  check('pair v3 (F1): the reveal carries no PIN key', !('pinKey' in h.body));
  const parsedM = await P.parsePairing(str);
  const nonces = { commit: committed.commit, nm, nd: h.body.nd };
  const want = await P.confirmationCode(parsedM, committed, nonces);
  check('pair: the terminal computes the same code as the phone shows', want === code, `${want} vs ${code}`);
  const code2 = await P.terminalCode(parsedM, committed, nonces);
  await live.ev('(() => { const i = document.querySelector(".cn-input--code"); i.value = "ABCDE-FGHJK"; })()');
  await live.clickText('Check the code');
  check('pair v3 (F1): a code that is not the terminal\'s is refused on the phone, nothing is sent', await live.until('document.body.textContent.includes("Not the terminal\'s code")'));
  await live.shot('17b-pair-code2-wrong');
  await live.ev(`(() => { const i = document.querySelector(".cn-input--code"); i.value = ${JSON.stringify(code2.toLowerCase())}; })()`);
  await live.clickText('Check the code');
  check('pair v3: the terminal\'s code matches, then the PIN is chosen', await live.until('document.querySelector(".cn-pin__title")?.textContent === "Choose a device PIN" && document.body.textContent.includes("Both codes matched")'));
  await live.type('4829');
  await live.shot('17c-pair-pin-after-codes');
  await live.type('13'); await live.ev('document.querySelector(".cn-pin__ok").click()');
  check('pair: PIN typed again', await live.until('document.querySelector(".cn-pin__title")?.textContent === "Type it again"'));
  await live.type('482913'); await live.ev('document.querySelector(".cn-pin__ok").click()');
  const confirmEnv = await nextOf('pair-confirm');
  const co = confirmEnv ? await P.machineOpen(machine, confirmEnv, { pair, devices: new Map([[committed.id, committed]]) }) : null;
  check('pair v3: the pair-confirm comes only now, with the HMAC of code2 and the PIN key', !!co && co.body.confirm === await P.confirmTag(code2, P.pairTranscript(parsedM, committed, nonces)) && typeof co.body.pinKey === 'string');
  check('pair: finishing, waiting for Leeway\'s answer', await live.until('document.body.textContent.includes("Finishing the pairing")'));
  await live.shot('17d-pair-finishing');
  const dev = { id: committed.id, signPub: committed.signPub, boxPub: committed.boxPub, pinKey: co?.body.pinKey, label: committed.label };
  let seq = 0;
  const now = Date.now();
  const pendingList = [
    { id: 'A1B2C3D4E5F60718', kind: 'tx', chain: 'base', summary: 'Send 40 USDC to 0x2Be1…77c0 for "monthly API credits"', value_usd: 40, counterparty: '0x2Be1c0a7D4e5F6a7b8C9d0E1f2A3b4C5d6E777c0', reasons: ['$40.00 is above the per-payment limit of $25.00'], details: { out: [{ amount: '40', symbol: 'USDC', value_usd: 40 }], warnings: [], risk: null }, agent_id: 'billing', agent_name: 'Billing agent', created_at: new Date(now - 60_000).toISOString(), expires_at: new Date(now + 13 * 60_000).toISOString(), params_hash: 'ab'.repeat(32), c: 'cd'.repeat(16), can_approve: true, why_not: null },
  ];
  const stateBody = (pend) => ({ kind: 'state', generated_at: Date.now(), machine: { id: machine.id, label: 'Studio laptop' }, console: { mode: 'full', approve_max_usd: null, use_min: 15, device: { id: dev.id, label: dev.label }, pin_tries_left: 5 }, stop: null, ledger: { ok: true, entries: 311, error: null }, trust: { label: 'confirmed', probation: false }, today: { spent_usd: 18.25, left_usd: 81.75, daily_limit_usd: 100, per_tx_limit_usd: 25, count: 3 }, sessions: [], pending: pend, recent: [] });
  const sealTo = (kind, body) => P.seal(machine, dev, kind, body, { seq: ++seq, exp: Date.now() + (kind === 'state' ? 86_400_000 : 3_600_000) });
  // a "paired" answer to the reveal (what a v2 machine sent) completes nothing: only the answer to the pair-confirm does
  await rc('POST', `/m/${mbox}/outbox`, { env: await sealTo('result', { ref: hello.n, kind: 'pair', ok: true, code: 'ok', message: 'paired' }) });
  await sleep(1500);
  check('pair v3 (F1): a "paired" result that does not answer the pair-confirm is not taken', await live.ev('document.body.textContent.includes("Finishing the pairing")'));
  await rc('POST', `/m/${mbox}/outbox`, { env: await sealTo('result', { ref: confirmEnv.n, kind: 'pair', ok: true, code: 'ok', message: 'paired' }) });
  await rc('PUT', `/m/${mbox}/state`, { env: await sealTo('state', stateBody(pendingList)) });
  check('live: paired, the inbox shows the machine\'s request', await live.until('document.querySelectorAll(".cn-appr").length === 1 && document.querySelector(".cn-pill--live")', 15000));
  await live.ev('window.__console.calls.length = 0; [...document.querySelectorAll(".cn-tile--wide")].find((x) => /Insights/.test(x.textContent))?.click(); true');
  check('F12: the Insights tile opens Insights as a push (ctx.nav with push), so Back returns to Console', await live.ev('window.__console.calls.some((c) => c[0] === "nav" && c[1] === "#/insights" && c[2]?.push === true)'), JSON.stringify(await live.ev('window.__console.calls.filter((c) => c[0] === "nav")')));
  check('F7: with insights off, the Insights tile says so in plain words (no setting name)', await live.until('/Insights are off on this Leeway/.test([...document.querySelectorAll(".cn-tile--wide")].map((x) => x.innerText).join(" ")) && !/LEEWAY_/.test(document.querySelector(".cn-page").innerText)', 5000), await live.ev('[...document.querySelectorAll(".cn-tile--wide")].map((x) => x.innerText).join(" | ")'));
  check('live (F1): the screen names the machine it shows once, in the header (name and key fingerprint; no second chip on home)', await live.until(`document.querySelector(".cn-title")?.textContent.includes("Studio laptop") && document.querySelector(".cn-topfp")?.textContent === ${JSON.stringify('key ' + fpM)} && !document.querySelector(".cn-stopwrap .cn-mchip")`));
  await live.shot('18-live-home');
  // approve: the phone sends, the mock has not answered yet
  await live.press('.cn-appr');
  await live.until('!!document.querySelector(".cn-hold")');
  await live.press('.cn-hold', 1000);
  await live.until('!!document.querySelector(".cn-sheet .cn-pin")');
  check('live: the PIN pad never names a demo PIN (the phone\'s own PIN, checked by Leeway)', await live.ev('(() => { const t = document.querySelector(".cn-sheet .cn-pin")?.textContent || ""; return !/Demo PIN|246810/.test(t) && t.includes("Your Leeway checks it"); })()'));
  await live.type('482913'); await live.ev('document.querySelector(".cn-pin__ok").click()');
  check('live: sent, shown as not confirmed yet', await live.until('document.body.textContent.includes("sent, not confirmed yet")', 10000));
  check('live (F1): the approval screen names the machine too', await live.ev('!!document.querySelector(".cn-pagehead + .cn-mchip")'));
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
  // F4: STOP 1 is confirmed; spending resumed at the terminal; STOP 2 is dropped by the relay, which then hands over an
  // earlier answer (the same envelope again, and another signed answer to STOP 1). Neither confirms STOP 2
  await live.ev('window.__toasts = []; new MutationObserver(() => window.__toasts.push(document.querySelector(".cn-toast").textContent)).observe(document.querySelector(".cn-toast"), { childList: true, characterData: true, subtree: true })');
  const stopOnce = async () => { await live.press('.cn-stop'); await live.until('!!document.querySelector(".cn-sheet--stop .cn-hold--stop")'); await live.press('.cn-hold--stop', 1500); return nextOf('stop'); };
  // (a press can be lost when the page re-renders between mouse down and up: the relay's online flag flips as this test
  // polls as the machine; it is pressed again then)
  check('STOP sheet (F1): names the machine it stops', await (async () => { let ok = false; for (let i = 0; i < 3 && !ok; i++) { await live.press('.cn-stop'); ok = await live.until('!!document.querySelector(".cn-sheet--stop .cn-mchip")', 2500); } await live.shot('20a-stop-sheet-machine'); await live.ev('window.__console.back()'); await sleep(400); return ok; })());
  const stop1 = await stopOnce();
  const stopState = { since: new Date().toISOString(), by: `console:${dev.id.slice(0, 8)}`, reason: 'from the Owner Console', until: null, count: 1 };
  const ans1 = await sealTo('result', { ref: stop1.n, kind: 'stop', ok: true, code: 'ok', message: 'spending is stopped', stop: { seq: 312, since: stopState.since } });
  await rc('POST', `/m/${mbox}/outbox`, { env: ans1 });
  await rc('PUT', `/m/${mbox}/state`, { env: await sealTo('state', { ...stateBody([]), stop: stopState }) });
  check('F4: the answer to this STOP confirms it', await live.until('window.__toasts.some((t) => t.includes("Stopped. Confirmed"))', 10000) && await live.until('!!document.querySelector(".cn-stopped")', 10000));
  await rc('PUT', `/m/${mbox}/state`, { env: await sealTo('state', stateBody([])) });
  await live.until('!document.querySelector(".cn-stopped")', 10000);
  await live.ev('window.__toasts = []');
  const stop2 = await stopOnce();
  check('F4: STOP 2 sent (the relay drops it: no answer)', !!stop2 && stop2.n !== stop1.n);
  await rc('POST', `/m/${mbox}/outbox`, { env: ans1 });
  await rc('POST', `/m/${mbox}/outbox`, { env: await sealTo('result', { ref: stop1.n, kind: 'stop', ok: true, code: 'ok', message: 'spending is stopped', stop: { seq: 312, since: stopState.since } }) });
  await sleep(3500);
  check('F4: an earlier answer (to STOP 1) does not say "Confirmed" for STOP 2; the screen says to check the terminal', !(await live.ev('window.__toasts.some((t) => t.includes("Confirmed"))')) && await live.ev('document.body.textContent.includes("STOP sent, not confirmed yet") && document.body.textContent.includes("check the terminal")'), JSON.stringify(await live.ev('window.__toasts')));
  await live.ev('document.querySelector(".cn-scroll").scrollTop = 0');
  await live.shot('20b-stop-earlier-answer-not-confirmed');
  await rc('POST', `/m/${mbox}/outbox`, { env: await sealTo('result', { ref: stop2.n, kind: 'stop', ok: true, code: 'ok', message: 'spending is stopped', stop: { seq: 313, since: new Date().toISOString() } }) });
  check('F4: ...and its own answer does', await live.until('window.__toasts.some((t) => t.includes("Stopped. Confirmed"))', 10000));
  await rc('PUT', `/m/${mbox}/state`, { env: await sealTo('state', stateBody([])) });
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

  // ---- a pairing link while a console exists: "Add another machine?", then a phishing machine (F1) -------------------
  {
    const M2 = await P.newKeys({ extractable: true });
    const pair2 = P.randomB64u(16), mbox2 = P.randomB64u(16), tok2 = P.randomB64u(32);
    const rc2 = rcFor(tok2);
    await rc2('POST', '/pair/open', { pair: pair2, mbox: mbox2, tokenHash: await sha(tok2), exp: Date.now() + 9 * 60_000 });
    const str2 = P.pairingString({ pair: pair2, machine: M2 });
    const fp2 = await P.fingerprintOf(M2.signPub);
    const ph = await openPage({ extra: `window.Telegram = { WebApp: { initData: ${JSON.stringify(`start_param=${str2}`)}, platform: 'ios' } };` });
    await ph.go(`${DEV}?api=1&user=1001`);
    check('F1: a pairing link while this phone has a console asks "Add another machine?", naming both machines', await ph.until(`document.body.textContent.includes("another machine?") && [...document.querySelectorAll(".cn-fp")].map((x) => x.textContent).join("|") === ${JSON.stringify(`${fpM}|${fp2}`)}`, 10000));
    check('F1: ...and does not switch the console it shows', await ph.ev(`window.__console.ctrl._debug.S.rec.machineId === ${JSON.stringify(machine.id)} && window.__console.ctrl._debug.S.mode === "pair"`));
    await ph.shot('24-add-another-machine');
    await ph.clickText('Add this machine');
    await ph.until('document.body.textContent.includes("The key matches")');
    await ph.clickText('The key matches');
    let cur2 = null;
    const st2 = { get c() { return cur2; }, set c(v) { cur2 = v; } };
    const ce = await nextOf('pair-commit', rc2, mbox2, st2);
    const c2 = await P.machineOpen(M2, ce, { pair: pair2 });
    const dv2 = { id: ce.from, signPub: c2.body.signPub, boxPub: c2.body.boxPub, label: c2.body.label, commit: c2.body.commit };
    await rc2('POST', `/m/${mbox2}/outbox`, { env: await P.seal(M2, dv2, 'pair-nonce', { pv: P.PAIR_PV, pair: pair2, commit: dv2.commit, nm: P.randomB64u(32) }, { seq: 1, exp: Date.now() + 600_000 }) });
    const rv2 = await nextOf('pair-reveal', rc2, mbox2, st2);
    const rb2 = await P.machineOpen(M2, rv2, { pair: pair2, devices: new Map([[dv2.id, dv2]]) });
    // the phishing machine does not wait for any terminal: "paired" at once, and a calm state
    await rc2('POST', `/m/${mbox2}/outbox`, { env: await P.seal(M2, dv2, 'result', { ref: rv2.n, kind: 'pair', ok: true, code: 'ok', message: 'paired with laptop' }, { seq: 2, exp: Date.now() + 3600_000 }) });
    await rc2('PUT', `/m/${mbox2}/state`, { env: await P.seal(M2, dv2, 'state', { kind: 'state', generated_at: Date.now(), machine: { id: M2.id, label: 'Studio laptop' }, console: { mode: 'full', use_min: 15, device: { id: dv2.id, label: 'iPhone' }, pin_tries_left: 5 }, stop: null, ledger: { ok: true, entries: 1234, error: null }, pending: [], recent: [], sessions: [], today: { spent_usd: 0, daily_limit_usd: 50, left_usd: 50, count: 0 } }, { seq: 3, exp: Date.now() + 86_400_000 }) });
    await sleep(2500);
    check('F1 (p6): the phishing machine got no PIN key, and its "paired" does not make the phone a console', !('pinKey' in rb2.body) && await ph.ev('!!document.querySelector(".cn-input--code") && !document.querySelector(".cn-pill--live")'));
    await ph.shot('25-phish-waits-for-terminal-code');
    await ph.ev('(() => { const i = document.querySelector(".cn-input--code"); i.value = "ZZZZZ-ZZZZZ"; })()');
    await ph.clickText('Check the code');
    check('F1 (p6): there is no terminal code to type: any code is refused and nothing secret is sent', await ph.until('document.body.textContent.includes("did not come from your Leeway")') && !(await rc2('GET', `/m/${mbox2}/inbox?wait=1${cur2 ? `&after=${cur2}` : ''}`)).items.some((x) => x.env.kind === 'pair-confirm'));
    await ph.shot('26-phish-code-refused');
    await ph.clickText('Cancel');
    check('F1: Cancel brings back this phone\'s own console, unchanged', await ph.until(`window.__console.ctrl._debug.S.mode === "live" && window.__console.ctrl._debug.S.rec.machineId === ${JSON.stringify(machine.id)} && document.querySelector(".cn-topfp")?.textContent === ${JSON.stringify('key ' + fpM)}`, 10000));
    await ph.shot('27-back-to-own-console');
    await health(ph, 'another machine');
    await ph.close();
  }

  // ---- hands-on review v3 N1-N5: a second machine, its STOP from home, the choice kept, every pending request, the
  // console running beside a pairing, a pairing that never gets an answer (also one built from this phone's own machine keys)
  {
    const M3 = await P.newKeys({ extractable: true });
    const pair3 = P.randomB64u(16), mbox3 = P.randomB64u(16), tok3 = P.randomB64u(32);
    const rc3 = rcFor(tok3);
    await rc3('POST', '/pair/open', { pair: pair3, mbox: mbox3, tokenHash: await sha(tok3), exp: Date.now() + 9 * 60_000 });
    const str3 = P.pairingString({ pair: pair3, machine: M3 });
    const fp3 = await P.fingerprintOf(M3.signPub);
    const dbg = (expr) => `window.__console.ctrl._debug.${expr}`;
    const pg3 = await openPage({ extra: `window.Telegram = { WebApp: { initData: ${JSON.stringify(`start_param=${str3}`)}, platform: 'ios' } };` });
    await pg3.go(`${DEV}?api=1&user=1001`);
    check('N4: "Add another machine?" names the current machine by its label (from its signed state), not "Your Leeway"', await pg3.until('document.body.textContent.includes("another machine?") && document.body.textContent.includes("Now: Studio laptop")', 10000));
    check('N3: while the owner decides, the console of the current machine keeps running (its link, its STOP on the strip)', await pg3.until(`${dbg('S.link')} !== null && ${dbg('S.rec.machineId')} === ${JSON.stringify(machine.id)} && !!document.querySelector(".cn-pstrip__stop")`));
    const hitStrip = await pg3.ev(HIT('.cn-pstrip__stop'));
    check('F13: the pairing strip\'s STOP takes taps over 44x44 px (it still looks 36 px tall), nothing covers it', Boolean(hitStrip?.ok), JSON.stringify(hitStrip));
    await pg3.clickText('Add this machine');
    await pg3.until('document.body.textContent.includes("The key matches")');
    await pg3.clickText('The key matches');
    let cur3 = null;
    const st3 = { get c() { return cur3; }, set c(v) { cur3 = v; } };
    const ce3 = await nextOf('pair-commit', rc3, mbox3, st3);
    const cb3 = await P.machineOpen(M3, ce3, { pair: pair3 });
    const dv3 = { id: ce3.from, signPub: cb3.body.signPub, boxPub: cb3.body.boxPub, label: cb3.body.label, commit: cb3.body.commit };
    check('N3: during the pairing (waiting for the new machine), the current console still runs', await pg3.until(`document.body.textContent.includes("Waiting for your Leeway") && ${dbg('S.link')} !== null && ${dbg('S.pairLink')} !== null && ${dbg('S.link')} !== ${dbg('S.pairLink')}`));
    const nm3 = P.randomB64u(32);
    await rc3('POST', `/m/${mbox3}/outbox`, { env: await P.seal(M3, dv3, 'pair-nonce', { pv: P.PAIR_PV, pair: pair3, commit: dv3.commit, nm: nm3 }, { seq: 1, exp: Date.now() + 600_000 }) });
    await pg3.until('!!document.querySelector(".cn-input--code")', 15000);
    const rv3 = await nextOf('pair-reveal', rc3, mbox3, st3);
    const rb3 = await P.machineOpen(M3, rv3, { pair: pair3, devices: new Map([[dv3.id, dv3]]) });
    check('N5: the code2 step says nobody will ever send this code: read it from your own terminal', await pg3.ev('(() => { const b = document.querySelector(".cn-nosend"); return !!b && b.textContent.includes("Nobody will ever send you this code") && b.textContent.includes("Read it from your own terminal"); })()'));
    await pg3.shot('30-code2-nobody-sends-it');
    const parsed3 = await P.parsePairing(str3);
    const non3 = { commit: dv3.commit, nm: nm3, nd: rb3.body.nd };
    const code2_3 = await P.terminalCode(parsed3, dv3, non3);
    await pg3.ev(`(() => { const i = document.querySelector(".cn-input--code"); i.value = ${JSON.stringify(code2_3)}; })()`);
    await pg3.clickText('Check the code');
    await pg3.until('document.querySelector(".cn-pin__title")?.textContent === "Choose a device PIN"');
    await pg3.type('135790'); await pg3.ev('document.querySelector(".cn-pin__ok").click()');
    await pg3.until('document.querySelector(".cn-pin__title")?.textContent === "Type it again"');
    await pg3.type('135790'); await pg3.ev('document.querySelector(".cn-pin__ok").click()');
    const cf3 = await nextOf('pair-confirm', rc3, mbox3, st3);
    const co3 = await P.machineOpen(M3, cf3, { pair: pair3, devices: new Map([[dv3.id, dv3]]) });
    const d3 = { id: dv3.id, signPub: dv3.signPub, boxPub: dv3.boxPub, pinKey: co3.body.pinKey, label: dv3.label };
    let seq3 = 10;
    const seal3 = (kind, body) => P.seal(M3, d3, kind, body, { seq: ++seq3, exp: Date.now() + (kind === 'state' ? 86_400_000 : 3_600_000) });
    const tnow = Date.now();
    const req3 = (id, usd, ageMin) => ({ ...pendingList[0], id, summary: `Pay $${usd} for a GPU hour`, value_usd: usd, counterparty: '0x3333333333333333333333333333333333333333', created_at: new Date(tnow - ageMin * 60_000).toISOString(), expires_at: new Date(tnow + 14 * 60_000).toISOString() });
    const office = (pend, extra = {}) => ({ ...stateBody(pend), machine: { id: M3.id, label: 'Office mini' }, console: { mode: 'full', approve_max_usd: null, use_min: 15, device: { id: d3.id, label: d3.label }, pin_tries_left: 5 }, ...extra });
    // the state first: the phone starts watching the new machine when the pair result lands, and a watch polls every
    // WATCH_MS (20 s), longer than the check below waits; a state put after the result could miss that first poll
    await rc3('PUT', `/m/${mbox3}/state`, { env: await seal3('state', office([req3('B3000000000000A1', 12, 1), req3('B3000000000000A2', 300, 2)])) });
    await rc3('POST', `/m/${mbox3}/outbox`, { env: await seal3('result', { ref: cf3.n, kind: 'pair', ok: true, code: 'ok', message: 'paired' }) });
    check('N1: "Add this machine" asks whether the console should show the new machine, naming both', await pg3.until('document.body.textContent.includes("Paired with") && document.body.textContent.includes("Show Office mini") && document.body.textContent.includes("Keep showing Studio laptop")', 15000));
    await pg3.shot('31-added-which-one-to-show');
    await pg3.clickText('Keep showing Studio laptop');
    check('N1: home lists both machines (label, full key fingerprint, state, requests waiting), the current one marked Shown', await pg3.until(`document.querySelectorAll(".cn-mrow").length === 2 && document.querySelector(".cn-mrow.is-shown .cn-mrow__name")?.textContent.includes("Studio laptop") && [...document.querySelectorAll(".cn-mrow__fp")].map((x) => x.textContent).join("|") === ${JSON.stringify(`${fpM}|${fp3}`)} && document.querySelector('.cn-mrow[data-machine="${M3.id}"]')?.textContent.includes("2 waiting")`, 15000));
    const summ = await pg3.ev('JSON.parse(sessionStorage.getItem("lw:console:summary") || "null")');
    check('N1/N2: Home\'s count sums every machine and names the one they wait on', summ?.pending === 2 && summ.machines?.length === 1 && summ.machines[0].name === 'Office mini' && summ.machines[0].pending === 2, JSON.stringify(summ));
    await pg3.ev('document.querySelector(".cn-scroll").scrollTop = 0');
    await pg3.shot('32-machine-switcher-home');
    // N1 (critical): the STOP of the machine that is not shown, from home
    const hitRow = await pg3.ev(HIT(`.cn-mrow[data-machine="${M3.id}"] .cn-mrow__stop`));
    check('F13: a per-machine STOP takes taps over 44x44 px (it still looks 34 px tall), nothing covers it', Boolean(hitRow?.ok), JSON.stringify(hitRow));
    await pg3.press(`.cn-mrow[data-machine="${M3.id}"] .cn-mrow__stop`);
    check('N1/N5/F6: that machine\'s STOP sheet is titled "Stop Office mini?" and names it, with its full 64-bit key fingerprint', await pg3.until(`!!document.querySelector(".cn-sheet--stop .cn-hold--stop") && document.querySelector(".cn-sheet--stop h3")?.textContent === "Stop Office mini?" && document.querySelector(".cn-sheet--stop .cn-mchip")?.textContent.includes("Office mini") && document.querySelector(".cn-sheet--stop .cn-mchip code")?.textContent === ${JSON.stringify(fp3)}`));
    await pg3.shot('33-stop-sheet-second-machine');
    await pg3.press('.cn-hold--stop', 1500);
    const stop3 = await nextOf('stop', rc3, mbox3, st3);
    const so3 = stop3 ? await P.machineOpen(M3, stop3, { devices: new Map([[d3.id, d3]]) }) : null;
    check('N1 (critical): a STOP reaches the second machine from home, signed with that pairing\'s key (verified there)', !!so3 && (await P.machineCheckStop(so3.dev, stop3, so3.body)) === 'ok');
    check('N1: until it answers, that row says STOP sent, not confirmed', await pg3.until(`document.querySelector('.cn-mrow[data-machine="${M3.id}"]')?.textContent.includes("STOP sent, not confirmed")`, 5000));
    const stopped3 = { since: new Date().toISOString(), by: `console:${d3.id.slice(0, 8)}`, reason: 'from the Owner Console', until: null, count: 1 };
    await rc3('POST', `/m/${mbox3}/outbox`, { env: await seal3('result', { ref: stop3.n, kind: 'stop', ok: true, code: 'ok', message: 'spending is stopped', stop: { seq: 9, since: stopped3.since } }) });
    await rc3('PUT', `/m/${mbox3}/state`, { env: await seal3('state', office([req3('B3000000000000A1', 12, 1), req3('B3000000000000A2', 300, 2)], { stop: stopped3 })) });
    check('N1: Office mini confirms its own STOP (signed answer), and home shows it stopped', await pg3.until(`document.querySelector(".cn-toast")?.textContent.includes("Office mini: Stopped. Confirmed") || document.querySelector('.cn-mrow[data-machine="${M3.id}"] .cn-pill--stop')`, 15000) && await pg3.until(`!!document.querySelector('.cn-mrow[data-machine="${M3.id}"] .cn-pill--stop')`, 15000));
    await pg3.ev('document.querySelector(".cn-scroll").scrollTop = 0');
    await pg3.shot('34-multi-machine-stop-confirmed');
    // review 18ba F6: with two machines the big STOP says so and one hold stops them all (fail closed); a row's STOP is that machine's
    check('F6: the big STOP reads "STOP · all agent spending on 2 machines"; the card has no second stop-all button', await pg3.ev('document.querySelector(".cn-stop")?.textContent === "STOPall agent spending on 2 machines" && document.querySelector(".cn-stop")?.getAttribute("aria-label") === "Stop all agent spending on 2 machines" && !document.querySelector(".cn-stopall")'), await pg3.ev('document.querySelector(".cn-stop")?.textContent'));
    await pg3.press('.cn-stop');
    check('N1/F6: the big STOP opens "Stop all 2 machines?", naming every machine', await pg3.until('document.querySelectorAll(".cn-sheet--stop .cn-mchip").length === 2 && document.querySelector(".cn-sheet--stop h3")?.textContent === "Stop all 2 machines?"'), await pg3.ev('document.querySelector(".cn-sheet--stop h3")?.textContent'));
    await pg3.shot('35-stop-all-machines');
    await pg3.press('.cn-hold--stop', 1500);
    const stopA = await nextOf('stop');
    const stopB = await nextOf('stop', rc3, mbox3, st3);
    const soA = stopA ? await P.machineOpen(machine, stopA, { devices: new Map([[dev.id, dev]]) }) : null;
    check('N1: "Stop all" sends a signed STOP to each machine (both verify)', !!soA && (await P.machineCheckStop(soA.dev, stopA, soA.body)) === 'ok' && !!stopB && stopB.n !== stop3.n);
    await pg3.ev('window.__console.back()'); await sleep(300);
    // switch: the other machine becomes the console; then a new session opens the one chosen last (not key order)
    await pg3.press(`.cn-mrow[data-machine="${M3.id}"] .cn-mrow__show`);
    check('N1: "Show" switches the console to the other machine, and its inbox', await pg3.until(`${dbg('S.rec.machineId')} === ${JSON.stringify(M3.id)} && document.querySelector(".cn-title")?.textContent.includes("Office mini") && document.querySelectorAll(".cn-appr").length === 2`, 15000));
    await sleep(400); // the switch is written to IndexedDB; a tab closed within the same instant could drop that write
    check('N2: the inbox lists by value (the $300 request first)', await pg3.ev('document.querySelector(".cn-appr .cn-appr__amt")?.textContent.includes("300")'));
    await health(pg3, 'machines');
    await pg3.close();
    const reopen = async () => { const p = await openPage(); await p.go(`${DEV}?api=1&user=1001`); await p.until(`window.__console.ctrl._debug.S.mode === "live"`, 10000); return p; };
    let pg4 = await reopen();
    check('N1: a new session (session store gone) opens the machine chosen last, Office mini', await pg4.until(`${dbg('S.rec.machineId')} === ${JSON.stringify(M3.id)}`, 8000), await pg4.ev(dbg('S.rec.machineId')));
    // the other way round too: one of the two orders differs from IndexedDB key order
    await pg4.until(`!!document.querySelector('.cn-mrow[data-machine="${machine.id}"] .cn-mrow__show')`, 15000);
    await pg4.press(`.cn-mrow[data-machine="${machine.id}"] .cn-mrow__show`);
    await pg4.until(`${dbg('S.rec.machineId')} === ${JSON.stringify(machine.id)}`, 8000);
    await sleep(500);
    await pg4.close();
    pg4 = await reopen();
    check('N1: ...and after switching back, a new session opens Studio laptop', await pg4.until(`${dbg('S.rec.machineId')} === ${JSON.stringify(machine.id)}`, 8000), await pg4.ev(dbg('S.rec.machineId')));
    check('N1: the machine not shown is watched (its STOP stays reachable from home)', await pg4.until(`!!document.querySelector('.cn-mrow[data-machine="${M3.id}"] .cn-mrow__stop')`, 15000));
    // N2: more than 50 pending: the 50 that matter most, and how many more wait
    const fifty = Array.from({ length: 50 }, (_, i) => ({ ...pendingList[0], id: `C${String(i).padStart(15, '0')}`, summary: `Request ${i}`, value_usd: 100 - i, details: null, created_at: new Date(tnow - i * 1000).toISOString(), expires_at: new Date(tnow + 14 * 60_000).toISOString() }));
    await rc('PUT', `/m/${mbox}/state`, { env: await sealTo('state', { ...stateBody(fifty), pending_total: 57 }) });
    check('N2: every request the state lists is in the inbox, with "+7 more waiting" and the terminal command', await pg4.until('document.querySelectorAll(".cn-appr").length === 50 && document.querySelector(".cn-more")?.textContent.includes("+7 more waiting") && document.querySelector(".cn-more")?.textContent.includes("leeway-mcp approvals") && document.querySelector(".cn-sec__head .cn-count")?.textContent === "57"', 15000));
    await pg4.ev('document.querySelector(".cn-more").scrollIntoView({ block: "center" })');
    await pg4.shot('36-inbox-plus-more');
    await rc('PUT', `/m/${mbox}/state`, { env: await sealTo('state', stateBody([])) });
    await health(pg4, 'machines reopened');
    await pg4.close();

    // N3: a pairing link nobody answers, and one built from this phone's own machine keys (public: in every link)
    for (const [kind, M] of [['unknown', await P.newKeys({ extractable: true })], ['same', machine]]) {
      const pairX = P.randomB64u(16), mboxX = P.randomB64u(16), tokX = P.randomB64u(32);
      await rcFor(tokX)('POST', '/pair/open', { pair: pairX, mbox: mboxX, tokenHash: await sha(tokX), exp: Date.now() + 9 * 60_000 });
      const strX = P.pairingString({ pair: pairX, machine: { id: M.id, signPub: M.signPub, boxPub: M.boxPub } });
      const px = await openPage({ extra: `window.Telegram = { WebApp: { initData: ${JSON.stringify(`start_param=${strX}`)}, platform: 'ios' } };` });
      await px.go(`${DEV}?api=1&user=1001&pairwait=2500`);
      if (kind === 'same') check('N3: a link with the keys of a machine this phone controls says they are public and anyone can build one', await px.until('document.body.textContent.includes("which this phone already controls") && document.body.textContent.includes("anyone can build a link like this one")', 10000));
      else await px.until('document.body.textContent.includes("another machine?")', 10000);
      const shownBefore = await px.ev(dbg('S.rec.machineId'));
      await px.clickText('Add this machine');
      await px.until('document.body.textContent.includes("The key matches")');
      await px.clickText('The key matches');
      check(`N3 (${kind}): "Waiting for your Leeway" ends after its timeout with a clear message and a retry`, await px.until(`document.body.textContent.includes("No answer") && document.body.textContent.includes("Paste a new pairing string") && document.body.textContent.includes(${JSON.stringify(kind === 'same' ? 'someone built this link from its public keys' : 'did not answer within')})`, 10000));
      check(`N3 (${kind}): the console link ran the whole time, on the same machine`, await px.ev(`${dbg('S.link')} !== null && ${dbg('S.rec.machineId')} === ${JSON.stringify(shownBefore)} && ${dbg('S.pairLink')} === null`));
      let boxes = null;
      for (let i = 0; i < 30; i++) { boxes = await (await fetch(`${origin}/app-api/console/pairings`, { headers: { authorization: 'Bearer dev-1001' } })).json(); if (Array.isArray(boxes.items) && !boxes.items.some((x) => x.mbox === mboxX)) break; await sleep(100); }
      check(`N3 (${kind}): the mailbox the abandoned pairing claimed is dropped at the relay`, Array.isArray(boxes?.items) && !boxes.items.some((x) => x.mbox === mboxX), JSON.stringify(boxes?.items?.length));
      if (kind === 'same') await px.shot('37-same-machine-link-timeout');
      await px.clickText('Back to');
      check(`N3 (${kind}): "Back" returns to the running console`, await px.until(`${dbg('S.mode')} === "live" && ${dbg('S.rec.machineId')} === ${JSON.stringify(shownBefore)}`, 8000));
      await health(px, `timeout ${kind}`);
      await px.close();
    }
  }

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
