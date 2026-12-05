// site/permit.html in a real browser (Playwright, system Chrome): renders the permission from the link
// fragment, recomputes the same EIP-712 hash and revoke calldata as the server, no console errors,
// fits a phone, and signs through a stub EIP-1193 wallet (announced via EIP-6963) whose signature then
// passes `store-signature` verification. Not part of `npm test` (needs Chrome + Playwright).
// Run: node test/permitPage.js   (LEEWAY_PLAYWRIGHT=<path to playwright/index.mjs> if it is not installed here)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import * as OL from '../src/onchainLimits.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const site = path.resolve(here, '..', '..', 'site');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

let pw;
try { pw = await import(process.env.LEEWAY_PLAYWRIGHT ? pathToFileURL(process.env.LEEWAY_PLAYWRIGHT).href : 'playwright'); } catch (e) {
  console.log(`- permit page  · skipped: Playwright not found (${e.message.split('\n')[0]}). Set LEEWAY_PLAYWRIGHT=<path to playwright/index.mjs>`);
  process.exit(0);
}
const { chromium } = pw.default ?? pw;

/* ---------- static server for site/ ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const srv = http.createServer((req, res) => {
  const p = path.join(site, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(site) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${srv.address().port}`;

/* ---------- a permission, signed in Node by the "owner" ---------- */
const owner = privateKeyToAccount(generatePrivateKey());
const agent = privateKeyToAccount(generatePrivateKey()).address;
const cfg = { ...OL.spConfig({ LEEWAY_ACCOUNT: 'smart', LEEWAY_SP_ACCOUNT: owner.address }), permitUrl: `${origin}/permit.html` };
const policy = { dailyLimitUsd: 50, hardCapUsd: 500 };
const p = OL.permissionFromPolicy({ policy, chain: 'base-sepolia', account: owner.address, spender: agent, now: Date.now() / 1000, salt: 123456789n });
const realSig = await owner.signTypedData(OL.typedData(p, cfg.chainId));
const link = OL.permitLink(p, cfg);

const browser = await chromium.launch({ channel: 'chrome' });
async function open(url, { viewport = { width: 1280, height: 900 }, wallet = null } = {}) {
  const ctx = await browser.newContext({ viewport });
  // keep the run offline and deterministic: anything not on the local server answers empty
  await ctx.route((u) => !u.href.startsWith(origin), (route) => route.fulfill({ status: 200, contentType: /css/.test(route.request().url()) ? 'text/css' : 'text/plain', body: '' }));
  if (wallet) {
    await ctx.addInitScript(({ account, sig, tx }) => {
      window.__calls = [];
      const provider = { request: async ({ method, params }) => {
        window.__calls.push({ method, params });
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [account];
        if (method === 'wallet_switchEthereumChain') return null;
        if (method === 'eth_signTypedData_v4') return sig;
        if (method === 'eth_sendTransaction') return tx;
        throw Object.assign(new Error(`stub: ${method}`), { code: 4200 });
      } };
      const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info: { uuid: '00000000-0000-4000-8000-000000000001', name: 'Stub Wallet', icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>', rdns: 'test.stub' }, provider }) }));
      window.addEventListener('eip6963:requestProvider', announce);
      announce();
    }, wallet);
  }
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await page.waitForSelector('#app .pm-card');
  return { page, ctx, errors };
}

try {
  /* 1. desktop render + the page's own crypto equals the server's */
  let { page, ctx, errors } = await open(link);
  const text = await page.textContent('#app');
  check('renders the permission in words: amount per day, wallet, agent, network', /50 USDC per day/.test(text) && text.includes(owner.address) && text.includes(agent) && /Base Sepolia/.test(text));
  check('shows validity (7 days), reset and worst case (7 × 50 = 350 USDC)', /7 days/.test(text) && /350 USDC over the whole term/.test(text));
  check('hash recomputed in the browser matches the link and the server', /matches the link/.test(text) && (await page.evaluate(() => window.leewayPermit.digest())) === OL.permissionHash(p, cfg.chainId));
  check('keccak-256 in the page: empty string and "abc" vectors', (await page.evaluate(() => window.leewayPermit.keccak256(''))) === '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470' && (await page.evaluate(() => window.leewayPermit.keccak256('abc'))) === '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  check('long input (> one 136-byte block) hashes like the server', (await page.evaluate(() => window.leewayPermit.keccak256('x'.repeat(300)))) === (await import('viem')).keccak256((await import('viem')).toHex('x'.repeat(300))));
  check('revoke calldata built in the page = server', (await page.evaluate(() => window.leewayPermit.revokeCalldata())) === OL.ownerRevokeCalls(p).wallet_call.data);
  const pageTd = await page.evaluate(() => window.leewayPermit.typedData());
  const nodeTd = OL.typedData(p, cfg.chainId, { json: true });
  check('typed data the page sends = `onchain-limits typed-data`', JSON.stringify(pageTd.message) === JSON.stringify({ ...nodeTd.message, period: Number(nodeTd.message.period), start: Number(nodeTd.message.start), end: Number(nodeTd.message.end) }) && JSON.stringify(pageTd.domain) === JSON.stringify(nodeTd.domain) && JSON.stringify(pageTd.types) === JSON.stringify(nodeTd.types));
  check('sign button stays disabled until the owner wallet is connected', await page.isDisabled('#act'));
  check('Base Account (passkey) option is offered, SDK not loaded until clicked', (await page.locator('.pm-wallet--sdk').count()) === 1 && !(await page.evaluate(() => !!window.createBaseAccountSDK)));
  check('no console errors (desktop)', errors.length === 0, errors.join(' | '));
  await page.screenshot({ path: path.join(os.tmpdir(), 'leeway-permit-desktop.png'), fullPage: true });
  await ctx.close();

  /* 1b. Base Account SDK: self-hosted under /vendor/, integrity-checked, nothing from a CDN */
  ({ page, ctx } = await open(link));
  const scriptUrls = [];
  page.on('request', (r) => { if (r.resourceType() === 'script') scriptUrls.push(r.url()); });
  await page.click('.pm-wallet--sdk');
  await page.waitForFunction(() => !!window.createBaseAccountSDK, null, { timeout: 15000 }).catch(() => {});
  check('passkey button loads the SDK from this site (/vendor/base-account-2.6.0.min.js) and it passes SRI', (await page.evaluate(() => !!window.createBaseAccountSDK)) && scriptUrls.includes(`${origin}/vendor/base-account-2.6.0.min.js`) && scriptUrls.every((u) => u.startsWith(origin)), scriptUrls.join(' '));
  await ctx.close();
  ({ page, ctx } = await open(link));
  await page.route(`${origin}/vendor/base-account-2.6.0.min.js`, (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: 'window.createBaseAccountSDK = function () { throw new Error("tampered"); };' }));
  await page.click('.pm-wallet--sdk');
  await page.waitForSelector('.pm-status--bad', { timeout: 15000 }).catch(() => {});
  check('a changed SDK file is refused by the integrity check (never executed)', /could not load the Base Account SDK/.test(await page.textContent('#status')) && !(await page.evaluate(() => !!window.createBaseAccountSDK)));
  await ctx.close();

  /* 2. phone */
  ({ page, ctx, errors } = await open(link, { viewport: { width: 375, height: 812 } }));
  const sw = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  check('phone (375 px): no horizontal scroll', sw[0] <= sw[1], `${sw[0]} / ${sw[1]}`);
  check('no console errors (phone)', errors.length === 0, errors.join(' | '));
  await page.screenshot({ path: path.join(os.tmpdir(), 'leeway-permit-phone.png'), fullPage: true });
  await ctx.close();

  /* 3. sign with a stub wallet; the signature then passes store-signature */
  ({ page, ctx, errors } = await open(link, { wallet: { account: owner.address, sig: realSig, tx: '0x' + 'ab'.repeat(32) } }));
  await page.click('.pm-wallet:has-text("Stub Wallet")');
  await page.waitForFunction(() => !document.getElementById('act').disabled);
  await page.click('#act');
  await page.waitForSelector('#result:not([hidden])');
  const shown = await page.inputValue('#sig');
  const calls = await page.evaluate(() => window.__calls);
  const signCall = calls.find((c) => c.method === 'eth_signTypedData_v4');
  const sentTd = signCall && JSON.parse(signCall.params[1]);
  check('stub wallet: connected, switched to Base Sepolia, asked to sign typed data from the owner address', calls.some((c) => c.method === 'wallet_switchEthereumChain' && c.params[0].chainId === '0x14a34') && signCall?.params[0] === owner.address);
  check('stub wallet: the typed data it was asked to sign is exactly the permission (primary type, domain, message)', sentTd?.primaryType === 'SpendPermission' && sentTd.domain.verifyingContract === OL.SPEND_PERMISSION_MANAGER && sentTd.message.allowance === '50000000' && sentTd.message.salt === '123456789');
  check('signature shown with the store-signature command', shown === realSig && (await page.textContent('#cmd')) === `leeway-mcp onchain-limits store-signature ${realSig}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-permit-'));
  const file = path.join(dir, 'sp.json');
  OL.writeStore(file, OL.serializePermission(p, { chain: 'base-sepolia' }));
  const stored = await OL.storeSignature({ file, signature: shown, client: null, cfg: { ...cfg, file }, spender: agent, policy }).catch((e) => ({ error: e.message }));
  check('round trip: the signature from the page passes store-signature (EIP-712 verified, config matches)', stored.slot === 'permission' && OL.loadStore(file).signature === realSig, stored.error || '');
  fs.rmSync(dir, { recursive: true, force: true });
  check('no console errors (signing)', errors.length === 0, errors.join(' | '));
  await ctx.close();

  /* 4. wrong wallet connected */
  ({ page, ctx, errors } = await open(link, { wallet: { account: agent, sig: realSig, tx: '0x' } }));
  await page.click('.pm-wallet:has-text("Stub Wallet")');
  await page.waitForSelector('.pm-status--bad');
  check('a different wallet than the permission account: clear error, signing stays disabled', /permission is for/.test(await page.textContent('#status')) && await page.isDisabled('#act'));
  await ctx.close();

  /* 5. tampered link: allowance raised, hash kept */
  const tampered = link.replace('allowance=50000000', 'allowance=5000000000');
  ({ page, ctx, errors } = await open(tampered, { wallet: { account: owner.address, sig: realSig, tx: '0x' } }));
  const t5 = await page.textContent('#app');
  check('tampered link (allowance changed): hash mismatch shown, wallet buttons and signing disabled', /does not match the link/.test(t5) && /Do not sign/.test(t5) && await page.isDisabled('#act') && await page.isDisabled('.pm-wallet:has-text("Stub Wallet")'));
  await ctx.close();
  ({ page, ctx } = await open(link.replace(OL.SP_CHAINS['base-sepolia'].tokens.USDC[0], '0x1111111111111111111111111111111111111111')));
  check('not USDC: refused', /not USDC/.test(await page.textContent('#app')) && await page.isDisabled('#act'));
  await ctx.close();

  /* 6. revoke mode */
  ({ page, ctx, errors } = await open(OL.permitLink(p, cfg, 'revoke'), { wallet: { account: owner.address, sig: realSig, tx: '0x' + 'cd'.repeat(32) } }));
  check('revoke mode: title and wording', /Revoke your agent/.test(await page.textContent('#h1')) && /Stop agent/.test(await page.textContent('#app')));
  await page.click('.pm-wallet:has-text("Stub Wallet")');
  await page.waitForFunction(() => !document.getElementById('act').disabled);
  await page.click('#act');
  await page.waitForSelector('#result:not([hidden])');
  const rc = (await page.evaluate(() => window.__calls)).find((c) => c.method === 'eth_sendTransaction');
  check('revoke mode: wallet asked to send revoke(permission) to the manager from the owner wallet', rc?.params[0].to === OL.SPEND_PERMISSION_MANAGER && rc.params[0].from === owner.address && rc.params[0].data === OL.ownerRevokeCalls(p).wallet_call.data);
  check('revoke mode: explorer link shown, no console errors', (await page.textContent('#cmd')) === `https://sepolia.basescan.org/tx/0x${'cd'.repeat(32)}` && errors.length === 0, errors.join(' | '));
  await ctx.close();

  /* 7. no fragment */
  ({ page, ctx, errors } = await open(`${origin}/permit.html`));
  check('no fragment: explains where the link comes from', /No permission in this link/.test(await page.textContent('#app')) && errors.length === 0);
  await ctx.close();
} catch (e) { check('permit page: unexpected error', false, e.message.split('\n')[0]); }

await browser.close();
srv.close();
console.log(`\nscreenshots: ${path.join(os.tmpdir(), 'leeway-permit-desktop.png')}, ${path.join(os.tmpdir(), 'leeway-permit-phone.png')}`);
console.log(failed ? `${failed} check(s) failed` : 'all permit page checks passed');
process.exitCode = failed ? 1 : 0; // not process.exit(): a hard exit while sockets close can abort on Windows
