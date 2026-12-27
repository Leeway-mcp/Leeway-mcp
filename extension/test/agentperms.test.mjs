// Leeway Guard WP-2: agent permission signatures in plain words, through background.js with a mocked RPC. Offline.
//   1. Coinbase SpendPermission (SpendPermissionManager, server/src/onchainLimits.js): one sentence with the spender, the
//      allowance, the period and the end, the most it adds up to, and how to revoke; the rules (a plain-wallet spender
//      with unlimited, no end or more than 365 days → Do not sign; every permission at least Review carefully); the
//      typed data the server itself builds (onchainLimits.js typedData) reads with no "differs" line.
//   2. Permit2 to the x402 upto proxy (an x402 "upto" payment): the proxy named, witness.to shown and checked against
//      "never a payee" exactly where server/src/firewall.js refuses it (parity on classifyTypedData witnessTo).
//   3. The existing Permit2 rows for any other spender are unchanged (test/permit2.test.mjs covers them; one spot check).
// Usage: node test/agentperms.test.mjs
import { SANCTIONS } from '../lib/sanctions-list.js';
import { SPEND_PERMISSION, X402_UPTO_PROXY } from '../lib/payees-data.js';
import { uptoPayment, per } from '../lib/agentperms.js';
import * as OL from '../../server/src/onchainLimits.js';
import * as firewall from '../../server/src/firewall.js';
import * as payees from '../../server/src/payees.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const when = (t) => { const d = new Date(t * 1000).toISOString(); return Math.abs(t - NOW) <= 2 * DAY ? `${d.slice(0, 10)} ${d.slice(11, 16)} UTC` : d.slice(0, 10); };
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const UPTO = '0x4020A4f3b7b90cCA423B9fabCc0CE57C6C240002';
const FROM = '0x' + '1'.repeat(40);
const AGENT = '0x' + '2'.repeat(40); // a plain wallet: the agent's key
const APP = '0x' + '3'.repeat(40); // a contract spender
const PAYEE = '0x' + '4'.repeat(40);
const FACILITATOR = '0x' + '8'.repeat(40);
const KNOWN = '0x9f3a' + 'a'.repeat(32) + '4e21';
const LOOKALIKE = '0x9f3a' + 'b'.repeat(32) + '4e21';
const LISTED = SANCTIONS.addresses[0];
const low = (n) => '0x' + n.toString(16).padStart(40, '0');
const U160 = 2n ** 160n - 1n, U48 = 2n ** 48n - 1n;

/* ---------- the pins are the server's ---------- */
check("the SpendPermissionManager, its domain and struct are the server's (onchainLimits.js)", SPEND_PERMISSION.manager === OL.SPEND_PERMISSION_MANAGER.toLowerCase() && SPEND_PERMISSION.type === OL.SPEND_PERMISSION_TYPE && SPEND_PERMISSION.name === OL.domain(8453).name && SPEND_PERMISSION.version === OL.domain(8453).version);
check("the x402 upto proxy is the server's (payees.js X402_UPTO_PROXY)", X402_UPTO_PROXY === payees.X402_UPTO_PROXY.toLowerCase());
check('periods in words', per(DAY) === 'per day' && per(3600) === 'per hour' && per(7 * DAY) === 'per week' && per(3 * DAY) === 'every 3 days' && per(5400) === 'every 90 minutes' && per(45) === 'every 45 seconds');

/* ---------- background.js with a mocked RPC ---------- */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const EOAS = new Set([AGENT, LOOKALIKE, KNOWN, PAYEE].map((a) => a.toLowerCase()));
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (!s.includes('publicnode.com')) return json(s.includes('gopluslabs') ? { code: 1, result: {} } : {});
  const { method, params } = JSON.parse(init.body);
  if (method === 'eth_getCode') return ok(EOAS.has(String(params[0]).toLowerCase()) ? '0x' : '0x6080');
  if (method === 'eth_call' && String(params[0].to).toLowerCase() === USDC.toLowerCase()) {
    const d = String(params[0].data);
    if (d === '0x18160ddd') return ok('0x' + (10n ** 15n).toString(16).padStart(64, '0'));
    if (d.startsWith('0x70a08231')) return ok('0x' + (1000n * 10n ** 6n).toString(16).padStart(64, '0'));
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
const sign = (typed) => send({ type: 'analyze', payload: { kind: 'typed', chainId: '0x2105', origin: 'https://agent.example', from: FROM, typed: JSON.stringify(typed) } });
const show = (r) => `${r.verdict} · ${r.method} · ${(r.grants || []).map((g) => g.text).join(' | ')} · ${JSON.stringify((r.warnings || []).map((w) => `${w.severity}: ${w.message}`))}${r.details ? ` · ${JSON.stringify(r.details)}` : ''}`;
const has = (r, sev, re) => (r.warnings || []).some((w) => w.severity === sev && re.test(w.message));

/* ---------- 1. SpendPermission ---------- */
const START = Math.floor(NOW / DAY) * DAY; // UTC midnight, as Leeway aligns it
// the typed data exactly as the server builds it (onchainLimits.js typedData, json: true): Leeway's own permit.html flow
const leeway = (o = {}) => OL.typedData(OL.buildPermission({ account: FROM, spender: AGENT, token: USDC, allowance: 50_000_000n, period: DAY, start: START, end: START + 7 * DAY, ...o }), 8453, { json: true });
const raw = (m = {}, d = {}) => ({ types: { SpendPermission: SPEND_PERMISSION.fields }, primaryType: 'SpendPermission', domain: { name: 'Spend Permission Manager', version: '1', chainId: 8453, verifyingContract: OL.SPEND_PERMISSION_MANAGER, ...d }, message: { account: FROM, spender: AGENT, token: USDC, allowance: '50000000', period: DAY, start: START, end: START + 7 * DAY, salt: '0', extraData: '0x', ...m } });

let r = await sign(leeway());
console.log('  Leeway agent permission:', show(r));
check("Leeway's own SpendPermission (50 USDC per day for 7 days to the agent's key) → Review carefully, one sentence with spender, allowance, period, end, total and revoke", r.verdict === 'REVIEW' && r.grants?.[0]?.text === `Spend permission: let 0x2222…2222 spend up to 50 USDC per day from your wallet until ${when(START + 7 * DAY)}, without asking you again; at most 350 USDC in total over 7 periods. You can revoke it before then (SpendPermissionManager revoke, from this wallet)`, show(r));
check('… named as a Coinbase SpendPermissionManager permission, not "unrecognised"', r.method === 'Spend permission · Coinbase SpendPermissionManager' && !has(r, 'medium', /unrecognised/), show(r));
check('… the typed data the server builds reads with no "differs" or "not valid" line', !has(r, 'medium', /differ|not valid|not Coinbase|not the connected/), show(r));
check('… the plain-wallet spender is an information line (an agent key), the floor line asks to trust it', has(r, 'info', /^the spender 0x2222…2222 is a plain wallet \(an agent's key, for example\)/) && has(r, 'medium', /^0x2222…2222 could spend up to 50 USDC per day until .*: sign only for an agent or app you trust$/), show(r));
check('… a one-sentence summary, the user decides, never "safe"', /^An agent spend permission: 0x2222…2222 may spend up to 50 USDC per day from your wallet until .*\. You decide whether you trust it\.$/.test(r.summary) && !/\bsafe\b/i.test(JSON.stringify(r)), r.summary);
check('… the spender, the account and the token in full in the details', r.details?.[0] === `spender: ${AGENT}` && r.details?.[1] === `account: ${FROM}` && /\(USDC on base\)$/.test(r.details?.[2]), JSON.stringify(r.details));

r = await sign(leeway({ allowance: U160 }));
check('an unlimited allowance to a plain wallet → Do not sign', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^unlimited USDC to a plain wallet 0x2222…2222 until .*: whoever holds that one key can keep taking it$/) && /spend unlimited USDC from your wallet until /.test(r.grants[0].text) && /no real limit/.test(r.summary), show(r));
r = await sign(leeway({ end: Number(U48) }));
check('no end date (end = type(uint48).max) to a plain wallet → Do not sign', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /to a plain wallet 0x2222…2222 with no end date/) && / with no end date, without asking you again\./.test(r.grants[0].text), show(r));
r = await sign(leeway({ end: START + 400 * DAY }));
check('400 days to a plain wallet → Do not sign ("for 400 days")', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^50 USDC per day to a plain wallet 0x2222…2222 for (399|400) days/), show(r));
r = await sign(leeway({ end: START + 60 * DAY }));
check('60 days to a plain wallet → Review carefully, "stays valid for 60 days"', r.verdict === 'REVIEW' && has(r, 'medium', /^the spend permission stays valid for (59|60) days$/), show(r));
r = await sign(leeway({ spender: APP, allowance: U160 }));
check('an unlimited allowance to a contract → Review carefully, its own line', r.verdict === 'REVIEW' && has(r, 'medium', /^unlimited USDC spend permission to 0x3333…3333$/), show(r));
r = await sign(leeway({ spender: APP, end: Number(U48) }));
check('no end date to a contract → Review carefully, "has no end date"', r.verdict === 'REVIEW' && has(r, 'medium', /^the spend permission has no end date$/), show(r));
r = await sign(leeway({ period: 3600, allowance: 1_000_000n, end: START + DAY }));
check('1 USDC per hour for a day → "per hour", the total in periods', r.verdict === 'REVIEW' && /spend up to 1 USDC per hour from your wallet until .*; at most \d+ USDC in total over \d+ periods/.test(r.grants[0].text), show(r));
r = await sign(leeway({ start: START + 2 * DAY, end: START + 9 * DAY }));
check('a permission that starts later → "from … until …", an information line, 7 periods', /spend up to 50 USDC per day from your wallet from .* until .*; at most 350 USDC in total over 7 periods/.test(r.grants[0].text) && has(r, 'info', /^the permission starts on /), show(r));
r = await sign(leeway({ token: OL.NATIVE_TOKEN, allowance: 10n ** 16n }));
check('the native coin (ERC-7528 0xEeee…) → "0.01 ETH", named as the native coin, no unpinned-token line', /spend up to 0\.01 ETH per day/.test(r.grants[0].text) && !has(r, 'medium', /not one of the stablecoins/) && /\(native coin\)$/.test(r.details[2]), show(r));
r = await sign(raw({ token: '0x' + '7'.repeat(40) }));
check('a token that is not pinned → Review carefully, its own line', r.verdict === 'REVIEW' && has(r, 'medium', /not one of the stablecoins Leeway pins for payments on chain id 8453/), show(r));

r = await sign(raw({}, { verifyingContract: APP }));
check('a SpendPermission on another verifying contract → Review carefully, "not Coinbase\'s SpendPermissionManager"', r.verdict === 'REVIEW' && has(r, 'medium', /verifying contract 0x3333333333333333333333333333333333333333 is not Coinbase's SpendPermissionManager \(0xf85210b21cc50302f477ba56686d2019dc9b67ad\)/) && /not the SpendPermissionManager/.test(r.method), show(r));
r = await sign(raw({ account: '0x' + '9'.repeat(40) }));
check('a permission for another account → its own line', has(r, 'medium', /^the permission is for the account 0x9999…9999, not the connected account$/), show(r));
r = await sign(raw({ allowance: '0' }));
check('a zero allowance → "not valid as written", never Looks safe', r.verdict === 'REVIEW' && has(r, 'medium', /not valid as written \(zero allowance\)/), show(r));
r = await sign(raw({ start: START + DAY, end: START }));
check('it ends before it starts → "not valid as written"', has(r, 'medium', /it ends before it starts/), show(r));
r = await sign(raw({ allowance: (U160 + 1n).toString() }));
check('an allowance above uint160 → "out of range"', has(r, 'medium', /allowance out of range/), show(r));
r = await sign(raw({ extraData: '0x1234' }));
check('extra data → its own line', has(r, 'medium', /carries extra data \(extraData\) Guard does not read/), show(r));
r = await sign({ ...raw(), types: { SpendPermission: SPEND_PERMISSION.fields.filter((f) => f.name !== 'end') } });
check('signed fields that differ from the struct → its own line', has(r, 'medium', /signed fields differ from the SpendPermission struct/), show(r));
r = await sign(raw({ start: START - 30 * DAY, end: START - DAY }));
check('a permission that already ended → its own line', has(r, 'medium', /^the permission ended at /), show(r));

r = await sign(leeway({ spender: LOOKALIKE }));
check('a look-alike spender → Do not sign, the look-alike line first', r.verdict === 'DO_NOT_SIGN' && /^Look-alike address: 0x9f3a…bbbbbb…4e21/.test(r.warnings[0].message), show(r));
r = await sign(raw({ spender: LISTED }));
check('a sanctioned spender → Do not sign, the sanctions line first', r.verdict === 'DO_NOT_SIGN' && /^Sanctioned address/.test(r.warnings[0].message), show(r));
r = await sign(leeway({ spender: APP }));
check('the spender is offered to the memory of counterparties', JSON.stringify(r.counterparties) === JSON.stringify([APP.toLowerCase()]), JSON.stringify(r.counterparties));

/* ---------- 2. Permit2 to the x402 upto proxy ---------- */
// the typed data as leeway-mcp signs an x402 upto payment (server/src/execute.js UPTO_TYPES)
const UPTO_TYPES = {
  PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'Witness' }],
  TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
  Witness: [{ name: 'to', type: 'address' }, { name: 'facilitator', type: 'address' }, { name: 'validAfter', type: 'uint256' }],
};
const upto = ({ to = PAYEE, amount = '500000', deadline = NOW + 300, validAfter = NOW - 30, spender = UPTO, vc = PERMIT2, name = 'Permit2', pt = 'PermitWitnessTransferFrom', types = UPTO_TYPES } = {}) => ({
  types, primaryType: pt, domain: { name, chainId: 8453, verifyingContract: vc },
  message: { permitted: { token: USDC, amount: String(amount) }, spender, nonce: '123', deadline: String(deadline), witness: { to, facilitator: FACILITATOR, validAfter: String(validAfter) } },
});
r = await sign(upto());
console.log('  x402 upto payment:', show(r));
check('an x402 upto payment (0.50 USDC max, 5 minutes) → Review carefully, the proxy named, witness.to as the recipient', r.verdict === 'REVIEW' && r.grants?.[0]?.text === `x402 upto payment: let the x402 upto proxy (0x4020…0002) pay up to 0.5 USDC from your wallet to 0x4444…4444 (witness.to), once, until ${when(NOW + 300)}`, show(r));
check('… named in the method, with no "spender Guard does not know" and no "pulled immediately" line', r.method === 'x402 upto payment (Permit2 witness transfer)' && !has(r, 'medium', /spender Guard does not know|pulled from your wallet immediately/), show(r));
check('… the floor line and the facilitator line', has(r, 'medium', /^the x402 upto proxy \(0x4020…0002\) can pay up to 0\.5 USDC from your wallet to 0x4444…4444, once: Guard cannot tell whether 0x4444…4444 is who you mean to pay$/) && has(r, 'info', /^the facilitator 0x8888…8888 submits the payment/), show(r));
check('… a one-sentence summary, the user decides', r.summary === 'An x402 upto payment: at most 0.5 USDC to 0x4444…4444, once. You decide whether this is who you mean to pay.', r.summary);
check('… the full recipient and facilitator in the details', r.details?.includes(`pay to (witness.to): ${PAYEE}`) && r.details?.includes(`facilitator: ${FACILITATOR}`), JSON.stringify(r.details));
check('… witness.to is offered to the memory of counterparties (with the proxy)', r.counterparties?.includes(PAYEE) && r.counterparties?.includes(UPTO.toLowerCase()), JSON.stringify(r.counterparties));
for (const [name, to, re] of [
  ['0x…0064', low(0x64), /This x402 upto payment goes to the reserved low address 0x0{38}64/],
  ['0x…dEaD', '0x000000000000000000000000000000000000dEaD', /goes to the burn address 0x000000000000000000000000000000000000dEaD/],
  ['the USDC contract', USDC, /goes to the USDC token contract on base/],
  ['Permit2', PERMIT2, /goes to Permit2 \(/],
  ['the upto proxy itself', UPTO, /goes to the x402 upto proxy/],
]) {
  r = await sign(upto({ to }));
  check(`an x402 upto payment to ${name} → Do not sign`, r.verdict === 'DO_NOT_SIGN' && has(r, 'high', re), show(r));
}
r = await sign(upto({ to: LOOKALIKE }));
check('an x402 upto payment to a look-alike → Do not sign, the look-alike line first', r.verdict === 'DO_NOT_SIGN' && /^Look-alike address/.test(r.warnings[0].message), show(r));
r = await sign(upto({ to: LISTED }));
check('an x402 upto payment to a sanctioned address → Do not sign', r.verdict === 'DO_NOT_SIGN' && /^Sanctioned address/.test(r.warnings[0].message), show(r));
r = await sign(upto({ deadline: NOW + 7200 }));
check('an x402 upto payment valid 2 hours → its own line', r.verdict === 'REVIEW' && has(r, 'medium', /payment stays valid until .*: longer than 1 hour/), show(r));
r = await sign(upto({ validAfter: NOW + 3600 }));
check('a witness.validAfter an hour ahead → its own line', has(r, 'medium', /only becomes valid from .* \(witness\.validAfter in the future\)/), show(r));
r = await sign(upto({ to: '0x12' }));
check('an unreadable witness.to → its own line, Review carefully', r.verdict === 'REVIEW' && has(r, 'medium', /names no readable recipient \(witness\.to\)/), show(r));
r = await sign(upto({ types: { ...UPTO_TYPES, Witness: [{ name: 'facilitator', type: 'address' }, { name: 'validAfter', type: 'uint256' }] } }));
check('a Witness type that does not declare `to` → its own line', has(r, 'medium', /witness\.to\) is not declared as an address in the signed types/), show(r));
r = await sign(upto({ amount: (2n ** 160n - 1n).toString() }));
check('an unlimited upto maximum → "any amount of", the unlimited line stays', /pay any amount of USDC/.test(r.grants[0].text) && has(r, 'medium', /^unlimited USDC allowance to contract 0x4020…0002$/), show(r));
r = await sign(upto({ vc: APP, to: low(0x64) }));
check('a "Permit2" domain on another contract with the upto proxy and a burn witness.to → Do not sign (as the server refuses it)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /x402 upto payment goes to the reserved low address/) && has(r, 'medium', /claims to be for Permit2/), show(r));
r = await sign(upto({ vc: APP }));
check('… and with a plain witness.to: not named as an upto payment, the unknown-spender lines stay (Review carefully)', r.verdict === 'REVIEW' && has(r, 'medium', /spender Guard does not know/) && !/x402 upto/.test(r.method), show(r));
r = await sign(upto({ spender: APP }));
check('a witness transfer to any other spender is unchanged ("with extra conditions set by the app", unknown spender)', r.verdict === 'REVIEW' && / \(with extra conditions set by the app\)$/.test(r.grants[0].text) && has(r, 'medium', /spender Guard does not know/), show(r));

// parity: Guard reads witness.to where the server does, and marks Do not sign exactly where the server refuses
for (const [name, typed] of [['plain', upto()], ['burn', upto({ to: low(0x64) })], ['USDC', upto({ to: USDC })], ['not an address', upto({ to: '0x12' })], ['mixed case', upto({ to: '0x' + 'AbCd'.repeat(10) })], ['other spender, burn', upto({ spender: APP, to: low(1) })], ['shaped domain, burn', upto({ vc: APP, to: low(1) })]]) {
  const s = firewall.classifyTypedData(typed, 8453);
  const payee = s.witnessTo && s.grants.some((g) => g.spender === UPTO.toLowerCase()) ? s.witnessTo : null;
  const refused = payee ? payees.neverAPayee('base', payee) : null;
  const u = uptoPayment(typed);
  r = await sign(typed);
  const guardNever = (r.warnings || []).some((w) => w.severity === 'high' && /x402 upto payment goes to/.test(w.message));
  check(`parity · upto ${name}: witness.to ${payee ?? 'not read'} as the server, never a payee ${refused ? 'yes' : 'no'}`, (u?.payTo ?? null) === (payee ?? null) && guardNever === Boolean(refused), `server ${payee} ${refused?.kind} · guard ${u?.payTo} ${guardNever} · ${show(r)}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
