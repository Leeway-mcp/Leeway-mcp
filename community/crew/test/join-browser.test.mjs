// Browser test for site/crew/join.html: a real Chrome (puppeteer-core) with a mocked EIP-6963 wallet whose
// personal_sign is backed by a local viem account, talking to the REAL Crew API (createCrewApi) over a fake chain.
// Checks: no code -> clear message; no wallet -> clear message; the happy path (discovery, the exact sign-in message
// shown, personal_sign, active after the confirming read); the countdown for a new holder; a rejection in the wallet; a used link; the
// wallet is only ever asked for eth_requestAccounts and personal_sign; the code leaves the address bar; no page errors
// or CSP violations; crew.html and join.html fit a 390 px phone.
//
// Usage: node crew/test/join-browser.test.mjs <dir with node_modules/puppeteer-core> [chrome executable]
//    or: LEEWAY_PUPPETEER_DIR=... LEEWAY_CHROME=... npm run test:crew-browser   (skips with exit 0 when not available)
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import { HERE, makeExclusions, normalizeCrewConfig } from '../lib/config.mjs';
import { createHolding } from '../lib/holding.mjs';
import { createLinker, makeSignatureVerifier } from '../lib/link.mjs';
import { evaluateMember } from '../lib/recheck.mjs';
import { openStore } from '../lib/store.mjs';
import { createCrewApi } from '../server.mjs';
import { ZERO, makeChain } from './fixtures.mjs';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../site');
const pupDir = process.argv[2] || process.env.LEEWAY_PUPPETEER_DIR;
const chrome = process.argv[3] || process.env.LEEWAY_CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/google-chrome');
let puppeteer = null;
try { if (pupDir) puppeteer = createRequire(path.join(path.resolve(pupDir), 'package.json'))('puppeteer-core'); } catch { puppeteer = null; }
if (!puppeteer || !fs.existsSync(chrome)) { console.log(`- join page browser test skipped (puppeteer-core in ${pupDir || '(no dir given)'}: ${puppeteer ? 'yes' : 'no'}, chrome: ${fs.existsSync(chrome) ? 'yes' : 'no'})`); process.exit(0); }

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-crew-browser-'));

/* ---------- the real Crew API over a fake chain ---------- */
const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
fs.writeFileSync(path.join(tmp, 'excluded.json'), JSON.stringify({ addresses: [] }));
const cfg = normalizeCrewConfig({ ...RAW, deployBlock: 100, confirmations: 5, exclusionsFile: path.join(tmp, 'excluded.json') }, HERE, {});
const chain = makeChain();
const now = () => chain.nowMs();
const store = openStore(':memory:', { cfg, now });
const exclusions = makeExclusions(cfg);
const holding = createHolding({ rpc: { request: chain.request }, cfg, now, snapshotMaxAgeMs: 0 });
const linker = createLinker({ store, cfg, verifier: makeSignatureVerifier({ rpcUrl: 'http://rpc.test', fetchImpl: chain.fetch }), exclusions, now });
const notices = [];
const api = createCrewApi({ store, cfg, linker, now, allowLocalhost: true, log: () => {}, evaluate: (id, reason) => evaluateMember({ store, holding, cfg, exclusions, memberId: id, reason, now }), notify: async (chat, text) => { notices.push({ chat: String(chat), text }); } });
const holder = privateKeyToAccount('0x' + 'a1'.repeat(32));
const newcomer = privateKeyToAccount('0x' + 'b2'.repeat(32));
chain.transfer(ZERO, holder.address, 600_000);
chain.advanceHours(80);
chain.transfer(ZERO, newcomer.address, 600_000);

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.startsWith('/api/crew/')) return api.handle(req, res);
  const f = path.join(SITE, p.endsWith('/') ? `${p}index.html` : p);
  if (!f.startsWith(SITE) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(tmp, 'profile-'));
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile, args: ['--no-first-run', '--no-default-browser-check'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A page with the mocked wallet (or none). Records every wallet method, page errors and CSP violations. */
async function open(account, { wallet = true, width = 1280 } = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width, height: 900, isMobile: width < 500, hasTouch: width < 500 });
  await page.setRequestInterception(true);
  page.on('request', (r) => (r.url().startsWith(BASE) ? r.continue() : r.respond({ status: 204, body: '' })));
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  if (account) await page.exposeFunction('__leewaySign', (hexMsg) => account.signMessage({ message: { raw: hexMsg } }));
  if (wallet) {
    await page.evaluateOnNewDocument((addr) => {
      window.__calls = []; window.__mode = 'ok';
      document.addEventListener('securitypolicyviolation', (e) => { (window.__csp ||= []).push(e.violatedDirective); });
      const provider = {
        async request({ method, params }) {
          window.__calls.push(method);
          if (method === 'eth_requestAccounts') return [addr];
          if (method === 'personal_sign') {
            if (window.__mode === 'reject') throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
            return window.__leewaySign(params[0]);
          }
          throw Object.assign(new Error('unsupported'), { code: 4200 });
        },
        on() {}, removeListener() {},
      };
      const info = { uuid: '7d1c-test-wallet', name: 'Test Wallet', icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=', rdns: 'icu.leeway.testwallet' };
      window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) })));
    }, account?.address);
  }
  return { page, errors, close: () => ctx.close() };
}
const result = (page) => page.evaluate(() => { const b = document.getElementById('result'); return { hidden: b.hidden, cls: b.className, title: document.getElementById('resultTitle').textContent, text: document.getElementById('resultText').textContent, next: document.getElementById('resultNext').textContent }; });
const waitResult = (page, re) => page.waitForFunction((src) => { const b = document.getElementById('result'); return !b.hidden && new RegExp(src).test(document.getElementById('resultTitle').textContent); }, { timeout: 15000 }, re.source).then(() => true, () => false);

try {
  // 1. no code
  {
    const { page, errors, close } = await open(holder);
    await page.goto(`${BASE}/crew/join.html`, { waitUntil: 'load' });
    const r = await result(page);
    check('no join code: a clear message pointing to /crew, no wallet step', /needs your join link/.test(r.title) && /\/crew/.test(r.text) && await page.$eval('#stepWallet', (e) => e.hidden));
    check('no page errors on join.html', errors.length === 0, errors.join(' | '));
    await close();
  }
  // 2. no wallet in the browser
  {
    const { code } = linker.issueCode(9101, 9101);
    const { page, close } = await open(null, { wallet: false });
    await page.goto(`${BASE}/crew/join.html?c=${code}`, { waitUntil: 'load' });
    check('no wallet: "No browser wallet found." with what to do', await waitResult(page, /No browser wallet found/) && /wallet app/.test((await result(page)).text));
    await close();
  }
  // 3. happy path: holder for 80 hours -> "You're crew."
  let usedCode;
  {
    const { code } = linker.issueCode(9102, 9102, '@join_tester'); usedCode = code;
    const { page, errors, close } = await open(holder);
    await page.goto(`${BASE}/crew/join.html?c=${code}`, { waitUntil: 'load' });
    await page.waitForSelector('.cw-wallet', { timeout: 5000 });
    check('EIP-6963: the announced wallet is listed with its name and icon', await page.$eval('.cw-wallet', (b) => b.textContent.includes('Test Wallet') && !!b.querySelector('img[src^="data:image/svg+xml"]')));
    check('the join code is removed from the address bar', !page.url().includes(code));
    check('before any wallet request the page shows the Telegram account the wallet goes to (@username) and the time left', await page.$eval('#account', (e) => !e.hidden) && (await page.$eval('#accountLabel', (e) => e.textContent)) === '@join_tester' && /works for about .+ more/.test(await page.$eval('#timeLeft', (e) => e.textContent)));
    check('a "Copy join link" button and the phone hint are on the page', await page.$eval('#copyBtn', (b) => /Copy join link/.test(b.textContent)) && /wallet app's browser/.test(await page.$eval('#phone', (e) => e.textContent)));
    await page.click('.cw-wallet');
    await page.waitForFunction(() => !document.getElementById('stepSign').hidden, { timeout: 10000 });
    const msg = await page.$eval('#msg', (e) => e.textContent);
    check('the exact sign-in message is shown before signing (leeway.icu, Telegram account, chain 4663, URI)', msg.startsWith('leeway.icu wants you to sign in with your Ethereum account:') && msg.includes(holder.address) && msg.includes('Telegram account 9102') && msg.includes('Chain ID: 4663') && msg.includes('URI: https://leeway.icu/crew'));
    await page.click('#signBtn');
    // held for 80 hours: the pass turns active after the confirming second read 15 minutes later (red team AO P2-2)
    check('signed and linked: held for 80 hours, active after the confirming read in about 15 minutes', await waitResult(page, /Wallet linked/) && /becomes active in about 15 min/.test((await result(page)).text), JSON.stringify(await result(page)));
    const calls = await page.evaluate(() => window.__calls);
    check('the wallet was asked only for eth_requestAccounts and personal_sign (never a transaction)', calls.length === 2 && calls[0] === 'eth_requestAccounts' && calls[1] === 'personal_sign', calls.join(','));
    check('the wallet is linked on the server and the bot was told', store.walletOwner(holder.address) === store.getMemberByTg(9102)?.id && notices.some((n) => n.chat === '9102' && /Wallet linked/.test(n.text) && /active in about/.test(n.text)));
    check('no page errors and no CSP violations in the happy path', errors.length === 0 && !(await page.evaluate(() => window.__csp || [])).length, errors.join(' | '));
    await close();
  }
  // 4. a new holder: countdown
  {
    const { code } = linker.issueCode(9103, 9103);
    const { page, close } = await open(newcomer);
    await page.goto(`${BASE}/crew/join.html?c=${code}`, { waitUntil: 'load' });
    await page.waitForSelector('.cw-wallet'); await page.click('.cw-wallet');
    await page.waitForFunction(() => !document.getElementById('stepSign').hidden, { timeout: 10000 });
    await page.click('#signBtn');
    const ok = await waitResult(page, /Wallet linked/);
    const r = await result(page);
    check('a new holder: "Wallet linked." with the countdown to active (about 72 hours)', ok && r.cls.includes('is-wait') && /becomes active in about 7[12] h/.test(r.text) && /500,000 \$LEEWAY/.test(r.text), JSON.stringify(r));
    await close();
  }
  // 5. rejected in the wallet
  {
    const { code } = linker.issueCode(9104, 9104);
    const other = privateKeyToAccount('0x' + 'c3'.repeat(32));
    const { page, close } = await open(other);
    await page.goto(`${BASE}/crew/join.html?c=${code}`, { waitUntil: 'load' });
    await page.waitForSelector('.cw-wallet'); await page.click('.cw-wallet');
    await page.waitForFunction(() => !document.getElementById('stepSign').hidden, { timeout: 10000 });
    await page.evaluate(() => { window.__mode = 'reject'; });
    await page.click('#signBtn');
    check('rejected in the wallet: "Cancelled in your wallet." and nothing linked', await waitResult(page, /Cancelled in your wallet/) && !store.walletOwner(other.address));
    await close();
  }
  // 6. a used link
  {
    const { page, close } = await open(holder);
    await page.goto(`${BASE}/crew/join.html?c=${usedCode}`, { waitUntil: 'load' });
    const ok = await waitResult(page, /Not linked/);
    const r = await result(page);
    const asked = await page.evaluate(() => window.__calls || []);
    check('a used join link is caught before any wallet is connected: "Not linked.", "already used", "Send /crew to @LeewayProBot"', ok && /already used/.test(r.text) && /Send \/crew to @LeewayProBot/.test(r.next) && await page.$eval('#stepWallet', (e) => e.hidden) && !asked.length, JSON.stringify(r));
    await close();
  }
  // 7. phone width: no horizontal scroll on crew.html and join.html
  for (const p of ['crew.html', 'crew/join.html']) {
    const { page, errors, close } = await open(null, { wallet: false, width: 390 });
    await page.goto(`${BASE}/${p}`, { waitUntil: 'load' });
    await sleep(300);
    const fit = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    check(`${p}: fits a 390 px phone (no horizontal scroll), no page errors`, fit && errors.length === 0, errors.join(' | '));
    await close();
  }
} finally {
  await browser.close();
  server.close();
}
console.log(failed ? `\n${failed} join page check(s) failed, ${passed} passed` : `\ncrew join page: all ${passed} browser checks passed`);
process.exit(failed ? 1 : 0);
