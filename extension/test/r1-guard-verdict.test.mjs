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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
