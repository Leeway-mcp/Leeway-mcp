import './webcrypto.mjs';
// Leeway Guard WP-2: EIP-3009 payment signatures (TransferWithAuthorization / ReceiveWithAuthorization: x402 "exact" and
// Circle Gateway payments) in plain words, through background.js with a mocked RPC. Offline, no browser, no dependencies
// beyond the server's own modules (for parity).
//   1. inner-classifier parity on raw inputs (test/fixtures/eip3009-classifier-vectors.json, malformed ones included):
//      the decode (token, from, to, value, validAfter, validBefore) equals server/src/firewall.js classifyTypedData, the
//      validity reasons equal its authWindow, and "never a payee" equals server/src/payees.js neverAPayee;
//   2. the card: the row in words, the rules (never a payee, burn and low addresses, pinned contracts, an unreadable
//      amount or pay-to, a Multicall3 receiver → Do not sign; more than 1 hour, a future validAfter, no expiry, an
//      unpinned token, an unknown chain → a line, Review carefully), look-alike and sanctioned pay-tos, the pay-to
//      remembered on Continue, no network for a pinned token;
//   3. the firewall's whole decision (test/fixtures/eip3009-firewall-vectors.json: canonical EIP-712, as a wallet signs
//      it): each vector goes through the real proxy (server/test/fixtures/proxy-harness.mjs: fake upstream, throwaway
//      key, temp state; offline), and Guard's card matches it: refused as never a payee → Do not sign with that line;
//      refused as invalid → Do not sign or an "unreadable" line; parked for a human or signed → Review carefully.
// Usage: node test/eip3009.test.mjs
import fs from 'node:fs';
import { SANCTIONS } from '../lib/sanctions-list.js';
import { decode3009, authWindowReasons, analyze3009, AUTH_MAX_SECONDS, publicExecutor, payeeCheck } from '../lib/eip3009.js';
import { neverAPayee as guardNever, NEVER_A_PAYEE } from '../lib/payees-data.js';
import * as firewall from '../../server/src/firewall.js';
import * as payees from '../../server/src/payees.js';
import { canonicalTypedData } from '../../server/src/canonical.js';
import { proxyHarness } from '../../server/test/fixtures/proxy-harness.mjs';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const str = (v) => (v == null ? null : String(v));

/* ---------- 1. parity with the server ---------- */
const { now: VNOW, vectors } = JSON.parse(fs.readFileSync(new URL('./fixtures/eip3009-classifier-vectors.json', import.meta.url), 'utf8'));
check('the classifier vector file holds the shared cases, none with an empty EIP712Domain', vectors.length >= 30 && vectors.every((v) => !v.typed.types.EIP712Domain), String(vectors.length));
check(`AUTH_MAX_SECONDS is the server's default (${firewall.AUTH_MAX_SECONDS} s)`, AUTH_MAX_SECONDS === firewall.AUTH_MAX_SECONDS);
const offline = { CHAINS: {}, rpc: async () => { throw new Error('offline'); } };
const kindOf = (m) => (/validAfter in the future/.test(m) ? 'later' : /no readable expiry/.test(m) ? 'no-expiry' : /longer than LEEWAY_PROXY_AUTH_MAX_SECONDS/.test(m) ? 'long' : `? ${m}`);
for (const v of vectors) {
  const s = firewall.classifyTypedData(v.typed, v.chainId);
  const g = decode3009(v.typed);
  const fields = ['token', 'from', 'to', 'value', 'validAfter', 'validBefore'];
  const same = s.kind === 'transfer' && g && fields.every((k) => str(s.transfer[k]) === str(g[k]));
  check(`parity · ${v.name}: decode (${fields.join(', ')}) equals classifyTypedData`, same, JSON.stringify({ server: s.transfer, guard: g }, (k, x) => (typeof x === 'bigint' ? x.toString() : x)));
  const sw = firewall.authWindow(s.transfer, BigInt(VNOW)).forced.map(kindOf).sort().join(',');
  const gw = authWindowReasons(g.validAfter, g.validBefore, VNOW).forced.map((f) => f.kind).sort().join(',');
  check(`parity · ${v.name}: validity reasons equal authWindow (${sw || 'none'})`, sw === gw, `server ${sw} · guard ${gw}`);
  // the server refuses a TransferWithAuthorization to a never-a-payee; Guard marks exactly those Do not sign
  const refused = s.primaryType === 'TransferWithAuthorization' && s.transfer.to ? payees.neverAPayee(null, s.transfer.to) : null;
  const r = await analyze3009(offline, { chainId: v.chainId, from: '0x' + '1'.repeat(40), typed: v.typed, chain: null, now: VNOW });
  const high = r.warnings.some((w) => w.severity === 'high');
  // Do not sign for another reason only where the firewall's canonical check refuses the data (an unreadable amount or
  // pay-to: review S1)
  let canonOk = true; try { canonicalTypedData(v.typed); } catch { canonOk = false; }
  const neverLine = r.warnings.some((w) => w.severity === 'high' && /which is never a payee/.test(w.message));
  const unreadable = r.warnings.some((w) => w.severity === 'high' && /^Guard cannot read/.test(w.message));
  check(`parity · ${v.name}: never a payee ${refused ? `(${refused.kind})` : '(no)'} → ${refused ? 'Do not sign' : high ? 'Do not sign (unreadable, refused by the canonical check)' : 'Review carefully'}`, refused ? r.verdict === 'DO_NOT_SIGN' && neverLine && JSON.stringify(guardNever(null, s.transfer.to)) === JSON.stringify(refused) : !neverLine && (high ? r.verdict === 'DO_NOT_SIGN' && unreadable && !canonOk : r.verdict === 'REVIEW'), `${r.verdict} canonical ${canonOk} ${JSON.stringify(r.warnings)}`);
}

/* ---------- 2. the card, through background.js with a mocked RPC ---------- */
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const when = (t) => { const d = new Date(t * 1000).toISOString(); return Math.abs(t - NOW) <= 2 * DAY ? `${d.slice(0, 10)} ${d.slice(11, 16)} UTC` : `${d.slice(0, 10)} UTC`; };
const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const FROM = '0x' + '1'.repeat(40);
const PAYEE = '0x' + '4'.repeat(40);
const OTHER_TOKEN = '0x' + '7'.repeat(40);
const KNOWN = '0x9f3a' + 'a'.repeat(32) + '4e21';
const LOOKALIKE = '0x9f3a' + 'b'.repeat(32) + '4e21';
const LISTED = SANCTIONS.addresses[0];
const low = (n) => '0x' + n.toString(16).padStart(40, '0');
const T = [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }];
const pay = ({ to = PAYEE, value = '100000', validAfter = NOW - 30, validBefore = NOW + 300, from = FROM, pt = 'TransferWithAuthorization', domain, types } = {}) => ({
  types: types ?? { [pt]: T }, primaryType: pt,
  domain: domain ?? { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC },
  message: { from, to, value: String(value), validAfter: String(validAfter), ...(validBefore != null && { validBefore: String(validBefore) }), nonce: '0x' + 'ab'.repeat(32) },
});

let calls = [];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (s.startsWith('http://127.0.0.1:')) return realFetch(url, init); // the proxy harness (section 3), on this machine
  calls.push(s);
  if (!s.includes('publicnode.com')) return json(s.includes('gopluslabs') ? { code: 1, result: {} } : {});
  const { method, params } = JSON.parse(init.body);
  if (method === 'eth_call' && String(params[0].to).toLowerCase() === OTHER_TOKEN) {
    if (params[0].data === '0x95d89b41') return ok('0x' + '20'.padStart(64, '0') + '3'.padStart(64, '0') + Buffer.from('FOO').toString('hex').padEnd(64, '0'));
    if (params[0].data === '0x313ce567') return ok('0x' + '12'.padStart(64, '0'));
  }
  if (method === 'eth_getCode') return ok(String(params[0]).toLowerCase() === '0x' + 'c'.repeat(40) ? '0x6080' : '0x');
  return ok('0x');
};
const store = { recipients: [{ address: KNOWN, lastUsed: Date.now(), count: 2 }] };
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
const sign = (typed, chainId = '0x2105', from = FROM) => send({ type: 'analyze', payload: { kind: 'typed', chainId, origin: 'https://shop.example', from, typed: JSON.stringify(typed) } });
const show = (r) => `${r.verdict} · ${r.method} · ${(r.grants || []).map((g) => g.text).join(' | ')} · ${JSON.stringify((r.warnings || []).map((w) => `${w.severity}: ${w.message}`))}${r.details ? ` · ${JSON.stringify(r.details)}` : ''}`;
const has = (r, sev, re) => (r.warnings || []).some((w) => w.severity === sev && re.test(w.message));

calls = [];
let r = await sign(pay());
console.log('  x402 exact payment:', show(r));
check('0.10 USDC on Base to a pay-to, valid 5 minutes → Review carefully, the row in plain words', r.verdict === 'REVIEW' && r.grants?.[0]?.text === `Pay 0.1 USDC to 0x4444…4444, valid until ${when(NOW + 300)}; anyone holding this signature can submit it once`, show(r));
check('… named as an EIP-3009 payment, not "unrecognised"; the domain name labelled as the site\'s own (review N4)', r.method === 'EIP-3009 payment · "USD Coin" (name given by the site, not verified)' && !has(r, 'medium', /unrecognised/), show(r));
check('… the floor line says who could be paid and that the user decides', has(r, 'medium', /^whoever holds this signature can move 0\.1 USDC from your wallet to 0x4444…4444 once, until .*: Guard cannot tell whether 0x4444…4444 is who you mean to pay$/), show(r));
check('… the full pay-to address and the pinned token in the details', r.details?.[0] === `pay to: ${PAYEE}` && r.details?.[1] === `token: ${USDC.toLowerCase()} (USDC on base)`, JSON.stringify(r.details));
check('… a summary in one sentence, never "safe"', r.summary === 'A payment signature: 0.1 USDC to 0x4444…4444, once. You decide whether this is who you mean to pay.' && !/\bsafe\b/i.test(JSON.stringify(r)), r.summary);
check('… a pinned token needs no network call (no RPC, no GoPlus)', calls.length === 0, calls.join(', '));

for (const [name, to, re] of [
  ['the ArbOS low address 0x…0064', low(0x64), /^This payment goes to the reserved low address 0x0{38}64 \(0x0 to 0xffff: precompiles and chain system addresses, such as ArbOS on Arbitrum\), which is never a payee: no one can spend from it/],
  ['the precompile 0x…0001', low(1), /goes to the precompile address 0x0{39}1, which is never a payee/],
  ['the zero address', low(0), /goes to the zero address, which is never a payee/],
  ['0x…dEaD', '0x000000000000000000000000000000000000dEaD', /goes to the burn address 0x000000000000000000000000000000000000dEaD, which is never a payee/],
  ['the vanity burn 0xdead…42069', '0xdead000000000000000042069420694206942069', /goes to the burn address 0xdead000000000000000042069420694206942069/],
  ['the USDC contract itself', USDC, /goes to the USDC token contract on base \(0x833589fcd6edb6e08f4c7c32d4f71b54bda02913\), which is never a payee: it is a token contract, not a merchant's account/],
  ['the Ethereum USDC contract (pinned on every chain)', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', /the USDC token contract on ethereum/],
  ['Permit2', '0x000000000022D473030F116dDEE9F6B43aC78BA3', /goes to Permit2 \(0x000000000022d473030f116ddee9f6b43ac78ba3\), which is never a payee: it is a contract that settles payments/],
  ['the x402 upto proxy', '0x4020A4f3b7b90cCA423B9fabCc0CE57C6C240002', /goes to the x402 upto proxy \(x402UptoPermit2Proxy\)/],
  ["Circle's GatewayWallet", '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE', /goes to Circle's GatewayWallet/],
]) {
  r = await sign(pay({ to }));
  check(`a payment to ${name} → Do not sign, naming what the address is`, r.verdict === 'DO_NOT_SIGN' && has(r, 'high', re) && /Ask the merchant for the address it is actually paid at$/.test(r.warnings.find((w) => w.severity === 'high')?.message || '') && /never a payee/.test(r.summary), show(r));
}
r = await sign(pay({ to: low(0x10000) }));
check('a payment to 0x…10000 (just above the low range) → Review carefully, not Do not sign (exact range only)', r.verdict === 'REVIEW', show(r));

r = await sign(pay({ validBefore: Math.floor(Date.now() / 1000) + 7200 + 60 })); // from now: a slow run must still read 2 hours
check('a 2-hour validity → Review carefully, with its own line', r.verdict === 'REVIEW' && has(r, 'medium', /^the payment stays valid for 2 hours, until .*: longer than 1 hour, the most Leeway's firewall lets an agent sign without a human/), show(r));
r = await sign(pay({ validBefore: NOW + 3000 }));
check('a 50-minute validity → no validity line', !has(r, 'medium', /stays valid/), show(r));
r = await sign(pay({ validAfter: NOW + 3600, validBefore: NOW + 3900 }));
check('a validAfter an hour ahead → Review carefully, "only becomes valid from …", the row says "valid from … until …"', r.verdict === 'REVIEW' && has(r, 'medium', /^the payment only becomes valid from .* \(validAfter in the future\)/) && /, valid from .* until /.test(r.grants[0].text), show(r));
r = await sign(pay({ validBefore: null }));
check('no validBefore → "has no readable expiry", the row says so', has(r, 'medium', /has no readable expiry \(validBefore\)/) && /with no readable expiry/.test(r.grants[0].text), show(r));
r = await sign(pay({ validBefore: '1000000000000' }));
check('a validBefore in the year 33658 (milliseconds) → "no expiry in practice", the row "with no expiry in practice" (review N3)', has(r, 'medium', /has no expiry in practice/) && /, with no expiry in practice;/.test(r.grants[0].text) && !/until no end date/.test(r.grants[0].text), show(r));
r = await sign(pay({ validBefore: NOW - 60 }));
check('an expired authorization → its own line, Review carefully', r.verdict === 'REVIEW' && has(r, 'medium', /expired at .*: it can no longer be submitted/), show(r));

r = await sign(pay({ to: LOOKALIKE }));
check('a look-alike pay-to (same first and last 4 as an address you used) → Do not sign, the look-alike line first', r.verdict === 'DO_NOT_SIGN' && /^Look-alike address: 0x9f3a…bbbbbb…4e21/.test(r.warnings[0].message), show(r));
r = await sign(pay({ to: LISTED }));
check('a sanctioned pay-to → Do not sign, the sanctions line first', r.verdict === 'DO_NOT_SIGN' && /^Sanctioned address/.test(r.warnings[0].message), show(r));
r = await sign(pay({ from: '0x' + '9'.repeat(40) }));
check('an authorization for another account → its own line', has(r, 'medium', /moves funds of 0x9999…9999, not the connected account/), show(r));

calls = [];
r = await sign(pay({ domain: { name: 'Foo', version: '1', chainId: 8453, verifyingContract: OTHER_TOKEN }, value: 5n * 10n ** 18n }));
check('a token that is not pinned → Review carefully, its symbol and decimals read from the chain, marked unverified in the row, its own line', r.verdict === 'REVIEW' && r.grants[0].text.startsWith('Pay 5 FOO (unverified token 0x7777…7777) to 0x4444…4444') && has(r, 'medium', /^FOO \(0x7777…7777\) is not one of the stablecoins Leeway pins for payments on chain id 8453/), show(r));
check('… and only that token is read (symbol and decimals)', calls.length === 2 && calls.every((c) => c.includes('base-rpc.publicnode.com')), calls.join(', '));
r = await sign(pay({ domain: { name: 'USD Coin', version: '2', chainId: 1, verifyingContract: USDC } }), '0x1');
check("Base USDC's address on chain id 1 → not pinned there (a pin counts on its own chain only)", has(r, 'medium', /is not one of the stablecoins Leeway pins for payments on chain id 1/), show(r));
r = await sign(pay({ domain: { name: 'USD Coin', version: '2', chainId: 1, verifyingContract: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' } }));
check('a payment on chain id 1 while the wallet is on Base → its own line', has(r, 'medium', /names chain id 1, but your wallet is on chain id 8453/), show(r));
r = await sign(pay({ domain: { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: '0x5fc5360d0400a0fd4f2af552add042d716f1d168' }, value: 2500000 }), '0x1237');
check('USDG on Robinhood Chain (a chain Guard has no RPC for) → read from the pins: "Pay 2.5 USDG"', r.grants?.[0]?.text?.startsWith('Pay 2.5 USDG to 0x4444…4444') && !has(r, 'medium', /not one of the stablecoins/), show(r));
r = await sign(pay({ domain: { name: 'GatewayWalletBatched', version: '1', chainId: 8453, verifyingContract: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE' }, validBefore: Math.floor(Date.now() / 1000) + 7 * DAY + 60 })); // from now, not the suite's start: a slow run must still read 7 days
check('a Circle Gateway payment → "from your Circle Gateway balance", an information line, the 7-day validity line', r.verdict === 'REVIEW' && /^Pay 0\.1 USDC to 0x4444…4444 from your Circle Gateway balance, valid until /.test(r.grants[0].text) && has(r, 'info', /a Circle Gateway payment: the 0\.1 USDC comes from your Gateway balance/) && has(r, 'medium', /stays valid for 7 days/), show(r));
r = await sign(pay({ domain: { name: 'GatewayWalletBatched', version: '2', chainId: 8453, verifyingContract: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE' } }));
check('a Gateway domain version 2 (EURC, cirBTC) → not read as USDC', !/Gateway balance/.test(r.grants[0].text) && has(r, 'medium', /not one of the stablecoins/), show(r));

r = await sign(pay({ pt: 'ReceiveWithAuthorization', to: '0x' + '6'.repeat(40) }));
check('ReceiveWithAuthorization to a plain wallet → "Let 0x6666…6666 collect …; only 0x6666…6666 can submit it, once", Review carefully; the floor line says it moves it to itself', r.verdict === 'REVIEW' && r.grants[0].text.startsWith('Let 0x6666…6666 collect 0.1 USDC from your wallet') && /; only 0x6666…6666 can submit it, once$/.test(r.grants[0].text) && has(r, 'info', /^ReceiveWithAuthorization: only 0x6666…6666 can submit it, from its own account/) && has(r, 'medium', /^0x6666…6666 can move 0\.1 USDC from your wallet to itself once/) && !has(r, 'medium', /whoever holds/), show(r));
r = await sign(pay({ pt: 'ReceiveWithAuthorization', to: USDC }));
check('ReceiveWithAuthorization to a pinned contract → not "never a payee" (there `to` submits it; as the server)', r.verdict === 'REVIEW' && has(r, 'info', /\(the USDC token contract on base\)/), show(r));
// review S3: a receiver anyone can make call (Multicall3) turns it into a bearer payment
r = await sign(pay({ pt: 'ReceiveWithAuthorization', to: MC3, value: '1000000000' }));
check('S3: ReceiveWithAuthorization to Multicall3 → Do not sign: anyone can trigger it; no "only 0xca11… can submit it" line, no contradiction with the floor line', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^the receiver is Multicall3 \(0xca11…ca11\), which anyone can make call anything: anyone holding this signature can have it collect the USDC/) && /; anyone can make it submit this, once$/.test(r.grants[0].text) && !/only 0xca11/i.test(JSON.stringify(r)) && !has(r, 'medium', /can move .* to itself once/) && /through Multicall3/.test(r.summary), show(r));
r = await sign(pay({ pt: 'ReceiveWithAuthorization', to: '0x' + 'c'.repeat(40) }));
check('S3: ReceiveWithAuthorization to another contract → "what happens to them then depends on that contract\'s code"', r.verdict === 'REVIEW' && has(r, 'info', /^ReceiveWithAuthorization: only the contract 0xcccc…cccc can submit it, and the tokens go to it; what happens to them then depends on that contract's code: if anyone can make it call, as with a multicall or a router, anyone can take them$/), show(r));
r = await sign(pay({ pt: 'ReceiveWithAuthorization', to: low(0) }));
check('S3: ReceiveWithAuthorization to the zero address → "no one can submit it", no "only 0x0000…0000" and no floor line', r.verdict === 'REVIEW' && has(r, 'medium', /^the receiver 0x0000…0000 is a burn or reserved address: no one can submit this authorization/) && /; no one can submit it$/.test(r.grants[0].text) && !/only 0x0000/.test(JSON.stringify(r)), show(r));
check('R2 nit: … its summary says no one can submit it, never "You decide"', r.summary === 'No one can submit this authorization: no funds can move with it, and no site needs it signed.' && !/You decide/.test(r.summary), r.summary);
// review R2-S2: a TransferWithAuthorization to a public executor is a payment anyone can take
r = await sign(pay({ to: MC3, value: '500000' }));
check('R2-S2: TransferWithAuthorization to Multicall3 → Do not sign: never a payee, anyone can make it call any contract; no floor line; not remembered', r.verdict === 'DO_NOT_SIGN' && !r.counterparties && has(r, 'high', /^This payment goes to Multicall3 \(0xca11bde05977b3631167028862be2a173976ca11\), which is never a payee: anyone can make it call any contract, so a token sent there can be taken by whoever calls it next/) && !has(r, 'medium', /whoever holds this signature can move/) && /never a payee/.test(r.summary), show(r));
// the public executors are table-driven: a server row of kind 'public-executor' (feat/1.12-public-executors) drops in
const MC2 = '0x5ba1e12693dc8f9c48aad8770482f4739beed696';
check('R2-S2: Multicall3 is a public executor from Guard\'s own entry until the server table lands; a plain address is not', publicExecutor(MC3)?.name === 'Multicall3' && publicExecutor(PAYEE) === null && payeeCheck(null, MC3)?.kind === 'public-executor');
// since the server table landed (int/1.14), sync-core carries Multicall2 with its full row: the test adds one only if absent
const hadMC2 = NEVER_A_PAYEE.has(MC2);
if (!hadMC2) NEVER_A_PAYEE.set(MC2, { kind: 'public-executor', name: 'Multicall2' });
r = await sign(pay({ to: MC2 }));
const r2 = await sign(pay({ pt: 'ReceiveWithAuthorization', to: MC2 }));
if (!hadMC2) NEVER_A_PAYEE.delete(MC2);
check('R2-S2: a public-executor row in payees-data (as sync-core will carry it) is read for Transfer and Receive with no code change', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /goes to (the )?Multicall2( address)? \(0x5ba1/) && r2.verdict === 'DO_NOT_SIGN' && has(r2, 'high', /^the receiver is Multicall2 \(0x5ba1…d696\), which anyone can make call anything/), `${show(r)} ## ${show(r2)}`);

r = await sign(pay({ types: { TransferWithAuthorization: T.filter((f) => f.name !== 'to') } }));
check('types that do not declare `to` → "not the standard EIP-3009 layout"', r.verdict === 'REVIEW' && has(r, 'medium', /not the standard EIP-3009 layout \(to missing or retyped\)/), show(r));
// review S1: an amount the firewall refuses is unreadable, and an unreadable amount or pay-to is Do not sign
for (const [name, value] of [['ten', 'ten'], ['-1', '-1'], ['2^256', (2n ** 256n).toString()], ['1e6', '1e6'], ['1.5', '1.5'], ['a leading zero', '0100000'], ['a JSON number above 2^53', 1e30], ['0x with 65 digits', '0x1' + '0'.repeat(64)]]) {
  const t = pay(); t.message.value = value;
  r = await sign(t);
  check(`S1: an amount of ${name} → unreadable, Do not sign, no number shown`, r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^Guard cannot read how much this payment moves \(value: .*\): it is not a whole number from 0 to 2\^256 - 1/) && /^Pay an unreadable amount of USDC to/.test(r.grants[0].text) && /cannot read who this payment pays or how much/.test(r.summary), show(r));
}
for (const [name, value, re] of [['0x0186a0 (hex)', '0x0186a0', /^Pay 0\.1 USDC/], ['a JSON number 100000', 100000, /^Pay 0\.1 USDC/]]) {
  const t = pay(); t.message.value = value;
  r = await sign(t);
  check(`S1: an amount of ${name} (the canonical rule accepts it) → read, Review carefully`, r.verdict === 'REVIEW' && re.test(r.grants[0].text), show(r));
}
r = await sign(pay({ to: '0x1234' }));
check('S1: an unreadable pay-to → Do not sign, its own line', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^Guard cannot read to whom this payment goes \(to: 0x1234\)/) && /to an unreadable address/.test(r.grants[0].text), show(r));
// review N2: an amount that rounds to 0
r = await sign(pay({ domain: { name: 'Foo', version: '1', chainId: 8453, verifyingContract: OTHER_TOKEN }, value: '1000000000' }));
check('N2: 10^9 base units of an 18-decimal token → "less than 0.000001", never "Pay 0"', r.grants[0].text.startsWith('Pay less than 0.000001 FOO (unverified token 0x7777…7777) to'), show(r));
// review N5 and N7: the signature's chain
calls = [];
r = await sign(pay({ domain: { name: 'Foo', version: '1', chainId: 59144, verifyingContract: OTHER_TOKEN }, value: 5n * 10n ** 18n }));
check('N5: a chain Guard has no RPC for (59144), wallet on Base → nothing read from Base, said so, the amount in base units', r.chain === null && calls.length === 0 && has(r, 'medium', /^Guard has no RPC for chain id 59144: it read nothing from that chain/) && /^Pay 5000000000000000000 base units of unverified token 0x7777…7777 to/.test(r.grants[0].text), `${calls.join(', ')} · ${show(r)}`);
r = await sign(pay({ domain: { name: 'USD Coin', version: '2', chainId: '8453n', verifyingContract: USDC } }));
check('N5: domain.chainId "8453n" → a card, not "Could not check"; the chain id named unreadable', (r.verdict === 'REVIEW' || r.verdict === 'DO_NOT_SIGN') && r.chain === null && has(r, 'medium', /chain id \(8453n\) cannot be read/), show(r));
r = await sign({ ...pay(), domain: { name: 'USD Coin', version: '2', verifyingContract: USDC } });
check('N7: no domain.chainId → its own line (the contract would reject it)', r.verdict === 'REVIEW' && has(r, 'medium', /^the signature names no chain id: the contract it is for would reject it/), show(r));
// review N6: lines found before the EIP-3009 card stay on it
r = await sign(pay({ domain: { name: 'Permit2', version: '2', chainId: 8453, verifyingContract: USDC } }));
check('N6: a 3009 on a "Permit2"-named domain keeps the "claims to be for Permit2" line', r.verdict === 'REVIEW' && /^EIP-3009 payment/.test(r.method) && has(r, 'medium', /^This signature claims to be for Permit2, but its verifying contract/), show(r));

/* ---------- memory: the pay-to is remembered on Continue, a never-a-payee is not ---------- */
r = await sign(pay({ to: '0x' + '5'.repeat(40) }));
check('the pay-to is offered to the memory of counterparties', JSON.stringify(r.counterparties) === JSON.stringify(['0x' + '5'.repeat(40)]), JSON.stringify(r.counterparties));
// the decision carries only the request id; the worker keeps the counterparties itself (WP-1, lib/sender.js)
await send({ type: 'decision', decision: 'continue', request_id: r.request_id });
check('… and remembered on Continue, so a later look-alike of it is caught', store.recipients.some((e) => e.address === '0x' + '5'.repeat(40)));
r = await sign(pay({ to: '0x000000000000000000000000000000000000dEaD' }));
check('a never-a-payee pay-to is not offered to the memory', !r.counterparties, JSON.stringify(r.counterparties));

/* ---------- 3. the firewall's whole decision, through the real proxy ---------- */
const fw = JSON.parse(fs.readFileSync(new URL('./fixtures/eip3009-firewall-vectors.json', import.meta.url), 'utf8'));
check('the firewall vector file holds canonical typed data (a declared EIP712Domain on every vector)', fw.vectors.length >= 30 && fw.vectors.every((v) => Array.isArray(v.typed.types.EIP712Domain) && v.typed.types.EIP712Domain.length >= 3), String(fw.vectors.length));
const fill = (v, sender, now) => JSON.parse(JSON.stringify(v), (k, x) => (x === '@sender' ? sender : typeof x === 'string' && /^@now([+-]\d+)?$/.test(x) ? String(now + Number(x.slice(4) || 0)) : x));
// where Guard is stricter than the firewall, on purpose (each named, so a new difference fails). Since the server's
// public-executor table landed (int/1.14) the firewall refuses Multicall3 as a payee too, so none is left
const STRICTER = new Set([]);
// where the firewall refuses and Guard says Review, on purpose: a receive authorization to the zero address can be
// submitted by no one (S3 above), so Guard shows it as needless rather than as a loss
const FW_REFUSES_GUARD_REVIEWS = new Set(['ReceiveWithAuthorization to the zero address']);
const h = await proxyHarness('leeway-guard-3009-');
const seen = { signed: 0, human: 0, never: 0, invalid: 0 };
try {
  const A = await h.start('fw');
  for (const v of fw.vectors) {
    const typed = fill(v.typed, h.sender, Math.floor(Date.now() / 1000));
    const res = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, typed]);
    const fwSays = res.result ? 'signed' : res.error?.code === -32040 ? 'human' : res.error?.code === -32041 && /never a payee/.test(res.error.message) ? 'never' : res.error?.code === -32602 ? 'invalid' : `other ${res.error?.code}`;
    seen[fwSays] = (seen[fwSays] ?? 0) + 1;
    r = await sign(typed, '0x14a34', h.sender);
    const neverLine = has(r, 'high', /which is never a payee/);
    const unreadable = (r.warnings || []).some((w) => /^Guard cannot read|no readable/.test(w.message));
    let ok2;
    if (fwSays === 'never' && FW_REFUSES_GUARD_REVIEWS.has(v.name)) ok2 = r.verdict === 'REVIEW' && has(r, 'medium', /no one can submit this authorization/);
    // a receive authorization to a public executor: Guard's line names who can trigger it (S3) rather than "never a payee"
    else if (fwSays === 'never') ok2 = r.verdict === 'DO_NOT_SIGN' && (neverLine || has(r, 'high', /^the receiver is .+, which anyone can make call anything/));
    else if (fwSays === 'invalid') ok2 = /message\.(value|to)\b/.test(res.error.message) ? r.verdict === 'DO_NOT_SIGN' && unreadable : r.verdict !== 'SAFE_TO_SIGN' && (r.verdict === 'DO_NOT_SIGN' || unreadable);
    else if (fwSays === 'signed' || fwSays === 'human') ok2 = STRICTER.has(v.name) ? r.verdict === 'DO_NOT_SIGN' : r.verdict === 'REVIEW' && !neverLine;
    else ok2 = false;
    check(`firewall · ${v.name}: the firewall ${fwSays === 'never' ? 'refuses it (never a payee)' : fwSays === 'invalid' ? 'refuses it (invalid)' : fwSays === 'human' ? 'parks it for a human' : fwSays === 'signed' ? 'signs it' : fwSays} → Guard ${r.verdict}`, ok2, `${String(res.error?.message ?? '').slice(0, 160)} · ${show(r)}`);
    // the server's decode on its own canonical output equals Guard's
    let canon = null; try { canon = canonicalTypedData(typed).typed; } catch { /* refused: compared above */ }
    if (canon) {
      const s = firewall.classifyTypedData(canon, Number(canon.domain?.chainId ?? 84532));
      const g = decode3009(typed);
      const fields = ['token', 'from', 'to', 'value', 'validAfter', 'validBefore'];
      check(`firewall · ${v.name}: Guard's decode equals classifyTypedData on the canonical data`, s.kind === 'transfer' && g && fields.every((k) => str(s.transfer[k]) === str(g[k])), JSON.stringify({ server: s.transfer, guard: g }, (k, x) => (typeof x === 'bigint' ? x.toString() : x)));
    }
  }
} finally { await h.close(); }
check('the firewall vectors cover every decision (signed, parked for a human, never a payee, invalid)', seen.signed > 0 && seen.human > 0 && seen.never > 0 && seen.invalid > 0 && Object.keys(seen).length === 4, JSON.stringify(seen));

/* ---------- the unrecognised fallback is unchanged for anything else ---------- */
r = await sign({ primaryType: 'Mail', domain: { name: 'Ether Mail', chainId: 8453, verifyingContract: '0x' + 'c'.repeat(40) }, message: { contents: 'hello' } });
check('any other typed data stays "unrecognised signature type", Review carefully', r.verdict === 'REVIEW' && has(r, 'medium', /^unrecognised signature type/), show(r));

console.log(`\n${passed} passed, ${failed} failed`);
// exitCode, not process.exit(): the proxy harness's sockets close on their own (as server/test/r1-firewall-3009.js)
process.exitCode = failed ? 1 : 0;
