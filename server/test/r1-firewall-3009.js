// Break Leeway Round 1, report 40: the Firewall never read an EIP-3009 authorization's validAfter / validBefore, so one
// valid for a year (or post-dated) was signed under the micro-allowance and the owner's record never said how long it
// lasts. Now the window is read and shown (summary, details, ledger memo), and one valid longer than
// LEEWAY_PROXY_AUTH_MAX_SECONDS (default 3600 s), post-dated, or without a readable expiry needs a human. In process and
// through the real proxy (test/fixtures/proxy-harness.mjs: fake upstream, throwaway key, isolated state; offline).
import fs from 'node:fs';
import path from 'node:path';
import { proxyHarness } from './fixtures/proxy-harness.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const RECIP = '0x1234567890123456789012345678901234567890';
const USDC_BS = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';

/* ---- in process: the window rule ---- */
// (a function missing here, as in 1.5.3, fails its checks rather than the whole test)
const unit = (name, fn) => { let ok = false, e = ''; try { ok = fn(); } catch (x) { e = String(x.message); } check(name, ok, e); };
const F = await import('../src/firewall.js');
const { classifyTypedData } = F;
const authWindow = (...a) => F.authWindow(...a);
const now = BigInt(Math.floor(Date.now() / 1000));
unit('a 5-minute authorization (x402-style: validAfter 10 min ago) needs no human', () => authWindow({ validAfter: now - 600n, validBefore: now + 300n }, now).forced.length === 0);
unit('one valid for a year needs a human', () => authWindow({ validAfter: 0n, validBefore: now + 365n * 86400n }, now).forced.some((r) => /LEEWAY_PROXY_AUTH_MAX_SECONDS/.test(r)));
unit('a post-dated one (validAfter in a year) needs a human', () => authWindow({ validAfter: now + 365n * 86400n, validBefore: now + 366n * 86400n }, now).forced.some((r) => /validAfter in the future/.test(r)));
unit('a validAfter a minute ahead (client clock skew) is not post-dated', () => authWindow({ validAfter: now + 60n, validBefore: now + 300n }, now).forced.length === 0);
unit('no readable validBefore needs a human', () => authWindow({ validAfter: 0n, validBefore: null }, now).forced.some((r) => /no readable expiry/.test(r)));
unit('an expiry far beyond any date (2^255) is said as "no expiry"', () => /no expiry/.test(authWindow({ validAfter: 0n, validBefore: 2n ** 255n }, now).short));
unit('the cap follows the setting', () => authWindow({ validAfter: 0n, validBefore: now + 7200n }, now, 86400).forced.length === 0 && authWindow({ validAfter: 0n, validBefore: now + 7200n }, now, 3600).forced.length === 1);
const cl = classifyTypedData({ primaryType: 'TransferWithAuthorization', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_BS }, message: { from: RECIP, to: RECIP, value: '1', validAfter: '5', validBefore: '77', nonce: '0x' + '00'.repeat(32) } }, 84532);
unit('classifyTypedData reads validAfter and validBefore', () => cl.transfer.validAfter === 5n && cl.transfer.validBefore === 77n);

/* ---- through the proxy ---- */
const h = await proxyHarness('leeway-r1-3009-');
const auth3009 = (nonce, { validAfter = '0', validBefore, value = '900000' }) => ({
  types: {
    EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
    TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }],
  },
  primaryType: 'TransferWithAuthorization',
  domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_BS },
  message: { from: h.sender.toLowerCase(), to: RECIP, value, validAfter: String(validAfter), validBefore: String(validBefore), nonce: '0x' + nonce.repeat(32) },
});
const nowS = () => Math.floor(Date.now() / 1000);
try {
  // approval off, micro-allowance $1
  const A = await h.start('a');
  const yearOut = nowS() + 365 * 86400;
  const short = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, auth3009('01', { validAfter: nowS() - 600, validBefore: nowS() + 300 })]);
  check('a $0.90 authorization valid for 5 minutes is still signed under the micro-allowance', Boolean(short.result), JSON.stringify(short.error ?? ''));
  check('the ledger memo of that signature names its expiry', /valid until \d{4}-\d\d-\d\d \d\d:\d\d UTC/.test(fs.readFileSync(path.join(A.dir, 'ledger.jsonl'), 'utf8')));
  const r40 = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, auth3009('02', { validBefore: yearOut })]);
  check('a $0.90 authorization valid for a year is parked for a human, not signed', r40.error?.code === -32040 && !r40.result, JSON.stringify(r40.error?.message ?? r40.result).slice(0, 200));
  const post = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, auth3009('03', { validAfter: yearOut, validBefore: 2n ** 255n })]);
  check('a post-dated one with no expiry in practice is parked too', post.error?.code === -32040 && !post.result, JSON.stringify(post.error?.message ?? post.result).slice(0, 200));

  // approval on: what the owner's record shows
  const B = await h.start('b', { LEEWAY_REQUIRE_APPROVAL: 'true' });
  const p40 = await h.rpc(B.port, 'eth_signTypedData_v4', [h.sender, auth3009('04', { validBefore: yearOut, value: '3000000' })]);
  const it = B.approvals().at(-1);
  const yr = new Date(yearOut * 1000).toISOString().slice(0, 4);
  check('parked under REQUIRE_APPROVAL', p40.error?.code === -32040);
  check('the owner summary says until when the authorization is valid', new RegExp(`valid until ${yr}-`).test(it.summary), it.summary);
  check('the owner details show the window', new RegExp(`valid until ${yr}-.*days from now`).test(it.details?.risk ?? ''), JSON.stringify(it.details));
  check('the reasons say why it needs a human (longer than the cap)', it.reasons.some((r) => /LEEWAY_PROXY_AUTH_MAX_SECONDS/.test(r)), it.reasons.join(' | ').slice(0, 300));

  // the setting: a longer cap lets a 2-hour authorization through; an invalid one stops the proxy (fail closed)
  const C = await h.start('c', { LEEWAY_PROXY_AUTH_MAX_SECONDS: '86400' });
  const two = await h.rpc(C.port, 'eth_signTypedData_v4', [h.sender, auth3009('05', { validBefore: nowS() + 7200 })]);
  check('LEEWAY_PROXY_AUTH_MAX_SECONDS=86400: a 2-hour authorization is signed under the micro-allowance', Boolean(two.result), JSON.stringify(two.error?.message ?? '').slice(0, 160));
  let refused = '';
  try { await h.start('d', { LEEWAY_PROXY_AUTH_MAX_SECONDS: 'forever' }); } catch (e) { refused = e.message; }
  check('an invalid LEEWAY_PROXY_AUTH_MAX_SECONDS stops the proxy', /LEEWAY_PROXY_AUTH_MAX_SECONDS="forever" is invalid/.test(refused), refused.slice(0, 200));
} finally { await h.close(); }

console.log(failed ? `\n${failed} check(s) failed` : '\nall EIP-3009 window checks pass');
// exitCode, not process.exit(): the fetch client's sockets close on their own (an exit while they close can trip a libuv assertion on Windows)
process.exitCode = failed ? 1 : 0;
