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
import { SPEND_PERMISSION, X402_UPTO_PROXY, PERMIT2_ADDRESS, PAY_TOKENS, neverAPayee } from './payees-data.js';
import { tokenMeta, formatUnits } from './onchain.js';
import { when } from './router.js';
import { big, addrOf, neverPayeeLine, paymentTargets3009, AUTH_MAX_SECONDS, AUTH_CLOCK_SKEW_S } from './eip3009.js';

const lc = (s) => String(s ?? '').toLowerCase();
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const short = (a) => { const s = a == null ? '' : String(a); return s ? `${s.slice(0, 6)}…${s.slice(-4)}` : '?'; };
const DAY = 86_400;
const NO_END = 253_402_300_799n; // 9999-12-31, as analyze.js
const U160 = 2n ** 160n - 1n, U48 = 2n ** 48n - 1n, U256 = 2n ** 256n - 1n;
const UNLIMITED = 2n ** 159n; // as Permit2 grants: at or above this an allowance is "unlimited"
const LONG_DAYS = 30; // as permits: longer than this is a line of its own
const VERY_LONG_DAYS = 365; // a plain-wallet spender for longer than this (or with no end) → Do not sign

/* ---------------- the x402 upto proxy ---------------- */

/**
 * A Permit2 witness transfer whose spender is the x402 upto proxy: { canonical, single, payTo, facilitator, validAfter,
 * deadline, token, amount, chainId, toSigned } or null. `canonical`: the canonical Permit2 domain and a single
 * PermitWitnessTransferFrom (the shape x402 upto signs); `toSigned`: false when types.Witness is given and does not
 * declare `to` as an address (the wallet would not sign the recipient Guard shows).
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
    payTo: addrOf(w.to), facilitator: addrOf(w.facilitator), validAfter: big(w.validAfter), deadline: big(m.deadline),
    token: addrOf(permitted.token), amount: big(permitted.amount), chainId: big(d.chainId),
    toSigned: wt ? wt.some((f) => f?.name === 'to' && f?.type === 'address') : !witnessType,
  };
}

/** The upto payment's pay-to (witness.to), for look-alike and screening. */
export const uptoTargets = (typed) => { const u = uptoPayment(typed); return u?.payTo ? [{ address: u.payTo, role: 'payee' }] : []; };

/**
 * The lines an x402 upto payment adds to a Permit2 card (in place of "a spender Guard does not know" and "can be pulled
 * immediately"), and its row text. `symbol` and `amount` as the Permit2 row shows them.
 */
export function uptoFindings(u, { now = Math.floor(Date.now() / 1000), symbol, amount, capped } = {}) {
  const out = [];
  const warn = (severity, message) => out.push({ severity, message });
  const never = u.payTo ? neverAPayee(null, u.payTo) : null;
  if (never) warn('high', neverPayeeLine(never, 'This x402 upto payment'));
  if (!u.payTo) warn('medium', 'the x402 upto payment names no readable recipient (witness.to): Guard cannot tell who the proxy would pay');
  if (u.payTo && !u.toSigned) warn('medium', 'the recipient (witness.to) is not declared as an address in the signed types: the wallet may sign something other than what Guard shows');
  const pin = u.token && u.chainId != null ? (PAY_TOKENS[u.token] || []).find((t) => t.chainId === Number(u.chainId)) : null;
  if (!pin) warn('medium', `${symbol} (${short(u.token)}) is not one of the stablecoins Leeway pins for payments${u.chainId != null ? ` on chain id ${u.chainId}` : ''}: check the token and the amount in your wallet`);
  if (u.validAfter != null && u.validAfter > BigInt(now) + BigInt(AUTH_CLOCK_SKEW_S)) warn('medium', `the payment only becomes valid from ${when(u.validAfter, now)} (witness.validAfter in the future): it can be submitted later than you might expect`);
  if (u.deadline != null && u.deadline > BigInt(now) + BigInt(AUTH_MAX_SECONDS)) warn('medium', `the payment stays valid ${u.deadline > NO_END ? 'with no end date' : `until ${when(u.deadline, now)}`}: longer than 1 hour, the most Leeway's firewall lets an agent sign without a human. Whoever holds it can submit it until then`);
  if (u.facilitator) warn('info', `the facilitator ${short(u.facilitator)} submits the payment: the proxy pays ${u.payTo ? short(u.payTo) : 'the recipient'} the amount it settles, at most the maximum signed`);
  if (!never && u.payTo) warn('medium', `the x402 upto proxy (${short(X402_UPTO_PROXY)}) can pay ${capped ? 'any amount of' : `up to ${amount}`} ${symbol} from your wallet to ${short(u.payTo)}, once: Guard cannot tell whether ${short(u.payTo)} is who you mean to pay`);
  const text = `x402 upto payment: let the x402 upto proxy (${short(X402_UPTO_PROXY)}) pay ${capped ? 'any amount of' : `up to ${amount}`} ${symbol} from your wallet to ${u.payTo ? short(u.payTo) : 'an unreadable recipient'} (witness.to), once, ${u.deadline ? `until ${when(u.deadline, now)}` : 'with a deadline already past'}`;
  const summary = never ? 'This payment goes to an address that is never a payee: the money would not reach a merchant.'
    : `An x402 upto payment: ${capped ? 'any amount of' : `at most ${amount}`} ${symbol} to ${u.payTo ? short(u.payTo) : 'an unreadable recipient'}, once. You decide whether this is who you mean to pay.`;
  return { warnings: out, text, summary, details: [`pay to (witness.to): ${u.payTo ?? '(unreadable)'}`, ...(u.facilitator ? [`facilitator: ${u.facilitator}`] : [])], never };
}

/* ---------------- Coinbase SpendPermission ---------------- */

/** True for typed data that names a SpendPermission (by primaryType, on any verifying contract). */
export const isSpendPermission = (typed) => String(typed?.primaryType ?? '') === 'SpendPermission';

/** The permission's fields: addresses lower case or null, numbers as bigint or null. */
export function decodeSpendPermission(typed) {
  if (!isSpendPermission(typed)) return null;
  const d = obj(typed.domain), m = obj(typed.message);
  return {
    manager: addrOf(d.verifyingContract), domainName: d.name != null ? String(d.name).slice(0, 64) : null, chainId: big(d.chainId),
    account: addrOf(m.account), spender: addrOf(m.spender), token: addrOf(m.token),
    allowance: big(m.allowance), period: big(m.period), start: big(m.start), end: big(m.end), salt: big(m.salt),
    extraData: typeof m.extraData === 'string' ? m.extraData : m.extraData == null ? '0x' : null,
  };
}

/** The SpendPermission's spender, for look-alike, screening and memory. */
export const spendTargets = (typed) => { const p = decodeSpendPermission(typed); return p?.spender ? [{ address: p.spender, role: 'spender' }] : []; };

/** "per day", "per hour", "per week", "every 3 days", "every 90 minutes", "every 45 seconds". */
export function per(seconds) {
  const s = Number(seconds);
  if (s === DAY) return 'per day';
  if (s === 3600) return 'per hour';
  if (s === 7 * DAY) return 'per week';
  if (s === 30 * DAY) return 'per 30 days';
  if (s % DAY === 0) return `every ${s / DAY} days`;
  if (s % 3600 === 0) return `every ${s / 3600} hours`;
  if (s % 60 === 0) return `every ${s / 60} minutes`;
  return `every ${s} seconds`;
}

/**
 * The card for a SpendPermission, or null when `typed` is not one. Rules:
 *   - every permission is at least "Review carefully": Guard cannot know the spender (an agent key, an app);
 *   - a plain-wallet spender with an unlimited allowance, no end, or more than 365 days → Do not sign (as for permits:
 *     whoever holds that one key can keep spending);
 *   - an unlimited allowance, more than 30 days, a token that is not a pinned stablecoin, another account than the
 *     connected one, extra data, a verifying contract that is not Coinbase's SpendPermissionManager, fields that differ
 *     from its struct, or values the manager would refuse → a line each.
 */
export async function analyzeSpendPermission(ctx, { chainId, from, typed, chain, now = Math.floor(Date.now() / 1000) }) {
  const p = decodeSpendPermission(typed);
  if (!p) return null;
  const warnings = [];
  const warn = (severity, message) => warnings.push({ severity, message });
  const sp = SPEND_PERMISSION;
  const official = p.manager === sp.manager;
  if (!official) warn('medium', `this signature is shaped like a Spend Permission, but its verifying contract ${p.manager ?? '(none)'} is not Coinbase's SpendPermissionManager (${sp.manager}): what it authorises depends on that contract`);
  else if (p.domainName !== sp.name) warn('medium', `the domain name "${p.domainName ?? ''}" is not "${sp.name}": the manager would not accept this signature`);
  const declared = Array.isArray(typed?.types?.SpendPermission) ? typed.types.SpendPermission : null;
  if (declared && (declared.length !== sp.fields.length || sp.fields.some((f, i) => declared[i]?.name !== f.name || declared[i]?.type !== f.type))) warn('medium', `the signed fields differ from the SpendPermission struct (${sp.type}): the manager may read it differently from what Guard shows`);

  const sigChain = p.chainId ?? big(chainId);
  if (p.chainId != null && chainId != null && big(chainId) != null && p.chainId !== big(chainId)) warn('medium', `the signature names chain id ${p.chainId}, but your wallet is on chain id ${big(chainId)}`);
  // token: the native coin (ERC-7528), a pinned stablecoin, or read from the chain
  const native = p.token === sp.native;
  const pin = p.token && sigChain != null ? (PAY_TOKENS[p.token] || []).find((t) => t.chainId === Number(sigChain)) : null;
  const meta = native ? { symbol: (chain && ctx.CHAINS?.[chain]?.symbol) || 'the native coin', decimals: 18 } : pin ?? (chain && p.token ? await tokenMeta(ctx, chain, p.token).catch(() => null) : null);
  const symbol = meta?.symbol ?? (p.token ? short(p.token) : 'an unknown token');
  const unlimited = p.allowance != null && p.allowance >= UNLIMITED;
  const amount = p.allowance == null ? '?' : unlimited ? 'unlimited' : meta ? formatUnits(p.allowance, meta.decimals) : p.allowance.toString();
  if (!native && !pin) warn('medium', `${meta?.symbol ? `${meta.symbol} (${short(p.token)})` : `the token ${p.token ?? '(none)'}`} is not one of the stablecoins Leeway pins for payments${sigChain != null ? ` on chain id ${sigChain}` : ''}: check the token and the amount in your wallet`);

  // what the manager itself refuses (onchainLimits.js buildPermission: the contract's _approve checks)
  const bad = [];
  for (const [k, max] of [['allowance', U160], ['period', U48], ['start', U48], ['end', U48], ['salt', U256]]) if (p[k] == null) bad.push(`${k} unreadable`); else if (p[k] < 0n || p[k] > max) bad.push(`${k} out of range`);
  if (!p.account || !p.spender || !p.token) bad.push(['account', 'spender', 'token'].filter((k) => !p[k]).map((k) => `${k} not an address`).join(', '));
  if (p.allowance === 0n) bad.push('zero allowance');
  if (p.period === 0n) bad.push('zero period');
  if (p.start != null && p.end != null && p.start >= p.end) bad.push('it ends before it starts');
  if (p.account && p.account === p.spender) bad.push('the spender is the account itself');
  if (p.extraData == null || !/^0x([0-9a-fA-F]{2})*$/.test(p.extraData)) bad.push('extraData is not hex bytes');
  if (bad.length) warn('medium', `the permission is not valid as written (${bad.join(', ')}): the manager would refuse it, or read it differently from what Guard shows`);
  else if (p.extraData !== '0x') warn('medium', 'the permission carries extra data (extraData) Guard does not read');
  if (p.account && from && p.account !== lc(from)) warn('medium', `the permission is for the account ${short(p.account)}, not the connected account`);

  // the spender: a plain wallet (an agent key, for example) or a contract
  const code = chain && p.spender ? await ctx.rpc(chain, 'eth_getCode', [p.spender, 'latest']).catch(() => null) : null;
  const isEoa = code === '0x';
  const days = p.end != null ? Number(p.end - (p.start != null && p.start > BigInt(now) ? p.start : BigInt(now))) / DAY : Infinity;
  const noEnd = p.end == null || p.end > NO_END;
  const veryLong = noEnd || days > VERY_LONG_DAYS;
  if (isEoa && (unlimited || veryLong)) warn('high', `${unlimited ? `unlimited ${symbol}` : `${amount} ${symbol} ${p.period ? per(p.period) : ''}`.trim()} to a plain wallet ${short(p.spender)} ${noEnd ? 'with no end date' : unlimited ? `until ${when(p.end, now)}` : `for ${Math.round(days)} days`}: whoever holds that one key can keep taking it`);
  else if (isEoa) warn('info', `the spender ${short(p.spender)} is a plain wallet (an agent's key, for example): whoever holds that key can spend within these limits`);
  if (unlimited && !isEoa) warn('medium', `unlimited ${symbol} spend permission to ${short(p.spender)}`);
  if (!veryLong || !isEoa) { if (noEnd) warn('medium', 'the spend permission has no end date'); else if (days > LONG_DAYS) warn('medium', `the spend permission stays valid for ${Math.round(days)} days`); }
  if (p.start != null && p.start > BigInt(now)) warn('info', `the permission starts on ${when(p.start, now)}`);
  if (!noEnd && p.end <= BigInt(now)) warn('medium', `the permission ended at ${when(p.end, now)}: the manager would not let anyone spend with it, so no site needs it signed`);

  // the most it adds up to if nobody revokes it: the allowance once per period still to come (the current one included)
  let total = null;
  if (!bad.length && !unlimited && !noEnd && p.end > BigInt(now)) {
    const from0 = p.start > BigInt(now) ? p.start : BigInt(now);
    const cur = p.start + ((from0 - p.start) / p.period) * p.period; // the period that holds `from0`
    const periods = (p.end - cur + p.period - 1n) / p.period;
    total = { periods, amount: meta ? formatUnits(p.allowance * periods, meta.decimals) : (p.allowance * periods).toString() };
  }
  const who = short(p.spender);
  const how = p.period ? per(p.period) : 'per period';
  const what = unlimited ? `unlimited ${symbol}` : `up to ${amount} ${symbol} ${how}`; // an unlimited allowance has no period that matters
  const range = `${p.start != null && p.start > BigInt(now) ? `from ${when(p.start, now)} ` : ''}${noEnd ? 'with no end date' : `until ${when(p.end, now)}`}`;
  const text = `Spend permission: let ${who} spend ${what} from your wallet ${range}, without asking you again${total && total.periods > 1n ? `; at most ${total.amount} ${symbol} in total over ${total.periods} periods` : ''}. You can revoke it before then (SpendPermissionManager revoke, from this wallet)`;
  // the floor: Guard does not know who the spender is
  if (p.spender) warn('medium', `${who} could spend ${what} ${noEnd ? 'with no end date' : `until ${when(p.end, now)}`}: sign only for an agent or app you trust`);

  const high = warnings.some((w) => w.severity === 'high');
  return {
    verdict: high ? 'DO_NOT_SIGN' : 'REVIEW',
    kind: 'signature',
    chain,
    method: `Spend permission${official ? ' · Coinbase SpendPermissionManager' : ' (not the SpendPermissionManager)'}`,
    grants: [{ standard: 'SpendPermission', symbol, token: p.token, amount, spender: p.spender, spender_is_contract: code == null ? null : !isEoa, valid_until: noEnd ? 'no end date' : when(p.end, now), text }],
    details: [`spender: ${p.spender ?? '(unreadable)'}`, `account: ${p.account ?? '(unreadable)'}`, `token: ${p.token ?? '(none)'}${pin ? ` (${pin.symbol} on ${pin.chain})` : native ? ' (native coin)' : ''}`],
    warnings,
    agent_permission: { standard: 'coinbase-spend-permission', spender: p.spender, account: p.account, token: p.token, allowance: p.allowance == null ? null : p.allowance.toString(), period: p.period == null ? null : Number(p.period), start: p.start == null ? null : Number(p.start), end: p.end == null ? null : p.end.toString(), manager: p.manager },
    summary: high ? 'An agent spend permission to a plain wallet with no real limit: whoever holds that one key could keep taking funds.'
      : `An agent spend permission: ${who} may spend ${what} from your wallet ${noEnd ? 'with no end date' : `until ${when(p.end, now)}`}. You decide whether you trust it.`,
  };
}

/**
 * The addresses a payment or agent-permission signature names, for the look-alike check, screening and the memory of
 * counterparties: an EIP-3009 pay-to and an x402 upto witness.to (role payee), a SpendPermission spender (role spender).
 */
export const namedTargets = (typed) => [...paymentTargets3009(typed), ...uptoTargets(typed), ...spendTargets(typed)];
