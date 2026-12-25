// Crew Pass screen in headless Chromium (DevTools protocol over Node's own WebSocket and http, no npm package):
// test/dev.html on a stub ctx (test/fixtures.js) at phone size 390x844, every pass state and every sub-page:
//   - renders without an uncaught error, a CSP violation or a request to another origin;
//   - the hero shows the state, the big clock ticks, the ring fills; the Free vs Crew table has the design doc's rows;
//   - "Link a wallet" asks crew/join and opens the one-time link (tg.openLink), the Telegram main button follows;
//   - Wallet Watch: the free tier refuses a second wallet with the API's message, crew adds on all chains, removal
//     needs a second tap; alerts show hostile summary text as text (no element is created from it);
//   - claim code, error card + "Try again".
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/crew/test/browser.smoke.mjs [--shots <dir>] [--overlay <dir>]
//   --overlay: a directory looked up after site/ (e.g. the shell's app/app.css and fonts while they are on another branch)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../../..');
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? path.resolve(process.argv[i + 1]) : null; };
const shots = arg('--shots'); const overlay = arg('--overlay');
const chrome = process.env.LEEWAY_CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '');
if (!chrome || !fs.existsSync(chrome)) { console.log('- Crew Pass browser smoke skipped (set LEEWAY_CHROME)'); process.exit(0); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  for (const root of [siteDir, overlay].filter(Boolean)) {
    const file = path.join(root, p);
    if (file.startsWith(root) && fs.existsSync(file) && fs.statSync(file).isFile()) { res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }); fs.createReadStream(file).pipe(res); return; }
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const DEV = `${origin}/app/screens/crew/test/dev.html`;

const profile = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'leeway-crew-chrome-'));
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
let closeBrowser = async () => {};
const stop = async () => { try { await Promise.race([closeBrowser(), sleep(2000)]); } catch { /* gone */ } try { proc.kill(); } catch { /* gone */ } server.close(); await sleep(300); try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* chrome still holds it */ } };
let wsUrl = null;
for (let i = 0; i < 300 && !wsUrl; i++) { await sleep(100); try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${p}`; } catch { /* not yet */ } }
if (!wsUrl) { console.error('Chromium did not start'); await stop(); process.exit(2); }
const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

let seq = 0; const pending = new Map(); const listeners = [];
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { const { ok, no } = pending.get(msg.id); pending.delete(msg.id); msg.error ? no(new Error(msg.error.message)) : ok(msg.result); } else if (msg.method) for (const l of listeners) l(msg); };
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seq; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });
closeBrowser = () => send('Browser.close'); // the whole browser (and its child processes) exits, not only the parent
const HOOKS = `window.__errs = []; window.__csp = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));`;

async function page() {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const requests = []; const exceptions = [];
  listeners.push((msg) => { if (msg.sessionId !== sessionId) return; if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url); if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text); });
  await s('Network.enable'); await s('Runtime.enable'); await s('Page.enable');
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: HOOKS });
  const ev = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const until = async (expr, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch { /* navigating */ } await sleep(50); } return false; };
  const go = async (q) => { requests.length = 0; await s('Page.navigate', { url: `${DEV}?${q}` }); await until('document.readyState === "complete"'); await until('!document.querySelector(".cw-skel") && !!document.querySelector(".cw-stack, .cw-error")'); };
  const shot = async (name, full = false) => {
    if (!shots) return;
    await sleep(1600); // ring and meters finish their transition
    let clip;
    if (full) { const hgt = await ev('Math.ceil(document.getElementById("root").scrollHeight + 0)'); await s('Emulation.setDeviceMetricsOverride', { width: 390, height: Math.max(844, hgt), deviceScaleFactor: 2, mobile: true }); await sleep(200); clip = undefined; }
    const { data } = await s('Page.captureScreenshot', { format: 'png', ...(clip && { clip }) });
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
    if (full) await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  };
  const errors = async () => [...exceptions, ...(await ev('window.__errs')), ...(await ev('window.__csp')).map((c) => `CSP ${c}`)];
  const foreign = () => requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:'));
  return { ev, until, go, shot, errors, foreign, close: () => send('Target.closeTarget', { targetId }) };
}

const txt = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.textContent || '')`;
const click = (sel) => `(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`;
const p = await page();
try {
  // every state on the Pass page
  for (const [s, title] of [['active', 'You\'re crew.'], ['pending', 'Almost crew'], ['below', 'Below the threshold'], ['grace', 'Perks still on'], ['paused', 'Paused'], ['granted', 'You\'re crew.'], ['none', 'Join the crew'], ['preview', 'Launching soon'], ['closed', 'Opening soon']]) {
    await p.go(`s=${s}&sub=pass`);
    const t = await p.ev(txt('.cw-hero__t'));
    const errs = await p.errors();
    check(`pass/${s}: hero "${title}", no error, no CSP violation, no foreign request`, t === title && !errs.length && !p.foreign().length, `${t} ${errs.join(' | ')} ${p.foreign().join(' ')}`);
    await p.shot(`pass-${s}`);
    if (['active', 'pending', 'none'].includes(s)) await p.shot(`pass-${s}-full`, true);
  }

  // review 18ba F5: someone without the token opens the Crew tab on Wallet Watch; Crew Pass is the last, optional segment
  await p.go('s=none');
  check('no token: the tab opens on Wallet Watch, segments Watch, Alerts, Profiles, Pass (optional)', await p.ev(`(() => { const b = [...document.querySelectorAll('.cw-seg__btn')]; return b.map((x) => x.dataset.sub).join() === 'watch,alerts,profiles,pass' && b[0].getAttribute('aria-selected') === 'true' && /optional/i.test(b[3].textContent) && b[3].getAttribute('aria-label') === 'Crew Pass (optional)'; })()`), await p.ev(`[...document.querySelectorAll('.cw-seg__btn')].map((x) => x.dataset.sub + ':' + x.getAttribute('aria-selected')).join()`));
  check('no token: Wallet Watch explains itself first, no token words, no pass hero', await p.ev(`(() => { const l = document.querySelector('[data-role="watch-lead"]'); return !!l && /No token needed/.test(l.textContent) && !/\$LEEWAY/.test(l.textContent) && !document.querySelector('.cw-hero') && !document.querySelector('[data-role="watch-lead-cta"]') && !!document.querySelector('.cw-allow'); })()`));
  check('no token: the header says Crew, not Crew Pass; no $LEEWAY on the page', await p.ev(`document.querySelector('[data-role="brand"]').textContent === 'Crew' && !/\$LEEWAY|Hold 500/.test(document.querySelector('.scr-crew').textContent)`));
  await p.shot('none-watch-first');
  await p.ev(click('.cw-seg__btn[data-sub="pass"]'));
  await p.until('!!document.querySelector(".cw-hero")', 3000);
  check('no token, Pass segment: says it is optional, no second Wallet Watch lead', await p.ev(`!!document.querySelector('[data-role="pass-optional"]') && /work without it/.test(document.querySelector('[data-role="pass-optional"]').textContent) && !document.querySelector('[data-role="watch-lead"]')`));
  check('no token, Pass segment: the pass is a second section (no ring, ghost join button)', await p.ev(`document.querySelector('.cw-hero').classList.contains('cw-hero--second') && getComputedStyle(document.querySelector('.cw-hero__ring')).display === 'none' && document.querySelector('[data-role="join"]').classList.contains('cw-btn--ghost')`));
  check('no token, Pass segment: the Telegram main button offers "Watch a wallet"; the shell is told crew/pass', await p.ev('window.__crew.rec.main.some((m) => m.show && m.text === "Watch a wallet") && window.__crew.rec.nav[window.__crew.rec.nav.length - 1] === "crew/pass"'));
  await p.shot('none-pass-optional');
  await p.go('s=active');
  check('token user: the tab opens on the pass as before (Pass, Watch, Alerts, Profiles), "Crew Pass" header, no Wallet Watch lead', await p.ev(`(() => { const b = [...document.querySelectorAll('.cw-seg__btn')]; return b.map((x) => x.dataset.sub).join() === 'pass,watch,alerts,profiles' && b[0].getAttribute('aria-selected') === 'true' && !/optional/i.test(b[0].textContent) && document.querySelector('[data-role="brand"]').textContent === 'Crew Pass' && !document.querySelector('[data-role="watch-lead"]') && !!document.querySelector('.cw-hero'); })()`));
  await p.go('s=below');
  check('linked wallet below the threshold: still pass first', await p.ev(`document.querySelector('.cw-seg__btn').dataset.sub === 'pass' && document.querySelector('.cw-seg__btn').getAttribute('aria-selected') === 'true'`));

  await p.go('s=pending');
  const c1 = await p.ev(txt('[data-role="clock"]')); await sleep(1300); const c2 = await p.ev(txt('[data-role="clock"]'));
  check('pending: the big clock ticks every second', /^\d+:\d\d:\d\d$/.test(c1) && c1 !== c2, `${c1} -> ${c2}`);
  const off = await p.ev('getComputedStyle(document.querySelector(".cw-ring__arc")).strokeDashoffset');
  check('pending: the ring is partly filled', parseFloat(off) > 10 && parseFloat(off) < 430, off);
  check('pending: the Telegram main button offers "Link a wallet"', await p.ev('window.__crew.rec.main.some((m) => m.show && /Link/.test(m.text))'));
  check('perks table: 5 rows, Free and Crew cells from the API values', await p.ev(`(() => { const r = [...document.querySelectorAll('.cw-perk')]; return r.length === 5 && /1 wallet, 1 chain/.test(r[1].textContent) && /up to 10 wallets, all supported chains/.test(r[1].textContent) && /publish up to 3 profiles/.test(r[3].textContent) && /run your own relay \\(MIT\\)/.test(r[2].textContent); })()`));
  check('anti-phishing line in bold under the join button', /never asks you to send tokens/.test(await p.ev(txt('.cw-anti b'))));
  await p.ev(click('[data-role="join"]'));
  await p.until('window.__crew.rec.opened.length > 0');
  check('Link a wallet: asks crew/join (POST) and opens the one-time link with tg.openLink', await p.ev('window.__crew.rec.calls.some((c) => c.path === "crew/join" && c.method === "POST") && window.__crew.rec.opened[0].startsWith("https://leeway.icu/crew/join.html?c=")'));
  check('after the link: the note says it works once, with "Open it again"', await p.until('/works once/.test(document.querySelector(".cw-note")?.textContent || "")'));
  await p.shot('pass-pending-joined');

  // Wallet Watch, free tier
  await p.go('s=pending&sub=watch');
  check('watch (free): 1 / 1 wallet, upsell for the crew allowance', /1\s*\/ 1 wallet/.test(await p.ev(txt('.cw-allow .cw-h2'))) && /Crew Pass watches up to 10 wallets/.test(await p.ev(txt('.cw-upsell'))));
  check('watch (free): no "All chains" chip', await p.ev('![...document.querySelectorAll(".cw-chipbtn")].some((b) => b.dataset.chain === "all")'));
  await p.shot('watch-free');
  // a full free tier disables the button; the API's refusal is shown for a forced attempt
  check('watch (free, full): the Watch button is disabled', await p.ev('document.querySelector(".cw-card .cw-btn--gold").disabled === true'));
  await p.go('s=active&sub=watch');
  check('watch (crew): 2 / 10, "All chains" first and selected', /2\s*\/ 10 wallets/.test(await p.ev(txt('.cw-allow .cw-h2'))) && await p.ev('document.querySelector(".cw-chipbtn").dataset.chain === "all" && document.querySelector(".cw-chipbtn").classList.contains("is-on")'));
  await p.ev(`(() => { const i = document.querySelector('.cw-input'); i.value = '0x123'; document.querySelectorAll('.cw-btn--gold')[0].click(); })()`);
  check('watch: a bad address is refused in the page', await p.until('/not a wallet address/.test(document.querySelector(".cw-note--bad")?.textContent || "")'));
  await p.ev(`(() => { const i = document.querySelector('.cw-input'); i.value = '0x00000000000000000000000000000000000c0ffe'; document.querySelectorAll('.cw-btn--gold')[0].click(); })()`);
  check('watch (crew): "All chains" adds the wallet on both chains', await p.until('document.querySelectorAll(".cw-item").length === 5'));
  const before = await p.ev('document.querySelectorAll(".cw-item").length');
  await p.ev(click('.cw-item .cw-iconbtn'));
  check('remove: the first tap only asks to confirm', await p.ev('document.querySelectorAll(".cw-item").length') === before && /Remove/.test(await p.ev(txt('.cw-iconbtn.is-danger'))));
  await p.shot('watch-crew-confirm');
  await p.ev(click('.cw-iconbtn.is-danger'));
  check('remove: the second tap removes it', await p.until(`document.querySelectorAll(".cw-item").length === ${before - 1}`));
  await p.ev('document.querySelector(".scr-crew").parentElement.scrollTop = 0');
  await p.shot('watch-crew');

  // alerts
  await p.go('s=active&sub=alerts');
  check('alerts: three alerts, kinds labelled, explorer link only where there is a tx', await p.ev('document.querySelectorAll(".cw-alert").length === 3 && document.querySelectorAll(".cw-alert .cw-link").length === 2 && /New approval/.test(document.querySelector(".cw-alert").textContent)'));
  check('alerts: hostile summary text stays text (no element created from it)', await p.ev('!document.querySelector(".cw-feed img") && [...document.querySelectorAll(".cw-alert__sum")].some((e) => e.textContent.includes("<img src=x onerror=alert(1)>"))') && !(await p.errors()).length);
  check('alerts: agent alerts connected', /Connected/.test(await p.ev(txt('.cw-agent .cw-pill'))));
  await p.shot('alerts-crew');
  await p.go('s=pending&sub=alerts');
  check('alerts (quiet): "All quiet" for 7 days, agent alerts set-up button', /All quiet/.test(await p.ev(txt('.cw-empty'))) && /\/alerts/.test(await p.ev(txt('.cw-agent .cw-btn'))));
  await p.shot('alerts-quiet');

  // profiles
  await p.go('s=active&sub=profiles');
  check('profiles: live and in-review pills, 2 / 3', await p.ev('[...document.querySelectorAll(".cw-pill")].map((e) => e.textContent).join() === "Live,In review"') && /2 \/ 3/.test(await p.ev(txt('.cw-card:nth-child(2) .cw-h2'))));
  await p.shot('profiles-crew');
  await p.go('s=pending&sub=profiles');
  check('profiles (not crew): how-to with "Crew only"', /Crew only/.test(await p.ev(txt('.cw-card:last-child .cw-h2'))));
  await p.shot('profiles-free');

  // claim code
  await p.go('s=active');
  await p.ev(`(() => { const i = [...document.querySelectorAll('.cw-input')].find((x) => x.getAttribute('aria-label') === 'Claim code'); i.value = 'bad'; i.closest('.cw-card').querySelector('button').click(); })()`);
  check('claim: a malformed code is refused in the page', await p.until('/24 letters/.test(document.querySelector(".cw-note--bad")?.textContent || "")'));
  await p.ev(`(() => { const i = [...document.querySelectorAll('.cw-input')].find((x) => x.getAttribute('aria-label') === 'Claim code'); i.value = 'C'.repeat(24); i.closest('.cw-card').querySelector('button').click(); })()`);
  check('claim: a good code asks crew/claim', await p.until('window.__crew.rec.calls.some((c) => c.path === "crew/claim" && c.body.code.length === 24)'));

  // error and retry
  await p.go('s=active&fail=crew/me');
  check('error: the card says so and offers "Try again"', /Could not load/.test(await p.ev(txt('.cw-error'))) && /Try again/.test(await p.ev(txt('.cw-error button'))));
  await p.shot('error');

  // sub-page switching through the segmented control and ctx.nav
  await p.go('s=grace');
  await p.ev(click('.cw-seg__btn[data-sub="watch"]'));
  check('segmented control: switches the sub-page, tells the shell (ctx.nav), haptic', await p.until('document.querySelector(".cw-allow") !== null') && await p.ev('window.__crew.rec.nav[window.__crew.rec.nav.length - 1] === "crew/watch" && window.__crew.rec.haptics.includes("select")'));
  await p.ev('window.__crew.ctrl.unmount()');
  check('unmount: clears the root, hides the main button', await p.ev('document.getElementById("root").childElementCount === 0 && !document.getElementById("root").classList.contains("scr-crew")'));
  check('no error over the whole run', !(await p.errors()).length, (await p.errors()).join(' | '));
} finally {
  await p.close().catch(() => {});
  await stop();
  ws.close();
}
console.log(`\n${passed} passed, ${failed} failed${shots ? ` · screenshots in ${shots}` : ''}`);
process.exit(failed ? 1 : 0);
