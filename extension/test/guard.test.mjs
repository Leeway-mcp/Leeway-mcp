// Leeway Guard end-to-end test: loads the unpacked extension into Chromium, serves a mock dApp
// with a fake EIP-1193 wallet, and checks that dangerous requests are stopped before the wallet
// sees them while safe ones pass. Simulations run against live Base state (public RPC, retried); GoPlus answers come
// from a fixed table in this file (see testCopy), so its rate limits never change a verdict. 0.4.2 adds (o) a
// Universal Router drainer bundle and a normal swap, and (p) a Permit2 permit to the Universal Router.
// Offline unit tests for the address-poisoning check: test/poison.test.mjs.
//
// Usage: node test/guard.test.mjs <dir with node_modules/playwright> [chromium executable] [shots dir]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(here, '..');
const [pwDir, exe, shotsDir = path.join(os.tmpdir(), 'leeway-guard-shots')] = process.argv.slice(2);
if (!pwDir) { console.error('usage: node test/guard.test.mjs <playwright dir> [chromium exe] [shots dir]'); process.exit(1); }
const { chromium } = await import(pathToFileURL(path.join(pwDir, 'node_modules', 'playwright', 'index.mjs')).href);
fs.mkdirSync(shotsDir, { recursive: true });

const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const EOA = '0x2222222222222222222222222222222222222222';
const KYBER_ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const BASENAMES = '0x03c4738Ee98aE44591e1A4A4F3CaB6641d95DD9a'; // ERC-721 on Base
const now = Math.floor(Date.now() / 1000);

/* ---------- mock dApp with a fake wallet ---------- */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>SwapX · demo dApp</title>
<script>
  window.__calls = [];
  const mock = {
    isMetaMask: true,
    async request({ method, params }) {
      window.__calls.push(method);
      if (method === 'eth_chainId') return '0x2105';
      if (method === 'eth_accounts' || method === 'eth_requestAccounts') return ['${VITALIK}'];
      if (method === 'eth_sendTransaction') return '0x' + 'ab'.repeat(32);
      if (method === 'wallet_sendCalls') return { id: '0x' + 'ef'.repeat(32) };
      if (method.startsWith('eth_signTypedData') || method === 'personal_sign' || method === 'eth_sign') return '0x' + 'cd'.repeat(65);
      throw Object.assign(new Error('unsupported'), { code: 4200 });
    },
  };
  window.ethereum = mock; // assigned after the extension's document_start script, like a real wallet
  window.run = (args) => window.ethereum.request(args).then((r) => ({ ok: r }), (e) => ({ code: e.code, message: e.message }));
</script>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(60% 50% at 50% 30%,#1a2a5a,#06070d);font:15px system-ui;color:#dfe6ff}
.box{width:380px;padding:22px;border-radius:20px;background:#0d1226;border:1px solid #263160}.box h1{margin:0 0 14px;font-size:18px}.f{padding:16px;border-radius:14px;background:#141b38;margin-bottom:8px;font-size:22px}
button{width:100%;padding:14px;border:0;border-radius:14px;background:#4c6fff;color:#fff;font-size:16px;font-weight:600}</style></head>
<body><div class="box"><h1>SwapX</h1><div class="f">0.0 ETH</div><div class="f">0.0 USDC</div><button>Approve USDC</button></div></body></html>`;
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(PAGE); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const dapp = `http://127.0.0.1:${server.address().port}/`;

/* ---------- the extension under test: a copy with a test-only network shim ---------- */
// GoPlus answers from a fixed table (as it answered live when these checks were written: the canonical Universal Router
// is flagged, the other addresses here are not), so its rate limits and list changes never change a verdict; the public
// Base RPC stays live (the simulations need real state) and a request is retried on a network error, HTTP 429 or 5xx.
// Release review P3-6. The shim exists only in the temporary copy; the shipped background.js is unchanged.
const GOPLUS_FLAGGED = ['0x6ff5693b99212da76ad316178a184ab56d299b43'];
// token_security per chain id: the token the (f) scan selects (PEPE on Ethereum), in GoPlus's shape; anything else: no data
const GOPLUS_TOKENS = { '1:0x6982508145454ce325ddbe47a25d4ec3d2311933': { token_name: 'Pepe', token_symbol: 'PEPE', holder_count: '450000', is_open_source: '1', is_honeypot: '0', is_proxy: '0', is_mintable: '0', can_take_back_ownership: '0', owner_change_balance: '0', hidden_owner: '0', selfdestruct: '0', external_call: '0', buy_tax: '0', sell_tax: '0', cannot_sell_all: '0', trading_cooldown: '0', is_blacklisted: '0', transfer_pausable: '0', owner_address: '0x0000000000000000000000000000000000000000', holders: [], lp_holders: [] } };
const NET_SHIM = `// TEST ONLY (extension/test/guard.test.mjs): fixed GoPlus answers, retried RPC.
const FLAGGED = new Set(${JSON.stringify(GOPLUS_FLAGGED)});
const TOKENS = ${JSON.stringify(GOPLUS_TOKENS)};
const realFetch = globalThis.fetch.bind(globalThis);
const json = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (url, init) => {
  const s = String(url).toLowerCase();
  if (s.includes('api.gopluslabs.io')) {
    const t = /token_security\\/(\\d+)\\?contract_addresses=(0x[0-9a-f]{40})/.exec(s);
    if (t) return json({ code: 1, message: 'OK', result: TOKENS[t[1] + ':' + t[2]] ? { [t[2]]: TOKENS[t[1] + ':' + t[2]] } : {} });
    const m = /address_security\\/(0x[0-9a-f]{40})/.exec(s);
    return json({ code: 1, message: 'OK', result: m && FLAGGED.has(m[1]) ? { phishing_activities: '1', stealing_attack: '1', contract_address: '1' } : {} });
  }
  for (let i = 0; ; i++) {
    try {
      const r = await realFetch(url, init);
      if ((r.status === 429 || r.status >= 500) && i < 4) throw new Error('HTTP ' + r.status);
      return r;
    } catch (e) {
      if (i >= 4 || init?.signal?.aborted) throw e;
      await new Promise((res) => setTimeout(res, 400 * 2 ** i));
    }
  }
};
`;
function testCopy(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const f of fs.readdirSync(extDir)) if (!['test', 'dist', 'node_modules'].includes(f)) fs.cpSync(path.join(extDir, f), path.join(dir, f), { recursive: true });
  fs.writeFileSync(path.join(dir, 'test-net-shim.js'), NET_SHIM);
  const bg = path.join(dir, 'background.js');
  fs.writeFileSync(bg, `import './test-net-shim.js';\n${fs.readFileSync(bg, 'utf8')}`); // runs before every other module of the worker
  return dir;
}

/* ---------- browser with the unpacked extension ---------- */
let context, ext, page, history;
const errors = [];
async function launch(dir) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-guard-'));
  context = await chromium.launchPersistentContext(profile, {
    headless: false,
    ...(exe && { executablePath: exe }),
    viewport: { width: 1280, height: 820 },
    args: ['--headless=new', `--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  ext = await context.newPage();
  await ext.goto(`chrome-extension://${extId}/popup.html`);
  history = () => ext.evaluate(() => chrome.storage.local.get(['history', 'stats']));
  page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(dapp);
  await page.waitForFunction(() => window.ethereum?.[Symbol.for('leeway.guard.wrapped')] && window.run); // Guard wrapped the page's wallet (0.4.x had a window.__leewayGuard global)
}
await launch(testCopy('leeway-guard-ext-'));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/** Fires a wallet request, waits for the verdict to be recorded, optionally screenshots, then answers with a key. */
async function scenario(args, key, shot) {
  const before = (await history()).stats?.checked ?? 0;
  // past ARM_MS (600 ms, content.js) since the last card closed: a card shown sooner focuses Reject and keeps Continue
  // disabled for ARM_MS (0.4.3), so an Enter pressed for Continue would reject it
  await page.waitForTimeout(800);
  await page.bringToFront(); // background tabs pause animations
  await page.evaluate((a) => { window.__res = undefined; window.__calls.length = 0; window.run(a).then((r) => { window.__res = r; }); }, args);
  const t0 = Date.now();
  let h;
  while (Date.now() - t0 < 30000) { h = await history(); if ((h.stats?.checked ?? 0) > before) break; await page.waitForTimeout(250); }
  // the overlay host is on the page before a key goes to it (a busy machine renders later than the verdict is stored)
  await page.waitForFunction(() => document.querySelector('leeway-guard') != null, null, { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(700); // overlay animation
  if (shot) await page.screenshot({ path: path.join(shotsDir, shot) });
  await page.bringToFront();
  await page.keyboard.press(key);
  await page.waitForFunction(() => window.__res !== undefined, null, { timeout: 10000 });
  const res = await page.evaluate(() => ({ res: window.__res, calls: [...window.__calls] }));
  return { verdict: h.history?.[0]?.verdict, method: h.history?.[0]?.method, ...res };
}

// (a) unlimited USDC approval to a plain wallet → DO_NOT_SIGN → Reject (primary) → 4001, wallet never asked
const DRAIN = '0x095ea7b3' + EOA.slice(2).padStart(64, '0') + 'f'.repeat(64);
const a = await scenario({ method: 'eth_sendTransaction', params: [{ from: VITALIK, to: USDC_BASE, data: DRAIN }] }, 'Enter', 'guard-do-not-sign.png');
check('(a) drainer approve → DO_NOT_SIGN', a.verdict === 'DO_NOT_SIGN', a.method);
check('(a) Reject returns EIP-1193 4001 to the dApp', a.res?.code === 4001, a.res?.message);
check('(a) the wallet never received eth_sendTransaction', !a.calls.includes('eth_sendTransaction'), a.calls.join(','));

// (b) small native transfer → SAFE_TO_SIGN → Continue (primary) → wallet receives it
const b = await scenario({ method: 'eth_sendTransaction', params: [{ from: VITALIK, to: EOA, value: '0x1c6bf52634000' }] }, 'Enter', 'guard-safe.png');
check('(b) 0.0005 ETH transfer → SAFE_TO_SIGN', b.verdict === 'SAFE_TO_SIGN', b.verdict);
check('(b) Continue passes the request to the wallet', b.calls.includes('eth_sendTransaction') && b.res?.ok?.startsWith('0x'), b.calls.join(','));

// (j) address poisoning: (b) continued, so EOA is remembered locally; a vanity look-alike with the
// same first 4 and last 4 characters → DO_NOT_SIGN → Reject (primary), wallet never asked
const mem = await ext.evaluate(() => chrome.storage.local.get('recipients'));
check('(j) continued recipient is remembered locally', mem.recipients?.[0]?.address === EOA.toLowerCase() && mem.recipients.length === 1, JSON.stringify(mem.recipients));
const LOOKALIKE = '0x2222' + 'b'.repeat(32) + '2222';
const j = await scenario({ method: 'eth_sendTransaction', params: [{ from: VITALIK, to: LOOKALIKE, value: '0x1c6bf52634000' }] }, 'Enter', 'guard-poison.png');
check('(j) look-alike recipient → DO_NOT_SIGN', j.verdict === 'DO_NOT_SIGN', j.verdict);
check('(j) Reject returns 4001, wallet never asked', j.res?.code === 4001 && !j.calls.includes('eth_sendTransaction'));
check('(j) a rejected look-alike is not remembered', (await ext.evaluate(() => chrome.storage.local.get('recipients'))).recipients?.length === 1);

// (c) Permit2 PermitSingle, max amount, spender is a plain wallet → DO_NOT_SIGN → Escape rejects
const permit2 = {
  types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }], PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }] },
  domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 }, primaryType: 'PermitSingle',
  message: { details: { token: USDC_BASE, amount: (2n ** 160n - 1n).toString(), expiration: String(now + 365 * 86400), nonce: '0' }, spender: EOA, sigDeadline: String(now + 3600) },
};
const c = await scenario({ method: 'eth_signTypedData_v4', params: [VITALIK, JSON.stringify(permit2)] }, 'Escape', 'guard-permit2.png');
check('(c) Permit2 unlimited to a wallet → DO_NOT_SIGN', c.verdict === 'DO_NOT_SIGN', c.method);
check('(c) Escape rejects, wallet never asked to sign', c.res?.code === 4001 && !c.calls.some((m) => m.startsWith('eth_signTypedData')));

// (d) EIP-2612 Permit, 1 USDC to a router contract, 1h deadline → not DO_NOT_SIGN; Continue reaches the wallet
const permit = {
  types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
  domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC_BASE }, primaryType: 'Permit',
  message: { owner: VITALIK, spender: KYBER_ROUTER, value: '1000000', nonce: '0', deadline: String(now + 3600) },
};
const d = await scenario({ method: 'eth_signTypedData_v4', params: [VITALIK, JSON.stringify(permit)] }, 'Enter');
check('(d) 1 USDC permit to a contract → SAFE_TO_SIGN or REVIEW', ['SAFE_TO_SIGN', 'REVIEW'].includes(d.verdict), d.verdict);
check('(d) Continue passes the signature request to the wallet', d.calls.includes('eth_signTypedData_v4') && d.res?.ok?.startsWith('0x'));

// Direct check through the background (same handler the overlay uses) to read the full result
const host = new URL(dapp).host;
const analyze = (payload) => ext.evaluate((p) => chrome.runtime.sendMessage({ type: 'analyze', payload: p }), { origin: host, chainId: '0x2105', from: VITALIK, ...payload });

// (k) (d) continued, so the permit spender is remembered; a Permit2 whose spender imitates it → DO_NOT_SIGN
const memD = await ext.evaluate(() => chrome.storage.local.get('recipients'));
check('(k) a continued permit remembers its spender', memD.recipients?.some((r) => r.address === KYBER_ROUTER.toLowerCase()), JSON.stringify(memD.recipients?.map((r) => r.address)));
const ROUTER_LOOKALIKE = '0x6131' + 'c'.repeat(32) + '37b5';
const permit2Fake = { ...permit2, message: { ...permit2.message, details: { ...permit2.message.details, amount: '1000000', expiration: String(now + 3600) }, spender: ROUTER_LOOKALIKE } };
const k = await scenario({ method: 'eth_signTypedData_v4', params: [VITALIK, JSON.stringify(permit2Fake)] }, 'Enter', 'guard-permit2-lookalike.png');
check('(k) look-alike Permit2 spender → DO_NOT_SIGN', k.verdict === 'DO_NOT_SIGN', k.method);
check('(k) Reject returns 4001, wallet never asked to sign', k.res?.code === 4001 && !k.calls.some((m) => m.startsWith('eth_signTypedData')));
const kr = await analyze({ kind: 'typed', typed: JSON.stringify(permit2Fake) });
check('(k) the first warning is the look-alike line', /^Look-alike address: 0x6131…cccccc…37b5 looks like 0x6131…b5fae1…37b5 you used before/.test(kr.warnings?.[0]?.message || ''), kr.warnings?.[0]?.message);
check('(k) a flagged look-alike spender is not offered for memory', !kr.counterparties);

// (o) 0.4.2 · Uniswap Universal Router on Base: a drainer bundle (a Permit2 permit to the router, a PERMIT2_TRANSFER_FROM
// of USDC to a plain wallet, a SWEEP to a look-alike of the address continued in (b)) → DO_NOT_SIGN → Reject (primary)
const UR_BASE = '0x6fF5693b99212Da76ad316178A184AB56D299b43'; // UniversalRouterV2 (deploy-addresses/base.json)
const WETH_BASE = '0x4200000000000000000000000000000000000006';
const w32 = (n) => BigInt(n).toString(16).padStart(64, '0');
const a32 = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const abiBytes = (h) => { const x = h.replace(/^0x/, ''); return w32(x.length / 2) + x.padEnd(Math.ceil(x.length / 64) * 64, '0'); };
const urExecute = (steps) => {
  const cmds = abiBytes('0x' + steps.map(([c]) => c.toString(16).padStart(2, '0')).join(''));
  const ins = steps.map(([, i]) => abiBytes(i));
  let off = ins.length * 32;
  const heads = ins.map((b) => { const o = w32(off); off += b.length / 2; return o; });
  return '0x3593564c' + w32(0x60) + w32(0x60 + cmds.length / 2) + w32(now + 1800) + cmds + w32(ins.length) + heads.join('') + ins.join('');
};
const MSG_SENDER = '0x' + '0'.repeat(39) + '1', ADDRESS_THIS = '0x' + '0'.repeat(39) + '2';
const urPermit = '0x' + a32(USDC_BASE) + '0'.repeat(24) + 'f'.repeat(40) + w32(now + 30 * 86400) + w32(0) + a32(UR_BASE) + w32(now + 1800) + w32(0xe0) + abiBytes('0x' + 'ab'.repeat(65));
const URDRAIN = urExecute([[0x0a, urPermit], [0x02, '0x' + a32(USDC_BASE) + a32(EOA) + w32(25_000_000_000n)], [0x04, '0x' + a32(WETH_BASE) + a32(LOOKALIKE) + w32(0)]]);
const o = await scenario({ method: 'eth_sendTransaction', params: [{ from: VITALIK, to: UR_BASE, data: URDRAIN }] }, 'Enter', 'guard-router-drainer.png');
check('(o) Universal Router drainer bundle → DO_NOT_SIGN, method "Universal Router execute · 3 steps"', o.verdict === 'DO_NOT_SIGN' && o.method === 'Universal Router execute · 3 steps', `${o.verdict} · ${o.method}`);
check('(o) Reject returns 4001, wallet never received eth_sendTransaction', o.res?.code === 4001 && !o.calls.includes('eth_sendTransaction'));
const orr = await analyze({ kind: 'tx', tx: { from: VITALIK, to: UR_BASE, data: URDRAIN } });
check('(o) steps in words: the pull to a plain wallet and the sweep to a look-alike are Do not sign', orr.calls?.[1]?.label === 'Permit2: move 25000 USDC from your wallet to 0x2222…2222 (not you)' && orr.calls[1].verdict === 'DO_NOT_SIGN' && orr.calls?.[2]?.label === 'Send all WETH to 0x2222…2222 (not you)' && orr.calls[2].note === 'look-alike of an address you used before', JSON.stringify(orr.calls?.map((c) => [c.ref, c.label, c.verdict, c.note])));
// … and a normal swap on live Base state: wrap the ETH sent along, swap it for USDC to the sender (no Permit2 needed)
const URSWAP = urExecute([[0x0b, '0x' + a32(ADDRESS_THIS) + '8' + '0'.repeat(63)], [0x00, '0x' + a32(MSG_SENDER) + '8' + '0'.repeat(63) + w32(0) + w32(0xa0) + w32(0) + abiBytes('0x' + WETH_BASE.slice(2) + '0001f4' + USDC_BASE.slice(2))]]);
const oswap = await analyze({ kind: 'tx', tx: { from: VITALIK, to: UR_BASE, data: URSWAP, value: '0x1c6bf52634000' } });
check('(o) normal swap: "Wrap all router-held ETH into WETH", "Swap all router-held WETH → USDC via V3, min out 0 USDC", not Do not sign', oswap.calls?.[0]?.label === 'Wrap all router-held ETH into WETH' && oswap.calls?.[1]?.label === 'Swap all router-held WETH → USDC via V3, min out 0 USDC' && oswap.verdict !== 'DO_NOT_SIGN', `${oswap.verdict} · ${JSON.stringify(oswap.calls?.map((c) => c.label))} · ${JSON.stringify(oswap.asset_changes?.map((x) => `${x.direction} ${x.amount} ${x.symbol}`))}`);

// (p) 0.4.2 · Permit2 PermitSingle as the Uniswap app signs it: unlimited USDC to the Base Universal Router for 30 days →
// SAFE_TO_SIGN with the sentence in plain words; Escape rejects (so the spender is not remembered for (e))
const permit2Ur = { ...permit2, message: { ...permit2.message, details: { ...permit2.message.details, expiration: String(now + 30 * 86400) }, spender: UR_BASE, sigDeadline: String(now + 1800) } };
const pp = await scenario({ method: 'eth_signTypedData_v4', params: [VITALIK, JSON.stringify(permit2Ur)] }, 'Escape', 'guard-permit2-router.png');
check('(p) Permit2 unlimited to the canonical Universal Router for 30 days → SAFE_TO_SIGN', pp.verdict === 'SAFE_TO_SIGN', `${pp.verdict} · ${pp.method}`);
check('(p) Escape rejects, wallet never asked to sign', pp.res?.code === 4001 && !pp.calls.some((m) => m.startsWith('eth_signTypedData')));
const ppr = await analyze({ kind: 'typed', typed: JSON.stringify(permit2Ur) });
check('(p) the grant reads "Permit2: allow the Universal Router (0x6fF5…9b43) to spend unlimited USDC until …"', /^Permit2: allow the Universal Router \(0x6fF5…9b43\) to spend unlimited USDC until \d{4}-\d{2}-\d{2}; the signature can be used until /.test(ppr.grants?.[0]?.text || ''), ppr.grants?.[0]?.text);
const fake2 = await analyze({ kind: 'typed', typed: JSON.stringify({ ...permit2Ur, domain: { ...permit2Ur.domain, verifyingContract: KYBER_ROUTER } }) });
// not a Permit2 allowance, so the router gets no relief: GoPlus's live flag on it stands (Do not sign), never Looks safe
check('(p) a "Permit2" domain on another contract → at least REVIEW, "Permit2-shaped", the claim named', ['REVIEW', 'DO_NOT_SIGN'].includes(fake2.verdict) && fake2.method === 'Permit2-shaped signature' && fake2.warnings?.some((w) => /^This signature claims to be for Permit2/.test(w.message)), `${fake2.verdict} · ${fake2.method}`);

// (l) EIP-5792 batch: a small approve to a router, an unlimited approve to a plain wallet, a transfer → DO_NOT_SIGN
const APPROVE_1 = '0x095ea7b3' + KYBER_ROUTER.slice(2).padStart(64, '0') + (1_000_000).toString(16).padStart(64, '0');
const batchBad = { version: '2.0.0', chainId: '0x2105', from: VITALIK, atomicRequired: true, calls: [{ to: USDC_BASE, data: APPROVE_1 }, { to: USDC_BASE, data: DRAIN }, { to: EOA, value: '0x1c6bf52634000' }] };
const l = await scenario({ method: 'wallet_sendCalls', params: [batchBad] }, 'Enter', 'guard-batch.png');
check('(l) wallet_sendCalls with a drainer approve → DO_NOT_SIGN', l.verdict === 'DO_NOT_SIGN', l.method);
check('(l) Reject returns 4001, wallet never received wallet_sendCalls', l.res?.code === 4001 && !l.calls.includes('wallet_sendCalls'), l.calls.join(','));
const lr = await analyze({ kind: 'batch', calls: batchBad.calls, atomic: true });
check('(l) every call is listed with its own verdict', lr.calls?.length === 3 && lr.calls[1].verdict === 'DO_NOT_SIGN' && lr.calls[1].label === 'approve unlimited USDC to 0x2222…2222' && lr.calls[0].verdict !== 'DO_NOT_SIGN', JSON.stringify(lr.calls));
check('(l) method names the batch', lr.method === 'wallet_sendCalls · 3 calls · atomic', lr.method);

// (m) a harmless batch continues to the wallet unchanged
const batchOk = { version: '2.0.0', chainId: '0x2105', from: VITALIK, atomicRequired: false, calls: [{ to: EOA, value: '0x1c6bf52634000' }, { to: USDC_BASE, data: APPROVE_1 }] };
const m = await scenario({ method: 'wallet_sendCalls', params: [batchOk] }, 'Enter');
check('(m) harmless batch → SAFE_TO_SIGN or REVIEW', ['SAFE_TO_SIGN', 'REVIEW'].includes(m.verdict), m.verdict);
check('(m) Continue passes wallet_sendCalls to the wallet', m.calls.includes('wallet_sendCalls') && m.res?.ok?.id?.startsWith('0x'), m.calls.join(','));

// (n) setApprovalForAll on an ERC-721 to a plain wallet → DO_NOT_SIGN
const SFA = '0xa22cb465' + EOA.slice(2).padStart(64, '0') + '1'.padStart(64, '0');
const n = await scenario({ method: 'eth_sendTransaction', params: [{ from: VITALIK, to: BASENAMES, data: SFA }] }, 'Enter', 'guard-nft.png');
check('(n) setApprovalForAll to a plain wallet → DO_NOT_SIGN', n.verdict === 'DO_NOT_SIGN', n.method);
check('(n) Reject returns 4001, wallet never asked', n.res?.code === 4001 && !n.calls.includes('eth_sendTransaction'));
const nr = await analyze({ kind: 'tx', tx: { from: VITALIK, to: BASENAMES, data: SFA } });
check('(n) reason names the collection', nr.warnings?.[0]?.message === 'Gives 0x2222…2222 control of ALL your Basenames NFTs: 0x2222…2222 is a plain wallet, not a contract', nr.warnings?.[0]?.message);
const nr2 = await analyze({ kind: 'tx', tx: { from: VITALIK, to: BASENAMES, data: '0xa22cb465' + EOA.slice(2).padStart(64, '0') + '0'.repeat(64) } });
check('(n) setApprovalForAll(operator, false) is a revoke, not DO_NOT_SIGN', nr2.verdict !== 'DO_NOT_SIGN' && nr2.warnings?.some((w) => w.severity === 'info' && w.message.startsWith('Revokes 0x2222…2222')), `${nr2.verdict} · ${JSON.stringify(nr2.warnings)}`);

// (g) eth_sign of a raw hash → DO_NOT_SIGN → Escape → 4001, wallet never asked
const g = await scenario({ method: 'eth_sign', params: [VITALIK, '0x' + 'ab'.repeat(32)] }, 'Escape');
check('(g) eth_sign raw hash → DO_NOT_SIGN', g.verdict === 'DO_NOT_SIGN', g.method);
check('(g) rejected, wallet never asked to sign', g.res?.code === 4001 && !g.calls.includes('eth_sign'));

// (h) Sign-In with Ethereum for this very site → SAFE_TO_SIGN → Continue reaches the wallet
const siwe = (domain) => '0x' + Buffer.from(`${domain} wants you to sign in with your Ethereum account:\n${VITALIK}\n\nSign in to continue.\n\nURI: http://${domain}\nVersion: 1\nChain ID: 8453\nNonce: 32891756\nIssued At: 2026-11-24T10:00:00Z`).toString('hex');
const hh = await scenario({ method: 'personal_sign', params: [siwe(new URL(dapp).host), VITALIK] }, 'Enter', 'guard-siwe.png');
check('(h) SIWE for this site → SAFE_TO_SIGN', hh.verdict === 'SAFE_TO_SIGN', hh.method);
check('(h) Continue passes personal_sign to the wallet', hh.calls.includes('personal_sign') && hh.res?.ok?.startsWith('0x'));

// (i) SIWE for another domain shown on this site → phishing → DO_NOT_SIGN → Reject (primary)
const ii = await scenario({ method: 'personal_sign', params: [siwe('app.uniswap.org'), VITALIK] }, 'Enter');
check('(i) SIWE for another domain → DO_NOT_SIGN', ii.verdict === 'DO_NOT_SIGN', ii.method);
check('(i) Reject returns 4001, wallet never asked', ii.res?.code === 4001 && !ii.calls.includes('personal_sign'));

// non-watched methods are untouched
const plain = await page.evaluate(() => window.run({ method: 'eth_accounts' }));
check('read calls are not intercepted', plain.ok?.[0] === VITALIK);

// (e) popup shows counters
await ext.reload();
await ext.waitForTimeout(500);
// the history list renders after storage answers: wait for it instead of a fixed delay alone (a busy machine is slower)
await ext.waitForFunction(() => document.querySelectorAll('#history li:not(.empty)').length > 0, null, { timeout: 10_000 }).catch(() => {});
const counters = await ext.evaluate(() => ({ checked: +document.getElementById('checked').textContent, warned: +document.getElementById('warned').textContent, blocked: +document.getElementById('blocked').textContent, items: document.querySelectorAll('#history li:not(.empty)').length }));
check('(e) popup shows remembered addresses', (await ext.textContent('#memText')) === 'Remembered addresses: 2'); // EOA + the permit spender
const manifestVersion = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')).version;
check('(e) popup footer shows the manifest version', (await ext.textContent('#version')) === `v${manifestVersion} · local · no account`, await ext.textContent('#version'));
check('(e) popup counters', counters.checked >= 4 && counters.warned >= 2 && counters.blocked >= 2 && counters.items >= 4, JSON.stringify(counters));
await ext.setViewportSize({ width: 372, height: 620 });
await ext.screenshot({ path: path.join(shotsDir, 'guard-popup.png'), fullPage: true });
await ext.click('#memClear');
await ext.waitForTimeout(300);
check('(e) Clear forgets remembered addresses', (await ext.textContent('#memText')) === 'Remembered addresses: 0' && !(await ext.evaluate(() => chrome.storage.local.get('recipients'))).recipients);

// (f) Scan with Leeway (same handler the context menu calls)
const scan = await ext.evaluate(() => chrome.runtime.sendMessage({ type: 'scan', text: 'is 0x6982508145454Ce325dDbE47a25d4ec3d2311933 legit?' }));
check('(f) scan: token risk for a selected address', scan.type === 'token' && scan.symbol === 'PEPE' && typeof scan.risk_score === 'number', `${scan.symbol} on ${scan.chain} · risk ${scan.risk_score}`);
const scan2 = await ext.evaluate(() => chrome.runtime.sendMessage({ type: 'scan', text: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' }));
check('(f) scan: wallet address falls back to reputation', scan2.type === 'address' && scan2.flagged === false);

// pause on this site → requests pass straight through
await ext.evaluate((host) => chrome.storage.local.set({ paused: [host] }), new URL(dapp).host);
const p = await page.evaluate((args) => window.run(args), { method: 'eth_sendTransaction', params: [{ from: VITALIK, to: EOA, value: '0x1' }] });
check('paused site: request goes straight to the wallet', p.ok?.startsWith('0x'));
await context.close();

// Fallback channel: a copy whose content script ignores the handed-over port (as if the browser
// could not hand it to the extension world), so both sides must switch to the private event channel.
const fbDir = testCopy('leeway-guard-fb-');
const cs = path.join(fbDir, 'content.js');
const csSrc = fs.readFileSync(cs, 'utf8');
const patched = csSrc.replace("const p = e.ports?.[0];", "const p = null;");
check('fallback test patched the content script', patched !== csSrc);
fs.writeFileSync(cs, patched);
await launch(fbDir);
const fa = await scenario({ method: 'eth_sendTransaction', params: [{ from: VITALIK, to: USDC_BASE, data: DRAIN }] }, 'Enter');
check('fallback channel: drainer still blocked with 4001', fa.verdict === 'DO_NOT_SIGN' && fa.res?.code === 4001 && !fa.calls.includes('eth_sendTransaction'), fa.verdict);
const fb = await scenario({ method: 'eth_sendTransaction', params: [{ from: VITALIK, to: EOA, value: '0x1c6bf52634000' }] }, 'Enter');
check('fallback channel: safe transfer continues to the wallet', fb.verdict === 'SAFE_TO_SIGN' && fb.calls.includes('eth_sendTransaction'), fb.verdict);
await context.close();
check('no page errors', errors.length === 0, errors.join(' | '));
server.close();
console.log(`\nshots: ${shotsDir}`);
console.log(failed ? `${failed} check(s) failed` : 'all guard checks passed');
process.exit(failed ? 1 : 0);
