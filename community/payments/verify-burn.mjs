#!/usr/bin/env node
// Verify that a transaction on Robinhood Chain is a valid $LEEWAY burn payment for a hosted service.
// A payment is a plain ERC-20 transfer of $LEEWAY to 0x…dEaD, so every purchase is a burn, visible on the public
// burn ledger (community/burns/snapshot.mjs) like any other burn.
//
// Checks, in order (each failure has a stable `reason`):
//   bad_hash        the hash is not 32 bytes of hex
//   used            the tx was already accepted once (append-only used-tx store)
//   wrong_chain     the RPC is not Robinhood Chain (chain id 4663)
//   not_found       no receipt yet (pending or unknown)
//   reverted        receipt status is not success
//   wrong_token     a Transfer to 0x…dEaD exists, but of another token
//   wrong_destination  $LEEWAY moved, but not to 0x…dEaD
//   no_burn         no $LEEWAY Transfer at all
//   mint            a $LEEWAY "burn" in the tx comes from 0x0 (a mint straight to 0x…dEaD: nothing left a wallet)
//   too_small       the burned amount (sum of the tx's $LEEWAY transfers to 0x…dEaD) is below the minimum
//   confirmations   not enough blocks on top yet, or the block is newer than the chain's "safe" block where the RPC
//                   reports one (retry later; the tx is not marked used)
//   reorged         the receipt's block is no longer the block at that height (retry later)
//   too_old         the block is older than maxAgeSec
//   payer_mismatch  `from` was given and a burn in the tx came from another address
//   code_mismatch   `codes` were given and the amount's code digits match none of them
//   code_window     the code matches, but the tx was mined before the code was issued or after it expired
//
// Payment binding (how a burn is tied to a Telegram user), see docs/RADAR_BOT.md: the bot issues a 6-digit code and
// the user burns exactly price + code × 0.000001 $LEEWAY (e.g. 1000.004217). The code must be issued before the tx is
// mined, codes are unique while they can be claimed, and the tx can be accepted only once. `from` (a wallet the user
// proved they own) is supported by this function but not used by the bot in v1.
//
// CLI (read-only, never marks anything used):
//   node community/payments/verify-burn.mjs <txHash> --min <tokens> [--max-age-hours 48] [--confirmations 20]
//        [--from 0x…] [--code 004217]
import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEAD, RPC, TOKEN, TRANSFER, pad, rpc } from '../burns/snapshot.mjs';

export const CHAIN_ID = 4663;
export const DECIMALS = 18;
export const CODE_DIGITS = 6;
/** The code sits in decimals 1e-6 … 1e-1 of a token: 1 code unit = 10^12 wei. */
export const CODE_UNIT = 10n ** BigInt(DECIMALS - CODE_DIGITS);
const CODE_MOD = 10n ** BigInt(CODE_DIGITS);
export const DEFAULTS = Object.freeze({ minConfirmations: 20, maxAgeSec: 7 * 24 * 3600 });

const lc = (s) => String(s || '').toLowerCase();
const HASH_RE = /^0x[0-9a-f]{64}$/;
const ADDR_RE = /^0x[0-9a-f]{40}$/;
const DEAD_TOPIC = pad(DEAD);
const toBig = (h) => { try { return BigInt(h); } catch { return null; } };

/** Wei for a price in whole tokens plus a payment code: 1000 tokens + code 4217 -> 1000.004217 tokens. */
export function amountForCode(priceWei, code) {
  const c = BigInt(code);
  if (c < 1n || c >= CODE_MOD) throw new Error('code out of range');
  return BigInt(priceWei) + c * CODE_UNIT;
}
/** The code digits of an amount (decimals 1e-6 … 1e-1). */
export const codeOfAmount = (wei) => Number((BigInt(wei) / CODE_UNIT) % CODE_MOD);
export const formatCode = (code) => String(code).padStart(CODE_DIGITS, '0');

/** "1000004217000000000000" -> "1,000.004217" (exact, no float; { group: false } -> "1000.004217" to paste in a wallet). */
export function formatTokens(wei, { group = true } = {}) {
  const w = BigInt(wei); const one = 10n ** BigInt(DECIMALS);
  const whole = group ? (w / one).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',') : (w / one).toString();
  const frac = (w % one).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}
/** Whole or decimal token amount ("1000", "0.5") -> wei. Throws on anything else. */
export function parseTokens(v) {
  const s = String(v).trim();
  const m = /^(\d{1,30})(?:\.(\d{1,18}))?$/.exec(s);
  if (!m) throw new Error(`"${s}" is not a token amount`);
  return BigInt(m[1]) * 10n ** BigInt(DECIMALS) + BigInt((m[2] || '').padEnd(DECIMALS, '0') || '0');
}

/* ---------- used-tx store (append-only) ---------- */

const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
/** The MAC of a used-tx record (every field but mac): HMAC-SHA256 with a key derived from the ledger key. */
export const usedTxMac = (key, rec) => { const { mac: _m, ...rest } = rec; return createHmac('sha256', key).update(`leeway-used-tx-v1:${canon(rest)}`).digest('hex'); };
const macOk = (key, rec) => { if (typeof rec.mac !== 'string' || !/^[0-9a-f]{64}$/.test(rec.mac)) return false; const a = Buffer.from(rec.mac, 'hex'); const b = Buffer.from(usedTxMac(key, rec), 'hex'); return a.length === b.length && timingSafeEqual(a, b); };

/**
 * One JSON line per accepted tx: { tx, at, ...meta }. Read once when opened, appended synchronously, never rewritten.
 * Use one process per file (the bot is a single process); the in-process check-and-append is atomic.
 * With o.key (a Buffer: derive it from the ledger key), every record carries a MAC (red team AP-2): a line someone
 * appended without the key still counts as used (a tx is never accepted twice), but it is marked authentic: false, so
 * nothing ever credits a period from it. unauthentic() lists those lines (the owner is alarmed).
 */
export function openUsedTxStore(file, { key = null } = {}) {
  const seen = new Map();
  let needsNewline = false; // a torn last line (crash mid-write) must not swallow the next record
  if (file && fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8');
    needsNewline = text.length > 0 && !text.endsWith('\n');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (!e || typeof e !== 'object' || !HASH_RE.test(lc(e.tx)) || seen.has(lc(e.tx))) continue; // the first record of a tx wins
        Object.defineProperty(e, 'authentic', { value: key ? macOk(key, e) : true, enumerable: false });
        seen.set(lc(e.tx), e);
      } catch { /* a torn last line is ignored */ }
    }
  }
  return {
    file,
    has: (tx) => seen.has(lc(tx)),
    get: (tx) => seen.get(lc(tx)) || null,
    all: () => [...seen.values()],
    unauthentic: () => [...seen.values()].filter((e) => !e.authentic),
    keyed: !!key,
    /** Returns false (and writes nothing) when the tx is already in the store. */
    add(tx, meta = {}) {
      const k = lc(tx);
      if (seen.has(k)) return false;
      const rec = { ...meta, tx: k, at: new Date().toISOString() }; // meta can never overwrite the tx or the time
      delete rec.mac;
      if (key) rec.mac = usedTxMac(key, rec);
      Object.defineProperty(rec, 'authentic', { value: true, enumerable: false });
      if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, `${needsNewline ? '\n' : ''}${JSON.stringify(rec)}\n`); needsNewline = false; }
      seen.set(k, rec);
      return true;
    },
  };
}

/* ---------- verification ---------- */

const fail = (reason, message, extra = {}) => ({ ok: false, reason, message, ...extra });

/**
 * @param {object} o
 * @param {string} o.tx                 transaction hash
 * @param {bigint|string} o.minAmount   minimum burned amount, in wei
 * @param {number} [o.maxAgeSec]        the block must be at most this old (default 7 days)
 * @param {number} [o.minConfirmations] blocks including the tx's own (default 20)
 * @param {string} [o.from]             expected payer: every burn in the tx must come from this address
 * @param {Array<{code:number, notBefore:number, notAfter:number, minAmount?:bigint|string}>} [o.codes]  acceptable
 *                                      payment codes (times in ms): the amount's code digits must equal one, mined
 *                                      within its window, and at least its own minAmount when it has one
 * @param {object} [o.used]             used-tx store (openUsedTxStore); on success the tx is added unless consume=false
 * @param {boolean} [o.consume=true]
 * @param {object|Function} [o.meta]   extra fields written with the used-tx record (or a function of the result)
 * @param {Function} [o.now]            clock, ms
 * @param {string} [o.rpcUrl]
 * @param {Function} [o.fetchImpl]
 * @param {object} [o.rpcOptions]       { timeoutMs, retries429 } for every RPC call (an interactive check: short)
 * @param {boolean} [o.checkChain=true] ask eth_chainId (a caller that checked it once already passes false)
 */
export async function verifyBurn(o) {
  const { used = null, consume = true, meta = {}, now = Date.now, rpcUrl = RPC, fetchImpl = globalThis.fetch, rpcOptions = {}, checkChain = true } = o;
  const minConfirmations = o.minConfirmations ?? DEFAULTS.minConfirmations;
  const maxAgeSec = o.maxAgeSec ?? DEFAULTS.maxAgeSec;
  const tx = lc(o.tx).trim();
  if (!HASH_RE.test(tx)) return fail('bad_hash', 'That is not a transaction hash (0x followed by 64 hex characters).');
  let min;
  try { min = BigInt(o.minAmount); } catch { throw new Error('minAmount must be an integer amount in wei'); }
  if (min <= 0n) throw new Error('minAmount must be above zero');
  const from = o.from ? lc(o.from) : null;
  if (from && !ADDR_RE.test(from)) throw new Error('from must be an address');
  if (used?.has(tx)) return fail('used', 'This transaction was already used for a payment.');

  const call = (m, p) => rpc(m, p, rpcUrl, fetchImpl, rpcOptions);
  if (checkChain) {
    const chain = toBig(await call('eth_chainId', []));
    if (chain !== BigInt(CHAIN_ID)) return fail('wrong_chain', `The RPC is not Robinhood Chain (chain id ${CHAIN_ID}).`);
  }
  const rc = await call('eth_getTransactionReceipt', [tx]);
  if (!rc) return fail('not_found', 'No receipt for this transaction yet. If you just sent it, wait a minute and try again.');
  if (lc(rc.transactionHash) && lc(rc.transactionHash) !== tx) return fail('not_found', 'The RPC returned a different transaction.');
  if (toBig(rc.status) !== 1n) return fail('reverted', 'This transaction failed (reverted) on chain: nothing was burned.');

  // An ERC-20 Transfer has exactly 3 topics (signature, from, to) and 32 bytes of data (the amount). Anything else with
  // the same signature (an ERC-721-style event, a malformed log) is not a token transfer and is ignored.
  const transfers = (Array.isArray(rc.logs) ? rc.logs : []).filter((l) => !l.removed && Array.isArray(l.topics) && l.topics.length === 3 && lc(l.topics[0]) === TRANSFER);
  const ofToken = transfers.filter((l) => lc(l.address) === TOKEN);
  const burns = ofToken.filter((l) => lc(l.topics[2]) === DEAD_TOPIC);
  if (!burns.length) {
    if (transfers.some((l) => lc(l.topics[2]) === DEAD_TOPIC)) return fail('wrong_token', 'That transaction burned another token, not $LEEWAY.');
    if (ofToken.length) return fail('wrong_destination', 'That transaction moved $LEEWAY, but not to the burn address 0x…dEaD.');
    return fail('no_burn', 'That transaction has no $LEEWAY transfer.');
  }
  // a Transfer from 0x0 to 0x…dEaD is a mint straight to the burn address: nothing left anyone's wallet (red team AP I-1)
  if (burns.some((l) => /^0x0{64}$/.test(lc(l.topics[1])))) return fail('mint', 'That transaction minted tokens straight to the burn address: it is not a burn from a wallet.');
  let amount = 0n;
  for (const l of burns) { const v = /^0x[0-9a-f]{64}$/.test(lc(l.data)) ? toBig(l.data) : null; if (v === null) return fail('no_burn', 'Unreadable transfer amount.'); amount += v; }
  const payers = [...new Set(burns.map((l) => '0x' + lc(l.topics[1]).slice(-40)))];
  if (amount < min) return fail('too_small', `Burned ${formatTokens(amount)} $LEEWAY, below the required ${formatTokens(min)}.`, { amount });

  const blockNumber = toBig(rc.blockNumber);
  const head = toBig(await call('eth_blockNumber', []));
  const confirmations = blockNumber === null || head === null ? 0 : Number(head - blockNumber + 1n);
  if (confirmations < minConfirmations) return fail('confirmations', `Only ${Math.max(0, confirmations)} of ${minConfirmations} confirmations so far. Try again in a minute.`, { confirmations });
  // the chain's own finality where the RPC reports it (red team AP-9): the block must be at or below "safe"; a node
  // without the tag falls back to the block count above
  let safe = null;
  try { const sb = await call('eth_getBlockByNumber', ['safe', false]); safe = sb && sb.number ? toBig(sb.number) : null; } catch { safe = null; }
  if (safe !== null && blockNumber !== null && blockNumber > safe) return fail('confirmations', 'The block of this transaction is not final ("safe") yet. Try again in a few minutes.', { confirmations });
  const block = await call('eth_getBlockByNumber', [rc.blockNumber, false]);
  const blockTime = block ? Number(toBig(block.timestamp)) * 1000 : NaN;
  if (!Number.isFinite(blockTime)) return fail('not_found', 'Could not read the block of this transaction.');
  // the receipt's block must still be the block at that height (a receipt from a reorged-out block is refused)
  if (rc.blockHash && block.hash && lc(block.hash) !== lc(rc.blockHash)) return fail('reorged', 'The block of this transaction is no longer on the chain (a reorganisation). Try again in a few minutes.');
  // a payment code carries its own claim window: a burn is never "too old" while the code that asked for it can still
  // be claimed, whatever the configured maximum says now (red team AP-8)
  const ageMax = Math.max(maxAgeSec, ...(Array.isArray(o.codes) ? o.codes.map((c) => Number(c.maxAgeSec) || 0) : [0]));
  if (now() - blockTime > ageMax * 1000) return fail('too_old', 'This transaction is too old to be used as a payment.');

  if (from && payers.some((p) => p !== from)) return fail('payer_mismatch', 'The burn did not come from your verified wallet.');
  let matched = null;
  if (Array.isArray(o.codes)) {
    const digits = codeOfAmount(amount);
    const c = o.codes.find((x) => Number(x.code) === digits);
    if (!c) return fail('code_mismatch', `The amount ${formatTokens(amount)} does not end with your payment code.`, { amount, digits });
    if (blockTime < c.notBefore || blockTime > c.notAfter) return fail('code_window', 'The burn was mined before your payment code was issued or after it expired.', { amount });
    if (c.minAmount != null && amount < BigInt(c.minAmount)) return fail('too_small', `Burned ${formatTokens(amount)} $LEEWAY, below the ${formatTokens(BigInt(c.minAmount))} this payment code asks for.`, { amount });
    matched = c;
  }

  // Check-and-add with no await in between: two concurrent verifications of the same tx cannot both succeed.
  if (used?.has(tx)) return fail('used', 'This transaction was already used for a payment.');
  const result = { ok: true, tx, amount, payers, from: payers[0], blockNumber: Number(blockNumber), blockTime, confirmations, code: matched ? matched.code : null, matched };
  if (used && consume) used.add(tx, { ...(typeof meta === 'function' ? meta(result) : meta), amount: amount.toString(), from: payers[0], payers, block: Number(blockNumber) });
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2); const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  if (!a[0] || !opt('--min')) { console.error('usage: verify-burn.mjs <txHash> --min <tokens> [--max-age-hours 48] [--confirmations 20] [--from 0x…] [--code 004217]'); process.exit(2); }
  const code = opt('--code');
  const r = await verifyBurn({
    tx: a[0], minAmount: parseTokens(opt('--min')), maxAgeSec: opt('--max-age-hours') ? Number(opt('--max-age-hours')) * 3600 : undefined,
    minConfirmations: opt('--confirmations') ? Number(opt('--confirmations')) : undefined, from: opt('--from'),
    codes: code ? [{ code: Number(code), notBefore: 0, notAfter: Infinity }] : undefined,
  });
  console.log(r.ok ? `OK: ${formatTokens(r.amount)} $LEEWAY burned by ${r.payers.join(', ')} in block ${r.blockNumber} (${r.confirmations} confirmations)` : `REFUSED (${r.reason}): ${r.message}`);
  process.exit(r.ok ? 0 : 1);
}
