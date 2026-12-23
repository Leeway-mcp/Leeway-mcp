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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
