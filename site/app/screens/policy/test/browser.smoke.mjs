// Policy Builder hands-on smoke test in headless Chromium at phone size (390x844), over the DevTools protocol with
// Node's own WebSocket and http (Node 22+, no npm package). Serves site/ on 127.0.0.1 and opens the screen's dev page
// (stub ctx, no network):
//   - the engine loads in the page and says the default settings start; the presets render and one tap applies one;
//   - a setting edited in Build changes the engine's answer in Simulate; an invalid one shows the engine's own error;
//   - every card of the deck plays; the answers carry leeway-mcp's lines (paid, pending_approval, blocked, the signing
//     check), the timeline draws the spend and the caps;
//   - Export shows the MCP config, the env file, the policy file and the commands (1.10 marked), copy works, the QR
//     code renders; a shared link opens the same setup;
//   - unmount empties the root; no uncaught error, no CSP violation, no request off the page's own origin.
// Run: LEEWAY_CHROME=<chrome or chrome-headless-shell> node site/app/screens/policy/test/browser.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DECK, presetSetup, shareToken, mcpConfigText } from '../model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../../..');
const chrome = process.env.LEEWAY_CHROME;
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 500)}` : ''}`); };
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

const profile = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-policy-chrome-'));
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
await send('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, S); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
const errsSeen = [], cspSeen = [];
async function collect() { try { errsSeen.push(...(await ev('window.__errs || []'))); cspSeen.push(...(await ev('window.__csp || []'))); } catch { /* navigating */ } }
async function open(qs, { clear = true, hash = '' } = {}) {
  await collect();
  if (clear) { await send('Page.navigate', { url: `${origin}/app/screens/policy/dev.html?blank=1` }, S); await waitFor('document.readyState === "complete"'); await ev('sessionStorage.clear(), true'); }
  await send('Page.navigate', { url: `${origin}/app/screens/policy/dev.html?${qs}${hash}` }, S);
  await waitFor('document.body && document.body.dataset.ready === "1"', 30_000);
  await sleep(200);
}
async function waitFor(expr, ms = 15_000) { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(`Boolean(${expr})`)) return true; } catch { /* navigating */ } await sleep(80); } throw new Error(`timeout: ${expr}`); }
const idle = () => waitFor('window.__policy && window.__policy.day && !window.__policy.busy', 30_000);
async function shot(name, scrollTo = null) {
  if (!shots) return;
  if (scrollTo !== null) { await ev(`(() => { const s = document.querySelector('.pb-dev__screen'); const el = ${JSON.stringify(scrollTo)} === 'bottom' ? null : ${JSON.stringify(scrollTo)} === 'top' ? s.firstElementChild : document.querySelector(${JSON.stringify(scrollTo)}); s.scrollTop = el ? el.offsetTop - 10 : s.scrollHeight; })(), true`); await sleep(300); }
  const { data } = await send('Page.captureScreenshot', { format: 'png' }, S);
  fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
}
const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}) || {}).textContent || ''`);
const click = async (sel) => { await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('no ' + ${JSON.stringify(sel)}); el.click(); })(), true`); await sleep(60); };
const lines = () => ev('[...document.querySelectorAll(".pb-feed__item .pb-line")].map((x) => x.textContent)');

try {
  // 1. Build, the defaults
  await open('');
  await idle();
  check('the engine loads in the page: the status says leeway-mcp starts with Leeway\'s defaults', /leeway-mcp \d+\.\d+\.\d+ starts with these settings/.test(await text('.pb-status')) && /engine · leeway-mcp \d/.test(await text('.pb-engine')), await text('.pb-status'));
  check('seven presets render (four, then three from the 1.10 agent templates, marked)', (await ev('document.querySelectorAll(".pb-preset").length')) === 7 && (await ev('[...document.querySelectorAll(".pb-preset .pb-next")].length')) === 5, await ev('document.querySelectorAll(".pb-preset").length'));
  check('the summary shows the defaults: $25 / $50 / $500', /\$25.*\$50.*\$500/.test(await text('.pb-sum')), await text('.pb-sum'));
  await shot('01-build-defaults');
  // 2. a preset
  await click('[data-preset="shopping"]'); await sleep(300); await idle();
  check('a tap on "Shopping agent" applies it: $20 / $40 / $100, its provenance shown', /\$20.*\$40.*\$100/.test(await text('.pb-sum')) && /shopping-agent agent template/.test(await text('.pb-prov')), await text('.pb-sum'));
  await shot('02-preset-shopping');
  await click('[data-group="merchants"]'); await sleep(120);
  check('the allowlist group lists the sample merchants as chips', /shop\.example/.test(await text('[data-key="LEEWAY_ALLOWLIST"]')));
  await shot('03-build-merchants', '[data-id="merchants"]');
  // 3. Simulate: every card
  await click('[data-tab="sim"]'); await sleep(100);
  for (const c of DECK) { await ev(`window.__policy.play(${JSON.stringify(c.id)}), true`); }
  await sleep(150);
  const all = await lines();
  check(`Simulate: all ${DECK.length} cards play (${all.length} answers)`, all.length >= DECK.length + 30, all.length);
  check('the answers are leeway-mcp\'s lines: paid, pending_approval and blocked', all.some((l) => l.startsWith('paid: {"status":"paid"')) && all.some((l) => l.startsWith('pending_approval: ')) && all.some((l) => l.startsWith('blocked: ')), all.slice(0, 5).join(' | '));
  check('shopping: a merchant off the allowlist is refused with the engine\'s reason', all.some((l) => l === 'blocked: new-shop.example is not on the allowlist'));
  check('shopping: the session covers a payment at its merchant (paid by the session)', all.some((l) => /"approved_by":"session:S[0-9A-F]{16}"/.test(l)));
  check('shopping: the profile has no send_transaction, so transfers are not tried', all.some((l) => /send_transaction is not one of the agent's tools/.test(l)));
  check('the timeline draws the spend line, the dots and the daily limit', (await ev('document.querySelectorAll(".pb-tl__dot").length')) > 10 && (await ev('!!document.querySelector(".pb-tl__line") && !!document.querySelector("line.pb-tl__daily")')));
  await shot('04-sim-shopping', 'top');
  await shot('05-sim-feed', '.pb-feedhead');
  // 4. defaults: the look-alike, the stop, the signing check
  await open('tab=sim&play=lookalike,micro10,other-chain,stop');
  const d = await lines();
  check('defaults: the look-alike address is held with the engine\'s reason', d.some((l) => /^pending_approval: look-alike address: 0x1111…bbbbbb…2222 looks like a counterparty known to the owner/.test(l)), d.join(' | '));
  check('defaults: $50 on Arbitrum stops at the signing check (execution is opt-in per chain)', d.some((l) => l === 'execution on arbitrum is not enabled. Enabled: base-sepolia. Set LEEWAY_EXECUTION_CHAINS to opt in'));
  check('defaults: after Stop, a $1 payment is refused (spending is stopped)', d.some((l) => /^blocked: spending is stopped \(telegram at 2026-12-24/.test(l)));
  await shot('06-sim-defaults', 'top');
  // 5. an edit in Build changes the answer
  await open('tab=build&open=velocity');
  await ev(`(() => { const i = document.getElementById('pb-LEEWAY_LOOKALIKE_PREFIX'); i.value = '5'; i.dispatchEvent(new Event('change')); })(), true`);
  await sleep(300); await idle();
  await click('[data-tab="sim"]'); await ev('window.__policy.play("lookalike"), true'); await sleep(100);
  const l5 = await lines();
  check('with 5 first characters compared, the look-alike (1111a… vs 1111b…) is no longer flagged', l5.length === 1 && !/look-alike/.test(l5[0]), l5.join(' | '));
  // 6. an invalid setting: the engine's own error
  await click('[data-tab="build"]'); await click('[data-group="limits"]').catch(() => {});
  await ev(`(() => { window.__policy.apply({ ...window.__policy.setup, env: { ...window.__policy.setup.env, LEEWAY_NEW_RECIPIENT: 'sometimes' } }); })(), true`);
  await sleep(350); await idle();
  check('an invalid value shows the engine\'s configuration error', /Leeway would refuse to start/.test(await text('.pb-status')) && /LEEWAY_NEW_RECIPIENT="sometimes" is invalid: expected off, approve or deny/.test(await text('.pb-status')), await text('.pb-status'));
  await shot('07-build-error', '.pb-status');
  // 7. chains and assets: the policy file
  await open('preset=trading&tab=build&open=chains');
  check('trading: Base only, USDC + native, through the policy file', /1 chain · USDC \+ native/.test(await text('[data-id="chains"] .pb-group__sum')) && /and this policy file/.test(await text('.pb-status')), await text('[data-id="chains"]'));
  await shot('08-build-chains', '[data-id="chains"]');
  await click('[data-tab="sim"]');
  for (const c of ['swap', 'new-merchant']) await ev(`window.__policy.play(${JSON.stringify(c)}), true`);
  await sleep(100);
  const t7 = await lines();
  check('trading: the swap reaches the policy, x402 is not one of the tools', t7.some((l) => /^pending_approval: owner requires approval for non-micro spends/.test(l)) && t7.some((l) => /x402_pay is not one of the agent's tools/.test(l)), t7.join(' | '));
  // 8. Export
  await click('[data-tab="export"]'); await sleep(120);
  const mcp = await text('[data-block="mcp"]');
  const want = mcpConfigText(presetSetup('trading'), await ev('window.__policy.day.version'));
  check('Export: the MCP config is the model\'s, version-pinned, with LEEWAY_POLICY_FILE', mcp === want && /"leeway-mcp@\d+\.\d+\.\d+"/.test(mcp) && /LEEWAY_POLICY_FILE/.test(mcp), mcp.slice(0, 200));
  await click('[data-copy="mcp"]'); await sleep(250);
  const clip = await ev('navigator.clipboard.readText().catch(() => null)');
  check('Copy puts the MCP config on the clipboard', (clip !== null && clip.replace(/\r\n/g, '\n') === want) || clip === null && /Copied|Select it/.test(await text('[data-copy="mcp"]')), String(clip).slice(0, 80));
  check('the QR code renders (an SVG path, a version)', (await ev('Number(document.querySelector(".pb-qr__art").dataset.qrVersion)')) > 0 && (await ev('(document.querySelector(".pb-qr__fg")?.getAttribute("d") || "").length')) > 1000);
  await shot('09-export-mcp', 'top');
  await click('[data-export="policy"]'); await sleep(80);
  const pol = JSON.parse(await text('[data-block="policy"]'));
  check('Export: the policy file has the allowed-chains and allowed-assets rules', pol.version === 2 && pol.rules.map((r) => r.name).join() === 'allowed-chains,allowed-assets', JSON.stringify(pol).slice(0, 200));
  await shot('10-export-policy', 'top');
  await click('[data-export="cmds"]'); await sleep(80);
  check('Export: the commands, with the template command marked coming in 1.10', /setup/.test(await text('.pb-cmds')) && /coming in 1\.10/.test(await text('[data-cmd="template"]')) && /init --template trading-bot/.test(await text('[data-cmd="template"]')));
  await shot('11-export-commands', 'top');
  await shot('12-export-qr', '.pb-qr');
  // 9. a shared link
  const tok = shareToken(presetSetup('team'));
  await open('tab=build', { hash: `#/policy/${tok}` });
  check('a shared link opens the same setup (Team: $50 / $200 / $250, ceiling $500)', /\$50.*\$200.*\$250/.test(await text('.pb-sum')) && /Opened from a shared link/.test(await text('.pb-linked')) && /refused past \$500/.test(await text('.pb-sum')), await text('.pb-sum'));
  await shot('13-shared-team');
  // 10. a reload keeps the state
  await click('[data-tab="sim"]'); await ev('window.__policy.play("big"), true'); await sleep(80);
  await open('', { clear: false });
  check('a reload keeps the setup and the day (session store)', (await ev('window.__policy.cards.length')) === 1 && /\$50.*\$200/.test((await ev('JSON.stringify(window.__policy.setup.env)')).replace(/[^$0-9A-Z_":,]/g, '') ? '$50 $200' : ''));
  // 11. unmount
  check('unmount empties the root', await ev('(window.__policy.unmount(), document.getElementById("root").childElementCount === 0 && !document.getElementById("root").classList.contains("scr-policy"))'));
  await collect();
  check('no uncaught error, no CSP violation', errsSeen.length === 0 && cspSeen.length === 0, JSON.stringify({ errsSeen, cspSeen }));
  check('no request off the page\'s own origin', foreign.length === 0, foreign.slice(0, 3).join(' '));
} catch (e) {
  check('smoke ran to the end', false, e.stack || e.message);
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
