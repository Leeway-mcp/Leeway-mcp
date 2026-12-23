// rt-154 red team: a permit whose spender is not written as a canonical 0x address skips every spender check.
// Offline, fake ctx, no network. Usage: node permit-spender.test.mjs [path-to-extension]
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ext = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { analyzeTypedData } = await import(pathToFileURL(path.join(ext, 'lib/analyze.js')).href);

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const brief = (r) => `${r?.verdict} · ${JSON.stringify((r?.warnings || []).map((w) => w.message))}`;
const now = Math.floor(Date.now() / 1000);
const OWNER = '0x' + '1'.repeat(40);
const DRAINER_HEX = 'ab'.repeat(20); // a plain wallet (EOA) in the fake ctx
const EOAS = new Set(['0x' + DRAINER_HEX]);
const fake = () => ({
  rpc: async (_chain, method, params) => (method === 'eth_getCode' ? (EOAS.has(String(params?.[0]).toLowerCase()) ? '0x' : '0x6080') : '0x'),
  addressSecurity: async () => ({}),
  tokenSecurity: async () => ({}),
});
const run = (typed, chainId = '0x1') => analyzeTypedData(fake(), { chainId, from: OWNER, typed });

const P2612 = { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] };
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const permit = (spender, chainId = 1) => ({ types: P2612, primaryType: 'Permit', domain: { name: 'USD Coin', version: '2', chainId, verifyingContract: USDC }, message: { owner: OWNER, spender, value: '1000000000', nonce: 0, deadline: now + 600 } });
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const single = (spender) => ({ types: {}, primaryType: 'PermitSingle', domain: { name: 'Permit2', chainId: 1, verifyingContract: PERMIT2 }, message: { details: { token: USDC, amount: '1000000000', expiration: now + 3600, nonce: 0 }, spender, sigDeadline: now + 600 } });

console.log('controls (canonical 0x spender)');
let r = await run(permit('0x' + DRAINER_HEX));
check('EIP-2612 permit to a plain wallet, 0x spender -> Do not sign', r.verdict === 'DO_NOT_SIGN', brief(r));
r = await run(single('0x' + DRAINER_HEX));
check('Permit2 PermitSingle to a plain wallet, 0x spender -> Do not sign', r.verdict === 'DO_NOT_SIGN', brief(r));

console.log('#06 independent check: unsupported chain (Linea 59144), finite permit to a contract');
r = await run(permit('0x' + 'cd'.repeat(20), 59144), '0xe708');
check('finite EIP-2612 permit on an unsupported chain is not Looks safe', r.verdict !== 'SAFE_TO_SIGN', brief(r));
r = await run({ ...single('0x' + 'cd'.repeat(20)), domain: { name: 'Permit2', chainId: 59144, verifyingContract: PERMIT2 } }, '0xe708');
check('finite Permit2 PermitSingle on an unsupported chain is not Looks safe', r.verdict !== 'SAFE_TO_SIGN', brief(r));

console.log('variants: the same drainer spender written so ADDRESS_RE (/^0x[0-9a-f]{40}$/i) does not match');
for (const [label, sp] of [['no 0x prefix', DRAINER_HEX], ['upper-case 0X prefix', '0X' + DRAINER_HEX], ['leading space', ' 0x' + DRAINER_HEX], ['as a number', 123456789]]) {
  r = await run(permit(sp));
  check(`EIP-2612 permit, spender ${label} -> never Looks safe`, r.verdict !== 'SAFE_TO_SIGN', brief(r));
  r = await run(single(sp));
  check(`Permit2 PermitSingle, spender ${label} -> never Looks safe`, r.verdict !== 'SAFE_TO_SIGN', brief(r));
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
