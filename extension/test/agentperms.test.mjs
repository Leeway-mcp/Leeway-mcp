import './webcrypto.mjs';
// Leeway Guard WP-2: agent permission signatures in plain words, through background.js with a mocked RPC. Offline.
//   1. Coinbase SpendPermission (SpendPermissionManager, server/src/onchainLimits.js): one sentence with the spender, the
//      allowance, the period and the end, the most it adds up to, and how to revoke; the rules (no limit in effect, or
//      one period able to empty a balance above 0, for any spender → Do not sign; a plain-wallet, EIP-7702 or unreadable
//      spender at SP_USD_LIMITS in a pinned stablecoin, or in an unknown token with no balance to compare → Do not sign;
//      one horizon, min(end, 1 year), for every permission; a failed read → "Could not check"; every permission at least
//      Review carefully); numbers read as the firewall reads them (unreadable → Do not sign); the typed data the server
//      itself builds (onchainLimits.js typedData) reads with no "differs" line.
//   2. Permit2 to the x402 upto proxy (an x402 "upto" payment): the proxy named, witness.to shown and checked against
//      "never a payee" exactly where server/src/firewall.js refuses it (parity on classifyTypedData witnessTo).
//   3. The existing Permit2 rows for any other spender are unchanged (test/permit2.test.mjs covers them; one spot check).
// Usage: node test/agentperms.test.mjs
import { SANCTIONS } from '../lib/sanctions-list.js';
import { SPEND_PERMISSION, X402_UPTO_PROXY } from '../lib/payees-data.js';
import { uptoPayment, per, SP_USD_LIMITS, SP_UNIT_CAPS } from '../lib/agentperms.js';
import * as OL from '../../server/src/onchainLimits.js';
import * as firewall from '../../server/src/firewall.js';
import * as payees from '../../server/src/payees.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const when = (t) => { const d = new Date(t * 1000).toISOString(); return Math.abs(t - NOW) <= 2 * DAY ? `${d.slice(0, 10)} ${d.slice(11, 16)} UTC` : `${d.slice(0, 10)} UTC`; };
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
const D7702 = '0x' + 'e'.repeat(40); // an EIP-7702 delegated account: code 0xef0100 ‖ delegate
const NOREAD = '0x' + '5'.repeat(40); // eth_getCode fails for it
const FOO = '0x' + '7'.repeat(40); // a token that is not pinned
const WETH = '0x4200000000000000000000000000000000000006'; // a token the server knows (onchain.js TOKENS), not pinned
const CBBTC = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf'; // another, 8 decimals
// the mocked chain: the account's balance per token (base units; 'fail' = the call errors), and an outage of every call
const BAL = { [USDC.toLowerCase()]: 1000n * 10n ** 6n };
let OUTAGE = false;
const setBal = (token, v) => { BAL[token.toLowerCase()] = v; };
const low = (n) => '0x' + n.toString(16).padStart(40, '0');
const U160 = 2n ** 160n - 1n, U48 = 2n ** 48n - 1n;

/* ---------- the pins are the server's ---------- */
check("the SpendPermissionManager, its domain and struct are the server's (onchainLimits.js)", SPEND_PERMISSION.manager === OL.SPEND_PERMISSION_MANAGER.toLowerCase() && SPEND_PERMISSION.type === OL.SPEND_PERMISSION_TYPE && SPEND_PERMISSION.name === OL.domain(8453).name && SPEND_PERMISSION.version === OL.domain(8453).version);
check("the x402 upto proxy is the server's (payees.js X402_UPTO_PROXY)", X402_UPTO_PROXY === payees.X402_UPTO_PROXY.toLowerCase());
check('periods in words', per(DAY) === 'per day' && per(3600) === 'per hour' && per(7 * DAY) === 'per week' && per(3 * DAY) === 'every 3 days' && per(5400) === 'every 90 minutes' && per(45) === 'every 45 seconds');
check('periods in words: one second and one minute in the singular (review N3)', per(1) === 'every second' && per(60) === 'every minute' && per(120) === 'every 2 minutes', `${per(1)} · ${per(60)}`);

/* ---------- background.js with a mocked RPC ---------- */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const EOAS = new Set([AGENT, LOOKALIKE, KNOWN, PAYEE].map((a) => a.toLowerCase()));
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (!s.includes('publicnode.com')) return json(s.includes('gopluslabs') ? { code: 1, result: {} } : {});
  if (OUTAGE) return json({ error: 'rate limited' }, 429);
  const { method, params } = JSON.parse(init.body);
  if (method === 'eth_call' && String(params[0].data).startsWith('0x70a08231')) {
    const b = BAL[String(params[0].to).toLowerCase()];
    if (b === 'fail') return json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } });
    if (b != null) return ok('0x' + b.toString(16).padStart(64, '0'));
  }
  if (method === 'eth_getBalance' && BAL.native != null) {
    if (BAL.native === 'fail') return json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'upstream unavailable' } });
    return ok('0x' + BAL.native.toString(16));
  }
  if (method === 'eth_getCode') {
    const a = String(params[0]).toLowerCase();
    if (a === NOREAD) return json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'upstream unavailable' } });
    if (a === D7702) return ok('0xef0100' + '6'.repeat(40));
    return ok(EOAS.has(a) ? '0x' : '0x6080');
  }
  if (method === 'eth_call' && String(params[0].to).toLowerCase() === USDC.toLowerCase()) {
    const d = String(params[0].data);
    if (d === '0x18160ddd') return ok('0x' + (10n ** 15n).toString(16).padStart(64, '0'));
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
check('an unlimited allowance to a plain wallet → Do not sign, the reason in plain words', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^unlimited USDC to a plain wallet 0x2222…2222: a spend permission is meant to set a limit, and this one sets none, whoever the spender is$/) && /spend unlimited USDC from your wallet until /.test(r.grants[0].text) && /no limit in effect: 0x2222…2222 could take all the USDC in this account/.test(r.summary), show(r));
r = await sign(leeway({ end: Number(U48) }));
check('no end date, 50 USDC a day to a plain wallet, balance 1000 → Review carefully (R2: the horizon total alone is never Do not sign), "more than the balance" and "no end date" lines', r.verdict === 'REVIEW' && has(r, 'medium', /^it adds up to more than the account's balance \(1000 USDC\) within its first year$/) && has(r, 'medium', /^the spend permission has no end date$/) && / with no end date, without asking you again; at most 18300 USDC in total over 366 periods in its first year\./.test(r.grants[0].text), show(r));
r = await sign(leeway({ end: START + 400 * DAY }));
check('400 days of 50 USDC to a plain wallet → Review carefully, added up over its first year (18300 USDC), never "no real limit"', r.verdict === 'REVIEW' && /at most 18300 USDC in total over 366 periods in its first year/.test(r.grants[0].text) && !/no real limit/.test(JSON.stringify(r)), show(r));
r = await sign(leeway({ end: START + 60 * DAY }));
check('60 days of 50 USDC to a plain wallet → Review carefully: 3000 USDC is more than the balance (a line), "stays valid for 60 days" kept', r.verdict === 'REVIEW' && has(r, 'medium', /^it adds up to more than the account's balance \(1000 USDC\)$/) && has(r, 'medium', /^the spend permission stays valid for (59|60) days$/), show(r));
r = await sign(leeway({ end: START + 14 * DAY }));
check('14 days of 50 USDC to a plain wallet (700 USDC, below the balance) → Review carefully, the total in the floor line', r.verdict === 'REVIEW' && has(r, 'medium', /could spend up to 50 USDC per day until .*, at most 700 USDC in total over 14 periods: sign only for an agent or app you trust$/), show(r));
r = await sign(leeway({ spender: APP, allowance: U160 }));
check('an unlimited allowance to a contract → Do not sign as well (review S2 a: a drainer only needs a forwarder)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^unlimited USDC to the contract 0x3333…3333: a spend permission is meant to set a limit/), show(r));
r = await sign(leeway({ spender: APP, end: Number(U48) }));
check('no end date, 50 USDC a day to a contract → Review carefully, "has no end date"', r.verdict === 'REVIEW' && has(r, 'medium', /^the spend permission has no end date$/), show(r));
r = await sign(leeway({ period: 3600, allowance: 1_000_000n, end: START + DAY }));
check('1 USDC per hour for a day → "per hour", the total in periods', r.verdict === 'REVIEW' && /spend up to 1 USDC per hour from your wallet until .*; at most \d+ USDC in total over \d+ periods/.test(r.grants[0].text), show(r));
r = await sign(leeway({ start: START + 2 * DAY, end: START + 9 * DAY }));
check('a permission that starts later → "from … until …", an information line, 7 periods', /spend up to 50 USDC per day from your wallet from .* until .*; at most 350 USDC in total over 7 periods/.test(r.grants[0].text) && has(r, 'info', /^the permission starts on /), show(r));
r = await sign(leeway({ token: OL.NATIVE_TOKEN, allowance: 10n ** 16n }));
check('the native coin (ERC-7528 0xEeee…) → "0.01 ETH", named as the native coin, no unpinned-token line', /spend up to 0\.01 ETH per day/.test(r.grants[0].text) && !has(r, 'medium', /not one of the stablecoins/) && /\(native coin\)$/.test(r.details[2]), show(r));
r = await sign(raw({ token: FOO }));
check('a token that is not pinned, to a plain wallet, no balance readable → Do not sign, its own line, the token marked unverified', r.verdict === 'DO_NOT_SIGN' && has(r, 'medium', /not one of the stablecoins Leeway pins for payments on chain id 8453/) && has(r, 'high', /a token Guard does not know, and Guard could not read the balance/) && /base units of unverified token 0x7777…7777 per day/.test(r.grants[0].text), show(r));
r = await sign(raw({ token: FOO, spender: APP }));
check('R3: … the same unknown token to a contract, no balance readable → Do not sign (any spender: nothing bounds it)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^0x3333…3333 is a contract, unverified token 0x7777…7777 is a token Guard does not know, and Guard could not read the balance/), show(r));
setBal(FOO, 10n ** 30n);
r = await sign(raw({ token: FOO, spender: APP }));
check('R3: … with a balance one period cannot empty → Review carefully, its own line', r.verdict === 'REVIEW' && has(r, 'medium', /not one of the stablecoins/), show(r));
delete BAL[FOO];

r = await sign(raw({}, { verifyingContract: APP }));
check('a SpendPermission on another verifying contract → Review carefully, "not Coinbase\'s SpendPermissionManager"', r.verdict === 'REVIEW' && has(r, 'medium', /verifying contract 0x3333333333333333333333333333333333333333 is not Coinbase's SpendPermissionManager \(0xf85210b21cc50302f477ba56686d2019dc9b67ad\)/) && /not the SpendPermissionManager/.test(r.method), show(r));
r = await sign(raw({ account: '0x' + '9'.repeat(40) }));
check('a permission for another account → its own line', has(r, 'medium', /^the permission is for the account 0x9999…9999, not the connected account$/), show(r));
r = await sign(raw({ allowance: '0' }));
check('a zero allowance → "not valid as written", never Looks safe', r.verdict === 'REVIEW' && has(r, 'medium', /not valid as written \(zero allowance\)/), show(r));
r = await sign(raw({ start: START + DAY, end: START }));
check('it ends before it starts → "not valid as written"', has(r, 'medium', /it ends before it starts/), show(r));
r = await sign(raw({ allowance: (U160 + 1n).toString() }));
check('an allowance above uint160 → unreadable, Do not sign (review S1)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^Guard cannot read how much this permission allows \(allowance: 1461501637330902918203684832716283019655932542976\): it is not a whole number from 0 to 2\^160 - 1/), show(r));
for (const [name, allowance] of [['-1', '-1'], ['1e6', '1e6'], ['1.5', '1.5'], ['a JSON number above 2^53', 1e30], ['" 50"', ' 50'], ['050', '050']]) {
  r = await sign(raw({ allowance }));
  check(`an allowance of ${name} → unreadable, Do not sign (review S1)`, r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^Guard cannot read how much this permission allows/) && /an unreadable amount of USDC/.test(r.grants[0].text), show(r));
}
r = await sign(raw({ spender: '0x12' }));
check('an unreadable spender → Do not sign', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^Guard cannot read who could spend \(spender: 0x12\)/), show(r));
r = await sign(raw({ period: '-86400' }));
check('an unreadable period → "not valid as written", never Looks safe', r.verdict !== 'SAFE_TO_SIGN' && has(r, 'medium', /period unreadable or out of range/), show(r));
r = await sign(raw({ extraData: '0x1234' }));
check('extra data → its own line', has(r, 'medium', /carries extra data \(extraData\) Guard does not read/), show(r));
r = await sign({ ...raw(), types: { SpendPermission: SPEND_PERMISSION.fields.filter((f) => f.name !== 'end') } });
check('signed fields that differ from the struct → its own line', has(r, 'medium', /signed fields differ from the SpendPermission struct/), show(r));
r = await sign(raw({ start: START - 30 * DAY, end: START - DAY }));
check('a permission that already ended → Review carefully, "expired: no limit in effect", no floor line', r.verdict === 'REVIEW' && has(r, 'medium', /^expired: no limit in effect, because the permission ended at /) && !has(r, 'medium', /sign only for an agent/) && /^This spend permission has expired/.test(r.summary), show(r));

r = await sign(leeway({ spender: LOOKALIKE }));
check('a look-alike spender → Do not sign, the look-alike line first', r.verdict === 'DO_NOT_SIGN' && /^Look-alike address: 0x9f3a…bbbbbb…4e21/.test(r.warnings[0].message), show(r));
r = await sign(raw({ spender: LISTED }));
check('a sanctioned spender → Do not sign, the sanctions line first', r.verdict === 'DO_NOT_SIGN' && /^Sanctioned address/.test(r.warnings[0].message), show(r));
r = await sign(leeway({ spender: APP }));
check('the spender is offered to the memory of counterparties', JSON.stringify(r.counterparties) === JSON.stringify([APP.toLowerCase()]), JSON.stringify(r.counterparties));

/* ---------- 1b. the review's SpendPermission repros (S2 a–h) ---------- */
// (b) an EIP-7702 delegated account: its own key still signs, so it counts as a plain wallet
r = await sign(raw({ spender: D7702, allowance: U160.toString(), end: U48.toString() }));
check('S2 b: unlimited, no end, to an EIP-7702 delegated account → Do not sign', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /to an EIP-7702 delegated account 0xeeee…eeee with no end date/) && r.grants[0].spender_is_contract === false, show(r));
r = await sign(raw({ spender: D7702, allowance: '20000000000' }));
check('S2 b: 20000 USDC a day to an EIP-7702 account → Do not sign (one period empties the 1000 USDC balance)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /to an EIP-7702 delegated account 0xeeee…eeee: at least the account's whole balance/), show(r));
setBal(USDC, 10n ** 12n * 10n ** 6n);
r = await sign(raw({ spender: D7702, allowance: '20000000000' }));
check('S2 b: … with a balance it cannot empty → still Do not sign (as a plain wallet: one period at SP_USD_LIMITS)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^0xeeee…eeee is an EIP-7702 delegated account, and it could take 20000 USDC in a single period: \$10,000 or more to a single key/), show(r));
setBal(USDC, 1000n * 10n ** 6n);
r = await sign(raw({ spender: D7702 }));
check('S2 b: 50 USDC a day for 7 days to an EIP-7702 account → Review carefully, named as such', r.verdict === 'REVIEW' && has(r, 'info', /^the spender 0xeeee…eeee is an EIP-7702 delegated account \(its own key still signs\): whoever holds that key/), show(r));
// (c) the spender's code cannot be read: an RPC failure, or a chain Guard has no RPC for
r = await sign(raw({ spender: NOREAD, allowance: '20000000000' }));
check('S2 c: the RPC fails for the spender → "Could not check (code unreadable)", the plain-wallet rule applies (Do not sign at 20000 USDC a day)', r.verdict === 'DO_NOT_SIGN' && has(r, 'medium', /^Could not check \(code unreadable\): Guard could not tell whether 0x5555…5555 is a contract, so it is treated as a plain wallet$/) && r.grants[0].spender_is_contract === null, show(r));
r = await sign(raw({ spender: NOREAD }));
check('S2 c: … with 350 USDC in total → Review carefully, the "Could not check" line kept', r.verdict === 'REVIEW' && has(r, 'medium', /^Could not check \(code unreadable\)/), show(r));
r = await sign(raw({ allowance: U160.toString(), end: U48.toString() }, { chainId: 59144 }));
check('S2 c / N5: chain id 59144 (no RPC in Guard), wallet on Base → nothing read from Base, the chain named, Do not sign', r.verdict === 'DO_NOT_SIGN' && r.chain === null && has(r, 'medium', /^Guard has no RPC for chain id 59144: it read nothing from that chain/) && has(r, 'medium', /^Could not check \(code and balance unreadable: no RPC for this chain\)/) && has(r, 'medium', /names chain id 59144, but your wallet is on chain id 8453/), show(r));
r = await sign(raw({ spender: APP }, { chainId: 59144 }));
check('N5: 50 USDC a day for 7 days on chain 59144 → Do not sign (token not pinned there, no balance, spender unknown)', r.verdict === 'DO_NOT_SIGN' && /base units of unverified token 0x8335…2913/.test(r.grants[0].text), show(r));
// (d) a tiny period: the rate per day, not the period, decides
r = await sign(raw({ allowance: '1000000', period: 1, end: START + 30 * DAY }));
check('S2 d: 1 USDC every second for 30 days to a plain wallet → Do not sign, "every second"', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^up to 1 USDC every second to a plain wallet 0x2222…2222: that is 86400 USDC a day, at least the account's whole balance \(1000 USDC\) in one day/) && /up to 1 USDC every second from your wallet/.test(r.grants[0].text), show(r));
r = await sign(raw({ spender: APP, allowance: '1000000', period: 1, end: START + 30 * DAY }));
check('S2 d: … to a contract → Do not sign as well', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /to the contract 0x3333…3333: that is 86400 USDC a day/), show(r));
r = await sign(raw({ spender: APP, allowance: '1000000000', period: 60, end: START + 365 * DAY }));
check('S2 d: 1000 USDC every minute for 365 days → Do not sign, "every minute"', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^up to 1000 USDC every minute to the contract/), show(r));
// (e) a huge allowance below the unlimited mark: above the token's total supply (10^9 USDC in the mock)
for (const [name, allowance] of [['2^159 - 1', (2n ** 159n - 1n).toString()], ['10^30', (10n ** 30n).toString()]]) {
  r = await sign(raw({ spender: APP, allowance, period: 365 * DAY }));
  check(`S2 e: ${name} to a contract → Do not sign: more than the token's whole supply`, r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /that is more than the token's whole supply \(1000000000 USDC\), so in effect it sets no limit/), show(r));
}
// (f) SpendPermissionBatch: not defined on this branch (onchainLimits.js MANAGER_ABI has no batch call); stays Review
const batch = { types: { SpendPermissionBatch: [{ name: 'account', type: 'address' }, { name: 'period', type: 'uint48' }, { name: 'start', type: 'uint48' }, { name: 'end', type: 'uint48' }, { name: 'permissions', type: 'PermissionDetails[]' }], PermissionDetails: [{ name: 'spender', type: 'address' }, { name: 'token', type: 'address' }, { name: 'allowance', type: 'uint160' }, { name: 'salt', type: 'uint256' }, { name: 'extraData', type: 'bytes' }] }, primaryType: 'SpendPermissionBatch', domain: { name: 'Spend Permission Manager', version: '1', chainId: 8453, verifyingContract: OL.SPEND_PERMISSION_MANAGER }, message: { account: FROM, period: '86400', start: String(START), end: U48.toString(), permissions: [{ spender: AGENT, token: USDC, allowance: U160.toString(), salt: '1', extraData: '0x' }] } };
r = await sign(batch);
check('S2 f: SpendPermissionBatch (unconfirmed on this branch) → never Looks safe ("unrecognised", Review carefully)', r.verdict === 'REVIEW' && has(r, 'medium', /unrecognised signature type/), show(r));
// (g) a long life that adds up to little is not "no real limit"
r = await sign(raw({ allowance: '1000000', period: U48.toString(), end: START + 3650 * DAY }));
check('S2 g: 1 USDC every 2^48-1 seconds, ends in 10 years, plain wallet → Review carefully (1 USDC in total), no "no real limit"', r.verdict === 'REVIEW' && !/no real limit/.test(JSON.stringify(r)) && has(r, 'medium', /^the spend permission stays valid for (3649|3650) days$/), show(r));
// a subscription: a small amount a month with no end (end = type(uint48).max)
r = await sign(raw({ allowance: '10000000', period: 30 * DAY, end: U48.toString() }));
check('a subscription (10 USDC per 30 days, no end) to a plain wallet → Review carefully: 130 USDC in the first year, below the balance', r.verdict === 'REVIEW' && /at most 130 USDC in total over 13 periods in its first year/.test(r.grants[0].text) && has(r, 'medium', /^the spend permission has no end date$/), show(r));
// rounding: an amount below the token's smallest shown unit (N2)
r = await sign(raw({ token: OL.NATIVE_TOKEN, allowance: '1', spender: APP }));
check('N2: 1 wei a day of the native coin → "less than 0.000001 ETH", never "0"', /spend up to less than 0\.000001 ETH per day/.test(r.grants[0].text), show(r));
// N5: a chain id BigInt cannot parse no longer throws (was "Could not check")
r = await sign(raw({}, { chainId: '8453n' }));
check('N5: domain.chainId "8453n" → a card (not an error), the chain id named unreadable, nothing read', r.verdict === 'DO_NOT_SIGN' && r.chain === null && has(r, 'medium', /chain id \(8453n\) cannot be read/), show(r));

/* ---------- 1c. the review's round 2 SpendPermission repros (R2-S1), with the balance and the RPC varied ---------- */
const M1 = '1000000000000'; // 1,000,000 USDC
check('R2/R3: the absolute limits are one named constant ($10,000 a period, $50,000 over the horizon, a $500 floor for the balance rule)', SP_USD_LIMITS.plainWalletPerPeriod === 10_000 && SP_USD_LIMITS.plainWalletHorizon === 50_000 && SP_USD_LIMITS.balanceRuleFloor === 500 && Object.isFrozen(SP_USD_LIMITS));
// (a) a zero or unreadable balance never relaxes the verdict
for (const [name, bal] of [['1 USDC', 1_000_000n], ['0', 0n], ['unreadable', 'fail']]) {
  setBal(USDC, bal);
  r = await sign(raw({ allowance: M1, end: U48.toString() }));
  check(`R2 a: 1M USDC a day, no end, plain wallet, balance ${name} → Do not sign`, r.verdict === 'DO_NOT_SIGN' && (bal === 0n ? has(r, 'medium', /^the account's balance is 0 USDC: that does not make this permission any safer/) : true) && (bal === 'fail' ? has(r, 'medium', /^Could not check \(balance unreadable\)/) : true), show(r));
}
OUTAGE = true;
r = await sign(raw({ allowance: M1, end: U48.toString() }));
check('R2 a: 1M USDC a day, no end, every RPC call failing (429) → Do not sign, "Could not check (code and balance unreadable)"', r.verdict === 'DO_NOT_SIGN' && has(r, 'medium', /^Could not check \(code and balance unreadable\)/), show(r));
r = await sign(leeway());
check("R2 a: Leeway's own flow with every RPC call failing → Review carefully with \"Could not check\", never a silent Review, never Do not sign", r.verdict === 'REVIEW' && has(r, 'medium', /^Could not check \(code and balance unreadable\)/), show(r));
OUTAGE = false;
setBal(USDC, 1_000_000n);
r = await sign(raw({ spender: APP, allowance: M1, end: U48.toString() }));
check('R2 a: 1M USDC a day to a contract, balance 1 USDC → Do not sign (one period empties the account)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /at least the account's whole balance \(1 USDC\) in one period, whoever the spender is/), show(r));
setBal(USDC, 0n);
r = await sign(raw({ spender: APP, allowance: M1, end: U48.toString() }));
check('R3: … the same to a contract, balance 0 → Do not sign (the USD limits apply to every spender), "balance is 0" said', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^0x3333…3333 is a contract, and it could take 1000000 USDC in a single period: \$10,000 or more, without asking you again/) && has(r, 'medium', /^the account's balance is 0 USDC/), show(r));
// (b) one horizon for every permission: "no end" never reads better than an end
setBal(USDC, 1000n * 10n ** 6n);
const pair = async (o) => [await sign(raw({ ...o, end: U48.toString() })), await sign(raw({ ...o, end: START + 5 * 365 * DAY }))];
let [noEndR, fiveR] = await pair({ allowance: '1000000' });
check('R2 b: 1 USDC a day, balance 1000: no end and an end in 5 years read the same (Review, 366 periods in the first year)', noEndR.verdict === 'REVIEW' && fiveR.verdict === 'REVIEW' && /366 periods in its first year/.test(noEndR.grants[0].text) && /366 periods in its first year/.test(fiveR.grants[0].text), `${show(noEndR)} ## ${show(fiveR)}`);
[noEndR, fiveR] = await pair({ allowance: '200000000' });
check('R2 b: 200 USDC a day to a plain wallet: no end and an end in 5 years both Do not sign (73200 USDC in the first year ≥ $50,000)', noEndR.verdict === 'DO_NOT_SIGN' && fiveR.verdict === 'DO_NOT_SIGN' && has(noEndR, 'high', /could take 73200 USDC in total within its first year: \$50,000 or more/), `${show(noEndR)} ## ${show(fiveR)}`);
setBal(USDC, 10_000n * 10n ** 6n);
r = await sign(raw({ allowance: '1000000', end: '253402300799' }));
check('R2 b: 1 USDC a day ending 9999-12-31, balance 10000 → Review carefully, added up over one year (not 2912083 USDC)', r.verdict === 'REVIEW' && /at most 366 USDC in total over 366 periods in its first year/.test(r.grants[0].text), show(r));
// (c) normal budgets stay Review whatever the horizon total says
for (const bal of [200n, 300n, 1000n, 0n, 'fail']) {
  setBal(USDC, typeof bal === 'bigint' ? bal * 10n ** 6n : bal);
  r = await sign(leeway());
  check(`R2 c: Leeway's own flow (50 USDC a day × 7 days to the agent's key), balance ${bal} → Review carefully`, r.verdict === 'REVIEW', show(r));
  r = await sign(raw({ allowance: '10000000', period: 30 * DAY, end: U48.toString() }));
  check(`R2 c: a subscription (10 USDC per 30 days, no end), balance ${bal} → Review carefully`, r.verdict === 'REVIEW', show(r));
}
setBal(USDC, 200n * 10n ** 6n);
r = await sign(leeway());
check('R2 c: … at balance 200 the 350 USDC total is a line ("more than the account\'s balance"), not Do not sign', r.verdict === 'REVIEW' && has(r, 'medium', /^it adds up to more than the account's balance \(200 USDC\)$/), show(r));
setBal(USDC, 49n * 10n ** 6n);
r = await sign(leeway());
check('R3: Leeway\'s flow with a balance below one day\'s allowance (49 USDC) → Review carefully (below the $500 floor), with "one period can take the whole balance"', r.verdict === 'REVIEW' && has(r, 'medium', /^one period can take the whole balance \(49 USDC\): 50 USDC per day is at least everything in this account now$/), show(r));
setBal(USDC, 500n * 10n ** 6n);
r = await sign(raw({ spender: APP, allowance: '600000000' }));
check('R3: 600 USDC a day to a contract, balance 500 → Do not sign (one period empties the account, at or above the $500 floor)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /at least the account's whole balance \(500 USDC\) in one period/), show(r));
setBal(USDC, 400n * 10n ** 6n);
r = await sign(raw({ spender: APP, allowance: '499000000' }));
check('R3: 499 USDC a day to a contract, balance 400 → Review carefully (below the floor), the strong line', r.verdict === 'REVIEW' && has(r, 'medium', /^one period can take the whole balance \(400 USDC\)/), show(r));
setBal(FOO, 1n);
r = await sign(raw({ token: FOO, spender: APP }));
check('R3: an unknown token, balance 1 base unit, one period above it → Do not sign (no floor for tokens Guard cannot price)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /at least the account's whole balance \(1 base units of unverified token 0x7777…7777\) in one period/), show(r));
delete BAL[FOO];
setBal(WETH, 5n * 10n ** 15n);
r = await sign(raw({ token: WETH, spender: APP, allowance: (10n ** 16n).toString() }));
check('R3: WETH (known, not priced) 0.01 a day, balance 0.005 → Do not sign (no floor)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /at least the account's whole balance \(0\.005 WETH\) in one period/), show(r));
// the absolute limits, pinned stablecoin, plain wallet, a balance that would not trigger anything
setBal(USDC, 10n ** 6n * 10n ** 6n);
r = await sign(raw({ allowance: '10000000000', period: 30 * DAY, end: START + 60 * DAY }));
check('R2: 10000 USDC per 30 days to a plain wallet → Do not sign (one period at $10,000)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /could take 10000 USDC in a single period: \$10,000 or more to a single key/), show(r));
r = await sign(raw({ allowance: '3000000000', period: 30 * DAY, end: U48.toString() }));
check('R2: 3000 USDC per 30 days, no end, plain wallet (39000 USDC in the first year) → Review carefully', r.verdict === 'REVIEW', show(r));
r = await sign(raw({ spender: APP, allowance: '20000000000' }));
check('R3: 20000 USDC a day to a contract, balance 1M → Do not sign (the absolute limits apply to every spender)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^0x3333…3333 is a contract, and it could take 20000 USDC in a single period/), show(r));
r = await sign(raw({ spender: APP, allowance: '200000000', end: U48.toString() }));
check('R3: 200 USDC a day to a contract, no end (73200 USDC in the first year) → Do not sign at the $50,000 horizon limit', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /could take 73200 USDC in total within its first year: \$50,000 or more, without asking you again/), show(r));
// expired or refused permissions limit nothing
setBal(USDC, 1000n * 10n ** 6n);
r = await sign(raw({ allowance: U160.toString(), start: START - 30 * DAY, end: START - DAY }));
check('R2: an unlimited permission that already expired → Review carefully, "expired: no limit in effect", never "could take all"', r.verdict === 'REVIEW' && has(r, 'medium', /^expired: no limit in effect/) && !/could take all/.test(JSON.stringify(r)), show(r));
r = await sign(raw({ allowance: U160.toString(), end: 0 }));
check('R2: an unlimited permission with end = 0 (the manager refuses it) → Review carefully, "not valid as written", never "could take all"', r.verdict === 'REVIEW' && has(r, 'medium', /not valid as written/) && !/could take all/.test(JSON.stringify(r)), show(r));
// tokens: known (server list) versus unknown
setBal(WETH, 'fail');
r = await sign(raw({ token: WETH, allowance: (10n ** 16n).toString() }));
check('R2: WETH (a token the server knows) is not labelled "unverified"; its balance unreadable → "Could not check", Review carefully, not Do not sign', r.verdict === 'REVIEW' && /0\.01 WETH per day/.test(r.grants[0].text) && !/unverified/.test(r.grants[0].text) && has(r, 'medium', /^Could not check \(balance unreadable\)/), show(r));
setBal(WETH, 0n);
r = await sign(raw({ token: WETH, allowance: (10n ** 16n).toString() }));
check('R2: WETH, balance read as 0 → "balance is 0", Review carefully', r.verdict === 'REVIEW' && has(r, 'medium', /^the account's balance is 0 WETH/), show(r));
setBal(FOO, 0n);
r = await sign(raw({ token: FOO }));
check('R2: an unknown token to a plain wallet, balance read as 0 → Do not sign, worded "the account\'s balance is 0" (not "could not read")', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /a token Guard does not know, and the account's balance is 0, so nothing bounds what it is worth/) && !/could not read the balance/.test(JSON.stringify(r)), show(r));
setBal(FOO, 'fail');
r = await sign(raw({ token: FOO }));
check('R2: an unknown token to a plain wallet, balance unreadable → Do not sign (unknown tokens keep the stricter rule)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /a token Guard does not know, and Guard could not read the balance/), show(r));
delete BAL[FOO]; setBal(USDC, 1000n * 10n ** 6n);

/* ---------- 1d. the review's round 3 repros (R3-S1): unpriced tokens get unit caps, unknown tokens no relief ---------- */
check('R3: unit caps for known unpriced tokens are one named table (ETH/WETH 5 / 25, cbBTC 0.2 / 1, every server-known non-stablecoin and native coin covered)', JSON.stringify(SP_UNIT_CAPS.WETH) === '[5,25]' && JSON.stringify(SP_UNIT_CAPS.ETH) === '[5,25]' && JSON.stringify(SP_UNIT_CAPS.CBBTC) === '[0.2,1]' && Object.isFrozen(SP_UNIT_CAPS) && ['WBTC', 'LINK', 'UNI', 'AERO', 'ARB', 'OP', 'WPOL', 'WBNB', 'WAVAX', 'POL', 'BNB', 'AVAX', 'HYPE'].every((k) => Array.isArray(SP_UNIT_CAPS[k])));
const E18 = 10n ** 18n;
const wethDay = (amount, o = {}) => raw({ token: WETH, allowance: amount.toString(), end: U48.toString(), ...o });
for (const [name, bal] of [['1 wei', 1n], ['0', 0n], ['unreadable', 'fail']]) {
  setBal(WETH, bal);
  r = await sign(wethDay(1000n * E18));
  check(`R3 repro: WETH 1000 a day, no end, plain wallet, balance ${name} → Do not sign`, r.verdict === 'DO_NOT_SIGN', show(r));
}
OUTAGE = true;
r = await sign(wethDay(1000n * E18));
check('R3 repro: WETH 1000 a day, every RPC call failing → Do not sign (5 WETH a period cap), "Could not check" said', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /could take 1000 WETH in a single period: 5 WETH or more to a single key/) && has(r, 'medium', /^Could not check/), show(r));
OUTAGE = false;
for (const [name, bal] of [['1 wei', 1n], ['0', 0n], ['unreadable', 'fail']]) {
  BAL.native = bal;
  r = await sign(raw({ token: OL.NATIVE_TOKEN, allowance: (10n ** 6n * E18).toString(), end: U48.toString() }));
  check(`R3 repro: 1,000,000 ETH (native) a day, balance ${name} → Do not sign`, r.verdict === 'DO_NOT_SIGN', show(r));
}
delete BAL.native;
for (const [name, bal] of [['1', 1n], ['0', 0n], ['unreadable', 'fail']]) {
  setBal(FOO, bal);
  r = await sign(raw({ token: FOO, spender: APP, allowance: (10n ** 30n).toString() }));
  check(`R3 repro: an unknown token, 10^30 a day, contract spender, balance ${name} → Do not sign`, r.verdict === 'DO_NOT_SIGN', show(r));
}
delete BAL[FOO];
// the unit-cap boundaries, with a balance that cannot be read (the cap alone decides)
setBal(WETH, 'fail'); setBal(CBBTC, 'fail');
r = await sign(raw({ token: WETH, allowance: (499n * E18 / 100n).toString(), end: START + 5 * DAY }));
check('R3: WETH 4.99 a day for 5 days (24.95 in total) → Review carefully (below the 5 WETH cap), "Could not check (balance unreadable)"', r.verdict === 'REVIEW' && has(r, 'medium', /^Could not check \(balance unreadable\)/), show(r));
r = await sign(raw({ token: WETH, allowance: (5n * E18).toString() }));
check('R3: WETH 5 a day → Do not sign (at the cap), for any spender', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /could take 5 WETH in a single period: 5 WETH or more/), show(r));
r = await sign(raw({ token: WETH, spender: APP, allowance: (5n * E18).toString() }));
check('R3: … to a contract too', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^0x3333…3333 is a contract, and it could take 5 WETH in a single period: 5 WETH or more, without asking you again/), show(r));
r = await sign(wethDay(68n * E18 / 1000n));
check('R3: WETH 0.068 a day, no end (24.888 in the first year) → Review carefully', r.verdict === 'REVIEW', show(r));
r = await sign(wethDay(685n * E18 / 10000n));
check('R3: WETH 0.0685 a day, no end (25.071 in the first year) → Do not sign at the 25 WETH horizon cap', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /could take 25\.071 WETH in total within its first year: 25 WETH or more/), show(r));
r = await sign(raw({ token: WETH, allowance: (21n * E18 / 100n).toString(), period: 3600, end: START + DAY }));
check('R3: WETH 0.21 an hour (5.04 a day) → Do not sign: a period under a day is checked per day', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /could take 5\.04 WETH a day: 5 WETH or more/), show(r));
r = await sign(raw({ token: WETH, allowance: (2n * E18 / 10n).toString(), period: 3600, end: START + DAY }));
check('R3: WETH 0.2 an hour (4.8 a day) for one day → Review carefully', r.verdict === 'REVIEW', show(r));
r = await sign(raw({ token: CBBTC, allowance: '19000000' }));
check('R3: cbBTC 0.19 a day for 7 days (1.33 in total) → Do not sign at the 1 cbBTC horizon cap', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /1\.33 CBBTC in total: 1 CBBTC or more/), show(r));
r = await sign(raw({ token: CBBTC, allowance: '19000000', end: START + 5 * DAY }));
check('R3: cbBTC 0.19 a day for 5 days (0.95 in total) → Review carefully', r.verdict === 'REVIEW', show(r));
r = await sign(raw({ token: CBBTC, allowance: '20000000', end: START + 2 * DAY }));
check('R3: cbBTC 0.2 a day → Do not sign at the 0.2 per-period cap', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /could take 0\.2 CBBTC in a single period: 0\.2 CBBTC or more/), show(r));
delete BAL[WETH.toLowerCase()]; delete BAL[CBBTC.toLowerCase()];
// nit: the $10,000 per-period limit is checked per day for periods under a day
setBal(USDC, 10n ** 12n * 10n ** 6n);
r = await sign(raw({ spender: APP, allowance: '9999000000', period: 3600, start: NOW, end: NOW + 5 * 3600 }));
check('R3 nit: 9,999 USDC an hour for 5 hours ($49,995) → Do not sign: 239,976 USDC a day is at or above $10,000', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /could take 239976 USDC a day: \$10,000 or more/), show(r));
r = await sign(raw({ spender: APP, allowance: '400000000', period: 3600, start: NOW, end: NOW + 5 * 3600 }));
check('R3 nit: 400 USDC an hour (9,600 a day) → Review carefully', r.verdict === 'REVIEW', show(r));
setBal(USDC, 1000n * 10n ** 6n);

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
  ['Multicall3 (a public executor, R2-S2)', '0xcA11bde05977b3631167028862bE2a173976CA11', /This x402 upto payment goes to Multicall3 \(0xca11bde05977b3631167028862be2a173976ca11\), which is never a payee: anyone can make it call any contract/],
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
check('an unreadable witness.to → Do not sign, its own line (review S1)', r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^Guard cannot read whom the x402 upto proxy would pay \(witness\.to: 0x12\)/), show(r));
for (const [name, amount] of [['-1', '-1'], ['2^256', (2n ** 256n).toString()], ['1e6', '1e6']]) {
  r = await sign(upto({ amount }));
  check(`an upto maximum of ${name} → unreadable, Do not sign (review S1)`, r.verdict === 'DO_NOT_SIGN' && has(r, 'high', /^Guard cannot read the most this payment moves \(permitted\.amount: /) && /pay an unreadable amount of USDC/.test(r.grants[0].text), show(r));
}
r = await sign(upto({ deadline: NOW + 365 * DAY }));
check('N3: an upto payment valid a year → one validity line, not also "Permit2 transfer stays valid for 365 days"; dates in UTC', has(r, 'medium', /payment stays valid until \d{4}-\d\d-\d\d UTC: longer than 1 hour/) && !has(r, 'medium', /Permit2 transfer stays valid for/), show(r));
r = await sign({ ...upto(), domain: { name: 'Permit2', chainId: 59144, verifyingContract: PERMIT2 } });
check('N5: an upto payment on chain 59144 (no RPC in Guard) → nothing read from the wallet\'s chain, said so', r.chain === null && has(r, 'medium', /^Guard has no RPC for chain id 59144: it read nothing from that chain/) && r.verdict !== 'SAFE_TO_SIGN', show(r));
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
