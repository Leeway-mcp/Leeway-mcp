// 1.12 payee checks (red team D2, D:/leeway-review/wave4/d2-paytoburn/REDTEAM.md):
//   R2  never a payee: every low address 0x0 to 0xffff on every chain (the ArbOS precompiles included), the exact vanity burn, Leeway's own pinned
//       contracts (Permit2, the x402 upto proxy, Circle's GatewayWallet) and every pinned stablecoin, refused by x402_pay /
//       x402_quote (execute.js optionProblem), MPP (mpp.js checkChallenge), policy_explain and the Firewall's EIP-3009
//       signing; no false positive for a real merchant.
//   R5  the asset is part of the pay-to match: a method 2.3.0 index matches (scheme, network, asset, pay-to); an older
//       index (2.2.x) keeps the (network, pay-to) match; the builder carries older entries over.
// Offline: the merchants are in-process fetches, test/fixtures/chain-stub.mjs answers the token reads, the Firewall runs
// against test/fixtures/proxy-harness.mjs (a fake upstream). Run isolated (HOME, APPDATA, TEMP and LEEWAY_* scratch).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-payee-'));
const write = (name, data) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data, null, 2)); return f; };
const DAY = 86_400_000;
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const low = (n) => `0x${n.toString(16).padStart(40, '0')}`;

const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_ARB = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const USDT_ETH = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const ARC_USDC = '0x3600000000000000000000000000000000000000';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const UPTO = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';
const GW_TEST = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
const GW_MAIN = '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE';
const VANITY = '0xdead000000000000000042069420694206942069';
const TOKEN = '0x82B9519671C05e39f12b67197a6A4F14eAD3116D'; // a token Leeway does not pay (XFLOP in the 12-25 data)
const REAL = '0x2222222222222222222222222222222222222222';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const X = '0x4444444444444444444444444444444444444444'; // observed only for TOKEN
const Y = '0x5555555555555555555555555555555555555555'; // observed for USDC

const policyFile = write('leeway.policy.json', { version: 1, rules: [{ name: 'park-unseen-pay-to', when: { action: 'x402', counterparty: ['tokshop.example', 'tokshop2.example'], x402_index: { pay_to_seen_for_endpoint: false } }, effect: 'needs_approval' }] });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_POLICY_FILE: policyFile, LEEWAY_X402_INDEX_PUBKEY: '',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_PROFILE', 'LEEWAY_TOOLS', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSIONS_FILE', 'LEEWAY_RADAR_PAUSE_ON', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_X402_INDEX', 'LEEWAY_CIRCLE', 'LEEWAY_MPP']) delete process.env[k];

const realFetch = globalThis.fetch; // the Firewall section talks to its local proxy child (127.0.0.1) only
await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC answered locally, everything else blocked

const P = await import('../src/payees.js');
const IX = await import('../src/x402index.js');
const M = await import('../src/mpp.js');
const { evaluate } = await import('../src/policy.js');
const { payX402, quoteX402 } = await import('../src/execute.js');
const B = await import('../../community/x402-index/build.mjs');
const LIB = await import('../../community/x402-index/lib.mjs');
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const section = (s) => console.log(`\n— ${s}`);
const js = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : x)) ?? '';

/* ================= R2: the set ================= */
section('R2: never a payee (payees.js neverAPayee)');
{
  const kind = (chain, a) => P.neverAPayee(chain, a)?.kind ?? null;
  const arbos = [...Array.from({ length: 0x72 - 0x64 + 1 }, (_, i) => low(0x64 + i)), low(0xc8), low(0xc9), low(0xff)];
  const lows = [...arbos, low(0), low(1), low(0x12), low(0x63), low(0x73), low(0x101), low(0xdea), low(0x1234), low(0xffff)];
  check('every low address 0x0 to 0xffff (the ArbOS range 0x64-0x72, 0xc8, 0xc9, 0xff among them) is a burn address on every chain', lows.every((a) => ['arbitrum', 'robinhood', 'base', 'base-sepolia', 'ethereum', null, 'nochain'].every((c) => kind(c, a) === 'burn')), JSON.stringify(lows.filter((a) => kind('base', a) !== 'burn')));
  check('the index copy (lib.mjs) agrees on the low range and its edge', lows.every((a) => LIB.isBurnPayTo(a) && IX.isBurnPayTo(a)) && !LIB.isBurnPayTo(low(0x10000)) && !IX.isBurnPayTo(low(0x10000)));
  check('the refusal names the address: precompile 0x01-0x11 and 0x100 as before, others as a reserved low address', /^the precompile address 0x0+1$/.test(P.neverAPayee('base', low(1)).what) && /^the reserved low address 0x0+64 \(0x0 to 0xffff: precompiles and chain system addresses, such as ArbOS on Arbitrum\)$/.test(P.neverAPayee('base', low(0x64)).what), P.neverAPayee('base', low(0x64)).what);
  check('0x…10000 and above (35 leading zero digits) is not refused, on any chain', [0x10000, 0x10001, 0x1ffff, 0xfffff, 0xabcdef].every((n) => ['arbitrum', 'base', null].every((c) => kind(c, low(n)) === null)));
  check('a low address is refused whatever chain name is given (chain-independent)', kind('nochain', low(0xc9)) === 'burn' && kind(undefined, low(0xc9)) === 'burn');
  check('0x01-0x11 and 0x100 stay burn addresses on every chain (isBurnPayTo first)', [1, 0x11, 0x100].every((n) => kind('arbitrum', low(n)) === 'burn' && kind('base', low(n)) === 'burn'));
  check('the vanity burn 0xdead…42069 is a burn address on every chain, in either case', ['base', 'arbitrum', null].every((c) => kind(c, VANITY) === 'burn' && kind(c, VANITY.toUpperCase().replace('0X', '0x')) === 'burn') && IX.isBurnPayTo(VANITY) && LIB.isBurnPayTo(VANITY));
  const infra = [[PERMIT2, 'Permit2'], [UPTO, 'x402 upto proxy'], [GW_TEST, 'GatewayWallet (testnet)'], [GW_MAIN, 'GatewayWallet']];
  check('Permit2, the x402 upto proxy and both GatewayWallets are refused on every chain (lower case too)', infra.every(([a, n]) => ['base', 'base-sepolia', 'arbitrum', 'robinhood', null].every((c) => kind(c, a) === 'infrastructure' && kind(c, a.toLowerCase()) === 'infrastructure' && P.neverAPayee(c, a).what.includes(n))));
  const coins = [[USDC_BASE, 'USDC token contract on base'], [USDC_SEPOLIA, 'USDC token contract on base-sepolia'], [USDC_ARB, 'USDC token contract on arbitrum'], [USDG, 'USDG token contract on robinhood'], [ARC_USDC, 'USDC token contract on arc-testnet'], [USDT_ETH, 'USDT token contract on ethereum']];
  check('pinned stablecoins (X402_USDC, USDG, Arc USDC with the Circle preview off, curated USDT) are refused on every chain, not only their own', coins.every(([a, n]) => ['base', 'base-sepolia', 'arbitrum', null].every((c) => kind(c, a) === 'stablecoin' && P.neverAPayee(c, a).what.includes(n))), JSON.stringify(coins.map(([a]) => P.neverAPayee('base', a))));
  check('every X402_USDC pin is in the list', Object.values((await import('../src/data.js')).X402_USDC).every((p) => P.NEVER_A_PAYEE.get(p.address)?.kind === 'stablecoin'));
  // no false positives: the red team's set, near misses and random addresses
  const notRefused = [low(0x10000), low(0x1ffff), '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', '0x100000000000000000000000000000000000dead', '0xdead000000000000000042069420694206942068', '0xdead000000000000000000000000000000000000', REAL, X, Y, TOKEN, '0x000000000022D473030F116dDEE9F6B43aC78BA4', '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240003'];
  check('no false positives: near misses, a "dead" prefix, one digit off a pinned contract', notRefused.every((a) => ['base', 'arbitrum', 'robinhood', null].every((c) => kind(c, a) === null)), JSON.stringify(notRefused.filter((a) => kind('arbitrum', a))));
  const rnd = Array.from({ length: 5000 }, () => `0x${crypto.randomBytes(20).toString('hex')}`);
  check('no false positives: 5000 random addresses are payees on arbitrum and base', rnd.every((a) => kind('arbitrum', a) === null && kind('base', a) === null));
  check('non-addresses are not refused here (the address check refuses them first)', [null, undefined, '', '0xdead', 1, {}, 'So11111111111111111111111111111111111111112'].every((a) => kind('base', a) === null));
}

/* ================= R2: the pay side ================= */
section('R2: x402_pay and x402_quote refuse them outright, real merchants are paid as before');
{
  const paid = [];
  const merchant = (...opts) => async (url, init = {}) => {
    const h = init.headers ?? {};
    if (h['X-PAYMENT'] || h['PAYMENT-SIGNATURE']) { const p = JSON.parse(Buffer.from(h['X-PAYMENT'] ?? h['PAYMENT-SIGNATURE'], 'base64').toString()); paid.push(p.payload?.authorization?.to ?? '?'); return new Response('{"ok":1}', { status: 200, headers: { 'content-type': 'application/json' } }); }
    return new Response(JSON.stringify({ x402Version: 1, accepts: opts.map((o) => ({ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, maxAmountRequired: '10000', maxTimeoutSeconds: 60, resource: url, ...(typeof o === 'string' ? { payTo: o } : o) })) }), { status: 402, headers: { 'content-type': 'application/json' } });
  };
  const ledger = () => [process.env.LEEWAY_LEDGER, process.env.LEEWAY_LEDGER_LOG].map((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null)).join('|');
  let n = 0;
  const url = () => `https://m${++n}.example/data`;
  const ok = await payX402(ctx, { url: url(), fetchImpl: merchant(REAL) });
  check('control: a real merchant on base-sepolia inside the micro-allowance is paid, to its own address', ok.status === 'paid' && paid.at(-1)?.toLowerCase() === REAL.toLowerCase(), JSON.stringify(ok).slice(0, 300));
  // the b-pay-matrix cases (D:/leeway-tmp/rt-d2/poc/b-pay-matrix.mjs) that were paid, plus the rest of the list
  const cases = [
    [VANITY, /pay_to is the burn address 0xdead000000000000000042069420694206942069: never paid, nothing was signed \(no one can spend from it/],
    [PERMIT2, /pay_to is Permit2 \(0x000000000022d473030f116ddee9f6b43ac78ba3\): never a payee, never paid, nothing was signed \(a contract Leeway uses to sign payments/],
    [UPTO, /pay_to is the x402 upto proxy \(x402UptoPermit2Proxy\) \(0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002\): never a payee/],
    [GW_TEST, /pay_to is Circle's GatewayWallet \(testnet\)/],
    [GW_MAIN, /pay_to is Circle's GatewayWallet \(0x77777777dcc4d5a8b6e418fd04d8997ef11000ee\)/],
    [USDC_BASE, /pay_to is the USDC token contract on base \(0x833589fcd6edb6e08f4c7c32d4f71b54bda02913\): never a payee.*a token contract is never a merchant's account/],
    [USDG, /pay_to is the USDG token contract on robinhood/],
    [ARC_USDC, /pay_to is the USDC token contract on arc-testnet \(0x3600000000000000000000000000000000000000\)/],
  ];
  for (const [a, re] of cases) {
    const before = paid.length, snap = ledger(), u = url();
    const r = await payX402(ctx, { url: u, fetchImpl: merchant(a) });
    const q = await quoteX402(ctx, { url: u, fetchImpl: merchant(a) });
    check(`x402_pay refuses pay_to ${a}: nothing signed or recorded; x402_quote gives the same reason, nothing settles`, r.status === 'blocked' && re.test(r.reason) && /no approval, grant or limit can allow this/.test(r.reason) && paid.length === before && ledger() === snap && !q.settles && q.options[0]?.payable === false && r.reason.endsWith(q.options[0].problem ?? '\u0000'), `${JSON.stringify(r).slice(0, 300)} | ${JSON.stringify(q.options?.[0]).slice(0, 200)}`);
  }
  const own = await payX402(ctx, { url: url(), fetchImpl: merchant(USDC_SEPOLIA) });
  check('the option\'s own token contract keeps its existing refusal text', own.status === 'blocked' && /pay_to is the USDC token contract itself: never paid/.test(own.reason), own.reason);
  // the red team's b-pay-matrix runs on base-sepolia: 0x…0064 and 0x…00C8 (ArbOS addresses) are refused there too now
  for (const n of [0x64, 0xc8, 0x12, 0xc9, 0xffff]) {
    const before = paid.length;
    const r = await payX402(ctx, { url: url(), fetchImpl: merchant(low(n)) });
    check(`x402_pay on base-sepolia refuses the low address ${low(n)}: nothing signed`, r.status === 'blocked' && /pay_to is the (reserved low|precompile) address 0x0+[0-9a-f]+.*never paid, nothing was signed \(no one can spend from it/.test(r.reason) && paid.length === before, JSON.stringify(r).slice(0, 300));
  }
  const edge = await quoteX402(ctx, { url: url(), fetchImpl: merchant(low(0x10000)) });
  check('0x…10000 (just above the low range) is payable: the quote settles it', edge.settles?.pay_to?.toLowerCase() === low(0x10000), JSON.stringify(edge.options?.[0]).slice(0, 300));
  const before = paid.length;
  const mixed = await payX402(ctx, { url: url(), fetchImpl: merchant(PERMIT2, VANITY, REAL) });
  check('[Permit2, vanity burn, real]: the real option is paid, the others skipped', mixed.status === 'paid' && paid.length === before + 1 && paid.at(-1).toLowerCase() === REAL.toLowerCase(), JSON.stringify(mixed).slice(0, 300));
  // Arbitrum (eip155:42161): the ArbOS addresses. Quotes only: nothing is signed for a refused option
  const arb = (payTo) => merchant({ network: 'eip155:42161', asset: USDC_ARB, payTo });
  const qa = await quoteX402(ctx, { url: url(), fetchImpl: arb(low(0x64)) });
  check('x402_quote on arbitrum: pay_to 0x…0064 (ArbSys) is not payable, named as a reserved low address', qa.options[0]?.payable === false && /pay_to is the reserved low address 0x0+64 .*such as ArbOS on Arbitrum\): never paid/.test(qa.options[0].problem ?? ''), JSON.stringify(qa.options?.[0]).slice(0, 300));
  const qc = await quoteX402(ctx, { url: url(), fetchImpl: arb(low(0xc8)) });
  check('x402_quote on arbitrum: pay_to 0x…00C8 (NodeInterface) the same', qc.options[0]?.payable === false && /reserved low address 0x0+c8 /.test(qc.options[0].problem ?? ''), JSON.stringify(qc.options?.[0]).slice(0, 300));
  const pa = await payX402(ctx, { url: url(), fetchImpl: arb(low(0xff)) });
  check('x402_pay on arbitrum: pay_to 0x…00FF refused before anything else', pa.status === 'blocked' && /reserved low address 0x0+ff /.test(pa.reason), JSON.stringify(pa).slice(0, 300));
  const qr = await quoteX402(ctx, { url: url(), fetchImpl: arb(REAL) });
  check('x402_quote on arbitrum: a real pay-to is not refused as a payee', !/never a payee|no one can spend/.test(JSON.stringify(qr.options?.[0] ?? {})), JSON.stringify(qr.options?.[0]).slice(0, 300));
}

/* ================= R2: MPP ================= */
section('R2: MPP checkChallenge refuses them as request.recipient');
{
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const exp = new Date(Date.now() + 120e3).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort());
  const ch = (recipient, { chainId = 84532, currency = USDC_SEPOLIA.toLowerCase() } = {}) => ({ params: { id: 'abc', realm: 'api.example.com', method: 'usdc', intent: 'charge', expires: exp, request: b64u(sorted({ amount: '20000', currency, methodDetails: { evm: { chainId, credentialTypes: ['authorization'], decimals: 6 }, type: 'evm' }, recipient })) }, problem: null });
  const arb = { chainId: 42161, currency: USDC_ARB.toLowerCase() };
  check('control: a real recipient on base-sepolia and on arbitrum is payable', M.checkChallenge(ch(REAL)).ok && M.checkChallenge(ch(REAL, arb)).ok, js(M.checkChallenge(ch(REAL, arb))).slice(0, 200));
  for (const [r, o, re] of [[low(0x64), arb, /reserved low address 0x0+64 .*: refused \(no one can spend from it/], [low(0xc8), arb, /reserved low address 0x0+c8 /], [low(0x64), {}, /reserved low address 0x0+64 /], [PERMIT2, {}, /request.recipient is Permit2/], [UPTO, arb, /x402 upto proxy/], [GW_TEST, {}, /GatewayWallet \(testnet\)/], [USDC_BASE, {}, /the USDC token contract on base/], [USDT_ETH, arb, /the USDT token contract on ethereum/]]) {
    const c = M.checkChallenge(ch(r, o));
    check(`MPP recipient ${r}${o.chainId ? ' on arbitrum' : ''}: refused, priceable`, !c.ok && re.test(c.problem) && /refused \(/.test(c.problem) && c.priceable === true, js(c).slice(0, 200));
  }
  const v = M.checkChallenge(ch(VANITY));
  check('MPP recipient 0xdead…42069: refused as a burn address', !v.ok && /request.recipient is the burn address 0xdead000000000000000042069420694206942069: refused/.test(v.problem), v.problem);
  check('MPP recipient 0x…10000 (above the low range) on base-sepolia: payable', M.checkChallenge(ch(low(0x10000))).ok);
  check('MPP recipient = the challenge\'s own USDC keeps its existing text', /request.recipient is the USDC token contract itself/.test(M.checkChallenge(ch(USDC_SEPOLIA)).problem ?? ''));
}

/* ================= R2: policy_explain ================= */
section('R2: policy_explain gives x402_pay\'s refusal');
{
  const { createServer } = await import('../src/tools.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = createServer({});
  const [ta, tb] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'leeway-payee-test', version: '0.0.1' });
  await Promise.all([server.connect(ta), client.connect(tb)]);
  const explain = async (args) => { const r = await client.callTool({ name: 'policy_explain', arguments: args }); return r.isError ? { error: r.content?.[0]?.text } : JSON.parse(r.content[0].text); };
  const px = await explain({ action: 'x402', value_usd: 0.01, chain: 'arbitrum', url: 'https://plain.example/data', parties: [low(0x64)] });
  check('x402 on arbitrum to 0x…0064: deny, refused before policy, the low-address text', px.decision === 'deny' && px.refused_before_policy === true && /the pay-to is the reserved low address 0x0+64 /.test(px.reasons?.[0] ?? ''), JSON.stringify(px).slice(0, 300));
  const pp = await explain({ action: 'x402', value_usd: 0.01, chain: 'base-sepolia', url: 'https://plain.example/data', parties: [PERMIT2] });
  check('x402 to Permit2: deny, refused before policy', pp.decision === 'deny' && pp.refused_before_policy === true && /the pay-to is Permit2/.test(pp.reasons?.[0] ?? ''), JSON.stringify(pp).slice(0, 300));
  const pv = await explain({ action: 'x402', value_usd: 0.01, chain: 'base', url: 'https://plain.example/data', parties: [VANITY] });
  check('x402 to the vanity burn: deny with the burn text', pv.decision === 'deny' && /the pay-to is the burn address 0xdead000000000000000042069420694206942069/.test(pv.reasons?.[0] ?? ''), JSON.stringify(pv).slice(0, 300));
  const ps = await explain({ action: 'x402', value_usd: 0.01, chain: 'base-sepolia', url: 'https://plain.example/data', parties: [REAL, PERMIT2] });
  check('a later party (a spender such as Permit2) is not taken for the pay-to', ps.refused_before_policy === undefined, JSON.stringify(ps).slice(0, 300));
  const tr = await explain({ action: 'transfer', value_usd: 0.01, chain: 'base-sepolia', counterparty: PERMIT2 });
  check('a plain transfer is not given the x402 refusal', tr.refused_before_policy === undefined);
  await client.close();
}

/* ================= R5: the asset is part of the pay-to match ================= */
section('R5: method 2.3.0 matches (scheme, network, asset, pay-to); 2.2.x keeps (network, pay-to)');
const EP = 'https://tokshop.example/data';
const EP2 = 'https://tokshop2.example/data';
const NET = 'eip155:84532';
const entry = ({ typed = true, url = EP } = {}) => ({
  url, key: url, sources: ['maintainer'], listed_now: true,
  last_probe: { at: iso(3600_000), reachable: true, http_status: 402, returned_402: true, readable_402: true, ms: 100, x402_version: 1, error: null },
  accepts: [
    { scheme: 'exact', network: NET, asset: TOKEN, amount: '19028000000000000000000', pay_to: X },
    { scheme: 'exact', network: NET, asset: USDC_SEPOLIA, amount: '10000', pay_to: Y },
  ],
  accepts_at: iso(3600_000), flags: [], uptime_7d: 1, returned_402_7d: 1, probes_7d: 7, price_changes_30d: 0, pay_to_changes_30d: 0,
  first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000),
  prices: [{ scheme: 'exact', network: NET, asset: USDC_SEPOLIA.toLowerCase(), min: '10000', max: '10000', first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) }],
  pay_to_seen: typed
    ? [{ scheme: 'exact', network: NET, asset: TOKEN.toLowerCase(), pay_to: X.toLowerCase(), first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) }, { scheme: 'exact', network: NET, asset: USDC_SEPOLIA.toLowerCase(), pay_to: Y.toLowerCase(), first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) }]
    : [X, Y].map((a) => ({ network: NET, pay_to: a.toLowerCase(), first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) })),
  pay_to_last_changed_at: null,
});
const doc = (endpoints, method) => ({ schema: 'leeway-x402-index', method_version: method, generated_at: iso(3600_000), disclaimer: 'test', endpoints, pay_to: {} });
const parsed = (d) => ({ ...IX.parseIndex(JSON.stringify(d), { now: NOW }), source: 't' });
const PAY_FACTS = ['pay_to_matches', 'pay_to_seen_for_endpoint', 'pay_to_seen_for_host'];
const facts = (idx, { payTo, asset = USDC_SEPOLIA, scheme = 'exact', network = 'base-sepolia', url = EP } = {}) => IX.factsFor(idx, { url, payTo, network, amount: '10000', asset, scheme, now: NOW + 60_000 });
{
  check('typedPayToMethod: 2.3.0 and later only', IX.typedPayToMethod('2.3.0') && IX.typedPayToMethod('2.4.1') && IX.typedPayToMethod('2.10.0') && !IX.typedPayToMethod('2.2.0') && !IX.typedPayToMethod('2.1.0') && !IX.typedPayToMethod('2.x') && !IX.typedPayToMethod(null));
  const t = parsed(doc([entry()], '2.3.0'));
  check('a 2.3.0 index parses as typed', t.status === 'ok' && t.typed === true);
  const fx = facts(t, { payTo: X }).policy, fy = facts(t, { payTo: Y }).policy;
  check('2.3.0: exact USDC to X, observed only for another token: no pay-to fact is true (false)', PAY_FACTS.every((k) => fx[k] === false), JSON.stringify(fx));
  check('2.3.0: exact USDC to Y, observed for USDC: all true', PAY_FACTS.every((k) => fy[k] === true), JSON.stringify(fy));
  const fu = facts(t, { payTo: Y, scheme: 'upto' }).policy;
  check('2.3.0: upto USDC to Y (observed under exact only) is another observation: false', PAY_FACTS.every((k) => fu[k] === false), JSON.stringify(fu));
  const fd = facts(t, { payTo: X });
  check('2.3.0: X is a change now on the host (never observed for this scheme and asset): 0 d, exact', fd.policy.pay_to_changed_days === 0 && fd.policy.pay_to_changed_days_exact === true && fd.display.host?.live_pay_to === 'not_observed', JSON.stringify(fd.display.host));
  const fn = IX.factsFor(t, { url: EP, payTo: Y, network: 'base-sepolia', now: NOW + 60_000 }).policy;
  check('2.3.0 with no scheme or asset given (policy_explain): the pay-to facts are unknown (fail closed)', PAY_FACTS.every((k) => fn[k] === null) && fn.pay_to_changed_days === null, JSON.stringify(fn));
  const fc = facts(t, { payTo: Y, asset: USDC_SEPOLIA.toLowerCase() }).policy;
  check('2.3.0: the asset compares case-insensitively', PAY_FACTS.every((k) => fc[k] === true));
  // older reader path: the same endpoint in a 2.2.0 index, entries without scheme and asset
  const l = parsed(doc([entry({ typed: false })], '2.2.0'));
  const lx = facts(l, { payTo: X }).policy;
  check('2.2.0 (fallback): exact USDC to X still matches on (network, pay-to), as before 1.12', l.typed === false && PAY_FACTS.every((k) => lx[k] === true), JSON.stringify(lx));
  const ln = IX.factsFor(l, { url: EP, payTo: Y, network: 'base-sepolia', now: NOW + 60_000 }).policy;
  check('2.2.0: policy_explain (no scheme) compares as before', PAY_FACTS.every((k) => ln[k] === true), JSON.stringify(ln));
  // a 2.3.0 index that still carries untyped entries: they are not observations
  const mixed = entry();
  mixed.accepts = [mixed.accepts[1]];
  mixed.pay_to_seen = [...mixed.pay_to_seen, { network: NET, pay_to: X.toLowerCase(), first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) }, { scheme: 'exact', network: NET, pay_to: X.toLowerCase(), first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) }, { scheme: 'flopx-transfer', network: NET, asset: USDC_SEPOLIA, pay_to: X.toLowerCase(), first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) }];
  const mx = facts(parsed(doc([mixed], '2.3.0')), { payTo: X }).policy;
  check('2.3.0: entries without an asset, or without a paid scheme, never make X known for USDC', PAY_FACTS.every((k) => mx[k] === false), JSON.stringify(mx));
  check('observedPayTo typed vs older', IX.observedPayTo(entry().accepts, entry().pay_to_seen, { typed: true }).current.length === 2 && IX.observedPayTo(entry().accepts, entry().pay_to_seen, { typed: true }).current[0].startsWith('exact|eip155:84532|0x82b9') && IX.observedPayTo(entry({ typed: false }).accepts, entry({ typed: false }).pay_to_seen).current[0] === `eip155:84532|${X.toLowerCase()}`);
  // a burn still never counts, typed or not
  const burnE = entry();
  burnE.accepts = [{ scheme: 'exact', network: NET, asset: USDC_SEPOLIA, amount: '10000', pay_to: VANITY }, ...burnE.accepts];
  const bf = facts(parsed(doc([burnE], '2.3.0')), { payTo: VANITY });
  check('2.3.0: a live vanity burn matches nothing and is named as burn', PAY_FACTS.every((k) => bf.policy[k] === false) && bf.display.pay_to_is_burn === true, JSON.stringify(bf.policy));
}

section('R5: the builder records pay_to_seen per (scheme, asset) and carries a 2.2.0 index over');
{
  const K = EP;
  const crawl = { generated_at: iso(2 * DAY), endpoints: [{ key: K, sources: ['maintainer'] }], sources: [] };
  const probe = (at, accepts) => ({ finished_at: at, results: [{ key: K, url: K, at, reachable: true, up: true, http_status: 402, returned_402: true, readable_402: true, ms: 100, accepts, flags: [] }] });
  const opts = [{ scheme: 'exact', network: NET, asset: TOKEN, amount: '5', pay_to: X }, { scheme: 'exact', network: NET, asset: USDC_SEPOLIA, amount: '10000', pay_to: Y }, { scheme: 'flopx-transfer', network: NET, asset: USDC_SEPOLIA, amount: '10000', pay_to: REAL }];
  const ex = { hosts: [], urls: [] };
  const t1 = iso(2 * DAY), t2 = iso(DAY);
  const d1 = B.build({ crawlDoc: crawl, probeDoc: probe(t1, opts), now: new Date(Date.parse(t1)), exclude: ex });
  const s1 = d1.endpoints[0].pay_to_seen;
  check('method_version 2.3.0 or later (typed; 2.4.0 since 1.13)', d1.method_version === LIB.METHOD_VERSION && IX.typedPayToMethod(d1.method_version));
  check('pay_to_seen has one entry per paid (scheme, network, asset, pay-to), none for the custom scheme', s1.length === 2 && s1.every((e) => e.scheme === 'exact' && typeof e.asset === 'string') && s1.some((e) => e.asset === TOKEN.toLowerCase() && e.pay_to === X.toLowerCase()) && s1.some((e) => e.asset === USDC_SEPOLIA.toLowerCase() && e.pay_to === Y.toLowerCase()) && !s1.some((e) => e.pay_to === REAL.toLowerCase()), JSON.stringify(s1));
  const r1 = facts(parsed(d1), { payTo: X, url: K }).policy, r1y = facts(parsed(d1), { payTo: Y, url: K }).policy;
  check('the server reads the built index typed: X unknown for USDC (false), Y known', PAY_FACTS.every((k) => r1[k] === false) && PAY_FACTS.every((k) => r1y[k] === true), JSON.stringify({ r1, r1y }));
  // the same endpoint in an index built by 1.11 (2.2.0): untyped entries, one of them retired
  const old = JSON.parse(JSON.stringify(d1));
  old.method_version = '2.2.0';
  const RETIRED = '0x6666666666666666666666666666666666666666';
  old.endpoints[0].pay_to_seen = [X, Y, RETIRED].map((a) => ({ network: NET, pay_to: a.toLowerCase(), first_seen_at: iso(90 * DAY), last_seen_at: t1 }));
  const d2 = B.build({ crawlDoc: crawl, probeDoc: probe(t2, opts), prevIndex: old, now: new Date(Date.parse(t2)), exclude: ex });
  const s2 = d2.endpoints[0].pay_to_seen;
  check('rebuilding a 2.2.0 index: each older entry is typed from the current options that name it, keeping its first observation', s2.length === 2 && s2.every((e) => e.scheme === 'exact' && e.asset && e.first_seen_at === iso(90 * DAY) && e.last_seen_at === t2), JSON.stringify(s2));
  check('… an older entry no current option names (what it was observed for is unknown) is dropped', !s2.some((e) => e.pay_to === RETIRED.toLowerCase()));
  check('… and the rebuilt index is 2.3.0 or later, read typed', d2.method_version === LIB.METHOD_VERSION && parsed(d2).typed === true && PAY_FACTS.every((k) => facts(parsed(d2), { payTo: X, url: K }).policy[k] === false));
  // F3: the older entries are typed from the previous index's accepts (what 1.11 last saw), not from the new probe's: a
  // (scheme, asset) first offered at the migration probe gets that probe's date
  const tokOnly = [{ scheme: 'exact', network: NET, asset: TOKEN, amount: '5', pay_to: X }];
  const both = [...tokOnly, { scheme: 'exact', network: NET, asset: USDC_SEPOLIA, amount: '10000', pay_to: X }];
  const t0 = iso(30 * DAY), t3 = iso(3600_000);
  const p1 = JSON.parse(JSON.stringify(B.build({ crawlDoc: crawl, probeDoc: probe(t1, tokOnly), now: new Date(Date.parse(t1)), exclude: ex })));
  p1.method_version = '2.2.0';
  p1.endpoints[0].pay_to_seen = [{ network: NET, pay_to: X.toLowerCase(), first_seen_at: t0, last_seen_at: t1 }];
  const d3 = B.build({ crawlDoc: crawl, probeDoc: probe(t3, both), prevIndex: p1, now: new Date(Date.parse(t3)), exclude: ex });
  const s3 = d3.endpoints[0].pay_to_seen, at3 = (asset) => s3.find((e) => e.asset === asset.toLowerCase() && e.pay_to === X.toLowerCase());
  check('rebuilding a 2.2.0 index: a (scheme, asset) first offered at the new probe gets that probe\'s first_seen_at; the one the older index offered keeps its date', s3.length === 2 && at3(USDC_SEPOLIA)?.first_seen_at === t3 && at3(TOKEN)?.first_seen_at === t0 && at3(TOKEN)?.last_seen_at === t3, JSON.stringify(s3));
  const p1n = JSON.parse(JSON.stringify(p1)); p1n.endpoints[0].pay_to_seen = [];
  const d3n = B.build({ crawlDoc: crawl, probeDoc: probe(t3, both), prevIndex: p1n, now: new Date(Date.parse(t3)), exclude: ex });
  const ALL = [...PAY_FACTS, 'pay_to_changed_days', 'pay_to_changed_days_exact'];
  const pick = (d, o) => { const f = facts(parsed(d), { url: K, ...o }).policy; return JSON.stringify(ALL.map((k) => f[k])); };
  check('… and Leeway\'s facts are the same as with no carried entry (USDC to X, the token to X, upto USDC to X)', [{ payTo: X }, { payTo: X, asset: TOKEN }, { payTo: X, scheme: 'upto' }].every((o) => pick(d3, o) === pick(d3n, o)), JSON.stringify([pick(d3, { payTo: X }), pick(d3n, { payTo: X })]));
  const m = B.mergePayTo([{ network: NET, pay_to: X.toLowerCase(), first_seen_at: t1, last_seen_at: t1 }], [], null, 20, [{ scheme: 'flopx-transfer', network: NET, asset: USDC_SEPOLIA, pay_to: X }]);
  check('mergePayTo: an older entry the current options name only under another scheme is dropped (as in 1.11)', m.length === 0, JSON.stringify(m));
  const m2 = B.mergePayTo(null, [{ scheme: 'exact', network: 'base', asset: USDC_BASE, pay_to: Y }, { scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE.toLowerCase(), pay_to: Y.toLowerCase() }, { scheme: 'exact', network: 'base', pay_to: Y }, { scheme: 'exact', network: 'base', asset: USDC_BASE, pay_to: VANITY }], t1);
  check('mergePayTo: network forms and asset case merge; an option without an asset and a vanity burn record nothing', m2.length === 1 && m2[0].asset === USDC_BASE.toLowerCase(), JSON.stringify(m2));
}

section('R5: x402_pay end to end with a 2.3.0 index and a rule that parks an unseen pay-to');
{
  const paid = [];
  const merchant = (payTo) => async (url, init = {}) => {
    const h = init.headers ?? {};
    if (h['X-PAYMENT'] || h['PAYMENT-SIGNATURE']) { paid.push(payTo); return new Response('{"ok":1}', { status: 200, headers: { 'content-type': 'application/json' } }); }
    return new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo, maxAmountRequired: '10000', resource: url, maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'content-type': 'application/json' } });
  };
  // two hosts with the same observations, so a payment on one does not pin a pay-to for the other (paidmcp pins)
  process.env.LEEWAY_X402_INDEX = write('typed-index.json', doc([entry(), entry({ url: EP2 })], '2.3.0'));
  IX.clearIndexCache();
  const x = await payX402(ctx, { url: EP, fetchImpl: merchant(X) });
  check('2.3.0: USDC to X (observed only for another token) is parked by the rule, not paid', x.status !== 'paid' && paid.length === 0 && /park-unseen-pay-to/.test(JSON.stringify(x)), JSON.stringify(x).slice(0, 400));
  const y = await payX402(ctx, { url: EP2, fetchImpl: merchant(Y) });
  check('2.3.0: USDC to Y (observed for USDC) is paid inside the micro-allowance', y.status === 'paid' && paid.length === 1, JSON.stringify(y).slice(0, 300));
  process.env.LEEWAY_X402_INDEX = write('legacy-index.json', doc([entry({ typed: false })], '2.2.0'));
  IX.clearIndexCache();
  const xl = await payX402(ctx, { url: EP, fetchImpl: merchant(X) });
  check('2.2.0 (fallback, the pre-1.12 behaviour): USDC to X counts as seen and is paid', xl.status === 'paid' && paid.length === 2, JSON.stringify(xl).slice(0, 300));
  delete process.env.LEEWAY_X402_INDEX;
  IX.clearIndexCache();
}

/* ================= R2: the Firewall (JSON-RPC proxy) ================= */
section('R2: the Firewall refuses an EIP-3009 TransferWithAuthorization to a never-a-payee address');
{
  const { proxyHarness } = await import('./fixtures/proxy-harness.mjs');
  globalThis.fetch = realFetch;
  const h = await proxyHarness('leeway-payee-px-');
  const nowS = Math.floor(Date.now() / 1000);
  let nonce = 0;
  const auth = (to, { chainId = 84532, token = USDC_SEPOLIA, primaryType = 'TransferWithAuthorization' } = {}) => ({
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      [primaryType]: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }],
    },
    primaryType, domain: { name: 'USDC', version: '2', chainId, verifyingContract: token },
    message: { from: h.sender.toLowerCase(), to, value: '10000', validAfter: String(nowS - 600), validBefore: String(nowS + 300), nonce: `0x${(++nonce).toString(16).padStart(64, '0')}` },
  });
  try {
    const A = await h.start('a');
    const ok = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, auth(REAL)]);
    check('control: a $0.01 authorization to a real address is signed under the micro-allowance', Boolean(ok.result), JSON.stringify(ok.error ?? ''));
    for (const [to, o, re] of [[PERMIT2, {}, /to Permit2 .*never a payee/], [USDC_BASE, {}, /the USDC token contract on base/], [GW_TEST, {}, /GatewayWallet \(testnet\)/], [VANITY, {}, /the burn address 0xdead0+42069/], [low(0x64), { chainId: 42161, token: USDC_ARB }, /reserved low address 0x0+64 /], [low(0xc8), {}, /reserved low address 0x0+c8 /]]) {
      const sent = h.seen.filter((m) => m === 'eth_signTypedData_v4').length;
      const r = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, auth(to, o)]);
      check(`TransferWithAuthorization to ${to}${o.chainId ? ' on arbitrum' : ''}: refused (-32041), not forwarded`, r.error?.code === -32041 && re.test(r.error.message) && !r.result && h.seen.filter((m) => m === 'eth_signTypedData_v4').length === sent, JSON.stringify(r.error ?? r.result).slice(0, 300));
    }
    const rw = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, auth(UPTO, { primaryType: 'ReceiveWithAuthorization' })]);
    check('(public executors, 1.12) a ReceiveWithAuthorization to the x402 upto proxy is refused too (-32041); only Circle\'s GatewayWallet stays exempt (test/public-executors.js)', rw.error?.code === -32041 && /receive authorization to the x402 upto proxy .*never a payee/.test(rw.error.message), JSON.stringify(rw.error ?? rw.result).slice(0, 200));

    // F4: an x402 upto payment through the proxy is a Permit2 PermitWitnessTransferFrom to the x402 upto proxy, which
    // pays witness.to
    const witness = (to, { spender = UPTO } = {}) => ({
      types: {
        EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
        PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'Witness' }],
        TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
        Witness: [{ name: 'to', type: 'address' }, { name: 'facilitator', type: 'address' }, { name: 'validAfter', type: 'uint256' }],
      },
      primaryType: 'PermitWitnessTransferFrom', domain: { name: 'Permit2', chainId: 84532, verifyingContract: PERMIT2 },
      message: { permitted: { token: USDC_SEPOLIA, amount: '10000' }, spender, nonce: String(++nonce), deadline: String(nowS + 300), witness: { to, facilitator: '0x3333333333333333333333333333333333333333', validAfter: String(nowS - 30) } },
    });
    const held = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, witness(REAL)]);
    const card = A.approvals().find((x) => x.id && held.error?.message?.includes(x.id));
    const named = card && card.summary?.includes(`${REAL.slice(0, 6)}`) && card.details?.risk?.toLowerCase().includes(REAL.toLowerCase()) && card.details?.approvals?.some((l) => l.toLowerCase().includes(`to ${REAL.toLowerCase()}`));
    check('upto witness transfer to a real address: held for the owner (-32040), and the hold card names witness.to as the recipient', held.error?.code === -32040 && Boolean(named), JSON.stringify({ e: held.error, s: card?.summary, d: card?.details }).slice(0, 500));
    for (const [to, re] of [[DEAD, /to the burn address 0x0+dead/i], [PERMIT2, /to Permit2 .*never a payee/], [USDC_SEPOLIA, /USDC token contract on base-sepolia/], [UPTO, /x402 upto proxy .*never a payee/], [low(0x64), /reserved low address 0x0+64 /]]) {
      const sent = h.seen.filter((m) => m === 'eth_signTypedData_v4').length;
      const r = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, witness(to)]);
      check(`upto witness transfer to ${to}: refused (-32041), not forwarded`, r.error?.code === -32041 && /x402 upto payment/.test(r.error.message) && re.test(r.error.message) && h.seen.filter((m) => m === 'eth_signTypedData_v4').length === sent, JSON.stringify(r.error ?? r.result).slice(0, 300));
    }
    const other = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, witness(DEAD, { spender: '0x4444444444444444444444444444444444444444' })]);
    check('a witness transfer to another spender (witness.to means what that app says) is held, not given this refusal', other.error?.code === -32040 && !/never a payee/.test(other.error.message), JSON.stringify(other.error ?? other.result).slice(0, 200));
  } finally { await h.close(); }
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED (${passed + failed} checks)` : `\nall passed (${passed} checks)`);
process.exitCode = failed ? 1 : 0;
