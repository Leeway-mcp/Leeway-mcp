// GENERATED from extension/lib/eip3009.js by `npm run sync-site`. Do not edit here.
// EIP-3009 payment signatures in plain words: TransferWithAuthorization and ReceiveWithAuthorization, the signatures
// x402 "exact" payments and Circle Gateway payments are made of. One signature moves a fixed amount of a token from your
// wallet to one address, once, inside a validity window, and whoever holds it can submit it: a bearer payment.
//
// The decode is the server's (server/src/firewall.js classifyTypedData, `transfer`: token, from, to, value, validAfter,
// validBefore, parity in test/eip3009.test.mjs), and so are the checks:
//   - "never a payee" (lib/payees-data.js, generated from server/src/payees.js): a burn, zero or low address 0x0-0xffff,
//     Permit2, the x402 upto proxy, Circle's GatewayWallet or a pinned stablecoin contract as the `to` of a
//     TransferWithAuthorization → Do not sign, naming what the address is;
//   - the validity window (firewall.js authWindow): longer than AUTH_MAX_SECONDS (1 hour, the server's default), a
//     validAfter more than 5 minutes ahead, or no readable validBefore → a line of its own;
//   - a token that is not one of the pinned payment stablecoins on the signature's chain → a line of its own.
// Every payment is at least "Review carefully": Guard cannot know whether the pay-to is the merchant you mean to pay (as a
// permit to any spender but the Universal Router is at least Review). Look-alike and sanctions checks on the pay-to run
// in background.js (paymentTargets). Pure except for tokenMeta of a token that is not pinned (the existing RPC).
import { neverAPayee, PAY_TOKENS, GATEWAY, NEVER_A_PAYEE } from './payees-data.js';
import { tokenMeta, formatUnits } from './onchain.js';
import { when } from './router.js';

/** How long an authorization may stay valid without its own line: server/src/firewall.js AUTH_MAX_SECONDS (default). */
export const AUTH_MAX_SECONDS = 3600;
/** A validAfter up to this far ahead is the site's clock, not a post-dated payment (firewall.js AUTH_CLOCK_SKEW_S). */
export const AUTH_CLOCK_SKEW_S = 300;
const FAR = 10n ** 11n; // after the year 5138: no expiry in practice (firewall.js authWindow)
// the EIP-3009 struct, as the token contracts hash it
const FIELDS = { from: 'address', to: 'address', value: 'uint256', validAfter: 'uint256', validBefore: 'uint256', nonce: 'bytes32' };

const lc = (s) => String(s ?? '').toLowerCase();
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const short = (a) => { const s = a == null ? '' : String(a); return s ? `${s.slice(0, 6)}…${s.slice(-4)}` : '?'; };
// the server's readers (firewall.js big / addrOf): a value that cannot be read is null, never 0
export const big = (v) => { try { return v == null || v === '' ? null : BigInt(typeof v === 'number' ? Math.trunc(v) : v); } catch { return null; } };
export const addrOf = (v) => (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? lc(v) : null);
const span = (s) => { const n = Number(s); return n >= 86400 * 2 ? `${Math.floor(n / 86400)} days` : n >= 7200 ? `${Math.floor(n / 3600)} hours` : n >= 120 ? `${Math.floor(n / 60)} minutes` : `${n} seconds`; };

/** True for typed data whose primaryType is an EIP-3009 authorization. */
export const is3009 = (typed) => /^(Transfer|Receive)WithAuthorization$/.test(String(typed?.primaryType ?? ''));

/**
 * The authorization as the server reads it (classifyTypedData `transfer`), with the domain's chain id and app name.
 * { primaryType, token, from, to, value, validAfter, validBefore (bigint | null), chainId (bigint | null), app } or null.
 */
export function decode3009(typed) {
  if (!is3009(typed)) return null;
  const d = obj(typed.domain), m = obj(typed.message);
  return { primaryType: String(typed.primaryType), token: addrOf(d.verifyingContract), from: addrOf(m.from), to: addrOf(m.to), value: big(m.value), validAfter: big(m.validAfter), validBefore: big(m.validBefore), chainId: big(d.chainId), app: d.name != null ? String(d.name).slice(0, 64) : null };
}

/**
 * The pinned payment token a signature names: { symbol, decimals, chain, gateway? } or null. A pin counts only on its
 * own chain. A Circle Gateway payment (domain "GatewayWalletBatched" version 1 on the pinned GatewayWallet) is USDC from
 * the Gateway balance, in 6 decimals (circle.js); any other Gateway version is another token, not read here.
 */
export function payToken(typed, token, chainId) {
  if (!token || chainId == null) return null;
  const id = Number(chainId), d = obj(typed?.domain);
  const gw = Object.entries(GATEWAY.wallets).find(([, w]) => w.address === token && w.chainId === id);
  if (gw && d.name === GATEWAY.name && String(d.version ?? '') === GATEWAY.version) return { symbol: 'USDC', decimals: 6, chain: gw[0], gateway: true };
  const pin = (PAY_TOKENS[token] || []).find((t) => t.chainId === id);
  return pin ? { symbol: pin.symbol, decimals: pin.decimals, chain: pin.chain } : null;
}

/**
 * The validity window against `now` (unix seconds): `forced` are the server's reasons for a human (firewall.js authWindow:
 * a validAfter in the future, no readable validBefore, longer than AUTH_MAX_SECONDS), each { kind, message } in Guard's
 * words; `expired` when validBefore has passed (it can no longer be submitted).
 */
export function authWindowReasons(validAfter, validBefore, now, maxSeconds = AUTH_MAX_SECONDS) {
  const n = BigInt(Math.floor(Number(now))), va = validAfter, vb = validBefore;
  const forced = [];
  if (va != null && va > n + BigInt(AUTH_CLOCK_SKEW_S)) forced.push({ kind: 'later', message: `only becomes valid ${va >= FAR ? 'in a far future' : `from ${when(va, Number(n))}`} (validAfter in the future): it can be submitted later than you might expect` });
  if (vb == null) forced.push({ kind: 'no-expiry', message: 'has no readable expiry (validBefore): whoever holds it could submit it at any time' });
  else if (vb > n && vb - n > BigInt(Math.max(0, Math.floor(maxSeconds)))) forced.push({ kind: 'long', message: vb >= FAR ? 'has no expiry in practice: whoever holds it could submit it at any time' : `stays valid for ${span(vb - n)}, until ${when(vb, Number(n))}: longer than 1 hour, the most Leeway's firewall lets an agent sign without a human. Whoever holds it can submit it until then` });
  return { forced, expired: vb != null && vb <= n };
}

/** Why a never-a-payee address is never paid, for a person (the server's reason, without the agent-only wording). */
export function neverPayeeLine(never, what = 'This payment') {
  const why = never.kind === 'burn' ? 'no one can spend from it, so the payment would be lost'
    : never.kind === 'stablecoin' ? "it is a token contract, not a merchant's account, and a token sent there this way is credited to no one"
      : "it is a contract that settles payments, not a merchant's account, and a token sent there this way is credited to no one";
  return `${what} goes to ${never.what}, which is never a payee: ${why}. Ask the merchant for the address it is actually paid at`;
}

/** The pay-to of a TransferWithAuthorization (or the receiver of a ReceiveWithAuthorization), for look-alike and screening. */
export function paymentTargets3009(typed) {
  const d = decode3009(typed);
  return d?.to ? [{ address: d.to, role: 'payee' }] : [];
}

/**
 * The card for an EIP-3009 authorization, or null when `typed` is not one. `chain`: Guard's chain name for the
 * signature (null when Guard has no RPC for it: the pins still apply by chain id).
 */
export async function analyze3009(ctx, { chainId, from, typed, chain, now = Math.floor(Date.now() / 1000) }) {
  const d = decode3009(typed);
  if (!d) return null;
  const warnings = [];
  const warn = (severity, message) => warnings.push({ severity, message });
  const receive = d.primaryType === 'ReceiveWithAuthorization';
  const sigChain = d.chainId ?? big(chainId);
  const pin = payToken(typed, d.token, sigChain);
  // a token that is not pinned: its symbol and decimals from the chain, when Guard can read that chain
  const meta = pin ?? (chain && d.token ? await tokenMeta(ctx, chain, d.token).catch(() => null) : null);
  const symbol = meta?.symbol ?? (d.token ? short(d.token) : 'an unknown token');
  const amount = d.value == null ? 'an unreadable amount of' : meta ? formatUnits(d.value, meta.decimals) : d.value.toString();
  const to = d.to ? short(d.to) : 'an unreadable address';

  const never = !receive && d.to ? neverAPayee(chain, d.to) : null;
  if (never) warn('high', neverPayeeLine(never));
  if (!d.to) warn('medium', 'the payment names no readable recipient (to): Guard cannot tell who would be paid');
  if (d.from && from && d.from !== lc(from)) warn('medium', `the authorization moves funds of ${short(d.from)}, not the connected account`);
  if (d.chainId != null && chainId != null && big(chainId) != null && d.chainId !== big(chainId)) warn('medium', `the signature names chain id ${d.chainId}, but your wallet is on chain id ${big(chainId)}`);
  if (d.value == null) warn('medium', 'the amount (value) cannot be read');
  if (!pin) warn('medium', `${meta?.symbol ? `${meta.symbol} (${short(d.token)})` : `the token ${d.token ?? '(none)'}`} is not one of the stablecoins Leeway pins for payments${sigChain != null ? ` on chain id ${sigChain}` : ''}: check the token and the amount in your wallet`);
  // fields the signature declares: a wallet signs only those, so a site could show a `to` that is not signed
  const declared = Array.isArray(typed?.types?.[d.primaryType]) ? typed.types[d.primaryType] : null;
  if (declared) {
    const names = declared.map((f) => f?.name);
    const off = Object.entries(FIELDS).filter(([k, t]) => !declared.some((f) => f?.name === k && f?.type === t)).map(([k]) => k);
    const extra = names.filter((k) => !Object.hasOwn(FIELDS, k));
    if (off.length || extra.length) warn('medium', `this is not the standard EIP-3009 layout (${[...off.map((k) => `${k} missing or retyped`), ...extra.map((k) => `extra field ${String(k).slice(0, 30)}`)].slice(0, 4).join(', ')}): the token contract may read it differently from what Guard shows`);
  }
  const win = authWindowReasons(d.validAfter, d.validBefore, now);
  for (const f of win.forced) warn('medium', `the payment ${f.message}`);
  if (win.expired) warn('medium', `the authorization expired at ${when(d.validBefore, now)}: it can no longer be submitted, so no site needs it signed`);
  if (pin?.gateway) warn('info', `a Circle Gateway payment: the ${amount} USDC comes from your Gateway balance held by Circle's GatewayWallet (${short(d.token)}), not from your wallet's token balance`);
  if (receive) {
    const named = d.to ? NEVER_A_PAYEE.get(d.to) : null;
    warn('info', `ReceiveWithAuthorization: only ${to} can submit it, and the tokens go to it${named ? ` (${named.name})` : ''}`);
  }
  // the floor: a payment to anyone is at least "Review carefully"
  if (!never && d.to) warn('medium', `whoever holds this signature can move ${amount} ${symbol} ${pin?.gateway ? 'from your Gateway balance' : 'from your wallet'} to ${to} once${d.validBefore != null && d.validBefore < FAR ? `, until ${when(d.validBefore, now)}` : ''}: Guard cannot tell whether ${to} is who you mean to pay`);

  const later = d.validAfter != null && d.validAfter > BigInt(now) + BigInt(AUTH_CLOCK_SKEW_S);
  const validity = d.validBefore == null ? 'with no readable expiry' : `${later ? `valid from ${when(d.validAfter, now)} ` : 'valid '}until ${when(d.validBefore, now)}`;
  const text = receive
    ? `Let ${to} collect ${amount} ${symbol} from your wallet, ${validity}; only ${to} can submit it, once`
    : `Pay ${amount} ${symbol} to ${to}${pin?.gateway ? ' from your Circle Gateway balance' : ''}, ${validity}; anyone holding this signature can submit it once`;
  const high = warnings.some((w) => w.severity === 'high');
  const app = d.app ? ` · ${d.app.slice(0, 40)}` : '';
  return {
    verdict: high ? 'DO_NOT_SIGN' : 'REVIEW',
    kind: 'signature',
    chain,
    method: `EIP-3009 ${receive ? 'ReceiveWithAuthorization' : 'payment'}${app}`,
    grants: [{ standard: `EIP-3009 ${d.primaryType}`, symbol, token: d.token, amount: d.value == null ? '?' : amount, spender: d.to, spender_is_contract: null, valid_until: d.validBefore != null ? when(d.validBefore, now) : null, text }],
    details: [`pay to: ${d.to ?? '(unreadable)'}`, `token: ${d.token ?? '(none)'}${pin ? ` (${pin.symbol} on ${pin.chain}${pin.gateway ? ', Circle Gateway' : ''})` : ''}`],
    warnings,
    payment: { standard: 'eip3009', primaryType: d.primaryType, to: d.to, from: d.from, token: d.token, value: d.value == null ? null : d.value.toString(), validAfter: d.validAfter == null ? null : d.validAfter.toString(), validBefore: d.validBefore == null ? null : d.validBefore.toString(), never_a_payee: never ? never.kind : null },
    summary: never ? 'This payment goes to an address that is never a payee: the money would not reach a merchant.'
      : `A payment signature: ${amount} ${symbol} to ${to}, once. You decide whether this is who you mean to pay.`,
  };
}
