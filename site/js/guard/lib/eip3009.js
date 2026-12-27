// GENERATED from extension/lib/eip3009.js by `npm run sync-site`. Do not edit here.
// EIP-3009 payment signatures in plain words: TransferWithAuthorization and ReceiveWithAuthorization, the signatures
// x402 "exact" payments and Circle Gateway payments are made of. One signature moves a fixed amount of a token from your
// wallet to one address, once, inside a validity window, and whoever holds it can submit it: a bearer payment.
//
// The decode is the server's (server/src/firewall.js classifyTypedData `transfer`: token, from, to, value, validAfter,
// validBefore), read with the strict integer rule of server/src/canonical.js (a negative, out-of-range, non-integer or
// unsafe-number value is unreadable, as the firewall refuses it), and so are the checks (parity: test/eip3009.test.mjs,
// against the firewall's full decision through the real proxy):
//   - "never a payee" (lib/payees-data.js, generated from server/src/payees.js): a burn, zero or low address 0x0-0xffff,
//     Permit2, the x402 upto proxy, Circle's GatewayWallet or a pinned stablecoin contract as the `to` of a
//     TransferWithAuthorization → Do not sign, naming what the address is;
//   - an amount or a pay-to Guard cannot read → Do not sign (the firewall refuses it as invalid);
//   - the validity window (firewall.js authWindow): longer than AUTH_MAX_SECONDS (1 hour, the server's default), a
//     validAfter more than 5 minutes ahead, or no readable validBefore → a line of its own;
//   - a token that is not one of the pinned payment stablecoins on the signature's chain → a line of its own.
// A ReceiveWithAuthorization can only be submitted by its `to`; when that is Multicall3, which anyone can make call
// anything, it is a bearer payment too (Do not sign). Every payment is at least "Review carefully": Guard cannot know
// whether the pay-to is the merchant you mean to pay (as a permit to any spender but the Universal Router is at least
// Review). Look-alike and sanctions checks on the pay-to run in background.js. Network: tokenMeta of a token that is not
// pinned and the code at a ReceiveWithAuthorization's `to`, on the signature's own chain only.
import { neverAPayee, PAY_TOKENS, GATEWAY, NEVER_A_PAYEE } from './payees-data.js';
import { tokenMeta, formatUnits } from './onchain.js';
import { when } from './router.js';
import { chainName } from './chains.js';
import { MULTICALL3 } from './wrappers.js';

/** How long an authorization may stay valid without its own line: server/src/firewall.js AUTH_MAX_SECONDS (default). */
export const AUTH_MAX_SECONDS = 3600;
/** A validAfter up to this far ahead is the site's clock, not a post-dated payment (firewall.js AUTH_CLOCK_SKEW_S). */
export const AUTH_CLOCK_SKEW_S = 300;
const FAR = 10n ** 11n; // after the year 5138: no expiry in practice (firewall.js authWindow)
const NO_END = 253_402_300_799n; // router.js when(): later than this reads "no end date"
// the EIP-3009 struct, as the token contracts hash it
const FIELDS = { from: 'address', to: 'address', value: 'uint256', validAfter: 'uint256', validBefore: 'uint256', nonce: 'bytes32' };

const lc = (s) => String(s ?? '').toLowerCase();
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const short = (a) => { const s = a == null ? '' : String(a); return s ? `${s.slice(0, 6)}…${s.slice(-4)}` : '?'; };
export const addrOf = (v) => (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? lc(v) : null);
/**
 * An unsigned integer as server/src/canonical.js integer() reads it: a JSON number that is a safe integer, a decimal
 * string without sign or leading zeros, or 0x hex (1 to 64 digits), within 0 … 2^bits - 1. Anything else is null
 * (unreadable): the firewall refuses it, and a wallet may sign a different number than any reader shows.
 */
export function uintOf(v, bits = 256) {
  let b = null;
  if (typeof v === 'number' && Number.isSafeInteger(v)) b = BigInt(v);
  else if (typeof v === 'string' && (/^(0|[1-9]\d*)$/.test(v) || /^0x[0-9a-fA-F]{1,64}$/.test(v))) b = BigInt(v);
  return b != null && b >= 0n && b <= 2n ** BigInt(bits) - 1n ? b : null;
}
const span = (s) => { const n = Number(s); return n >= 86400 * 2 ? `${Math.floor(n / 86400)} days` : n >= 7200 ? `${Math.floor(n / 3600)} hours` : n >= 120 ? `${Math.floor(n / 60)} minutes` : `${n} seconds`; };

/** A date for a card, always with its time zone: "2026-12-27 12:32 UTC", "2027-03-01 UTC", or "no end date". */
export function whenUtc(t, now = Math.floor(Date.now() / 1000)) {
  const s = when(t, now);
  return /^\d{4}-\d\d-\d\d$/.test(s) ? `${s} UTC` : s;
}
/** An amount in token units; a non-zero amount below the shown precision reads "less than 0.000001", never "0". */
export function amountText(v, decimals) {
  const s = formatUnits(v, decimals);
  return v > 0n && /^0(\.0*)?$/.test(s) ? `less than ${decimals >= 6 ? '0.000001' : formatUnits(1n, decimals)}` : s;
}
/** A token for a row: its symbol, marked when it is not a pinned token (a site can deploy a token called anything). */
export const tokenLabel = (symbol, token, pinned) => (pinned && symbol ? symbol : symbol ? `${symbol} (unverified token ${short(token)})` : token ? `unverified token ${short(token)}` : 'an unknown token');
/**
 * The chain Guard reads for a signature: the domain's chain when Guard has an RPC for it; null when the domain names a
 * chain Guard has none for (nothing is read, rather than reading the wallet's chain); the wallet's chain when the domain
 * names none. `chainNote`: the line that says which.
 */
export function readChain(rawChainId, sigChainId, walletChain) {
  if (rawChainId == null) return { chain: walletChain, note: 'the signature names no chain id: the contract it is for would reject it, and Guard read the wallet\'s chain for what it shows' };
  if (sigChainId == null) return { chain: null, note: `the signature's chain id (${String(rawChainId).slice(0, 30)}) cannot be read: Guard read nothing from any chain for it` };
  let name = null;
  try { name = chainName(sigChainId); } catch { /* unreadable */ }
  return name ? { chain: name, note: null } : { chain: null, note: `Guard has no RPC for chain id ${sigChainId}: it read nothing from that chain (the token, the code at the addresses)` };
}

/** True for typed data whose primaryType is an EIP-3009 authorization. */
export const is3009 = (typed) => /^(Transfer|Receive)WithAuthorization$/.test(String(typed?.primaryType ?? ''));

/**
 * The authorization as the server reads it (classifyTypedData `transfer`), each number read with the canonical rule
 * (uintOf), with the domain's chain id and app name. { primaryType, token, from, to, value, validAfter, validBefore
 * (bigint | null), chainId (bigint | null), rawChainId, app } or null.
 */
export function decode3009(typed) {
  if (!is3009(typed)) return null;
  const d = obj(typed.domain), m = obj(typed.message);
  return { primaryType: String(typed.primaryType), token: addrOf(d.verifyingContract), from: addrOf(m.from), to: addrOf(m.to), value: uintOf(m.value), validAfter: uintOf(m.validAfter), validBefore: uintOf(m.validBefore), chainId: uintOf(d.chainId), rawChainId: d.chainId ?? null, rawValue: m.value, rawTo: m.to, app: d.name != null ? String(d.name).slice(0, 64) : null };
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
  if (va != null && va > n + BigInt(AUTH_CLOCK_SKEW_S)) forced.push({ kind: 'later', message: `only becomes valid ${va >= FAR ? 'in a far future' : `from ${whenUtc(va, Number(n))}`} (validAfter in the future): it can be submitted later than you might expect` });
  if (vb == null) forced.push({ kind: 'no-expiry', message: 'has no readable expiry (validBefore): whoever holds it could submit it at any time' });
  else if (vb > n && vb - n > BigInt(Math.max(0, Math.floor(maxSeconds)))) forced.push({ kind: 'long', message: vb >= FAR ? 'has no expiry in practice: whoever holds it could submit it at any time' : `stays valid for ${span(vb - n)}, until ${whenUtc(vb, Number(n))}: longer than 1 hour, the most Leeway's firewall lets an agent sign without a human. Whoever holds it can submit it until then` });
  return { forced, expired: vb != null && vb <= n };
}

/** Why a never-a-payee address is never paid, for a person (the server's reason, without the agent-only wording). */
export function neverPayeeLine(never, what = 'This payment') {
  const why = never.kind === 'burn' ? 'no one can spend from it, so the payment would be lost'
    : never.kind === 'public-executor' ? 'anyone can make it call any contract, so a token sent there can be taken by whoever calls it next, and the payment would be lost'
    : never.kind === 'stablecoin' ? "it is a token contract, not a merchant's account, and a token sent there this way is credited to no one"
      : "it is a contract that settles payments, not a merchant's account, and a token sent there this way is credited to no one";
  return `${what} goes to ${never.what}, which is never a payee: ${why}. Ask the merchant for the address it is actually paid at`;
}

/*
 * Public executors: contracts anyone can make call anything (Multicall3). A token sent to one can be taken by whoever
 * calls it next, and one named as the receiver of a ReceiveWithAuthorization lets anyone trigger the payment.
 * The table is read from payees-data.js (NEVER_A_PAYEE rows of kind 'public-executor'), with Guard's own Multicall3
 * entry until the server's table lands.
 * TODO(feat/1.12-public-executors): the server adds a verified 'public-executor' kind to server/src/payees.js
 * NEVER_A_PAYEE; once sync-core carries it here, LOCAL_PUBLIC_EXECUTORS can go (the lookups below already read it).
 */
const LOCAL_PUBLIC_EXECUTORS = new Map([[MULTICALL3, { kind: 'public-executor', name: 'Multicall3' }]]);
/** A public executor at `address` ({ kind: 'public-executor', name, what }), or null. */
export function publicExecutor(address) {
  const a = addrOf(address);
  if (!a) return null;
  const row = NEVER_A_PAYEE.get(a);
  const hit = row?.kind === 'public-executor' ? row : LOCAL_PUBLIC_EXECUTORS.get(a);
  return hit ? { kind: 'public-executor', name: hit.name, what: `${hit.name} (${a})` } : null;
}
/** Why a pay-to is never a payee (payees-data.js neverAPayee, then the public executors), or null. */
export const payeeCheck = (chain, address) => neverAPayee(chain, address) ?? publicExecutor(address);

/** The pay-to of a TransferWithAuthorization (or the receiver of a ReceiveWithAuthorization), for look-alike and screening. */
export function paymentTargets3009(typed) {
  const d = decode3009(typed);
  return d?.to ? [{ address: d.to, role: 'payee' }] : [];
}

/**
 * The card for an EIP-3009 authorization, or null when `typed` is not one. `chain`: the wallet's chain name (used only
 * when the domain names no chain).
 */
export async function analyze3009(ctx, { chainId, from, typed, chain: walletChain, now = Math.floor(Date.now() / 1000) }) {
  const d = decode3009(typed);
  if (!d) return null;
  const warnings = [];
  const warn = (severity, message) => warnings.push({ severity, message });
  const receive = d.primaryType === 'ReceiveWithAuthorization';
  const wallet = chainId == null ? null : uintOf(typeof chainId === 'number' ? chainId : String(chainId));
  const sigChain = d.rawChainId == null ? wallet : d.chainId;
  const { chain, note } = readChain(d.rawChainId, d.chainId, walletChain);
  const pin = payToken(typed, d.token, sigChain);
  // a token that is not pinned: its symbol and decimals from the signature's chain, when Guard has an RPC for it
  const meta = pin ?? (chain && d.token ? await tokenMeta(ctx, chain, d.token).catch(() => null) : null);
  const symbol = tokenLabel(meta?.symbol, d.token, Boolean(pin || meta?.curated));
  const amount = d.value == null ? 'an unreadable amount of' : meta ? amountText(d.value, meta.decimals) : `${d.value.toString()} base units of`;
  const to = d.to ? short(d.to) : 'an unreadable address';

  // the receiver of a ReceiveWithAuthorization submits it itself: who that is decides who can trigger the payment
  let receiver = null;
  if (receive && d.to) {
    if (publicExecutor(d.to)) receiver = 'public';
    else if (neverAPayee(chain, d.to)?.kind === 'burn') receiver = 'burn';
    else {
      const code = chain ? await ctx.rpc(chain, 'eth_getCode', [d.to, 'latest']).catch(() => null) : null;
      receiver = code == null ? 'unknown' : code === '0x' ? 'wallet' : /^0xef0100/i.test(code) ? 'delegated' : 'contract';
    }
  }

  const never = !receive && d.to ? payeeCheck(chain, d.to) : null;
  if (never) warn('high', neverPayeeLine(never));
  if (!d.to) warn('high', `Guard cannot read to whom this payment goes (to: ${String(d.rawTo ?? 'missing').slice(0, 50)}): your wallet may sign a different address`);
  if (d.value == null) warn('high', `Guard cannot read how much this payment moves (value: ${String(d.rawValue ?? 'missing').slice(0, 50)}): it is not a whole number from 0 to 2^256 - 1, so your wallet may sign a different number`);
  const pe = receiver === 'public' ? publicExecutor(d.to) : null;
  if (pe) warn('high', `the receiver is ${pe.name} (${short(d.to)}), which anyone can make call anything: anyone holding this signature can have it collect the ${symbol} and take it in the same transaction`);
  if (d.from && from && d.from !== lc(from)) warn('medium', `the authorization moves funds of ${short(d.from)}, not the connected account`);
  if (d.chainId != null && wallet != null && d.chainId !== wallet) warn('medium', `the signature names chain id ${d.chainId}, but your wallet is on chain id ${wallet}`);
  if (note) warn('medium', note);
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
  if (win.expired) warn('medium', `the authorization expired at ${whenUtc(d.validBefore, now)}: it can no longer be submitted, so no site needs it signed`);
  if (pin?.gateway) warn('info', `a Circle Gateway payment: the ${amount} USDC comes from your Gateway balance held by Circle's GatewayWallet (${short(d.token)}), not from your wallet's token balance`);
  const named = receive && d.to ? NEVER_A_PAYEE.get(d.to) : null;
  if (receiver === 'burn') warn('medium', `the receiver ${to} is a burn or reserved address: no one can submit this authorization, so no site needs it signed`);
  if (receiver === 'contract' || receiver === 'unknown') warn('info', `ReceiveWithAuthorization: only ${receiver === 'unknown' ? `${to} (Guard could not read whether it is a contract)` : `the contract ${to}`} can submit it, and the tokens go to it${named ? ` (${named.name})` : ''}; what happens to them then depends on that contract's code: if anyone can make it call, as with a multicall or a router, anyone can take them`);
  if (receiver === 'wallet' || receiver === 'delegated') warn('info', `ReceiveWithAuthorization: only ${to} can submit it, from its own account, and the tokens go to it${named ? ` (${named.name})` : ''}`);
  // the floor: a payment to anyone is at least "Review carefully"
  const until = d.validBefore != null && d.validBefore < FAR ? `, until ${whenUtc(d.validBefore, now)}` : '';
  const source = pin?.gateway ? 'from your Gateway balance' : 'from your wallet';
  if (!never && d.to && d.value != null && receiver !== 'public' && receiver !== 'burn') {
    warn('medium', receive
      ? `${to} can move ${amount} ${symbol} ${source} to itself once${until}: Guard cannot tell whether ${to} is who you mean to pay`
      : `whoever holds this signature can move ${amount} ${symbol} ${source} to ${to} once${until}: Guard cannot tell whether ${to} is who you mean to pay`);
  }

  const later = d.validAfter != null && d.validAfter > BigInt(now) + BigInt(AUTH_CLOCK_SKEW_S);
  const validity = d.validBefore == null ? 'with no readable expiry' : d.validBefore > NO_END ? `${later ? `valid from ${whenUtc(d.validAfter, now)}, ` : ''}with no expiry in practice` : `${later ? `valid from ${whenUtc(d.validAfter, now)} ` : 'valid '}until ${whenUtc(d.validBefore, now)}`;
  const who = receiver === 'public' ? 'anyone can make it submit this, once' : receiver === 'burn' ? 'no one can submit it' : `only ${to} can submit it, once`;
  const text = receive
    ? `Let ${to} collect ${amount} ${symbol} from your wallet, ${validity}; ${who}`
    : `Pay ${amount} ${symbol} to ${to}${pin?.gateway ? ' from your Circle Gateway balance' : ''}, ${validity}; anyone holding this signature can submit it once`;
  const high = warnings.some((w) => w.severity === 'high');
  // the domain name is the site's own text: shown as such, never as a verified name
  const app = d.app ? ` · "${d.app.slice(0, 40)}" (name given by the site, not verified)` : '';
  return {
    verdict: high ? 'DO_NOT_SIGN' : 'REVIEW',
    kind: 'signature',
    chain,
    method: `EIP-3009 ${receive ? 'ReceiveWithAuthorization' : 'payment'}${app}`,
    grants: [{ standard: `EIP-3009 ${d.primaryType}`, symbol, token: d.token, amount: d.value == null ? '?' : amount, spender: d.to, spender_is_contract: null, valid_until: d.validBefore != null ? whenUtc(d.validBefore, now) : null, text }],
    details: [`pay to: ${d.to ?? '(unreadable)'}`, `token: ${d.token ?? '(none)'}${pin ? ` (${pin.symbol} on ${pin.chain}${pin.gateway ? ', Circle Gateway' : ''})` : ''}`],
    warnings,
    payment: { standard: 'eip3009', primaryType: d.primaryType, to: d.to, from: d.from, token: d.token, value: d.value == null ? null : d.value.toString(), validAfter: d.validAfter == null ? null : d.validAfter.toString(), validBefore: d.validBefore == null ? null : d.validBefore.toString(), never_a_payee: never ? never.kind : null },
    summary: never ? 'This payment goes to an address that is never a payee: the money would not reach a merchant.'
      : !d.to || d.value == null ? 'Guard cannot read who this payment pays or how much: your wallet may sign something else than any app shows.'
        : receiver === 'public' ? `Anyone holding this signature can take the payment through ${pe.name}.`
          : receiver === 'burn' ? 'No one can submit this authorization: no funds can move with it, and no site needs it signed.'
          : `A payment signature: ${amount} ${symbol} to ${to}, once. You decide whether this is who you mean to pay.`,
  };
}
