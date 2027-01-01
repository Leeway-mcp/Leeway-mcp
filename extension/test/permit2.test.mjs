import './webcrypto.mjs';
// Leeway Guard 0.4.2: Permit2 off-chain signatures (eth_signTypedData_v4). Offline, no browser, no dependencies.
// PermitSingle, PermitBatch, PermitTransferFrom, PermitBatchTransferFrom, PermitWitnessTransferFrom and
// PermitBatchWitnessTransferFrom (github.com/Uniswap/permit2) through background.js with a mocked RPC: the row in plain
// words (token, amount, spender, expiration, signature deadline), unlimited amounts (type(uint160).max and
// type(uint256).max), unknown, sanctioned and look-alike spenders, a "Permit2" domain on a contract that is not Permit2.
// Usage: node test/permit2.test.mjs
import { SANCTIONS } from '../lib/sanctions-list.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const when = (t) => { const d = new Date(t * 1000).toISOString(); return Math.abs(t - NOW) <= 2 * DAY ? `${d.slice(0, 10)} ${d.slice(11, 16)} UTC` : d.slice(0, 10); };
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const FROM = '0x' + '1'.repeat(40);
const ROUTER = '0x6fF5693b99212Da76ad316178A184AB56D299b43'; // UniversalRouterV2 on Base: the one spender Guard knows
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const WETH = '0x4200000000000000000000000000000000000006';
const EOA = '0x2222222222222222222222222222222222222222';
const OTHER = '0x' + '4'.repeat(40);
const KNOWN = '0x9f3a' + 'a'.repeat(32) + '4e21';
const LOOKALIKE = '0x9f3a' + 'b'.repeat(32) + '4e21';
const LISTED = SANCTIONS.addresses[0];
const MAX160 = (2n ** 160n - 1n).toString();
const MAX256 = (2n ** 256n - 1n).toString();

const domain = (vc = PERMIT2, name = 'Permit2') => ({ name, chainId: 8453, verifyingContract: vc });
const single = ({ token = USDC, amount = MAX160, expiration = NOW + 30 * DAY, spender = ROUTER, sigDeadline = NOW + 1800, vc, name } = {}) => ({ primaryType: 'PermitSingle', domain: domain(vc, name), message: { details: { token, amount: String(amount), expiration: String(expiration), nonce: '0' }, spender, sigDeadline: String(sigDeadline) } });
const batch = (details, spender = ROUTER, sigDeadline = NOW + 1800) => ({ primaryType: 'PermitBatch', domain: domain(), message: { details: details.map((d) => ({ token: d.token, amount: String(d.amount), expiration: String(d.expiration), nonce: '0' })), spender, sigDeadline: String(sigDeadline) } });
const transfer = (permitted, spender, deadline = NOW + 1800, extra = {}) => ({ primaryType: extra.primaryType ?? (Array.isArray(permitted) ? 'PermitBatchTransferFrom' : 'PermitTransferFrom'), domain: domain(), message: { permitted, spender, nonce: '7', deadline: String(deadline), ...(extra.witness && { witness: extra.witness }) } });

/* ---------- background.js with a mocked RPC ---------- */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const EOAS = new Set([EOA, LOOKALIKE, KNOWN].map((a) => a.toLowerCase()));
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  // GoPlus flags the canonical Universal Router itself (as it does live: drainers route through it)
  if (s.includes('gopluslabs') && [ROUTER].some((a) => s.toLowerCase().includes('address_security/' + a.toLowerCase()))) return json({ code: 1, result: { phishing_activities: '1', stealing_attack: '1', contract_address: '1' } });
  if (!s.includes('publicnode.com')) return json(s.includes('gopluslabs') ? { code: 1, result: {} } : {});
  const { method, params } = JSON.parse(init.body);
  if (method === 'eth_getCode') return ok(EOAS.has(String(params[0]).toLowerCase()) ? '0x' : '0x6080');
  // USDC: total supply 1,000,000,000 USDC, your balance 1,000 USDC (red team Y-G4)
  if (method === 'eth_call' && String(params[0].to).toLowerCase() === USDC.toLowerCase()) {
    const d = String(params[0].data);
    if (d === '0x18160ddd') return ok('0x' + (10n ** 15n).toString(16).padStart(64, '0'));
    if (d.startsWith('0x70a08231') && d.slice(-40) === FROM.slice(2)) return ok('0x' + (1000n * 10n ** 6n).toString(16).padStart(64, '0'));
  }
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
const sign = (typed) => send({ type: 'analyze', payload: { kind: 'typed', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, typed: JSON.stringify(typed) } });
const show = (r) => `${r.verdict} · ${r.method} · ${(r.grants || []).map((g) => g.text).join(' | ')} · ${JSON.stringify((r.warnings || []).map((w) => `${w.severity}: ${w.message}`))}${r.details ? ` · ${JSON.stringify(r.details)}` : ''}`;
const has = (r, sev, re) => (r.warnings || []).some((w) => w.severity === sev && re.test(w.message));

/* ---------- PermitSingle ---------- */
let r = await sign(single());
console.log('  Uniswap-app permit:', show(r));
check(`PermitSingle, unlimited USDC to the canonical Universal Router for 30 days → Looks safe, with an information line (GoPlus flags the router: an information line too)`, r.verdict === 'SAFE_TO_SIGN' && has(r, 'info', /^GoPlus flags 0x6ff5…9b43 \(phishing activities, stealing attack\), but it is the canonical Uniswap Universal Router: it can use this allowance only in a transaction you send$/i) && has(r, 'info', /^unlimited USDC allowance to the Universal Router \(0x6ff5…9b43\), ending /i), show(r));
check('… the row in plain words: spender, unlimited amount, until when, and how long the signature can be used', r.grants?.[0]?.text === `Permit2: allow the Universal Router (0x6fF5…9b43) to spend unlimited USDC until ${when(NOW + 30 * DAY)}; the signature can be used until ${when(NOW + 1800)}`, r.grants?.[0]?.text);
r = await sign(single({ expiration: NOW + 365 * DAY }));
check('PermitSingle, unlimited to the router for a year → Review carefully ("stays valid for 365 days")', r.verdict === 'REVIEW' && has(r, 'medium', /^Permit2 stays valid for 365 days$/), show(r));
r = await sign(single({ spender: OTHER }));
check('PermitSingle, unlimited to an unknown contract → Review carefully ("unlimited USDC allowance to contract 0x4444…4444")', r.verdict === 'REVIEW' && has(r, 'medium', /^unlimited USDC allowance to contract 0x4444…4444$/) && r.grants[0].text.startsWith('Permit2: allow 0x4444…4444 to spend unlimited USDC'), show(r));
r = await sign(single({ spender: OTHER, amount: 5_000_000, expiration: NOW + 3600 }));
check('Y-G4: PermitSingle, 5 USDC to an unknown contract for an hour → Review carefully ("a spender Guard does not know"), "…to spend 5 USDC until …"', r.verdict === 'REVIEW' && has(r, 'medium', /^USDC allowance to 0x4444…4444, a spender Guard does not know/) && r.grants[0].text === `Permit2: allow 0x4444…4444 to spend 5 USDC until ${when(NOW + 3600)}; the signature can be used until ${when(NOW + 1800)}`, show(r));
r = await sign(single({ spender: OTHER, amount: 5_000_000, expiration: NOW + 200 * DAY }));
check('PermitSingle, a small amount to an unknown contract for 200 days → Review carefully (long-lived)', r.verdict === 'REVIEW' && has(r, 'medium', /stays valid for 200 days/), show(r));
r = await sign(single({ spender: EOA }));
check('PermitSingle to a plain wallet → Do not sign', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /plain wallet 0x2222…2222/), show(r));
r = await sign(single({ spender: LISTED, amount: 1 }));
check('PermitSingle to a sanctioned spender → Do not sign, the sanctions line first', r.verdict === 'DO_NOT_SIGN' && /^Sanctioned address/.test(r.warnings[0].message), show(r));
r = await sign(single({ spender: LOOKALIKE, amount: 1, expiration: NOW + 3600 }));
check('PermitSingle to a look-alike of an address you used → Do not sign, the look-alike line first', r.verdict === 'DO_NOT_SIGN' && /^Look-alike address: 0x9f3a…bbbbbb…4e21/.test(r.warnings[0].message), show(r));
r = await sign(single({ amount: MAX256 }));
check('an amount of type(uint256).max is "unlimited" too', r.grants?.[0]?.amount === 'unlimited', show(r));
r = await sign(single({ sigDeadline: MAX256, expiration: NOW + DAY, spender: OTHER, amount: 1 }));
check('a signature deadline of type(uint256).max → "has no end date" (Review carefully), never a raw number or a crash', r.verdict === 'REVIEW' && has(r, 'medium', /^Permit2 has no end date$/) && /the signature can be used until no end date$/.test(r.grants[0].text), show(r));
r = await sign(single({ expiration: 0, spender: OTHER, amount: 1 }));
check('expiration 0 → "only in the block the signature is used"', /only in the block the signature is used/.test(r.grants?.[0]?.text || ''), show(r));

r = await sign(single({ spender: OTHER, amount: (2n ** 159n - 1n).toString(), expiration: NOW + 29 * DAY, sigDeadline: NOW + 29 * DAY }));
check('Y-G4: 2^159 - 1 USDC (just under the "unlimited" mark, above the total supply) to an unknown contract for 29 days → Review carefully, "in effect unlimited"', r.verdict === 'REVIEW' && has(r, 'medium', /^USDC allowance of more than the token's total supply to contract 0x4444…4444: in effect unlimited$/) && /\(more than the token's total supply: in effect unlimited\)/.test(r.grants[0].text), show(r));
r = await sign(single({ spender: OTHER, amount: 2000n * 10n ** 6n, expiration: NOW + 3600 }));
check('Y-G4: 2,000 USDC with a balance of 1,000 → "more than your balance: in effect all of it"', r.verdict === 'REVIEW' && has(r, 'medium', /allowance of more than your balance to contract 0x4444…4444: in effect unlimited/) && /\(more than your balance: in effect all of it\)/.test(r.grants[0].text), show(r));
r = await sign(single({ amount: (2n ** 159n - 1n).toString(), expiration: NOW + 365 * DAY }));
check('Y-G4: the same near-maximum to the canonical router for a year → Review carefully (in effect unlimited and long-lived), no "unknown spender"', r.verdict === 'REVIEW' && has(r, 'medium', /stays valid for 365 days/) && !has(r, 'medium', /spender Guard does not know/), show(r));
r = await sign(single({ amount: 5_000_000, expiration: NOW + 3600 }));
check('Y-G4: 5 USDC to the canonical Universal Router for an hour → Looks safe (the one known spender)', r.verdict === 'SAFE_TO_SIGN', show(r));
r = await sign({ primaryType: 'Permit', domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC }, message: { owner: FROM, spender: OTHER, value: '1000000', nonce: '0', deadline: String(NOW + 3600) } });
check('Y-G4: an EIP-2612 permit of 1 USDC to an unknown contract → Review carefully too', r.verdict === 'REVIEW' && has(r, 'medium', /a spender Guard does not know/), show(r));

/* ---------- PermitBatch ---------- */
r = await sign(batch([{ token: USDC, amount: 5_000_000, expiration: NOW + DAY }, { token: WETH, amount: MAX160, expiration: NOW + 10 * DAY }], OTHER));
check('PermitBatch of two tokens, one unlimited, to an unknown contract → Review carefully, one row per token', r.verdict === 'REVIEW' && r.grants?.length === 2 && r.grants[0].text.includes('spend 5 USDC') && r.grants[1].text.includes('spend unlimited WETH') && has(r, 'medium', /^unlimited WETH allowance to contract/), show(r));

/* ---------- transfer-from permits ---------- */
r = await sign(transfer({ token: USDC, amount: '5000000' }, OTHER));
check('PermitTransferFrom of 5 USDC to a contract → Review carefully; "let 0x4444…4444 take up to 5 USDC from your wallet in one transfer, until …"', r.verdict === 'REVIEW' && r.grants?.[0]?.text === `Permit2: let 0x4444…4444 take up to 5 USDC from your wallet in one transfer, until ${when(NOW + 1800)}` && has(r, 'medium', /can be pulled from your wallet immediately/), show(r));
r = await sign(transfer([{ token: USDC, amount: '5000000' }, { token: WETH, amount: MAX256 }], OTHER));
check('PermitBatchTransferFrom (not read by 0.4.1) → two rows, the uint256 maximum as "any amount of WETH", Review carefully', r.verdict === 'REVIEW' && r.method === 'Permit2 transfer signature' && r.grants?.length === 2 && r.grants[1].text.startsWith('Permit2: let 0x4444…4444 take any amount of WETH from your wallet'), show(r));
r = await sign(transfer({ token: USDC, amount: '5000000' }, OTHER, NOW + 1800, { primaryType: 'PermitWitnessTransferFrom', witness: { recipient: LOOKALIKE } }));
check('PermitWitnessTransferFrom: "(with extra conditions set by the app)"; a look-alike recipient in the witness → Do not sign', r.verdict === 'DO_NOT_SIGN' && / \(with extra conditions set by the app\)$/.test(r.grants?.[0]?.text || ''), show(r));
r = await sign(transfer([{ token: USDC, amount: '1' }], EOA, NOW + 1800, { primaryType: 'PermitBatchWitnessTransferFrom', witness: { note: 'x' } }));
check('PermitBatchWitnessTransferFrom to a plain wallet → Do not sign', r.verdict === 'DO_NOT_SIGN' && r.grants?.length === 1, show(r));

/* ---------- a "Permit2" domain on another contract ---------- */
r = await sign(single({ vc: OTHER, spender: OTHER, amount: 1, expiration: NOW + 3600 }));
check('domain "Permit2" with a verifying contract that is not the canonical Permit2 → Review carefully, a clear warning and a details row, "Permit2-shaped"', r.verdict === 'REVIEW' && has(r, 'medium', /^This signature claims to be for Permit2, but its verifying contract 0x4444444444444444444444444444444444444444 is not the canonical Permit2 \(0x000000000022d473030f116ddee9f6b43ac78ba3\)/) && r.details?.[0]?.startsWith('verifying contract 0x4444') && r.method === 'Permit2-shaped signature' && r.grants[0].text.startsWith('Permit2-shaped: allow'), show(r));
r = await sign(single({ vc: OTHER, spender: ROUTER, amount: MAX160 }));
check('… even with the Universal Router as spender: not a Permit2 allowance, so no "known spender" relief and the GoPlus flag stands (Do not sign)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^spender 0x6ff5…9b43 is flagged/i) && !has(r, 'info', /Universal Router/), show(r));
r = await sign({ primaryType: 'Whatever', domain: domain(OTHER), message: { a: 1 } });
check('… and with an unknown primary type: Review carefully, the same warning', r.verdict === 'REVIEW' && has(r, 'medium', /claims to be for Permit2/) && r.details[0].startsWith('verifying contract'), show(r));

/* ---------- malformed ---------- */
for (const [name, typed] of [
  ['PermitSingle without details', { primaryType: 'PermitSingle', domain: domain(), message: { spender: OTHER, sigDeadline: '1' } }],
  ['PermitSingle with details as an array', { primaryType: 'PermitSingle', domain: domain(), message: { details: [], spender: OTHER, sigDeadline: '1' } }],
  ['PermitTransferFrom with permitted as a string', { primaryType: 'PermitTransferFrom', domain: domain(), message: { permitted: 'x', spender: OTHER, deadline: '1' } }],
]) {
  r = await sign(typed);
  check(`malformed (${name}) → Review carefully, never Looks safe`, r.verdict === 'REVIEW', show(r));
}

/* ---------- the overlay ---------- */
{
  const fs = await import('node:fs');
  const content = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
  check('content.js renders the plain-words sentence of a grant (g.text) when it has one', /g\.text \? h\('span', null, g\.text/.test(content));
}

console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} Permit2 checks passed`);
process.exit(failed ? 1 : 0);
