// Leeway Guard 1.5.4: regression tests for the Round 1 verdict bugs (permit kind, watched methods, batches with a
// deployment, v4 multi-hop limits, router party probes, ERC-7715 permission lists, diamondCut, dApp-supplied sender,
// SIWE URI and expiry). Offline: a fake ctx or a mocked RPC, no browser, no network, no dependencies.
// Usage: node test/r1-guard-verdict.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeTypedData } from '../lib/analyze.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const brief = (r) => `${r?.verdict} · ${r?.method} · ${JSON.stringify((r?.warnings || []).map((w) => w.message))}`;
const now = Math.floor(Date.now() / 1000);
const OWNER = '0x' + '1'.repeat(40);
const SPENDER = '0x' + '7a'.repeat(20);
const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f';
// fake ctx: the spender has code unless `eoa`, no reputation flags, eth_call answers nothing
const fake = ({ eoa = false } = {}) => ({
  rpc: async (_chain, method) => (method === 'eth_getCode' ? (eoa ? '0x' : '0x6080') : '0x'),
  addressSecurity: async () => ({}),
  tokenSecurity: async () => ({}),
});

/* ---------- 1. the permit kind comes from the declared EIP-712 fields (report 31) ---------- */
console.log('\n1. permit kind from types.Permit');
{
  const DAI_TYPES = { Permit: [{ name: 'holder', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'expiry', type: 'uint256' }, { name: 'allowed', type: 'bool' }] };
  const dai = (message, types = DAI_TYPES) => ({ types, primaryType: 'Permit', domain: { name: 'Dai Stablecoin', version: '1', chainId: 1, verifyingContract: DAI }, message: { holder: OWNER, spender: SPENDER, nonce: 0, expiry: 0, ...message } });
  const run = (typed, o) => analyzeTypedData(fake(o), { chainId: '0x1', from: OWNER, typed });
  let r = await run(dai({ allowed: true }));
  check('DAI permit allowed:true → unlimited DAI, not Looks safe', r.verdict !== 'SAFE_TO_SIGN' && r.grants[0]?.standard === 'DAI Permit' && r.grants[0].amount === 'unlimited', brief(r));
  r = await run(dai({ allowed: true, value: '0' }));
  check('the same permit with an undeclared value:"0" → still the unlimited DAI Permit, never "0 DAI, Looks safe"', r.verdict !== 'SAFE_TO_SIGN' && r.grants.length === 1 && r.grants[0].standard === 'DAI Permit' && r.grants[0].amount === 'unlimited', brief(r));
  check('… and the card says the message carries fields the signature does not include (value)', r.warnings.some((w) => /fields the signature does not include \(value\)/.test(w.message)), brief(r));
  r = await run(dai({ allowed: true, value: '0' }), { eoa: true });
  check('… to a plain wallet → Do not sign', r.verdict === 'DO_NOT_SIGN', brief(r));
  r = await run(dai({ allowed: 'false' }));
  check('allowed:"false" (a string: wallets sign it as true) → unlimited, not a revoke', r.grants[0]?.amount === 'unlimited' && r.verdict !== 'SAFE_TO_SIGN', brief(r));
  r = await run(dai({ allowed: false }));
  check('allowed:false → a revoke, Looks safe (unchanged)', r.verdict === 'SAFE_TO_SIGN' && r.grants[0]?.amount === '0', brief(r));
  const both = { Permit: [...DAI_TYPES.Permit, { name: 'value', type: 'uint256' }] };
  r = await run(dai({ allowed: true, value: '0' }, both));
  check('a Permit that declares both value and allowed → read both ways, the worst counts, and a warning', r.verdict !== 'SAFE_TO_SIGN' && r.grants.length === 2 && r.grants.some((g) => g.standard === 'DAI Permit' && g.amount === 'unlimited') && r.warnings.some((w) => /declares both/.test(w.message)), brief(r));
  const neither = { Permit: DAI_TYPES.Permit.filter((f) => f.name !== 'allowed') };
  r = await run(dai({ allowed: true }, neither));
  check('a Permit that declares neither value nor allowed → not read as a permit: Review carefully', r.verdict === 'REVIEW' && r.grants.length === 0, brief(r));
  const p2612 = { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] };
  const usdc = (message) => ({ types: p2612, primaryType: 'Permit', domain: { name: 'USD Coin', version: '2', chainId: 1, verifyingContract: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' }, message: { owner: OWNER, spender: SPENDER, nonce: 0, deadline: now + 600, ...message } });
  r = await run(usdc({ value: '1000000' }), { eoa: true });
  check('EIP-2612 permit to a plain wallet → Do not sign (unchanged)', r.verdict === 'DO_NOT_SIGN' && r.grants[0]?.standard === 'EIP-2612 Permit', brief(r));
  r = await run(usdc({ value: 'not a number' }));
  check('EIP-2612 permit with an unreadable value → counted as unlimited, not as 0', r.grants[0]?.amount === 'unlimited' && r.verdict !== 'SAFE_TO_SIGN', brief(r));
  r = await run(usdc({ value: '-1' }));
  check('EIP-2612 permit with a negative value → counted as unlimited', r.grants[0]?.amount === 'unlimited' && r.verdict !== 'SAFE_TO_SIGN', brief(r));
}

/* ---------- background.js with a mocked RPC (the harness of router.test.mjs) ---------- */
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const FROM = '0x' + 'a'.repeat(40);
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const ATTACKER = '0x2222222222222222222222222222222222222222';
const EOAS = new Set([ATTACKER]);
let simCalls = []; // the `from` and `to` of every simulated call, per request
let simLogs = null; // [{ token, amount, from, to }]: Transfers in the simulation
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (!s.includes('publicnode.com')) return json(s.includes('gopluslabs') ? { code: 1, result: {} } : {});
  const { method, params } = JSON.parse(init.body);
  if (method === 'eth_simulateV1') {
    for (const b of params[0].blockStateCalls) for (const c of b.calls) simCalls.push({ from: String(c.from).toLowerCase(), to: String(c.to).toLowerCase() });
    return ok(params[0].blockStateCalls.map((b, i) => ({ number: '0x' + (16 + i).toString(16), calls: b.calls.map(() => ({ status: '0x1', gasUsed: '0x5208', logs: (simLogs || []).map((l, k) => ({ address: l.token, topics: [T_TRANSFER, '0x' + pad(l.from), '0x' + pad(l.to)], data: '0x' + num(l.amount), logIndex: '0x' + k.toString(16) })), returnData: '0x' + '0'.repeat(64) })) })));
  }
  if (method === 'eth_getCode') return ok(EOAS.has(String(params[0]).toLowerCase()) ? '0x' : '0x6080');
  if (method === 'eth_gasPrice') return ok('0x3b9aca00');
  if (method === 'eth_estimateGas') return ok('0x5208');
  return ok('0x');
};
const store = { recipients: [] };
let onMessage;
globalThis.chrome = {
  storage: { local: {
    get: async (keys) => { const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys]; return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])); },
    set: async (o) => { Object.assign(store, structuredClone(o)); },
    remove: async (k) => { delete store[k]; },
  } },
  runtime: { onMessage: { addListener: (f) => { onMessage = f; } }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
  contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
  tabs: { sendMessage: async () => {} },
};
await import('../background.js');
const send = (msg) => new Promise((res) => onMessage(msg, {}, res));
const analyze = (payload) => send({ type: 'analyze', payload: { chainId: '0x2105', origin: 'dapp.example', from: FROM, ...payload } });

/* ---------- 2. every typed-data method is watched; legacy v1 typed data is never "Looks safe" (report 71) ---------- */
console.log('\n2. eth_signTypedData and eth_signTypedData_v1');
{
  const src = fs.readFileSync(path.join(here, '..', 'inject.js'), 'utf8');
  const list = JSON.parse((src.match(/const WATCH_LIST = new Set\((\[[^\]]*\])\)/)?.[1] ?? '[]').replace(/'/g, '"'));
  check('inject.js watches eth_signTypedData and eth_signTypedData_v1 next to v3 and v4', ['eth_signTypedData', 'eth_signTypedData_v1', 'eth_signTypedData_v3', 'eth_signTypedData_v4'].every((m) => list.includes(m)), list.join(', '));
  const v1 = [{ type: 'string', name: 'action', value: 'Approve' }, { type: 'address', name: 'spender', value: ATTACKER }, { type: 'uint256', name: 'amount', value: '115792089237316195423570985008687907853269984665640564039457584007913129639935' }];
  let r = await analyze({ kind: 'typed', method: 'eth_signTypedData_v1', typed: v1 });
  check('eth_signTypedData_v1 list → Review carefully, every field listed, "legacy typed data (v1)"', r.verdict === 'REVIEW' && r.method === 'eth_signTypedData_v1 · legacy typed data (v1)' && r.details?.length === 3 && /^spender \(address\): 0x2222/.test(r.details[1]), brief(r));
  r = await analyze({ kind: 'typed', method: 'eth_signTypedData', typed: JSON.stringify(v1) });
  check('the unversioned eth_signTypedData with the v1 list as a JSON string → the same', r.verdict === 'REVIEW' && /legacy typed data/.test(r.method), brief(r));
  const LISTED = (await import('../lib/sanctions-list.js')).SANCTIONS.addresses[0];
  r = await analyze({ kind: 'typed', method: 'eth_signTypedData_v1', typed: [{ type: 'address', name: 'to', value: LISTED }] });
  check('a v1 list naming a sanctioned address → Do not sign', r.verdict === 'DO_NOT_SIGN', brief(r));
  const permit = { types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, primaryType: 'Permit', domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC }, message: { owner: FROM, spender: ATTACKER, value: '1000000', nonce: 0, deadline: now + 600 } };
  r = await analyze({ kind: 'typed', method: 'eth_signTypedData', typed: permit });
  check('the unversioned eth_signTypedData with a v4 permit to a plain wallet → Do not sign', r.verdict === 'DO_NOT_SIGN', brief(r));
}

/* ---------- 3. a batch with a deployment still checks every other call (report 42) ---------- */
console.log('\n3. wallet_sendCalls with a contract deployment');
const LISTED = (await import('../lib/sanctions-list.js')).SANCTIONS.addresses[0];
{
  const DEPLOY = { to: null, data: '0x6080604052348015600f57600080fd5b50', value: '0x0' };
  const transfer = (to, amount) => ({ to: USDC, data: '0xa9059cbb' + pad(to) + num(amount), value: '0x0' });
  const approve = (spender) => ({ to: USDC, data: '0x095ea7b3' + pad(spender) + 'f'.repeat(64), value: '0x0' });
  const batch = (calls) => analyze({ kind: 'batch', method: 'wallet_sendCalls', calls });
  let r = await batch([DEPLOY, transfer(LISTED, 5_000_000)]);
  check('[deploy, transfer to a sanctioned address] → Do not sign, the transfer is row 2', r.verdict === 'DO_NOT_SIGN' && r.calls?.find((c) => c.ref === '2')?.note === 'names a sanctioned address' && r.calls?.find((c) => c.ref === '1')?.label === 'contract deployment', brief(r) + JSON.stringify(r.calls));
  r = await batch([DEPLOY, approve(ATTACKER)]);
  check('[deploy, unlimited approve to a plain wallet] → Do not sign', r.verdict === 'DO_NOT_SIGN', brief(r));
  r = await batch([transfer(FROM, 1), DEPLOY, transfer(FROM, 2)]);
  check('[transfer, deploy, transfer] → at least Review carefully, method "wallet_sendCalls · 3 calls", rows 1, 2, 3 in order, a deployment warning', r.verdict === 'REVIEW' && r.method === 'wallet_sendCalls · 3 calls' && r.calls.filter((c) => !c.inner && !c.step).map((c) => c.ref).join(',') === '1,2,3' && r.calls[1].label === 'contract deployment' && /call 2 deploys a new contract/.test(r.warnings[0].message), brief(r) + JSON.stringify(r.calls));
  r = await batch([{ ...DEPLOY, data: '0x6080' + pad(LISTED) }, transfer(FROM, 1)]);
  check('a deployment whose init code names a sanctioned address → Do not sign', r.verdict === 'DO_NOT_SIGN', brief(r));
  r = await analyze({ kind: 'tx', method: 'eth_sendTransaction', tx: { from: FROM, data: DEPLOY.data } });
  check('a single deployment transaction → Review carefully, "contract deployment" (unchanged)', r.verdict === 'REVIEW' && r.method === 'contract deployment', brief(r));
}

/* ---------- Universal Router fixtures (router.test.mjs; the v4 path encoding is checked against viem's abi encoder) ---------- */
const { routerSteps, describeStep, judgeStep, slippageFindings } = await import('../lib/router.js');
const hex = (h) => h.replace(/^0x/, '');
const words = (h) => hex(h).length / 2;
const bytes = (h) => { const x = hex(h); return num(x.length / 2) + x.padEnd(Math.ceil(x.length / 64) * 64, '0'); };
const bytesArray = (list) => { let off = list.length * 32; const heads = list.map((b) => { const o = num(off); off += words(bytes(b)); return o; }); return num(list.length) + heads.join('') + list.map(bytes).join(''); };
const cmdBytes = (steps) => '0x' + steps.map(([c]) => c.toString(16).padStart(2, '0')).join('');
const exec = (steps, deadline = now + 1800) => { const c = bytes(cmdBytes(steps)); return '0x3593564c' + num(0x60) + num(0x60 + words(c)) + num(deadline) + c + bytesArray(steps.map(([, i]) => i)); };
const subPlan = (steps) => { const c = bytes(cmdBytes(steps)); return '0x' + num(0x40) + num(0x40 + words(c)) + c + bytesArray(steps.map(([, i]) => i)); };
const two = (a, n) => '0x' + pad(a) + num(n);
const three = (a, b, n) => '0x' + pad(a) + pad(b) + num(n);
const ZERO = '0x' + '0'.repeat(40);
// v4 ExactInputParams / ExactOutputParams: (currency, PathKey(intermediateCurrency, fee, tickSpacing, hooks, hookData)[], amount, limit)
const pathKey = (c) => pad(c) + num(500) + num(10) + pad(ZERO) + num(0xa0) + bytes('0x');
const v4multi = (edge, hops, amount, limit) => { const keys = hops.map(pathKey); let off = hops.length * 32; const heads = keys.map((k) => { const o = num(off); off += words(k); return o; }); return '0x' + num(0x20) + pad(edge) + num(0x80) + num(amount) + num(limit) + num(hops.length) + heads.join('') + keys.join(''); };
const ROUTER = '0x6ff5693b99212da76ad316178a184ab56d299b43'; // UniversalRouterV2 on Base
const WETH = '0x4200000000000000000000000000000000000006';
const CBBTC = '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf';
const E6 = 10n ** 6n, E18 = 10n ** 18n;
const ENV = { you: FROM, router: ROUTER, canonical: true, native: 'ETH', now };
const V4 = 0x10, P2_FROM = 0x02, SWEEP = 0x04;
const tx = (data, extra = {}) => analyze({ kind: 'tx', method: 'eth_sendTransaction', tx: { from: FROM, to: ROUTER, data, value: '0x0' }, ...extra });

/* ---------- 4. v4 multi-hop swaps: the limits are read and judged (reports 49, 89) ---------- */
console.log('\n4. Uniswap v4 multi-hop swaps');
{
  const plan = (action, params) => exec([[V4, subPlan([[action, params], [0x0c, two(USDC, 1000n * E6)], [0x0f, two(CBBTC, 0)]])]]);
  let u = routerSteps({ to: ROUTER, data: plan(0x07, v4multi(USDC, [WETH, CBBTC], 1000n * E6, 0n)) }, { chain: 'base' });
  const swap = u.steps.find((s) => s.multihop);
  check('0x07 (exact in): currencyIn, the path, amountIn and amountOutMinimum are decoded', u.problems.length === 0 && swap?.tokenIn === USDC && swap.tokenOut === CBBTC && swap.amount === 1000n * E6 && swap.limit === 0n && swap.hops === 2, JSON.stringify(u, (k, v) => (typeof v === 'bigint' ? `${v}` : v)));
  check('… in words: "Swap 1000 USDC → cbBTC via V4 (2 pools), min out …"', /^Swap 1000 USDC → cbBTC via V4 \(2 pools\), min out 0 cbBTC/.test(describeStep(swap, (t) => ({ [USDC]: { symbol: 'USDC', decimals: 6 }, [CBBTC]: { symbol: 'cbBTC', decimals: 8 } })[t] ?? null, ENV)), describeStep(swap, () => null, ENV));
  check('… with no minimum output → Review carefully, "no minimum output"', judgeStep(swap, {}, ENV).verdict === 'REVIEW' && /no minimum output/.test(judgeStep(swap, {}, ENV).note), JSON.stringify(judgeStep(swap, {}, ENV)));
  let r = await tx(plan(0x07, v4multi(USDC, [WETH, CBBTC], 1000n * E6, 0n)));
  check('background: a v4 multi-hop exact-in with min out 0 → Review carefully, never Looks safe', r.verdict === 'REVIEW', brief(r));
  u = routerSteps({ to: ROUTER, data: plan(0x07, v4multi(USDC, [WETH, CBBTC], 1000n * E6, 1_000_000n)) }, { chain: 'base' });
  const fair = u.steps.find((s) => s.multihop);
  check('… with a real minimum output → Looks safe (the normal Uniswap route)', judgeStep(fair, {}, ENV).verdict === 'SAFE_TO_SIGN', JSON.stringify(judgeStep(fair, {}, ENV)));
  check('… and the slippage rule compares that minimum with what arrives (more than 5% below → Review)', slippageFindings(u.steps, (t) => (t === CBBTC ? 2_000_000n : null), ENV).some((f) => f.verdict === 'REVIEW'), '');
  u = routerSteps({ to: ROUTER, data: plan(0x09, v4multi(CBBTC, [USDC, WETH], 1_000_000n, 1000n * E6)) }, { chain: 'base' });
  const out = u.steps.find((s) => s.multihop);
  check('0x09 (exact out): currencyOut is the output and path[0] the input; amountOut and amountInMaximum decoded', out?.exact === 'out' && out.tokenOut === CBBTC && out.tokenIn === USDC && out.amount === 1_000_000n && out.limit === 1000n * E6, JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? `${v}` : v)));
  u = routerSteps({ to: ROUTER, data: plan(0x07, v4multi(USDC, [], 1000n * E6, 1n)) }, { chain: 'base' });
  check('an empty v4 path → a problem (Review carefully), not a swap', u.problems.some((x) => /empty path/.test(x)), JSON.stringify(u.problems));
  u = routerSteps({ to: ROUTER, data: plan(0x07, v4multi(USDC, [WETH], 1n << 128n, 1n)) }, { chain: 'base' });
  check('an amount above uint128 → a problem', u.problems.some((x) => /above uint128/.test(x)), JSON.stringify(u.problems));
  const bare = judgeStep({ kind: 'swap', pool: 'V4', multihop: true, exact: 'in', recipient: '0x0000000000000000000000000000000000000001', v4: true }, {}, ENV);
  check('a swap step with no readable limit at all → Review carefully ("no minimum output")', bare.verdict === 'REVIEW', JSON.stringify(bare));
  // the router-held rule (red team AE) now knows the multi-hop output: a take of all owed cbBTC to a plain wallet
  r = await tx(exec([[V4, subPlan([[0x07, v4multi(USDC, [WETH, CBBTC], 1000n * E6, 1_000_000n)], [0x0c, two(USDC, 1000n * E6)], [0x0e, three(CBBTC, ATTACKER, 0)]])]]));
  check('a multi-hop output taken to a plain wallet → Do not sign', r.verdict === 'DO_NOT_SIGN', brief(r));
}

/* ---------- 5. the router check reads every party, or says it cannot (report 51) ---------- */
console.log('\n5. router parties beyond the first 12');
{
  const contract = (i) => '0x' + (0xc0de0000 + i).toString(16).padStart(40, '0');
  const pull = (to, amount = 1n * E6) => [P2_FROM, three(USDC, to, amount)];
  let r = await tx(exec([...Array.from({ length: 12 }, (_, i) => pull(contract(i))), pull(ATTACKER, 25_000n * E6)]));
  const s13 = r.calls?.find((c) => c.ref === '13');
  check('a Permit2 pull to a plain wallet placed 13th, after 12 contracts → Do not sign ("moves tokens from your wallet straight to a plain wallet")', r.verdict === 'DO_NOT_SIGN' && s13?.verdict === 'DO_NOT_SIGN' && /plain wallet/.test(s13.note), brief(r) + JSON.stringify(s13));
  r = await tx(exec([...Array.from({ length: 24 }, (_, i) => pull(contract(i))), pull(ATTACKER, 25_000n * E6)]));
  check('… placed 25th (the step bound) → Do not sign', r.verdict === 'DO_NOT_SIGN' && r.calls?.find((c) => c.ref === '25')?.verdict === 'DO_NOT_SIGN', brief(r));
  const fromBatch = (list) => '0x' + num(0x20) + num(list.length) + list.map((t) => pad(t.from) + pad(t.to) + num(t.amount) + pad(t.token)).join('');
  r = await tx(exec([[0x0d, fromBatch(Array.from({ length: 30 }, (_, i) => ({ from: FROM, to: contract(i), amount: 1n, token: USDC })))]]));
  check('one batch pull to 30 different addresses → Do not sign, "more than Guard checks (25)", never a quiet Review', r.verdict === 'DO_NOT_SIGN' && r.warnings.some((w) => w.severity === 'high' && /names 30 addresses that are not you or the router, more than Guard checks \(25\)/.test(w.message)), brief(r));
  r = await tx(exec([[0x0d, fromBatch(Array.from({ length: 30 }, (_, i) => ({ from: FROM, to: ROUTER, amount: 1n, token: contract(100 + i) })))], [SWEEP, three(USDC, FROM, 0)]]));
  check('a plan naming 31 tokens → Do not sign, "names 31 tokens"', r.verdict === 'DO_NOT_SIGN' && r.warnings.some((w) => /names 31 tokens/.test(w.message)), brief(r));
  r = await tx(exec([pull(contract(1), 5n * E6), [SWEEP, three(USDC, FROM, 0)]]));
  check('a short plan with a pull to one contract stays Review carefully (unchanged)', r.verdict === 'REVIEW', brief(r));
}

/* ---------- 6. ERC-7715 permission requests: every permission judged and shown with its limits (reports 07, 50, 44) ---------- */
console.log('\n6. ERC-7715 permission lists');
{
  const { analyzePermissions } = await import('../lib/delegation.js');
  const good = (i) => ({ chainId: '0x2105', to: '0x' + (0xd000 + i).toString(16).padStart(40, '0'), permission: { type: 'native-token-periodic', data: { periodAmount: '0x2386f26fc10000', periodDuration: 86400 } }, rules: [{ type: 'expiry', data: { timestamp: now + 86400 } }] });
  const nokey = { chainId: '0x2105', permission: { type: 'erc20-token-stream', data: { tokenAddress: USDC, amountPerSecond: '0xffffffffffffffff' } } };
  let r = analyzePermissions({ request: [nokey], chain: 'base' });
  check('a permission naming no key → Do not sign (unchanged)', r.verdict === 'DO_NOT_SIGN', r.verdict);
  r = analyzePermissions({ request: [...Array.from({ length: 10 }, (_, i) => good(i)), nokey], chain: 'base' });
  check('the same permission as the 11th entry → still Do not sign, and the card says 1 more was not listed', r.verdict === 'DO_NOT_SIGN' && r.details.some((d) => /1 more permission\(s\) not listed/.test(d)) && r.warnings.some((w) => /Guard lists 10/.test(w.message)), `${r.verdict} · ${r.details.join(' | ')}`);
  r = analyzePermissions({ request: Array.from({ length: 26 }, (_, i) => good(i)), chain: 'base' });
  check('26 permission entries → refused: Do not sign, "more than Guard checks (25)"', r.verdict === 'DO_NOT_SIGN' && r.warnings.some((w) => /more than Guard checks \(25\)/.test(w.message)), brief(r));
  let threw = null;
  try { r = analyzePermissions({ request: [{ ...good(0), rules: [{ type: 'expiry', data: { timestamp: 8_640_000_000_001 } }] }], chain: 'base' }); } catch (e) { threw = e; }
  check('an expiry past the Date range does not throw; it counts as never ending (Review carefully, warned)', !threw && r.verdict === 'REVIEW' && r.details[0].includes('no end date') && r.warnings.some((w) => /never ends/.test(w.message)), threw?.message ?? brief(r));
  r = analyzePermissions({ request: [{ ...good(0), rules: [{ type: 'expiry', data: { timestamp: 'soon' } }] }], chain: 'base' });
  check('an unreadable expiry → warned as never ending', r.warnings.some((w) => /expiry Guard cannot read/.test(w.message)), brief(r));
  const legacy = analyzePermissions({ request: { permissions: [{ type: 'native-token-transfer', data: { allowance: '0xde0b6b3a7640000' } }, { type: 'erc20-token-transfer', data: { address: USDC, allowance: '0x' + 'f'.repeat(64) } }], signer: { data: { address: '0x' + 'd'.repeat(40) } }, expiry: now + 86400 }, chain: 'base' });
  check('legacy {permissions: [a, b]} → both listed and judged', legacy.details.length === 2 && legacy.details.some((d) => /^native-token-transfer/.test(d)) && legacy.details.some((d) => /^erc20-token-transfer/.test(d)), legacy.details.join(' | '));
  check('… with their limits: "allowance 1 ETH", the token and "allowance unlimited" (warned: no real limit)', /allowance 1 ETH/.test(legacy.details[0]) && /token 0x8335…2913, allowance unlimited/.test(legacy.details[1]) && legacy.warnings.some((w) => /sets no real limit/.test(w.message)), legacy.details.join(' | '));
  r = analyzePermissions({ request: [good(0)], chain: 'base' });
  check('a periodic permission shows its amount and period ("per period 0.01 ETH, period 1 day(s)")', /per period 0\.01 ETH, period 1 day\(s\)/.test(r.details[0]) && r.verdict === 'REVIEW', r.details.join(' | '));
  r = analyzePermissions({ request: [nokey], chain: 'base' });
  check('a stream shows its token and rate, and is warned when it has no cap', /token 0x8335…2913, per second 18446744073709551615 \(raw units\)/.test(r.details[0]) && r.warnings.some((w) => /streams with no cap/.test(w.message)), r.details.join(' | '));
  r = await analyze({ kind: 'permissions', method: 'wallet_requestExecutionPermissions', request: [...Array.from({ length: 10 }, (_, i) => good(i)), { ...good(11), to: LISTED }] });
  check('background: a sanctioned key as the 11th permission → Do not sign', r.verdict === 'DO_NOT_SIGN', brief(r));
}

/* ---------- 7. EIP-2535 diamondCut is an authority change, in the shared core (report 84) ---------- */
console.log('\n7. diamondCut');
{
  const guardCore = await import('../lib/onchain.js');
  const serverCore = await import('../../server/src/onchain.js');
  const INIT = '0x' + 'e1'.repeat(20);
  const cut = '0x1f931c1c' + num(0x60) + pad(INIT) + num(0x80) + num(0) + num(4) + 'e1c7392a'.padEnd(64, '0'); // ([], init, init())
  check('diamondCut (0x1f931c1c) changes authority in the Guard core and the server core', guardCore.changesAuthority(cut) && serverCore.changesAuthority(cut));
  check('the DiamondCut event is an authority event in both', /diamondCut|DiamondCut/.test(guardCore.authorityEventLabel('0x8faa70878671ccd212d20771b795c50af8fd3ff6cf27f4bde57e5d4de0aeb673') ?? '') && serverCore.authorityEventLabel('0x8faa70878671ccd212d20771b795c50af8fd3ff6cf27f4bde57e5d4de0aeb673') != null);
  const r = await analyze({ kind: 'tx', method: 'eth_sendTransaction', tx: { from: FROM, to: '0x' + 'd1'.repeat(20), data: cut, value: '0x0' } });
  check('background: a diamondCut with an init delegatecall → not Looks safe, "changes who controls that contract"', r.verdict !== 'SAFE_TO_SIGN' && r.warnings.some((w) => /diamondCut.*changes who controls/.test(w.message)), brief(r));
}

/* ---------- 8. a dApp-supplied sender is compared with the connected account; the card names the sender (report 77) ---------- */
console.log('\n8. the sender');
{
  const vm = await import('node:vm');
  const OTHER = '0x' + '5'.repeat(40);
  const checks = [];
  const sandbox = {
    location: { host: 'dapp.example' }, crypto: globalThis.crypto, MessageChannel, Symbol, Object, Array, Uint8Array, Map, Set, Promise, Error, JSON,
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, setInterval: () => 0, clearInterval: () => {},
    addEventListener: () => {},
    postMessage(msg, _o, transfer) {
      if (msg?.__leewayGuard !== 'hello' || !transfer?.[0]) return;
      const port = transfer[0];
      port.onmessage = (e) => { if (e.data?.type === 'check') { checks.push(e.data.payload); port.postMessage({ id: e.data.id, decision: 'reject' }); } };
      port.postMessage({ type: 'ack' });
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(here, '..', 'inject.js'), 'utf8'), sandbox);
  sandbox.window.ethereum = { async request({ method }) { if (method === 'eth_chainId') return '0x2105'; if (method === 'eth_accounts') return [FROM, OTHER.replace('5', '6')]; return '0xok'; } };
  await new Promise((r) => setTimeout(r, 20));
  const call = (method, params) => sandbox.window.ethereum.request({ method, params }).catch(() => null).then(() => checks[checks.length - 1]);
  let p = await call('eth_sendTransaction', [{ from: OTHER, to: USDC, data: '0x', value: '0x0' }]);
  check('inject: a tx whose from is not a connected account reaches the check with the connected account', p?.kind === 'tx' && p.from === OTHER && p.account === FROM, JSON.stringify(p));
  p = await call('eth_sendTransaction', [{ from: FROM.toUpperCase().replace('0X', '0x'), to: USDC, data: '0x' }]);
  check('inject: a from that is a connected account (any case) → no account field (unchanged payload)', p?.kind === 'tx' && !('account' in p), JSON.stringify(p));
  p = await call('eth_sendTransaction', [{ to: USDC, data: '0x' }]);
  check('inject: no from → the connected account is the sender (unchanged)', p?.tx?.from === FROM && !('account' in p), JSON.stringify(p));
  p = await call('wallet_sendCalls', [{ version: '2.0.0', chainId: '0x2105', from: OTHER, calls: [{ to: USDC, data: '0x' }] }]);
  check('inject: wallet_sendCalls with a from that is not connected → the connected account too', p?.kind === 'batch' && p.from === OTHER && p.account === FROM, JSON.stringify(p));

  simCalls = [];
  let r = await analyze({ kind: 'tx', method: 'eth_sendTransaction', from: OTHER, account: FROM, tx: { from: OTHER, to: USDC, data: '0xa9059cbb' + pad(FROM) + num(1), value: '0x0' } });
  check('background: a mismatched sender → Review carefully, simulated as the connected account, the card names it', r.verdict === 'REVIEW' && r.sender === FROM && simCalls.some((c) => c.from === FROM) && !simCalls.some((c) => c.from === OTHER) && /not an account connected to this site/.test(r.warnings[0].message), brief(r) + JSON.stringify(simCalls));
  simCalls = [];
  r = await analyze({ kind: 'batch', method: 'wallet_sendCalls', from: OTHER, account: FROM, calls: [{ to: USDC, data: '0xa9059cbb' + pad(FROM) + num(1), value: '0x0' }] });
  check('background: the same for a batch', r.verdict === 'REVIEW' && r.sender === FROM && simCalls.some((c) => c.from === FROM) && !simCalls.some((c) => c.from === OTHER), brief(r));
  r = await analyze({ kind: 'tx', method: 'eth_sendTransaction', from: FROM, tx: { from: FROM, to: USDC, data: '0xa9059cbb' + pad(OTHER) + num(1), value: '0x0' } });
  check('background: a matching sender → the usual verdict, and the card shows the sender', r.sender === FROM && !r.warnings.some((w) => /connected to this site/.test(w.message)), brief(r));
  const content = fs.readFileSync(path.join(here, '..', 'content.js'), 'utf8');
  check('content.js shows the sender in the card\'s meta line ("as 0x…")', /r\.sender \? `as \$\{short\(r\.sender\)\}`/.test(content));
}

/* ---------- 9. SIWE: the URI host and the expiration time are checked (report 43) ---------- */
console.log('\n9. Sign-In with Ethereum');
{
  const { analyzeMessage } = await import('../lib/analyze.js');
  const iso = (t) => new Date(t * 1000).toISOString().replace('.000', '');
  const siwe = ({ uri = 'https://app.example/login', exp = null } = {}) => `app.example wants you to sign in with your Ethereum account:\n${OWNER}\n\nSign in\n\nURI: ${uri}\nVersion: 1\nChain ID: 1\nNonce: abcdefgh\nIssued At: ${iso(now - 60)}${exp ? `\nExpiration Time: ${exp}` : ''}`;
  const run = (o) => analyzeMessage({ method: 'personal_sign', message: siwe(o), from: OWNER, origin: 'app.example' });
  let r = run();
  check('SIWE for this site, its URI on the same host, no expiry → Looks safe (unchanged), the URI listed', r.verdict === 'SAFE_TO_SIGN' && r.details.includes('uri: https://app.example/login'), brief(r));
  r = run({ exp: iso(now + 3600) });
  check('… with an expiry in the future → Looks safe', r.verdict === 'SAFE_TO_SIGN', brief(r));
  r = run({ uri: 'https://evil.example/login' });
  check('a URI on another host → Review carefully, "its URI points to evil.example"', r.verdict === 'REVIEW' && r.warnings.some((w) => /URI points to evil\.example/.test(w.message)), brief(r));
  r = run({ exp: '2020-01-02T00:00:00Z' });
  check('an expired sign-in → Review carefully, "expired at 2020-01-02T00:00:00Z"', r.verdict === 'REVIEW' && r.warnings.some((w) => /expired at 2020-01-02T00:00:00Z/.test(w.message)), brief(r));
  r = run({ exp: 'tomorrow' });
  check('an unreadable expiration time → Review carefully', r.verdict === 'REVIEW' && r.warnings.some((w) => /expiration time .* cannot be read/.test(w.message)), brief(r));
  r = analyzeMessage({ method: 'personal_sign', message: siwe({ uri: 'https://evil.example/login', exp: '2020-01-02T00:00:00Z' }).replace(/^app\.example/, 'other.example'), from: OWNER, origin: 'app.example' });
  check('a sign-in for another domain stays Do not sign (unchanged)', r.verdict === 'DO_NOT_SIGN', brief(r));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
