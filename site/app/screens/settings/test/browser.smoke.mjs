// Settings screen and the Crew > Alerts card in headless Chromium (DevTools protocol over Node's own WebSocket and
// http, no npm package), at phone size 390x844, on the digest stub (test/fixtures.js):
//   - renders without an uncaught error, a CSP violation or a request to another origin;
//   - the switch is a role=switch, off by default; a tap posts { on: true } and shows the next send; a refused change
//     rolls back with the reason; off posts { on: false };
//   - the preview lists this week's lines; markup in a line stays text;
//   - service off: the switch is disabled with a note; no bot chat yet: "Open @LeewayProBot"; a failed load: "Try again";
//   - Crew > Alerts carries the same card, compact, with the preview behind a button.
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/settings/test/browser.smoke.mjs [--shots <dir>]
//   --shots: writes miniapp-settings.png and miniapp-crew-toggle.png there
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../../..');
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? path.resolve(process.argv[i + 1]) : null; };
const shots = arg('--shots');
const chrome = process.env.LEEWAY_CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '');
if (!chrome || !fs.existsSync(chrome)) { console.log('- Settings browser smoke skipped (set LEEWAY_CHROME)'); process.exit(0); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(siteDir, p);
  if (file.startsWith(siteDir) && fs.existsSync(file) && fs.statSync(file).isFile()) { res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }); fs.createReadStream(file).pipe(res); return; }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const DEV = `${origin}/app/screens/settings/dev.html`;
const CREW = `${origin}/app/screens/crew/test/dev.html`;

const profile = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'leeway-settings-chrome-'));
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
closeBrowser = () => send('Browser.close');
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
  const go = async (url, ready = '!!document.querySelector(".dgc") && document.querySelector(".dgc").dataset.state !== "loading"') => {
    requests.length = 0; await s('Page.navigate', { url }); await until('document.readyState === "complete"'); await until(ready);
  };
  const shot = async (name) => {
    if (!shots) return;
    await sleep(900); // entrance animations finish
    const { data } = await s('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const errors = async () => [...exceptions, ...(await ev('window.__errs')), ...(await ev('window.__csp')).map((c) => `CSP ${c}`)];
  const foreign = () => requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:'));
  return { ev, until, go, shot, errors, foreign, close: () => send('Target.closeTarget', { targetId }) };
}

const txt = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.textContent || '')`;
const click = (sel) => `(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`;
const calls = (pred) => `window.__settings.calls.filter((c) => ${pred}).length`;
const p = await page();
try {
  // outside Telegram: the Sound row and the privacy link, no weekly card (it needs the Telegram session), a link to the bot
  await p.go(`${DEV}?s=off&tg=0`);
  check('settings/outside Telegram: "Your agents this week" still shows (it needs no Telegram)', await p.ev('Boolean(document.querySelector(\'[data-role="agent-digest"]\'))'));
  check('settings/outside Telegram: Sound row, a link to the bot instead of the card, no API call', await p.ev('Boolean(document.querySelector("[data-sound-settings]")) && !document.querySelector(".dgc") && /Open the app in Telegram/.test(document.body.textContent) && /What is kept/.test(document.body.textContent)') && (await p.ev(calls('true'))) === 0);
  // off, the default
  await p.go(`${DEV}?s=off`);
  const errs0 = await p.errors();
  check('settings/off: renders, no error, no CSP violation, no foreign request', !errs0.length && !p.foreign().length, `${errs0.join(' | ')} ${p.foreign().join(' ')}`);
  check('settings/off: header and the Crew card titled "Your Crew week"', /settings\./.test(await p.ev(txt('.lw-title'))) && (await p.ev(txt('.dgc-title'))) === 'Your Crew week');
  check('settings/off: two summaries, "Your agents this week" first, with the exact env line and a way to #/setup', await p.ev(`(() => { const a = document.querySelector('[data-role="agent-digest"]'); const c = document.querySelector('.dgc'); return !!a && !!c && !!(a.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) && a.querySelector('code').textContent === 'LEEWAY_TELEGRAM_DIGEST=weekly' && a.querySelector('[data-nav="setup"]') && /Two different messages/.test(document.body.textContent); })()`));
  check('settings/off: a role=switch, off, enabled, labelled', await p.ev('(() => { const b = document.querySelector(".dgc-switch"); return b.getAttribute("role") === "switch" && b.getAttribute("aria-checked") === "false" && !b.disabled && b.getAttribute("aria-label") === "Your Crew week, in the bot"; })()'));
  check('settings/off: the send slot in UTC', /Sundays at 17:00 UTC/.test(await p.ev(txt('.dgc-when'))));
  check('settings/off: the preview loads by itself, five lines in a gold-ruled list', await p.until('document.querySelectorAll(".dgc-line").length === 5') && /This week so far/.test(await p.ev(txt('.dgc-pv-head'))));
  check('settings/off: the digest stylesheet came from the same origin, once', await p.ev('document.querySelectorAll("link#lw-digest-card-css").length === 1 && getComputedStyle(document.querySelector(".dgc-switch")).borderRadius === "999px"'));
  check('settings/off: the Sound row first, three "how it works" rules, the privacy and bot rows', await p.ev('document.querySelectorAll(".scr-settings__rules li").length === 3 && document.querySelector(".lw-row")?.hasAttribute("data-sound-settings") && [...document.querySelectorAll(".lw-row")].some((r) => /@LeewayProBot/.test(r.textContent)) && [...document.querySelectorAll(".lw-row")].some((r) => /What is kept/.test(r.textContent))'));

  // on
  await p.ev(click('.dgc-switch'));
  check('tap: optimistic on at once, then POST { on: true }', (await p.ev('document.querySelector(".dgc-switch").getAttribute("aria-checked")')) === 'true' && await p.until(`${calls('c.method === "POST" && c.body.on === true')} === 1`));
  check('tap: the next send with its date and a countdown', await p.until('/^Next one \\d{1,2} [A-Z][a-z]{2,3}, in /.test(document.querySelector(".dgc-next").textContent)'), await p.ev(txt('.dgc-next')));
  check('tap: the card turns gold (is-on), the switch works again, a haptic', await p.until('document.querySelector(".dgc").classList.contains("is-on") && !document.querySelector(".dgc-switch").disabled') && await p.ev('window.__settings.haptics.includes("success")'));
  await p.ev('document.querySelector(".screen").scrollTop = 0');
  await p.shot('miniapp-settings');
  // off again
  await p.ev(click('.dgc-switch'));
  check('tap again: POST { on: false }, off, the next send gone', await p.until(`${calls('c.method === "POST" && c.body.on === false')} === 1`) && await p.until('document.querySelector(".dgc-switch").getAttribute("aria-checked") === "false" && document.querySelector(".dgc-next").hidden'));

  // a refused change rolls back
  await p.go(`${DEV}?s=off&fail=toggle`);
  await p.ev(click('.dgc-switch'));
  check('refused: back to off with the server\'s reason, in red', await p.until('document.querySelector(".dgc-switch").getAttribute("aria-checked") === "false" && /Too many changes/.test(document.querySelector(".dgc-note").textContent) && document.querySelector(".dgc-note").classList.contains("is-bad")'));

  // on already, last send shown
  await p.go(`${DEV}?s=on`);
  check('settings/on: on, next and last send', (await p.ev('document.querySelector(".dgc-switch").getAttribute("aria-checked")')) === 'true' && /Next one .* · Last one /.test(await p.ev(txt('.dgc-next'))));

  // hostile preview text
  await p.go(`${DEV}?s=on&hostile=1`);
  await p.until('document.querySelectorAll(".dgc-line").length === 6');
  check('preview: markup in a line stays text, no element is created from it', await p.ev('!document.querySelector(".dgc-preview img") && window.__pwn === undefined && [...document.querySelectorAll(".dgc-line-text")].some((e) => e.textContent.includes("<img src=x"))'));

  // service off, no bot chat, failed load
  await p.go(`${DEV}?s=unavailable`);
  check('service off: switch disabled, the note says so, no preview', await p.ev('document.querySelector(".dgc-switch").disabled') && /Not switched on in the bot yet/.test(await p.ev(txt('.dgc-note'))) && await p.ev('document.querySelector(".dgc-preview").hidden'));
  await p.go(`${DEV}?s=start`);
  check('no bot chat: switch disabled, "Open @LeewayProBot" opens the bot', await p.ev('document.querySelector(".dgc-switch").disabled') && (await p.ev(txt('.dgc-btn'))) === 'Open @LeewayProBot' && await p.ev(`${click('.dgc-btn')} && window.__settings.haptics.includes("open:https://t.me/LeewayProBot")`));
  await p.go(`${DEV}?s=error`);
  check('failed load: "Try again" asks again', (await p.ev(txt('.dgc-btn'))) === 'Try again' && await p.ev(click('.dgc-btn')) && await p.until(`${calls('c.path === "digest/settings" && c.method === "GET"')} === 2`));

  // the quiet week
  await p.go(`${DEV}?s=on&quiet=1`);
  check('quiet week: two lines and the calm note', await p.until('document.querySelectorAll(".dgc-line").length === 2') && /quiet week/.test(await p.ev(txt('.dgc-preview'))));

  // unmount
  await p.ev('window.__settings.ctrl.unmount()');
  check('unmount: clears the screen', await p.ev('document.querySelector(".screen").childElementCount === 0'));
  check('settings: no error over the run', !(await p.errors()).length, (await p.errors()).join(' | '));

  // Crew > Alerts
  await p.go(`${CREW}?s=active&sub=alerts`, '!!document.querySelector(".cw-alert") && !!document.querySelector(".dgc") && document.querySelector(".dgc").dataset.state !== "loading"');
  check('crew/alerts: the weekly summary card sits under Agent alerts, compact', await p.ev('(() => { const c = document.querySelector(".dgc"); return c.classList.contains("is-compact") && c.previousElementSibling?.classList.contains("cw-agent"); })()'));
  check('crew/alerts: preview behind a button, not loaded until asked', await p.ev('document.querySelector(".dgc-preview").hidden && !window.__crew.rec.calls.some((c) => c.path === "digest/preview")'));
  await p.ev(click('.dgc-switch'));
  check('crew/alerts: the switch posts { on: true } through the same API', await p.until('window.__crew.rec.calls.some((c) => c.path === "digest/settings" && c.method === "POST" && c.body.on === true)') && await p.until('/^Next one /.test(document.querySelector(".dgc-next").textContent)'));
  check('crew/alerts: the card\'s link keeps its own gold style inside the Crew screen', await p.ev('getComputedStyle(document.querySelector(".dgc-link")).color === "rgb(231, 185, 79)"'), await p.ev('getComputedStyle(document.querySelector(".dgc-link")).color'));
  await p.ev('document.querySelector(".dgc").scrollIntoView({ block: "center" })');
  await p.shot('miniapp-crew-toggle');
  await p.ev(click('.dgc-link'));
  check('crew/alerts: "Preview this week" opens the lines', await p.until('document.querySelectorAll(".dgc-line").length === 5') && (await p.ev(txt('.dgc-link'))) === 'Hide the preview');
  // the card survives the Crew screen's re-render (switch sub-page and back)
  await p.ev(click('.cw-seg__btn[data-sub="watch"]'));
  await p.until('!!document.querySelector(".cw-allow")');
  await p.ev(click('.cw-seg__btn[data-sub="alerts"]'));
  check('crew/alerts: back on Alerts the card keeps its state without asking again', await p.until('!!document.querySelector(".dgc.is-on")') && await p.ev('window.__crew.rec.calls.filter((c) => c.path === "digest/settings" && c.method === "GET").length === 1'));
  await p.ev('window.__crew.ctrl.unmount()');
  check('crew: unmount removes the card too', await p.ev('!document.querySelector(".dgc")'));
  const errsC = await p.errors();
  check('crew: no error, no CSP violation, no foreign request', !errsC.length && !p.foreign().length, `${errsC.join(' | ')} ${p.foreign().join(' ')}`);

  // "Play calm music?": music is off by default; offered once, one tap turns it on
  await p.go(`${DEV}?s=off&music=offer`);
  await p.ev('(localStorage.removeItem("lw_music_offer_v1"), true)');
  await p.go(`${DEV}?s=off&music=offer`);
  check('music offer: shown above the Sound row while music is off', await p.until('!!document.querySelector(\'[data-role="music-offer"]\')') && /Play calm music\?/.test(await p.ev(txt('[data-role="music-offer"]'))));
  await p.ev(click('.scr-settings__offer-on'));
  check('music offer: "Play" turns the music on with one tap and is remembered', await p.ev('window.__settings.musicCalls.some((c) => c.on === true) && localStorage.getItem("lw_music_offer_v1") === "on" && /Music on/.test(document.querySelector(\'[data-role="music-offer"]\').textContent)'));
  await p.go(`${DEV}?s=off&music=offer`);
  check('music offer: not asked again', await p.ev('!document.querySelector(\'[data-role="music-offer"]\')'));
  await p.ev('(localStorage.removeItem("lw_music_offer_v1"), true)');
  await p.go(`${DEV}?s=off&music=offer`);
  await p.ev(click('.scr-settings__offer-no'));
  check('music offer: "No thanks" keeps it off and hides the offer', await p.ev('!window.__settings.musicCalls.length && !document.querySelector(\'[data-role="music-offer"]\') && localStorage.getItem("lw_music_offer_v1") === "off"'));
  await p.ev('(localStorage.removeItem("lw_music_offer_v1"), true)');

  // the whole app, local demo (?demo=1 on loopback: the shell with the sample session, shell/demo.js)
  await p.go(`${origin}/app/index.html?demo=1#/more`, '!!document.querySelector(\'.scr-more [data-nav="#/settings"]\')');
  check('app: More lists Settings in its App section', /Settings/.test(await p.ev(txt('.scr-more [data-nav="#/settings"]'))));
  await p.ev(click('.scr-more [data-nav="#/settings"]'));
  check('app: the row opens #/settings through the shell; the card answers from the demo session', await p.until('location.hash === "#/settings" && document.querySelector(".scr-settings .dgc")?.dataset.state === "off"', 8000), await p.ev('location.hash + " " + (document.querySelector(".scr-settings .dgc")?.dataset.state || "no card")'));
  check('app: Settings is a child of More (More stays lit in the tab bar, five tabs)', await p.ev('document.querySelectorAll(".lw-tab").length === 5 && document.querySelector(".lw-tab[data-tab=\\"more\\"]")?.getAttribute("aria-selected") === "true"'), await p.ev('[...document.querySelectorAll(".lw-tab")].map((t) => t.dataset.tab + ":" + t.getAttribute("aria-selected")).join(",")'));
  const errsA = await p.errors();
  check('app: no error, no CSP violation, no foreign request', !errsA.length && !p.foreign().length, `${errsA.join(' | ')} ${p.foreign().join(' ')}`);
} finally {
  await p.close().catch(() => {});
  await stop();
  ws.close();
}
console.log(`\n${passed} passed, ${failed} failed${shots ? ` · screenshots in ${shots}` : ''}`);
process.exit(failed ? 1 : 0);
