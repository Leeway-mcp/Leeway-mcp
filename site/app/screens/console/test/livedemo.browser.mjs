// The live demo agent in headless Chromium at phone size (390x844) with a fake Telegram (window.Telegram.WebApp), over
// the DevTools protocol with Node's own WebSocket (Node 22+, no npm package). Nothing between the page and Leeway is
// mocked: this process serves site/, mounts the real relay (community/crew/lib/miniapp/console-relay.mjs) and the real
// demo routes (community/crew/lib/miniapp/demo.mjs) in front of a real demo-agent supervisor
// (community/demo-agent/lib/supervisor.mjs), which starts a real leeway-mcp instance for the visitor.
// The page: Console welcome -> "Try it now" -> "Run a real Leeway for 20 min" -> the demo machine's key -> commit / nonce / reveal -> the phone's
// code into the demo terminal -> the demo terminal's own code into the phone (pairing exchange v3) -> PIN twice ->
// paired, Demo everywhere -> the $4 request -> hold + PIN -> approved and paid in the timeline and the
// ledger tile -> STOP -> the summary -> End -> demo over -> "Install on your own agent" goes to #/setup. Also the Home
// card (#/home with nothing paired). No uncaught error, no CSP violation, no request off this origin.
// Run: LEEWAY_CHROME=<chrome> DEMO_MCP_DIR=<leeway-mcp server/ with Owner Console v3> node site/app/screens/console/test/livedemo.browser.mjs [--shots <dir>]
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
const { createSupervisor, checkMcpDir } = await import(pathToFileURL(path.join(repo, 'community/demo-agent/lib/supervisor.mjs')).href);
let mcpDir;
try { mcpDir = checkMcpDir(process.env.DEMO_MCP_DIR || path.join(repo, 'server')); } catch (e) { console.log(`skipped: ${e.message}`); process.exit(0); }
if (shots) fs.mkdirSync(shots, { recursive: true });
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-livedemo-shots-'));

// ---- relay + demo service + site ------------------------------------------------------------------------------------
const { createConsoleRelay } = await import(pathToFileURL(path.join(repo, 'community/crew/lib/miniapp/console-relay.mjs')).href);
const { createDemoRoutes } = await import(pathToFileURL(path.join(repo, 'community/crew/lib/miniapp/demo.mjs')).href);
const userOf = (req) => { const m = /^Bearer dev-(\d+)$/.exec(String(req.headers.authorization || '')); return m ? { userId: m[1] } : null; };
const relay = createConsoleRelay({ authUser: userOf, file: null, log: () => {}, allowedOrigin: () => true });
const KEY = 'browser-demo-agent-key-0123456789abcdef';
let sup = null, supSrv = null, demo = null;
const supLog = [];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/app-api/console/')) { if (await relay.handle(req, res, u)) return; res.writeHead(404); res.end(); return; }
  if (u.pathname.startsWith('/app-api/demo/')) {
    const who = userOf(req);
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = null; try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null; } catch { body = null; }
    const r = who ? await demo.route({ method: req.method, path: u.pathname.slice('/app-api/demo/'.length), session: { sub: who.userId }, body, query: u.searchParams }) : { status: 401, body: { error: 'no_session', message: 'Please sign in again.' } };
    res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers || {}) }); res.end(JSON.stringify(r.body)); return;
  }
  if (u.pathname.startsWith('/app-api/')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); return; }
  let p = decodeURIComponent(u.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(siteDir, p);
  if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
// the demo instances reach the relay on this server's port (loopback, the only address their network guard allows)
sup = createSupervisor({ mcpDir, relayUrl: `${origin}/app-api/console/v1`, dataDir: path.join(tmp, 'demo'), key: KEY, log: (m) => { supLog.push(m); if (process.env.DEMO_TEST_VERBOSE) console.log(`  [demo] ${m}`); }, limits: { ttlMs: 8 * 60_000, startWaitMs: 90_000 }, instanceEnv: { DEMO_PACE: '0.7', DEMO_LINGER_MS: '240000' } });
supSrv = http.createServer((q, s) => sup.handle(q, s));
await new Promise((r) => supSrv.listen(0, '127.0.0.1', r));
demo = createDemoRoutes({ url: `http://127.0.0.1:${supSrv.address().port}`, key: KEY, secret: 's'.repeat(40), log: () => {} });
const DEV = `${origin}/app/screens/console/dev/dev.html?api=1&user=7007`;

// ---- Chromium over CDP ----------------------------------------------------------------------------------------------
const chromeEnv = { ...process.env, ...(process.platform === 'win32' && { USERPROFILE: os.userInfo().homedir }) };
const profile = fs.mkdtempSync(path.join(tmp, 'chrome-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore', env: chromeEnv });
const stopChrome = () => { try { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); else proc.kill(); } catch { /* gone */ } };
let wsUrl = null;
for (let i = 0; i < 300 && !wsUrl; i++) { await sleep(100); try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${p}`; } catch { /* not yet */ } }
if (!wsUrl) { console.error('Chromium did not start'); stopChrome(); process.exit(2); }
const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seqId = 0;
const pendingCdp = new Map(), listeners = [];
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pendingCdp.has(msg.id)) { const { ok, no } = pendingCdp.get(msg.id); pendingCdp.delete(msg.id); msg.error ? no(new Error(msg.error.message)) : ok(msg.result); } else if (msg.method) for (const l of listeners) l(msg); };
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seqId; pendingCdp.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });
// a fake Telegram WebApp (dev.js reads platform, initData and haptics from it); no Telegram script, no network
const FAKE_TG = `window.Telegram = { WebApp: { platform: 'ios', initData: 'query_id=fake&user=%7B%22id%22%3A7007%7D&auth_date=1&hash=fake', version: '8.0', isVersionAtLeast: () => true, ready() {}, expand() {},
  HapticFeedback: { impactOccurred() { (window.__hap ||= []).push('impact'); }, notificationOccurred(k) { (window.__hap ||= []).push(k); }, selectionChanged() {} }, BackButton: { show() {}, hide() {}, onClick() {}, offClick() {} } } };`;
const HOOKS = `window.__errs = []; window.__csp = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
  window.__toasts = [];
  new MutationObserver(() => { const t = document.querySelector('.cn-toast'); if (t && t.textContent && window.__toasts.at(-1) !== t.textContent) window.__toasts.push(t.textContent); }).observe(document, { subtree: true, childList: true, characterData: true });`;
async function openPage() {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const requests = [];
  listeners.push((msg) => { if (msg.sessionId === sessionId && msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url); });
  await s('Network.enable'); await s('Runtime.enable'); await s('Page.enable');
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_TG + HOOKS });
  const ev = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const until = async (expr, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch { /* navigating */ } await sleep(80); } return false; };
  const go = async (url) => { await s('Page.navigate', { url }); await until('document.readyState === "complete"'); };
  const shot = async (name) => { await sleep(500); if (!shots) return; const { data } = await s('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64')); };
  const center = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const press = async (sel, holdMs = 0) => {
    const c = await center(sel); if (!c) throw new Error(`no ${sel}`);
    await sleep(100);
    const c2 = await center(sel);
    await s('Input.dispatchMouseEvent', { type: 'mousePressed', x: c2.x, y: c2.y, button: 'left', clickCount: 1 });
    if (holdMs) await sleep(holdMs);
    await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c2.x, y: c2.y, button: 'left', clickCount: 1 });
  };
  const type = async (digits) => { for (const d of digits) { await s('Input.dispatchKeyEvent', { type: 'keyDown', key: d, text: d }); await s('Input.dispatchKeyEvent', { type: 'keyUp', key: d }); await sleep(30); } };
  const clickText = (text, sel = 'button, [role=button]') => ev(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.trim().includes(${JSON.stringify(text)})); if (!b) return false; b.click(); return true; })()`);
  const top = () => ev('document.querySelector(".cn-scroll") && (document.querySelector(".cn-scroll").scrollTop = 0)');
  const close = () => send('Target.closeTarget', { targetId });
  return { s, ev, until, go, shot, press, type, clickText, top, close, requests };
}
const health = async (pg, name) => {
  const errs = await pg.ev('window.__errs'), csp = await pg.ev('window.__csp');
  check(`${name}: no uncaught error`, errs.length === 0, errs.join(' | '));
  check(`${name}: no CSP violation`, csp.length === 0, csp.join(' | '));
  const off = pg.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && u !== 'about:blank');
  check(`${name}: no request leaves the origin`, off.length === 0, off.join(' '));
};

const t0 = Date.now();
try {
  // ---- Home: the card while nothing is paired (the dev page's nav() puts the route in ?r=) ---------------------------------------------------------------------
  const home = await openPage();
  await home.go(`${origin}/app/screens/home/dev/dev.html?s=new&demo=on`);
  check('Home: the product card leads (nothing paired): "An agent asked to pay $12. Leeway held it."', await home.until('(() => { const c = document.querySelector(".hm-lead"); return c && c.textContent.includes("An agent asked to pay $12. Leeway held it.") && c.textContent.includes("Sample"); })()'));
  await home.shot('01-home-lead');
  await home.ev('[...document.querySelectorAll(".hm-lead button")].find((b) => b.textContent.includes("Try it now")).click()');
  check('Home: "Try it now" (no install) opens the live demo inside Telegram while it is on (#/console/live-demo)', await home.until('location.hash === "#/console/live-demo" || decodeURIComponent(location.search).includes("r=#/console/live-demo")', 5000), await home.ev('location.href'));
  await home.go(`${origin}/app/screens/home/dev/dev.html?s=new`);
  await home.until('!!document.querySelector(".hm-lead button")');
  await home.ev('[...document.querySelectorAll(".hm-lead button")].find((b) => b.textContent.includes("Try it now")).click()');
  check('Home: with the live demo off "Try it now" opens the offline sample (#/console/demo)', await home.until('decodeURIComponent(location.search).includes("r=#/console/demo")', 5000), await home.ev('location.href'));
  await home.go(`${origin}/app/screens/home/dev/dev.html?s=full`);
  check('Home: no product card once a Leeway of your own is paired; the Console summary comes first', await home.until('document.querySelector(".hm-card") && !document.querySelector(".hm-lead") && document.querySelector(".hm-card")?.dataset.card === "console"'));
  await health(home, 'Home');
  await home.close();

  // ---- Console welcome --------------------------------------------------------------------------------------------
  const pg = await openPage();
  await pg.go(DEV);
  check('Console empty state: one "Try it now" next to pairing your own', await pg.until('[...document.querySelectorAll(".cn-welcome button")].some((b) => b.textContent.includes("Try it now")) && document.body.textContent.includes("Pair with my Leeway")'));
  await pg.ev('document.querySelector(".cn-try").scrollIntoView({ block: "center" })');
  await pg.shot('02-console-welcome');
  await pg.clickText('Try it now');
  check('Try it now (in Telegram): "Run a real Leeway for 20 min" first, the sample second', await pg.until('(() => { const b = [...document.querySelectorAll(".cn-trysheet button")]; return b[0]?.textContent.includes("Run a real Leeway for 20 min") && b[1]?.textContent.includes("look at a sample"); })()'));
  await pg.shot('02b-try-choice');
  await pg.clickText('Run a real Leeway for 20 min');
  check('start: the demo Leeway starts and hands over its lc2_ pairing string: its key, labelled Demo', await pg.until('document.querySelector(".cn-pairm b")?.textContent === "Leeway demo agent found" && document.querySelector(".cn-pagehead .cn-kicker")?.textContent.startsWith("Demo")', 90_000), await pg.ev('document.body.innerText.replace(/\\s+/g, " ").slice(0, 600)'));
  const tStart = Math.round((Date.now() - t0) / 1000);
  await pg.shot('03-demo-key');
  await pg.clickText('Continue');
  check('pairing v3: commit, the demo Leeway\'s signed nonce, reveal: the code and the demo terminal', await pg.until('!!document.querySelector(".cn-bigcode") && !!document.querySelector(".cn-term")', 40_000));
  const code = await pg.ev('document.querySelector(".cn-bigcode").textContent');
  check(`code: ${code}`, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(code));
  await pg.until('document.querySelector(".cn-term")?.textContent.includes("A phone started the pairing")', 15_000);
  await pg.shot('04-demo-terminal');
  await pg.clickText('Type the code from this screen for me');
  check('demo terminal: the code is filled from this screen', await pg.until(`document.querySelector(".cn-term__in")?.value === ${JSON.stringify(code)}`));
  await pg.clickText('Enter', '.cn-term button');
  check('demo terminal: the code matched; it prints its own code for the phone', await pg.until('/^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(document.querySelector(".cn-term__code")?.textContent || "") && document.querySelector(".cn-term")?.textContent.includes("Type this code into the phone:")', 30_000), await pg.ev('document.querySelector(".cn-term")?.innerText.slice(0, 600)'));
  const code2 = await pg.ev('document.querySelector(".cn-term__code").textContent');
  await pg.shot('04b-demo-terminal-machine-code');
  await pg.clickText("Type the demo terminal's code for me");
  check('phone: the demo terminal\'s code is filled in', await pg.until(`document.querySelector(".cn-input--code")?.value === ${JSON.stringify(code2)}`));
  await pg.clickText('Check the code');
  check('phone: both codes matched, then the PIN', await pg.until('!!document.querySelector(".cn-pin")', 10_000));
  await pg.shot('05-demo-pin');
  await pg.type('5813'); await pg.type('27'); await pg.ev('document.querySelector(".cn-pin__ok").click()');
  check('PIN: asked twice', await pg.until('document.querySelector(".cn-pin__title")?.textContent === "Type it again"'));
  await pg.type('581327'); await pg.ev('document.querySelector(".cn-pin__ok").click()');
  check('paired: the pair-confirm, then Leeway enrolled the phone (signed by the demo owner key)', await pg.until('!!document.querySelector(".cn-livedemo") && !document.querySelector(".cn-bigcode")', 40_000), await pg.ev('document.body.innerText.slice(0, 300)'));
  check('Demo everywhere: the ribbon, and the machine is "Leeway demo agent"', await pg.until('document.querySelector(".cn-livedemo b")?.textContent === "Demo" && document.querySelector(".cn-title")?.textContent.includes("Leeway demo agent")', 20_000));
  check('timeline: the agent\'s payments show up (paid by Leeway\'s policy)', await pg.until('[...document.querySelectorAll(".cn-tl__it--ok")].length >= 2', 40_000));
  check('inbox: the real $4 request is waiting, approvable', await pg.until('[...document.querySelectorAll(".cn-appr")].some((x) => x.textContent.includes("$4.00"))', 40_000), await pg.ev('document.body.innerText.slice(0, 500)'));
  const heldAt = Math.round((Date.now() - t0) / 1000);
  await pg.top();
  await pg.shot('05-demo-console-held');
  await pg.ev('document.querySelector(".cn-tl").scrollIntoView({ block: "start" })');
  await pg.shot('06-demo-timeline');
  // approve: detail, hold, PIN
  await pg.ev('[...document.querySelectorAll(".cn-appr")].find((x) => x.textContent.includes("$4.00")).click()');
  check('detail: why it was held (above the per-payment limit), the Demo ribbon on this page too', await pg.until('document.querySelector(".cn-lines")?.textContent.includes("per-transaction limit") && !!document.querySelector(".cn-livedemo")'));
  await pg.shot('07-demo-detail');
  await pg.press('.cn-hold', 1100);
  check('hold to approve opens the PIN pad', await pg.until('!!document.querySelector(".cn-sheet .cn-pin")'));
  check('PIN pad: the visitor\'s own PIN, no demo PIN named (the live demo agent is a real paired Leeway)', await pg.ev('(() => { const t = document.querySelector(".cn-sheet .cn-pin")?.textContent || ""; return !/Demo PIN|246810/.test(t) && t.includes("Your Leeway checks it"); })()'));
  await pg.type('581327'); await pg.ev('document.querySelector(".cn-pin__ok").click()');
  check('approved: confirmed by the demo Leeway\'s signed result', await pg.until('document.querySelector(".cn-toast")?.textContent.includes("Approved. Confirmed")', 30_000));
  check('timeline: the agent retried with the approval and it was paid', await pg.until('[...document.querySelectorAll(".cn-tl__it")].some((x) => x.textContent.includes("Paid data.example"))', 30_000));
  check('ledger tile: Leeway\'s ledger verifies and counts entries', await pg.until('/Verified · [0-9]+/.test(document.querySelector(".cn-tiles")?.textContent || "")', 20_000));
  await pg.top();
  await pg.shot('08-demo-approved');
  // the burst, then STOP
  check('burst: news calls paid in the demo owner\'s budget session', await pg.until('[...document.querySelectorAll(".cn-tl__it")].filter((x) => x.textContent.includes("Paid news.example")).length >= 2', 60_000));
  await pg.press('.cn-stop');
  await pg.until('!!document.querySelector(".cn-hold--stop")');
  await pg.press('.cn-hold--stop', 1500);
  check('STOP: confirmed by the demo Leeway', await pg.until('!!document.querySelector(".cn-stopped") || document.querySelector(".cn-toast")?.textContent.includes("Stopped. Confirmed")', 30_000));
  check('summary: "N paid · 1 held (you approved) · 1 refused by policy · M refused after your STOP"', await pg.until('/paid · 1 held \\(you approved\\) · 1 refused by policy · [0-9]+ refused after your STOP/.test(document.querySelector(".cn-sum__line")?.textContent || "")', 60_000), await pg.ev('document.querySelector(".cn-sum__line")?.textContent || document.body.innerText.slice(0, 300)'));
  await pg.top();
  await pg.shot('09-demo-stopped-summary');
  await pg.ev('document.querySelector(".cn-sum").scrollIntoView({ block: "start" })');
  await pg.shot('10-demo-summary');
  // end -> demo over
  await pg.clickText('End', '.cn-livedemo button');
  await pg.until('!!document.querySelector(".cn-sheet")');
  await pg.clickText('End the demo', '.cn-sheet button');
  check('end: the demo is over, its sandbox deleted; the summary stays', await pg.until('document.querySelector(".cn-h2")?.textContent === "Demo over" && !!document.querySelector(".cn-sum")', 30_000), await pg.ev('document.body.innerText.slice(0, 300)'));
  await pg.shot('11-demo-over');
  check('end: the instance folder is gone on the demo service', await (async () => { for (let i = 0; i < 40; i++) { const x = [...sup._instances.values()][0]; if (x?.endedAt && x.removed) return true; await sleep(250); } return false; })());
  await pg.clickText('Install on your own agent');
  // the dev page's nav() records the route (window.__console.calls) instead of changing the hash
  check('"Install on your own agent" goes to #/setup', await pg.until('location.hash === "#/setup" || window.__console.calls.some((c) => c[0] === "nav" && c[1] === "#/setup")', 5000));
  await pg.clickText('Back to the Console');
  check('"Back to the Console" after the demo: the welcome, not a second demo', await pg.until('!!document.querySelector(".cn-welcome")', 8000) && (await sleep(1500), sup._instances.size === 1));
  await health(pg, 'Live demo');
  check('the page used the same Owner Console path as a real machine (claim, outbox, send, state through the relay)', ['/app-api/console/pair/claim', '/outbox', '/send', '/state'].every((x) => pg.requests.some((u) => u.includes(x))));
  console.log(`  (pairing string after ${tStart} s, held request in the inbox after ${heldAt} s, whole run ${Math.round((Date.now() - t0) / 1000)} s)`);
  await pg.close();

  // ---- a phone that is already paired: the demo machine is ADDED, never a silent switch -------------------------------
  const p2 = await openPage();
  await p2.go(`${origin}/app/screens/console/dev/dev.html?api=1&user=7008`);
  await p2.until('!!document.querySelector(".cn-welcome")');
  // this phone's own pairing (a record like the one pairing v3 writes: ids that are its keys' hashes, PIN secret, confirmed;
  // its mailbox is not on this relay, so the console shows it as a lost pairing once the demo is added)
  const ownId = await p2.ev(`(async () => { const { newKeys, newPinSecret, PAIR_PV } = await import('/app/screens/console/protocol.js'); const { openKeystore } = await import('/app/screens/console/keystore.js');
    const ks = await openKeystore(); const m = await newKeys({ extractable: false }); const d = await newKeys({ extractable: false }); d.pinSecret = await newPinSecret();
    await ks.put({ machineId: m.id, machine: { id: m.id, signPub: m.signPub, boxPub: m.boxPub }, device: d, mbox: 'MBOXOWN000000000000000', seq: 1, lastStateSeq: 0, label: 'Test phone', machineLabel: 'My build box', pairedAt: Date.now(), pv: PAIR_PV, confirmed: true }); return m.id; })()`);
  await p2.go(`${origin}/app/screens/console/dev/dev.html?api=1&user=7008&again=1#/console/live-demo`);
  check('already paired: "Add the Leeway demo agent?" first, naming the machine that stays paired', await p2.until('document.querySelector(".cn-h2")?.textContent === "Add the Leeway demo agent?" && document.querySelector(".cn-pairm")?.textContent.includes("My build box")', 15_000), await p2.ev('document.body.innerText.slice(0, 300)'));
  check('already paired: no demo started before the owner says so', sup._instances.size === 1);
  await p2.shot('12-add-demo-machine');
  await p2.clickText('Add the demo machine');
  check('add: the demo pairs as a second machine (its key, then the code step names it an added machine)', await p2.until('document.querySelector(".cn-pairm b")?.textContent === "Leeway demo agent found"', 90_000));
  await p2.clickText('Continue');
  check('add: the confirm step shows the demo machine (name, id) next to the code and the demo terminal', await p2.until('!!document.querySelector(".cn-term") && !!document.querySelector(".cn-bigcode") && [...document.querySelectorAll(".cn-pairm")].some((x) => x.textContent.includes("an added machine"))', 40_000));
  await p2.until('document.querySelector(".cn-term")?.textContent.includes("A phone started the pairing")', 15_000);
  await p2.shot('13-add-demo-terminal');
  await p2.clickText('Type the code from this screen for me');
  await p2.clickText('Enter', '.cn-term button');
  await p2.until('/^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(document.querySelector(".cn-term__code")?.textContent || "")', 30_000);
  await p2.clickText("Type the demo terminal's code for me");
  await p2.clickText('Check the code');
  check('add: both codes matched, then the PIN', await p2.until('!!document.querySelector(".cn-pin")', 10_000));
  await p2.type('604217'); await p2.ev('document.querySelector(".cn-pin__ok").click()');
  await p2.until('document.querySelector(".cn-pin__title")?.textContent === "Type it again"');
  await p2.type('604217'); await p2.ev('document.querySelector(".cn-pin__ok").click()');
  check('add: paired, "Your own Leeway stays paired"', await p2.until('!!document.querySelector(".cn-livedemo") && window.__toasts.some((t) => /Your own Leeway stays paired/.test(t))', 40_000), await p2.ev('window.__toasts.join(" | ")'));
  const recs = await p2.ev(`(async () => { const { openKeystore } = await import('/app/screens/console/keystore.js'); return (await (await openKeystore()).list()).map((r) => ({ id: r.machineId, demo: !!r.demo })); })()`);
  check('add: both pairings are on the phone (own + demo); the own one untouched', recs.length === 2 && recs.some((r) => r.id === ownId && !r.demo) && recs.some((r) => r.demo), JSON.stringify(recs));
  await p2.clickText('End', '.cn-livedemo button');
  await p2.until('!!document.querySelector(".cn-sheet")');
  await p2.clickText('End the demo', '.cn-sheet button');
  check('end: demo over offers "Back to your Leeway"', await p2.until('document.querySelector(".cn-h2")?.textContent === "Demo over" && [...document.querySelectorAll("button")].some((b) => b.textContent.includes("Back to your Leeway"))', 30_000));
  await p2.shot('14-demo-over-back-to-own');
  await p2.clickText('Back to your Leeway');
  check('end: the phone is back on its own machine; the demo pairing is forgotten', await p2.until(`window.__console.ctrl._debug.S.rec?.machineId === ${JSON.stringify(ownId)}`, 10_000) && (await p2.ev(`(async () => { const { openKeystore } = await import('/app/screens/console/keystore.js'); return (await (await openKeystore()).list()).map((r) => r.machineId).join(); })()`)) === ownId);
  await health(p2, 'Added machine');
  await p2.close();
} catch (e) {
  check(`no crash (${e.message})`, false);
} finally {
  try { ws.close(); } catch { /* */ }
  stopChrome();
  await sup.close();
  supSrv.close(); server.closeAllConnections?.(); server.close(); relay.close?.();
  await sleep(500);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Chrome may hold its profile a moment */ }
}
if (failed) console.log(`demo service log:\n  ${supLog.slice(-30).join('\n  ')}`);
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
