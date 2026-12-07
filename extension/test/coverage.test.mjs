// Leeway Guard 0.3 coverage: look-alike check on permit spenders and typed-data recipients,
// call decoding for EIP-5792 batches, NFT approval rules. Offline, no browser, no dependencies
// (the network lookups in callFacts run against a fake ctx). Usage: node test/coverage.test.mjs
import { signatureTargets, analyzeTypedData } from '../lib/analyze.js';
import { counterparty, recordRecipient, checkRecipient, withRecipientCheck, worstCheck } from '../lib/poison.js';
import { decodeCall, callFacts, assessCall, rejudge, worst } from '../lib/calls.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';     // a spender the user really used
const POISON = '0x6131' + 'c'.repeat(32) + '37b5';                // vanity look-alike of it
const EOA = '0x' + '2'.repeat(40);
const OWNER = '0x' + '9'.repeat(40);
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const NFT = '0x' + '7'.repeat(40);
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const now = Math.floor(Date.now() / 1000);

/* ---------- 1. look-alike check on signatures ---------- */
const mem = recordRecipient([], ROUTER, 1000);
const permit = (spender) => ({ primaryType: 'Permit', domain: { name: 'USD Coin', chainId: 8453, verifyingContract: USDC }, message: { owner: OWNER, spender, value: '1000000', nonce: '0', deadline: String(now + 3600) } });
const dai = (spender) => ({ primaryType: 'Permit', domain: { name: 'Dai Stablecoin', chainId: 1, verifyingContract: USDC }, message: { holder: OWNER, spender, nonce: 0, expiry: now + 3600, allowed: true } });
const single = (spender) => ({ primaryType: 'PermitSingle', domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 }, message: { details: { token: USDC, amount: '1', expiration: String(now + 3600), nonce: '0' }, spender, sigDeadline: String(now + 3600) } });
const batch = (spender) => ({ primaryType: 'PermitBatch', domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 }, message: { details: [{ token: USDC, amount: '1', expiration: '0', nonce: '0' }], spender, sigDeadline: '0' } });
const transfer = (spender) => ({ primaryType: 'PermitTransferFrom', domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 }, message: { permitted: { token: USDC, amount: '1' }, spender, nonce: '0', deadline: '0' } });
for (const [name, make] of [['EIP-2612 Permit', permit], ['DAI-style permit', dai], ['Permit2 PermitSingle', single], ['Permit2 PermitBatch', batch], ['Permit2 PermitTransferFrom', transfer]]) {
  const t = signatureTargets(make(POISON));
  const c = worstCheck(t.map((x) => checkRecipient(mem, x.address)));
  check(`${name}: spender is a target and a look-alike is flagged`, t.length === 1 && t[0].role === 'spender' && t[0].address === POISON && c?.level === 'lookalike');
}
check('mixed-case spender is normalised', signatureTargets(single(POISON.toUpperCase().replace('0X', '0x')))[0]?.address === POISON);

const witness = { primaryType: 'PermitWitnessTransferFrom', domain: { name: 'Permit2', verifyingContract: PERMIT2 }, message: { permitted: { token: USDC, amount: '5' }, spender: ROUTER, nonce: '1', deadline: '0', witness: { recipient: POISON, inputToken: USDC } } };
const wt = signatureTargets(witness);
check('witness recipient is a target (role recipient), spender stays spender', wt.length === 2 && wt.find((x) => x.address === POISON)?.role === 'recipient' && wt.find((x) => x.address === ROUTER)?.role === 'spender');
const order = { primaryType: 'Order', domain: { name: 'App' }, message: { maker: OWNER, to: EOA, items: [{ receiver: POISON, amount: '1' }], owner: ROUTER, verifyingContract: EOA } };
const ot = signatureTargets(order).map((x) => x.address);
check('unknown typed data: to / receiver fields are targets, owner / maker are not', ot.includes(EOA) && ot.includes(POISON) && !ot.includes(OWNER) && !ot.includes(ROUTER));
check('zero address and non-address values are ignored', signatureTargets({ primaryType: 'X', message: { to: '0x' + '0'.repeat(40), recipient: 'bob' } }).length === 0);
check('deeply nested fields (3+ levels) are not scanned', signatureTargets({ primaryType: 'X', message: { a: { b: { c: { to: EOA } } } } }).length === 0);

check('worstCheck: look-alike beats known and suffix', worstCheck([checkRecipient(mem, ROUTER), checkRecipient(mem, POISON), null])?.level === 'lookalike' && worstCheck([null]) === null);

// analyzeTypedData + look-alike, with a fake ctx: a small amount to a contract that is not the Universal Router is
// "Review carefully" (unknown spender, since 0.4.2 red team Y-G4); the look-alike check then makes it Do not sign
const fake = (over = {}) => ({
  CHAINS: { base: { symbol: 'ETH' } },
  rpc: async (chain, method, params) => {
    if (method === 'eth_getCode') return over.code?.[params[0].toLowerCase()] ?? '0x6080';
    if (method === 'eth_call') return over.call?.(params[0].to.toLowerCase(), params[0].data) ?? '0x';
    return '0x0';
  },
  addressSecurity: async (a) => over.flags?.[a.toLowerCase()] ?? {},
});
const usdcCall = (to, data) => (to !== USDC ? null : data === '0x313ce567' ? '0x' + num(6) : data === '0x95d89b41' ? '0x' + num(32) + num(4) + Buffer.from('USDC').toString('hex').padEnd(64, '0') : '0x');
const base = await analyzeTypedData(fake({ call: usdcCall }), { chainId: '0x2105', from: OWNER, typed: single(POISON) });
check('Permit2 to a contract, small amount → REVIEW (unknown spender) before the look-alike check', base.verdict === 'REVIEW' && base.warnings.some((w) => /a spender Guard does not know/.test(w.message)), base.verdict);
const flagged = withRecipientCheck(base, worstCheck(signatureTargets(single(POISON)).map((t) => checkRecipient(mem, t.address))));
check('… → DO_NOT_SIGN with `Look-alike address: …` first', flagged.verdict === 'DO_NOT_SIGN' && /^Look-alike address: 0x6131…cccccc…37b5 looks like 0x6131…b5fae1…37b5 you used before/.test(flagged.warnings[0].message), flagged.warnings[0].message);
const same = withRecipientCheck(base, worstCheck(signatureTargets(single(ROUTER)).map((t) => checkRecipient(mem, t.address))));
check('same spender as before → verdict unchanged (REVIEW), info line', same.verdict === 'REVIEW' && same.warnings.at(-1).severity === 'info');

/* ---------- 2. call decoding (EIP-5792 batches) ---------- */
const approve = (sp, amt) => ({ to: USDC, data: '0x095ea7b3' + pad(sp) + amt });
const d1 = decodeCall(approve(EOA, 'f'.repeat(64)));
check('approve → kind, spender, amount', d1.kind === 'approve' && d1.target === EOA && d1.amount === 2n ** 256n - 1n && d1.to === USDC);
check('transfer / transferFrom → recipient', decodeCall({ to: USDC, data: '0xa9059cbb' + pad(EOA) + num(5) }).target === EOA && decodeCall({ to: USDC, data: '0x23b872dd' + pad(OWNER) + pad(EOA) + num(5) }).target === EOA);
check('native transfer → value and recipient', (() => { const d = decodeCall({ to: EOA, value: '0xde0b6b3a7640000' }); return d.kind === 'native' && d.value === 10n ** 18n && d.target === EOA; })());
check('setApprovalForAll → operator and flag', decodeCall({ to: NFT, data: '0xa22cb465' + pad(EOA) + num(1) }).approved === true && decodeCall({ to: NFT, data: '0xa22cb465' + pad(EOA) + num(0) }).approved === false);
check('truncated or unknown calldata → plain call', decodeCall({ to: USDC, data: '0x095ea7b3' + pad(EOA) }).kind === 'call' && decodeCall({ to: USDC, data: '0xdeadbeef' }).kind === 'call' && decodeCall({ to: USDC, data: '0xzz' }).kind === 'call');

const usdcFacts = await callFacts(fake({ call: usdcCall, code: { [EOA]: '0x' } }), 'base', d1);
check('callFacts: ERC-20 symbol / decimals and a plain-wallet spender', usdcFacts.symbol === 'USDC' && usdcFacts.decimals === 6 && usdcFacts.isContract === false && usdcFacts.nft === false);
const a1 = assessCall(d1, usdcFacts);
check('unlimited approve to a plain wallet → DO_NOT_SIGN, label for the batch list', a1.verdict === 'DO_NOT_SIGN' && a1.label === 'approve unlimited USDC to 0x2222…2222', a1.label);
check('… ERC-20 judgement leaves warnings to the simulation (no duplicates)', a1.warnings.length === 0 && /drainer/.test(a1.note));
check('unlimited approve to a contract → REVIEW', assessCall(decodeCall(approve(ROUTER, 'f'.repeat(64))), { symbol: 'USDC', decimals: 6, isContract: true }).verdict === 'REVIEW');
check('small approve to a contract → SAFE_TO_SIGN, exact amount in the label', (() => { const a = assessCall(decodeCall(approve(ROUTER, num(1_000_000))), { symbol: 'USDC', decimals: 6, isContract: true }); return a.verdict === 'SAFE_TO_SIGN' && a.label === 'approve 1 USDC to 0x6131…37b5'; })());
check('approve 0 → revoke label, SAFE', (() => { const a = assessCall(decodeCall(approve(EOA, num(0))), { symbol: 'USDC', decimals: 6, isContract: false }); return a.verdict === 'SAFE_TO_SIGN' && a.label.startsWith('revoke the USDC allowance'); })());
check('native send label', assessCall(decodeCall({ to: EOA, value: '0x1c6bf52634000' }), { symbol: 'ETH' }).label === 'send 0.0005 ETH to 0x2222…2222');
check('worst(): DO_NOT_SIGN > WILL_REVERT > REVIEW > SAFE_TO_SIGN', worst('SAFE_TO_SIGN', 'REVIEW') === 'REVIEW' && worst(['REVIEW', 'WILL_REVERT']) === 'WILL_REVERT' && worst('WILL_REVERT', 'DO_NOT_SIGN', 'REVIEW') === 'DO_NOT_SIGN' && worst() === 'SAFE_TO_SIGN' && worst(null, 'NEEDS_APPROVAL') === 'SAFE_TO_SIGN');
check('rejudge(): same ladder as the core', rejudge({ status: 'reverted', warnings: [] }) === 'WILL_REVERT' && rejudge({ status: 'success', warnings: [{ severity: 'high' }] }) === 'DO_NOT_SIGN' && rejudge({ status: 'success', warnings: [{ severity: 'medium' }] }) === 'REVIEW' && rejudge({ status: 'success', warnings: [{ severity: 'info' }] }) === 'SAFE_TO_SIGN' && rejudge({ status: 'success', warnings: [], policy: { decision: 'needs_approval' } }) === 'REVIEW');

/* ---------- 3. NFT approvals ---------- */
const nameRet = (s) => '0x' + num(32) + num(s.length) + Buffer.from(s).toString('hex').padEnd(64, '0');
const nftCall = (to, data) => (to !== NFT ? null : data === '0x06fdde03' ? nameRet('Based Punks') : data.startsWith('0x01ffc9a780ac58cd') ? '0x' + num(1) : '0x');
const sfa = (op, on) => decodeCall({ to: NFT, data: '0xa22cb465' + pad(op) + num(on ? 1 : 0) });
const eoaFacts = await callFacts(fake({ call: nftCall, code: { [EOA]: '0x' } }), 'base', sfa(EOA, true));
const s1 = assessCall(sfa(EOA, true), eoaFacts);
check('setApprovalForAll to a plain wallet → DO_NOT_SIGN', s1.verdict === 'DO_NOT_SIGN' && s1.warnings[0].severity === 'high', s1.warnings[0]?.message);
check('… reason names the operator and the collection', s1.warnings[0].message === 'Gives 0x2222…2222 control of ALL your Based Punks NFTs: 0x2222…2222 is a plain wallet, not a contract' && s1.label === 'approve ALL Based Punks NFTs to 0x2222…2222' && s1.summary);
const s2 = assessCall(sfa(ROUTER, true), await callFacts(fake({ call: nftCall }), 'base', sfa(ROUTER, true)));
check('setApprovalForAll to a contract → REVIEW with the collection name', s2.verdict === 'REVIEW' && s2.warnings[0].severity === 'medium' && s2.warnings[0].message.startsWith('Gives 0x6131…37b5 control of ALL your Based Punks NFTs: '), s2.warnings[0]?.message);
const s3 = assessCall(sfa(ROUTER, true), await callFacts(fake({ call: nftCall, flags: { [ROUTER]: { phishing_activities: '1', contract_address: '1' } } }), 'base', sfa(ROUTER, true)));
check('setApprovalForAll to a flagged contract → DO_NOT_SIGN', s3.verdict === 'DO_NOT_SIGN' && s3.warnings[0].message.endsWith('is flagged (phishing activities)'), s3.warnings[0]?.message);
const s4 = assessCall(sfa(EOA, false), await callFacts(fake({ call: nftCall, code: { [EOA]: '0x' } }), 'base', sfa(EOA, false)));
check('setApprovalForAll(operator, false) is a revoke → SAFE with an info line', s4.verdict === 'SAFE_TO_SIGN' && s4.warnings.length === 1 && s4.warnings[0].severity === 'info' && s4.warnings[0].message === "Revokes 0x2222…2222's control of your Based Punks NFTs");
check('no collection name → short contract address', assessCall(sfa(EOA, true), { isContract: false, nft: true }).warnings[0].message.startsWith('Gives 0x2222…2222 control of ALL your 0x7777…7777 NFTs'));
const nft721 = decodeCall({ to: NFT, data: '0x095ea7b3' + pad(EOA) + num(42) });
const f721 = await callFacts(fake({ call: nftCall, code: { [EOA]: '0x' } }), 'base', nft721);
const a721 = assessCall(nft721, f721);
check('ERC-721 detected through ERC-165, not treated as ERC-20', f721.nft === true && f721.decimals == null);
check('ERC-721 approve(to, tokenId) to a plain wallet → REVIEW', a721.verdict === 'REVIEW' && a721.warnings[0].message === 'Lets 0x2222…2222 take your Based Punks NFT #42: 0x2222…2222 is a plain wallet, not a contract', a721.warnings[0]?.message);
check('ERC-721 approve to a contract → SAFE with an info line', (() => { const a = assessCall(decodeCall({ to: NFT, data: '0x095ea7b3' + pad(ROUTER) + num(42) }), { ...f721, isContract: true }); return a.verdict === 'SAFE_TO_SIGN' && a.warnings[0].severity === 'info'; })());
check('NFT operator is a look-alike target (setApprovalForAll true only)', counterparty({ to: NFT, data: '0xa22cb465' + pad(POISON) + num(1) })?.address === POISON && counterparty({ to: NFT, data: '0xa22cb465' + pad(POISON) + num(0) }) === null);

// 1.0.1 review P3-6: a revoke card says what it does; the popup history names Multicall3 and Safe calls
{
  const fs = await import('node:fs');
  const src = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  const content = src('content.js');
  check('the card shows approve(x, 0) as an info row "Revoke: sets allowance to 0", never the red spender warning', /Number\(a\.amount\) === 0/.test(content) && content.includes("'Revoke: sets allowance to 0'") && content.includes("class: 'row rev'"));
  const onchain = src('lib/onchain.js');
  check('history method names: Multicall3 aggregate3 (0x82ad56cb) and Safe execTransaction (0x6a761202) are decoded', onchain.includes("'0x82ad56cb': 'aggregate3((address,bool,bytes)[]) · Multicall3'") && onchain.includes("'0x6a761202': 'execTransaction(...) · Safe'"));
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall coverage checks passed');
process.exit(failed ? 1 : 0);
