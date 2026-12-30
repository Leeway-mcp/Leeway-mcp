// GENERATED from extension/lib/agentperms.js by `npm run sync-site`. Do not edit here.
// Agent permission signatures in plain words: what owners of AI agents sign so an agent can pay on its own.
//   - Coinbase SpendPermission (the SpendPermissionManager, server/src/onchainLimits.js; Leeway's own site/permit.html
//     flow): "let 0x… spend up to 50 USDC per day from <start> until <end>". One sentence with the spender, the allowance,
//     the period and the end, the most it adds up to, and how it is revoked.
//   - Permit2 to the x402 upto proxy (x402UptoPermit2Proxy, an x402 "upto" payment): the proxy is named as such, and the
//     recipient it pays (witness.to) is shown and checked against "never a payee", as server/src/firewall.js does.
// The pins (manager address, domain, struct, the upto proxy, the payment stablecoins, never a payee) come from
// lib/payees-data.js, generated from the server by scripts/sync-core.mjs. Guard never knows whether a spender or a
// pay-to is the agent or the merchant you mean: every such signature is at least "Review carefully", and the user decides.
// Numbers are read with the canonical rule (eip3009.js uintOf, the field's own width): a value the firewall would
// refuse is unreadable, and an unreadable amount or recipient is Do not sign.
// SpendPermissionBatch is not decoded: server/src/onchainLimits.js MANAGER_ABI on this branch defines no batch call, so
// its struct is unconfirmed here; it stays "unrecognised signature type" (Review).
import { SPEND_PERMISSION, X402_UPTO_PROXY, PERMIT2_ADDRESS, PAY_TOKENS } from './payees-data.js';
import { tokenMeta } from './onchain.js';
import { uintOf, addrOf, neverPayeeLine, payeeCheck, paymentTargets3009, whenUtc, amountText, tokenLabel, readChain, AUTH_MAX_SECONDS, AUTH_CLOCK_SKEW_S } from './eip3009.js';

const lc = (s) => String(s ?? '').toLowerCase();
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const short = (a) => { const s = a == null ? '' : String(a); return s ? `${s.slice(0, 6)}…${s.slice(-4)}` : '?'; };
const DAY = 86_400;
const NO_END = 253_402_300_799n; // 9999-12-31, as analyze.js
const UNLIMITED = 2n ** 159n; // as Permit2 grants: at or above this an allowance is "unlimited"
const LONG_DAYS = 30; // as permits: longer than this is a line of its own
const HORIZON = 365n * 86_400n; // every permission is added up over min(its end, one year from now or its start)
/**
 * Absolute limits for a spend permission in a pinned stablecoin (1 unit = $1), for any spender. Defaults set by the
 * coordinator in WP-2 review round 2; the owner may tune them.
 *   - plainWalletPerPeriod / plainWalletHorizon: Do not sign at or above them (one period's allowance, or the total over
 *     the horizon), whatever the balance reads: a balance of 0 or one Guard could not read never relaxes the verdict.
 *     (The names are kept from round 2; since round 3 they apply to every spender, contracts included.)
 *   - balanceRuleFloor: "one period can empty the balance" is Do not sign only when that period's allowance (one day's,
 *     for shorter periods) is at least this much; below it, a medium line. So Leeway's own 50 USDC a day flow is Review at
 *     any balance. Tokens Guard cannot price keep the balance rule with no floor.
 */
export const SP_USD_LIMITS = Object.freeze({ plainWalletPerPeriod: 10_000, plainWalletHorizon: 50_000, balanceRuleFloor: 500 });
/**
 * Caps in token units for the tokens Guard knows but does not price: the server's known tokens that are not pinned
 * stablecoins (onchain.js TOKENS) and the native coins (chains.js). [per period (one day's worth for periods shorter than
 * a day), total over the horizon]: at or above either → Do not sign for any spender, whatever the balance reads, the way
 * SP_USD_LIMITS bounds the stablecoins. ETH/WETH and cbBTC are the coordinator's values (WP-2 review round 3); the rest
 * are rough unit caps worth about $10,000 / $50,000 at today's order of magnitude, set low rather than high. They are
 * not prices and are not updated with the market; the owner may tune them. A known token missing here is treated as a
 * token Guard does not know.
 */
export const SP_UNIT_CAPS = Object.freeze({
  ETH: [5, 25], WETH: [5, 25],
  CBBTC: [0.2, 1], WBTC: [0.2, 1],
  BNB: [15, 75], WBNB: [15, 75],
  AVAX: [300, 1_500], WAVAX: [300, 1_500],
  POL: [20_000, 100_000], WPOL: [20_000, 100_000],
  HYPE: [250, 1_250],
  LINK: [400, 2_000],
  UNI: [800, 4_000],
  AERO: [7_000, 35_000],
  ARB: [10_000, 50_000],
  OP: [5_000, 25_000],
});
// a cap in token units as base units (caps may be fractional: 0.2 cbBTC)
const capUnits = (cap, decimals) => { const [w, f = ''] = String(cap).split('.'); return BigInt(w) * 10n ** BigInt(decimals) + (f ? BigInt(f.padEnd(decimals, '0').slice(0, decimals)) : 0n); };
const word = (hex) => (typeof hex === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(hex) ? BigInt(hex) : null);

/* ---------------- the x402 upto proxy ---------------- */

/**
 * A Permit2 witness transfer whose spender is the x402 upto proxy: { canonical, payTo, facilitator, validAfter,
 * deadline, token, amount, chainId, rawChainId, toSigned } or null. `canonical`: the canonical Permit2 domain and a
 * single PermitWitnessTransferFrom (the shape x402 upto signs); `toSigned`: false when types.Witness is given and does
 * not declare `to` as an address (the wallet would not sign the recipient Guard shows). Numbers: uint256 (uintOf).
 */
export function uptoPayment(typed) {
  const d = obj(typed?.domain), m = obj(typed?.message), pt = String(typed?.primaryType ?? '');
  const p2 = lc(d.verifyingContract) === PERMIT2_ADDRESS || d.name === 'Permit2';
  if (!p2 || !/^Permit(Batch)?WitnessTransferFrom$/.test(pt) || lc(m.spender) !== X402_UPTO_PROXY) return null;
  const w = obj(m.witness), permitted = obj(m.permitted);
  const witnessType = Array.isArray(typed?.types?.[pt]) ? typed.types[pt].find((f) => f?.name === 'witness')?.type : null;
  const wt = witnessType && Array.isArray(typed?.types?.[witnessType]) ? typed.types[witnessType] : null;
  return {
    canonical: lc(d.verifyingContract) === PERMIT2_ADDRESS && pt === 'PermitWitnessTransferFrom',
    payTo: addrOf(w.to), rawTo: w.to, facilitator: addrOf(w.facilitator), validAfter: uintOf(w.validAfter), deadline: uintOf(m.deadline),
    token: addrOf(permitted.token), amount: uintOf(permitted.amount), rawAmount: permitted.amount, chainId: uintOf(d.chainId), rawChainId: d.chainId ?? null,
    toSigned: wt ? wt.some((f) => f?.name === 'to' && f?.type === 'address') : !witnessType,
  };
}

/** The upto payment's pay-to (witness.to), for look-alike and screening. */
export const uptoTargets = (typed) => { const u = uptoPayment(typed); return u?.payTo ? [{ address: u.payTo, role: 'payee' }] : []; };

/**
 * The lines an x402 upto payment adds to a Permit2 card (in place of "a spender Guard does not know", "can be pulled
 * immediately" and the generic validity line), and its row text. `symbol`, `decimals` (null when unknown) and `capped`
 * as the Permit2 row reads them; `chainNote`: the line that says which chain Guard read (eip3009.js readChain).
 */
export function uptoFindings(u, { now = Math.floor(Date.now() / 1000), symbol: sym, decimals = null, curated = false, capped, chainNote = null } = {}) {
  const out = [];
  const warn = (severity, message) => out.push({ severity, message });
  const never = u.payTo ? payeeCheck(null, u.payTo) : null;
  const pin = u.token && u.chainId != null ? (PAY_TOKENS[u.token] || []).find((t) => t.chainId === Number(u.chainId)) : null;
  const symbol = tokenLabel(sym, u.token, Boolean(pin) || curated);
  const named = sym || short(u.token);
  const amount = u.amount == null ? 'an unreadable amount of' : capped ? 'any amount of' : `up to ${decimals != null ? amountText(u.amount, decimals) : `${u.amount} base units of`}`;
  if (never) warn('high', neverPayeeLine(never, 'This x402 upto payment'));
  if (!u.payTo) warn('high', `Guard cannot read whom the x402 upto proxy would pay (witness.to: ${String(u.rawTo ?? 'missing').slice(0, 50)}): your wallet may sign a different address`);
  if (u.amount == null) warn('high', `Guard cannot read the most this payment moves (permitted.amount: ${String(u.rawAmount ?? 'missing').slice(0, 50)}): it is not a whole number from 0 to 2^256 - 1, so your wallet may sign a different number`);
  if (u.payTo && !u.toSigned) warn('medium', 'the recipient (witness.to) is not declared as an address in the signed types: the wallet may sign something other than what Guard shows');
  if (chainNote) warn('medium', chainNote);
  if (!pin) warn('medium', `${named}${sym ? ` (${short(u.token)})` : ''} is not one of the stablecoins Leeway pins for payments${u.chainId != null ? ` on chain id ${u.chainId}` : ''}: check the token and the amount in your wallet`);
  if (u.validAfter != null && u.validAfter > BigInt(now) + BigInt(AUTH_CLOCK_SKEW_S)) warn('medium', `the payment only becomes valid from ${whenUtc(u.validAfter, now)} (witness.validAfter in the future): it can be submitted later than you might expect`);
  if (u.deadline != null && u.deadline > BigInt(now) + BigInt(AUTH_MAX_SECONDS)) warn('medium', `the payment stays valid ${u.deadline > NO_END ? 'with no end date' : `until ${whenUtc(u.deadline, now)}`}: longer than 1 hour, the most Leeway's firewall lets an agent sign without a human. Whoever holds it can submit it until then`);
  if (u.facilitator) warn('info', `the facilitator ${short(u.facilitator)} submits the payment: the proxy pays ${u.payTo ? short(u.payTo) : 'the recipient'} the amount it settles, at most the maximum signed`);
  if (!never && u.payTo && u.amount != null) warn('medium', `the x402 upto proxy (${short(X402_UPTO_PROXY)}) can pay ${amount} ${symbol} from your wallet to ${short(u.payTo)}, once: Guard cannot tell whether ${short(u.payTo)} is who you mean to pay`);
  const ends = u.deadline == null ? 'with no readable deadline' : u.deadline > NO_END ? 'with no end date' : u.deadline > 0n ? `until ${whenUtc(u.deadline, now)}` : 'with a deadline already past';
  const text = `x402 upto payment: let the x402 upto proxy (${short(X402_UPTO_PROXY)}) pay ${amount} ${symbol} from your wallet to ${u.payTo ? short(u.payTo) : 'an unreadable recipient'} (witness.to), once, ${ends}`;
  const summary = never ? 'This payment goes to an address that is never a payee: the money would not reach a merchant.'
    : !u.payTo || u.amount == null ? 'Guard cannot read who this payment pays or how much: your wallet may sign something else than any app shows.'
      : `An x402 upto payment: ${capped ? 'any amount of' : amount.replace(/^up to /, 'at most ')} ${symbol} to ${short(u.payTo)}, once. You decide whether this is who you mean to pay.`;
  return { warnings: out, text, summary, details: [`pay to (witness.to): ${u.payTo ?? '(unreadable)'}`, ...(u.facilitator ? [`facilitator: ${u.facilitator}`] : [])], never };
}

/* ---------------- Coinbase SpendPermission ---------------- */

/** True for typed data that names a SpendPermission (by primaryType, on any verifying contract). */
export const isSpendPermission = (typed) => String(typed?.primaryType ?? '') === 'SpendPermission';

/** The permission's fields: addresses lower case or null, numbers as bigint or null (read at their struct width). */
export function decodeSpendPermission(typed) {
  if (!isSpendPermission(typed)) return null;
  const d = obj(typed.domain), m = obj(typed.message);
  return {
    manager: addrOf(d.verifyingContract), domainName: d.name != null ? String(d.name).slice(0, 64) : null, chainId: uintOf(d.chainId), rawChainId: d.chainId ?? null,
    account: addrOf(m.account), spender: addrOf(m.spender), token: addrOf(m.token), rawSpender: m.spender, rawAllowance: m.allowance,
    allowance: uintOf(m.allowance, 160), period: uintOf(m.period, 48), start: uintOf(m.start, 48), end: uintOf(m.end, 48), salt: uintOf(m.salt, 256),
    extraData: typeof m.extraData === 'string' ? m.extraData : m.extraData == null ? '0x' : null,
  };
}

/** The SpendPermission's spender, for look-alike, screening and memory. */
export const spendTargets = (typed) => { const p = decodeSpendPermission(typed); return p?.spender ? [{ address: p.spender, role: 'spender' }] : []; };

/** "per day", "per hour", "per week", "every second", "every minute", "every 3 days", "every 90 minutes", "every 45 seconds". */
export function per(seconds) {
  const s = Number(seconds);
  if (s === DAY) return 'per day';
  if (s === 3600) return 'per hour';
  if (s === 7 * DAY) return 'per week';
  if (s === 30 * DAY) return 'per 30 days';
  if (s === 60) return 'every minute';
  if (s === 1) return 'every second';
  if (s % DAY === 0) return `every ${s / DAY} days`;
  if (s % 3600 === 0) return `every ${s / 3600} hours`;
  if (s % 60 === 0) return `every ${s / 60} minutes`;
  return `every ${s} seconds`;
}

/**
 * The card for a SpendPermission, or null when `typed` is not one. Rules (every permission is at least "Review
 * carefully": Guard cannot know the spender):
 *   - an unreadable allowance or spender → Do not sign;
 *   - whatever the spender → Do not sign when the allowance is 2^159 or more or above the token's total supply (no limit
 *     in effect), or when one period's allowance (one day's, for periods shorter than a day) is at least the account's
 *     balance and that balance is above 0 (it could empty the account at once);
 *   - whatever the spender, with no balance needed: in a pinned stablecoin, Do not sign at SP_USD_LIMITS (one period
 *     or one day's worth, or the total over the horizon); in a token Guard knows but does not price, at SP_UNIT_CAPS;
 *     in a token Guard does not know, when the balance reads 0 or cannot be read (nothing bounds it). A plain wallet,
 *     an EIP-7702 delegated account whose key still signs, or code Guard could not read is named as such. The total
 *     over the horizon (min(end, one year)) is never compared with the balance for Do not sign, only for a line;
 *   - an expired permission, or one the manager refuses outright, limits nothing: Review, said as such;
 *   - a read that failed is a "Could not check" line (at least Review), never a silent Review;
 *   - more than 30 days, a token that is not pinned, another account, extra data, a verifying contract that is not
 *     Coinbase's SpendPermissionManager, fields that differ from its struct, values the manager refuses → a line each.
 */
export async function analyzeSpendPermission(ctx, { chainId, from, typed, chain: walletChain, now = Math.floor(Date.now() / 1000) }) {
  const p = decodeSpendPermission(typed);
  if (!p) return null;
  const warnings = [];
  const warn = (severity, message) => warnings.push({ severity, message });
  const sp = SPEND_PERMISSION;
  const NOW = BigInt(now);
  const official = p.manager === sp.manager;
  if (!official) warn('medium', `this signature is shaped like a Spend Permission, but its verifying contract ${p.manager ?? '(none)'} is not Coinbase's SpendPermissionManager (${sp.manager}): what it authorises depends on that contract`);
  else if (p.domainName !== sp.name) warn('medium', `the domain name "${p.domainName ?? ''}" is not "${sp.name}": the manager would not accept this signature`);
  const declared = Array.isArray(typed?.types?.SpendPermission) ? typed.types.SpendPermission : null;
  if (declared && (declared.length !== sp.fields.length || sp.fields.some((f, i) => declared[i]?.name !== f.name || declared[i]?.type !== f.type))) warn('medium', `the signed fields differ from the SpendPermission struct (${sp.type}): the manager may read it differently from what Guard shows`);

  const wallet = chainId == null ? null : uintOf(typeof chainId === 'number' ? chainId : String(chainId));
  const sigChain = p.rawChainId == null ? wallet : p.chainId;
  const { chain, note } = readChain(p.rawChainId, p.chainId, walletChain);
  if (p.chainId != null && wallet != null && p.chainId !== wallet) warn('medium', `the signature names chain id ${p.chainId}, but your wallet is on chain id ${wallet}`);
  if (note) warn('medium', note);
  // token: the native coin (ERC-7528), a pinned stablecoin, or read from the signature's chain
  const native = p.token === sp.native;
  const pin = p.token && sigChain != null ? (PAY_TOKENS[p.token] || []).find((t) => t.chainId === Number(sigChain)) : null;
  const meta = native ? { symbol: (chain && ctx.CHAINS?.[chain]?.symbol) || 'the native coin', decimals: 18 } : pin ?? (chain && p.token ? await tokenMeta(ctx, chain, p.token).catch(() => null) : null);
  const symbol = native || pin ? meta.symbol : tokenLabel(meta?.symbol, p.token, Boolean(meta?.curated));
  const fmt = (v) => (meta ? amountText(v, meta.decimals) : `${v} base units of`);
  if (!native && !pin) warn('medium', `${meta?.symbol ? `${meta.symbol} (${short(p.token)})` : `the token ${p.token ?? '(none)'}`} is not one of the stablecoins Leeway pins for payments${sigChain != null ? ` on chain id ${sigChain}` : ''}: check the token and the amount in your wallet`);

  // what Guard cannot read, and what the manager itself refuses (onchainLimits.js buildPermission: the contract's _approve)
  if (p.allowance == null) warn('high', `Guard cannot read how much this permission allows (allowance: ${String(p.rawAllowance ?? 'missing').slice(0, 50)}): it is not a whole number from 0 to 2^160 - 1, so your wallet may sign a different number`);
  if (p.spender == null) warn('high', `Guard cannot read who could spend (spender: ${String(p.rawSpender ?? 'missing').slice(0, 50)}): your wallet may sign a different address`);
  const bad = [];
  for (const k of ['period', 'start', 'end', 'salt']) if (p[k] == null) bad.push(`${k} unreadable or out of range`);
  if (!p.account || !p.token) bad.push(['account', 'token'].filter((k) => !p[k]).map((k) => `${k} not an address`).join(', '));
  if (p.allowance === 0n) bad.push('zero allowance');
  if (p.period === 0n) bad.push('zero period');
  if (p.start != null && p.end != null && p.start >= p.end) bad.push('it ends before it starts');
  if (p.account && p.account === p.spender) bad.push('the spender is the account itself');
  if (p.extraData == null || !/^0x([0-9a-fA-F]{2})*$/.test(p.extraData)) bad.push('extraData is not hex bytes');
  if (bad.length) warn('medium', `the permission is not valid as written (${bad.join(', ')}): the manager would refuse it, or read it differently from what Guard shows`);
  else if (p.extraData !== '0x') warn('medium', 'the permission carries extra data (extraData) Guard does not read');
  if (p.account && from && p.account !== lc(from)) warn('medium', `the permission is for the account ${short(p.account)}, not the connected account`);

  // read from the signature's chain: the spender's code, the token's total supply, the account's balance
  const rpc = (method, params) => (chain ? ctx.rpc(chain, method, params).catch(() => null) : Promise.resolve(null));
  const [code, supplyHex, balanceHex] = await Promise.all([
    p.spender ? rpc('eth_getCode', [p.spender, 'latest']) : null,
    p.token && !native ? rpc('eth_call', [{ to: p.token, data: '0x18160ddd' }, 'latest']) : null, // totalSupply()
    p.account && p.token ? (native ? rpc('eth_getBalance', [p.account, 'latest']) : rpc('eth_call', [{ to: p.token, data: '0x70a08231' + p.account.slice(2).padStart(64, '0') }, 'latest'])) : null, // balanceOf(account)
  ]);
  const supply = word(supplyHex), balance = word(balanceHex);
  const kind = !p.spender ? null : code == null ? 'unknown' : code === '0x' ? 'wallet' : /^0xef0100/i.test(code) ? 'delegated' : 'contract';
  const plain = kind && kind !== 'contract';
  const who = short(p.spender);
  const noEnd = p.end == null || p.end > NO_END;
  const expired = !noEnd && p.end <= NOW;
  // nothing can ever be spent with it: expired, or values the manager refuses outright
  const dead = expired || p.allowance === 0n || p.period === 0n || (p.start != null && p.end != null && p.start >= p.end);
  // a token Guard knows: a pinned stablecoin, the native coin, or one of the server's known tokens (onchain.js TOKENS)
  const known = native || Boolean(pin) || Boolean(meta?.curated);
  const units = (usd) => BigInt(usd) * 10n ** BigInt(pin?.decimals ?? 6);
  // a known token Guard does not price: its cap in token units (SP_UNIT_CAPS); bounded = priced or capped
  const ucap = !pin && known && meta ? SP_UNIT_CAPS[String(meta.symbol ?? '').toUpperCase()] ?? null : null;
  const bounded = Boolean(pin) || Boolean(ucap);

  // one horizon for every permission: what it adds up to from now (or its start) until its end or one year later,
  // whichever comes first, the current period included. A permission with no end date never reads better than one that
  // ends.
  let total = null;
  if (!dead && p.allowance != null && p.period) {
    const start = p.start ?? NOW;
    const from0 = start > NOW ? start : NOW;
    const cap = from0 + HORIZON;
    const capped = noEnd || p.end > cap;
    const until = capped ? cap : p.end;
    const cur = start + ((from0 - start) / p.period) * p.period; // the period that holds `from0`
    const periods = (until - cur + p.period - 1n) / p.period;
    total = { periods, value: p.allowance * periods, capped };
  }
  // what can go at once: one period's allowance, or one day's when periods are shorter than a day
  const burst = p.allowance != null && p.period ? (p.period < BigInt(DAY) ? (p.allowance * BigInt(DAY)) / p.period : p.allowance) : null;
  const burstSpan = p.period != null && p.period < BigInt(DAY) ? 'one day' : 'one period';
  // one period (one day, for shorter periods) could take the whole balance read, when it is above 0
  const empties = !dead && balance != null && balance > 0n && burst != null && burst >= balance;
  const days = !noEnd && p.end != null ? Number(p.end - (p.start != null && p.start > NOW ? p.start : NOW)) / DAY : null;
  const why = dead ? null
    : p.allowance == null ? null
      : p.allowance >= UNLIMITED ? 'unlimited'
        : supply != null && supply > 0n && p.allowance > supply ? 'supply'
          : empties && (!pin || burst >= units(SP_USD_LIMITS.balanceRuleFloor)) ? 'burst'
            : pin && burst >= units(SP_USD_LIMITS.plainWalletPerPeriod) ? 'usd-period'
              : pin && total && total.value >= units(SP_USD_LIMITS.plainWalletHorizon) ? 'usd-total'
                : ucap && burst >= capUnits(ucap[0], meta.decimals) ? 'unit-period'
                  : ucap && total && total.value >= capUnits(ucap[1], meta.decimals) ? 'unit-total'
                    : !bounded && !dead && p.allowance > 0n && (balance == null || balance === 0n) ? 'unknown-token' : null;
  const unlimited = why === 'unlimited';
  const how = p.period ? per(p.period) : 'per period';
  const what = unlimited ? `unlimited ${symbol}` : p.allowance == null ? `an unreadable amount of ${symbol}` : `up to ${fmt(p.allowance)} ${symbol} ${how}`;
  const kindText = kind === 'delegated' ? 'an EIP-7702 delegated account' : kind === 'unknown' ? 'a spender of unknown kind' : kind === 'wallet' ? 'a plain wallet' : 'the contract';
  const totalText = total && !unlimited && total.periods > 1n ? `at most ${fmt(total.value)} ${symbol} in total over ${total.periods} periods${total.capped ? ' in its first year' : ''}` : '';
  const balanceText = balance == null ? null : `${fmt(balance)} ${symbol}`;
  let highSummary = null;
  if (why === 'unlimited' || why === 'supply') {
    const reason = why === 'unlimited' ? 'a spend permission is meant to set a limit, and this one sets none' : `that is more than the token's whole supply (${fmt(supply)} ${symbol}), so in effect it sets no limit`;
    warn('high', `${what} to ${kindText} ${who}${noEnd ? ' with no end date' : ''}: ${reason}, whoever the spender is`);
    highSummary = `An agent spend permission with no limit in effect: ${who} could take all the ${symbol} in this account.`;
  } else if (why === 'burst') {
    warn('high', `${what} to ${kindText} ${who}: ${burstSpan === 'one day' ? `that is ${fmt(burst)} ${symbol} a day, ` : ''}at least the account's whole balance (${balanceText}) in ${burstSpan}, whoever the spender is`);
    highSummary = `An agent spend permission that could empty this account in ${burstSpan}: ${who} could take its whole balance (${balanceText}).`;
  } else if (why === 'usd-period' || why === 'usd-total' || why === 'unit-period' || why === 'unit-total') {
    const periodic = why === 'usd-period' || why === 'unit-period';
    const amount = periodic ? (burstSpan === 'one day' ? `${fmt(burst)} ${symbol} a day` : `${fmt(p.allowance)} ${symbol} in a single period`) : `${fmt(total.value)} ${symbol} in total${total.capped ? ' within its first year' : ''}`;
    const limit = why.startsWith('usd') ? `$${(periodic ? SP_USD_LIMITS.plainWalletPerPeriod : SP_USD_LIMITS.plainWalletHorizon).toLocaleString('en-US')}` : `${ucap[periodic ? 0 : 1].toLocaleString('en-US')} ${symbol}`;
    warn('high', plain
      ? `${who} is ${kindText}, and it could take ${amount}: ${limit} or more to a single key. Whoever holds that key could take it without asking you again`
      : `${who} is a contract, and it could take ${amount}: ${limit} or more, without asking you again. Guard cannot tell who controls that contract`);
    highSummary = `An agent spend permission to ${plain ? kindText : 'a contract'}: ${who} could take ${amount}.`;
  } else if (why === 'unknown-token') {
    warn('high', `${who} is ${plain ? kindText : 'a contract'}, ${symbol} is a token Guard does not know, and ${balance === 0n ? "the account's balance is 0" : 'Guard could not read the balance'}, so nothing bounds what it is worth: ${plain ? 'whoever holds that key' : 'it'} could take up to ${totalText || what}`);
    highSummary = `An agent spend permission to ${plain ? kindText : 'a contract'}, in a token Guard does not know: you cannot check what it could take.`;
  }
  // what Guard could not read: always said, never a silent Review, and on its own never Do not sign for a known token
  const unread = [...(p.spender && code == null ? ['code'] : []), ...(p.account && p.token && balance == null ? ['balance'] : [])];
  if (unread.length) {
    warn('medium', `Could not check (${unread.join(' and ')} unreadable${chain ? '' : ': no RPC for this chain'}): ${[
      ...(unread.includes('code') ? [`Guard could not tell whether ${who} is a contract, so it is treated as a plain wallet`] : []),
      ...(unread.includes('balance') ? ["Guard could not read the account's balance, so nothing here is compared with it"] : []),
    ].join('; ')}`);
  }
  if (empties && why !== 'burst') warn('medium', `one period can take the whole balance (${balanceText}): ${burstSpan === 'one day' ? `${fmt(burst)} ${symbol} a day` : `${fmt(p.allowance)} ${symbol} ${how}`} is at least everything in this account now`);
  if (balance === 0n && why !== 'unknown-token') warn('medium', `the account's balance is 0 ${symbol}: that does not make this permission any safer, it can spend whatever arrives later`);
  if (!why && !dead && balance != null && balance > 0n && total && total.value >= balance) warn('medium', `it adds up to more than the account's balance (${balanceText})${total.capped ? ' within its first year' : ''}`);
  if (!why && !dead && (kind === 'wallet' || kind === 'delegated')) warn('info', `the spender ${who} is ${kind === 'wallet' ? "a plain wallet (an agent's key, for example)" : 'an EIP-7702 delegated account (its own key still signs)'}: whoever holds that key can spend within these limits`);
  if (noEnd) warn('medium', 'the spend permission has no end date');
  else if (days != null && days > LONG_DAYS) warn('medium', `the spend permission stays valid for ${Math.round(days)} days`);
  if (p.start != null && p.start > NOW) warn('info', `the permission starts on ${whenUtc(p.start, now)}`);
  if (expired) warn('medium', `expired: no limit in effect, because the permission ended at ${whenUtc(p.end, now)} and the manager lets no one spend with an expired permission, so no site needs it signed`);

  const range = `${p.start != null && p.start > NOW ? `from ${whenUtc(p.start, now)} ` : ''}${noEnd ? 'with no end date' : `until ${whenUtc(p.end, now)}`}`;
  const text = `Spend permission: let ${who} spend ${what} from your wallet ${range}, without asking you again${totalText ? `; ${totalText}` : ''}. You can revoke it before then (SpendPermissionManager revoke, from this wallet)`;
  // the floor: Guard does not know who the spender is (with what it adds up to, in one line)
  if (p.spender && !dead && !warnings.some((w) => w.severity === 'high')) warn('medium', `${who} could spend ${what} ${noEnd ? 'with no end date' : `until ${whenUtc(p.end, now)}`}${totalText ? `, ${totalText}` : ''}: sign only for an agent or app you trust`);

  const high = warnings.some((w) => w.severity === 'high');
  return {
    verdict: high ? 'DO_NOT_SIGN' : 'REVIEW',
    kind: 'signature',
    chain,
    method: `Spend permission${official ? ' · Coinbase SpendPermissionManager' : ' (not the SpendPermissionManager)'}`,
    grants: [{ standard: 'SpendPermission', symbol, token: p.token, amount: p.allowance == null ? '?' : unlimited ? 'unlimited' : fmt(p.allowance), spender: p.spender, spender_is_contract: kind == null || kind === 'unknown' ? null : kind === 'contract', valid_until: noEnd ? 'no end date' : whenUtc(p.end, now), text }],
    details: [`spender: ${p.spender ?? '(unreadable)'}`, `account: ${p.account ?? '(unreadable)'}`, `token: ${p.token ?? '(none)'}${pin ? ` (${pin.symbol} on ${pin.chain})` : native ? ' (native coin)' : ''}`],
    warnings,
    agent_permission: { standard: 'coinbase-spend-permission', spender: p.spender, account: p.account, token: p.token, allowance: p.allowance == null ? null : p.allowance.toString(), period: p.period == null ? null : Number(p.period), start: p.start == null ? null : Number(p.start), end: p.end == null ? null : p.end.toString(), manager: p.manager, spender_kind: kind },
    summary: p.allowance == null || p.spender == null ? 'Guard cannot read how much this permission allows or to whom: your wallet may sign something else than any app shows.'
      : highSummary ?? (high ? 'Do not sign this spend permission: see the reasons below.' : expired ? 'This spend permission has expired: no limit in effect, because nothing can be spent with it. No site needs it signed.' : `An agent spend permission: ${who} may spend ${what} from your wallet ${noEnd ? 'with no end date' : `until ${whenUtc(p.end, now)}`}. You decide whether you trust it.`),
  };
}

/**
 * The addresses a payment or agent-permission signature names, for the look-alike check, screening and the memory of
 * counterparties: an EIP-3009 pay-to and an x402 upto witness.to (role payee), a SpendPermission spender (role spender).
 */
export const namedTargets = (typed) => [...paymentTargets3009(typed), ...uptoTargets(typed), ...spendTargets(typed)];
