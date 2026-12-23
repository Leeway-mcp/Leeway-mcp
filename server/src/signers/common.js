// Shared pieces of the pluggable signers: provider HTTP with secret scrubbing, RFC 8785 canonical JSON, transaction
// preparation, verification of what a provider signed, broadcast and receipts. Nothing here logs; error messages are
// scrubbed of every configured secret before they leave this module.
import { serializeTransaction, parseTransaction, recoverTransactionAddress, keccak256, getAddress, verifyTypedData } from 'viem';
import { CHAINS } from '../data.js';
import { SECRET_KEYS } from './config.js';
// stopguard.js (and through it policy.js) is loaded on first send, not on import: common.js is imported by code and tests
// that set the state folder (LEEWAY_LEDGER and the like) after their static imports (test/signers-e2e/cassette.mjs)
const stopguard = () => import('../stopguard.js');

const lc = (s) => String(s ?? '').toLowerCase();
export const toHex = (n) => '0x' + BigInt(n).toString(16);

/* ---------------- secrets ---------------- */
const secrets = new Set();
/** Adds a value that must never appear in an error or a result (an API secret, a derived Basic token). */
export function registerSecret(v) { const s = String(v ?? ''); if (s.length >= 8) secrets.add(s); }
for (const k of [...SECRET_KEYS, 'LEEWAY_AGENT_KEY']) registerSecret(process.env[k]);
/** `text` with every registered secret replaced by [redacted], cut to `max` characters. */
export function redact(text, max = 300) {
  let s = String(text ?? '');
  for (const v of secrets) if (s.includes(v)) s = s.split(v).join('[redacted]');
  return s.replace(/[\u0000-\u001f]/g, ' ').slice(0, max);
}

/**
 * A signer error. `broadcast` follows wallet.js: 'not_sent' when nothing can have reached the network (the request was
 * refused, the signature failed, the node rejected the raw transaction), 'maybe' when the outcome is unknown.
 */
export function signerError(message, broadcast, extra = {}) {
  return Object.assign(new Error(redact(message, 400)), { broadcast, ...extra });
}

/* ---------------- RFC 8785 (JSON Canonicalization Scheme) ---------------- */
// Keys sorted by UTF-16 code units (Array.prototype.sort), primitives as ECMAScript JSON.stringify writes them (which is
// what RFC 8785 specifies for strings and numbers), no whitespace, undefined members dropped like JSON.stringify.
export function canonicalize(v) {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('canonical JSON: non-finite number');
    if (typeof v === 'bigint') throw new Error('canonical JSON: bigint');
    return JSON.stringify(v);
  }
  if (typeof v.toJSON === 'function') return canonicalize(v.toJSON());
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined || typeof x === 'function' ? 'null' : canonicalize(x))).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined && typeof v[k] !== 'function').sort().map((k) => `${JSON.stringify(k)}:${canonicalize(v[k])}`).join(',')}}`;
}

/* ---------------- provider HTTP ---------------- */
/**
 * The human-readable part of a provider's error answer, in the shapes the providers document (read 2026-12-06): Privy
 * `{error}` or `{error: {message}}` with a snake_case `code` (policy_violation, request_expired, …); Turnkey
 * `{code, message, details: [{turnkeyErrorCode}]}` (a gRPC envelope); the Safe Transaction Service `{detail: "…"}` or
 * `{nonFieldErrors: […]}`, the Safe Queue Service `{detail: [{loc, msg, type}]}`, Safe's rate limiter `{error_msg}`; CDP v2
 * `{errorType, errorMessage, correlationId?, errorLink?}` (read 2026-12-06).
 * Never includes headers. Exported for the tests.
 */
export function providerErrorText(json, text = '') {
  if (!json || typeof json !== 'object') return String(text ?? '');
  const str = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  const parts = [];
  const msg = json.error?.message ?? (typeof json.error === 'string' ? json.error : null) ?? json.message ?? json.error_msg ?? json.errorMessage ?? null;
  if (msg != null) parts.push(str(msg));
  if (json.detail != null) parts.push(Array.isArray(json.detail) ? json.detail.map((d) => d?.msg ?? str(d)).join('; ') : str(json.detail));
  if (json.nonFieldErrors != null) parts.push(Array.isArray(json.nonFieldErrors) ? json.nonFieldErrors.map(str).join('; ') : str(json.nonFieldErrors));
  const codes = [typeof json.code === 'string' ? json.code : null, typeof json.error?.code === 'string' ? json.error.code : null, typeof json.errorType === 'string' ? json.errorType : null, ...(Array.isArray(json.details) ? json.details.map((d) => d?.turnkeyErrorCode) : [])].filter((c) => typeof c === 'string' && c);
  if (codes.length) parts.push(`code ${[...new Set(codes)].join(', ')}`);
  // CDP's request id, for its support (an identifier, not a credential)
  if (typeof json.correlationId === 'string' && /^[\w.-]{1,80}$/.test(json.correlationId)) parts.push(`correlation ${json.correlationId}`);
  return parts.length ? parts.join(' · ') : str(json);
}

/**
 * One provider request with a timeout. Returns { status, json }. Throws a signerError: `no_answer` (network failure,
 * timeout), `rate_limited` (HTTP 429: every provider documents 429 for its rate limits, Privy and Turnkey without a
 * Retry-After header, so the caller retries later with backoff; nothing was signed) or `rejected` (any other non-2xx
 * answer: the provider's own error text, scrubbed and cut). Headers (credentials) are never part of an error.
 */
export async function providerRequest(fetchImpl, url, { method = 'GET', headers = {}, body, timeoutMs = 20_000, label = 'provider' } = {}) {
  let res;
  try {
    res = await fetchImpl(url, { method, headers, ...(body != null && { body }), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw signerError(`${label} did not answer (${e?.name === 'TimeoutError' ? 'timeout' : e?.cause?.code || e?.message || e})`, 'maybe', { kind: 'no_answer' });
  }
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) {
    const why = providerErrorText(json, text);
    // the provider's machine-readable code, when its envelope has one (CDP errorType, Privy code): read by the signers
    const code = [json?.errorType, json?.code, json?.error?.code].find((c) => typeof c === 'string' && /^[\w.-]{1,64}$/.test(c));
    const extra = code ? { providerCode: code } : {};
    if (res.status === 429) throw signerError(`${label} rate-limited the request (HTTP 429): ${why}. Nothing was signed; retry later with backoff`, 'not_sent', { kind: 'rate_limited', status: 429, ...extra });
    // a redirect is never followed (redirect: 'error' above; an answer that still arrives as 3xx): it is not a refusal
    if (res.status >= 300 && res.status < 400) throw signerError(`${label} answered HTTP ${res.status} (redirects are not followed)${why ? `: ${why}` : ''}`, 'not_sent', { kind: 'rejected', status: res.status, ...extra });
    throw signerError(`${label} refused the request (HTTP ${res.status}): ${why}`, res.status >= 500 ? 'maybe' : 'not_sent', { kind: 'rejected', status: res.status, ...extra });
  }
  return { status: res.status, json };
}

/* ---------------- transactions ---------------- */
/**
 * A complete unsigned transaction for `from`, read from the chain: nonce (pending), gas (estimate + 20%), EIP-1559 fees
 * (2 x base fee + tip) or a legacy gas price on chains without a base fee. Any read failure throws 'not_sent'.
 */
export async function prepareTransaction(rpc, chain, { from, to, data = '0x', valueWei = 0n }) {
  const chainId = CHAINS[chain].id;
  const call = { from, to, data, value: toHex(valueWei) };
  let nonce, gas, block, tip;
  try {
    [nonce, gas, block, tip] = await Promise.all([
      rpc(chain, 'eth_getTransactionCount', [from, 'pending']),
      rpc(chain, 'eth_estimateGas', [call]),
      rpc(chain, 'eth_getBlockByNumber', ['latest', false]),
      rpc(chain, 'eth_maxPriorityFeePerGas', []).catch(() => null),
    ]);
  } catch (e) { throw signerError(`could not prepare the transaction (${e?.message ?? e})`, 'not_sent'); }
  const base = { chainId, nonce: Number(BigInt(nonce)), gas: (BigInt(gas) * 12n) / 10n, to: getAddress(to), value: BigInt(valueWei), data };
  if (block?.baseFeePerGas != null) {
    const t = tip != null ? BigInt(tip) : 100_000_000n; // 0.1 gwei when the node has no fee suggestion
    return { ...base, type: 'eip1559', maxPriorityFeePerGas: t, maxFeePerGas: BigInt(block.baseFeePerGas) * 2n + t };
  }
  let gasPrice;
  try { gasPrice = BigInt(await rpc(chain, 'eth_gasPrice', [])); } catch (e) { throw signerError(`could not read the gas price (${e?.message ?? e})`, 'not_sent'); }
  return { ...base, type: 'legacy', gasPrice };
}
export const serializeUnsigned = (tx) => serializeTransaction(tx);

/**
 * Checks that a transaction a provider signed is exactly the one Leeway asked for and that it was signed by `from`: the
 * signed transaction without its signature must serialize to the same bytes as the unsigned request (type, chain, nonce,
 * recipient, value, calldata, gas, fees, and no access list, EIP-7702 authorization list or blob field Leeway did not
 * ask for). A provider (or anything between it and Leeway) can therefore never get a different transaction broadcast.
 * Throws 'not_sent' on any difference, naming the fields that differ.
 */
export async function verifySignedTransaction(serialized, tx, from) {
  let p, signer;
  try { p = parseTransaction(serialized); signer = await recoverTransactionAddress({ serializedTransaction: serialized }); } catch (e) { throw signerError(`the provider returned a transaction that does not parse (${e?.shortMessage ?? e?.message})`, 'not_sent'); }
  const diffs = [];
  const eq = (k, a, b) => { if (String(a ?? '') !== String(b ?? '')) diffs.push(k); };
  if (p.type !== tx.type) diffs.push(`type (${p.type}, expected ${tx.type})`);
  if (p.accessList?.length) diffs.push('accessList');
  if (p.authorizationList?.length) diffs.push('authorizationList (EIP-7702 delegation)');
  if (p.blobVersionedHashes?.length || p.maxFeePerBlobGas != null || p.sidecars) diffs.push('blob fields');
  eq('chainId', p.chainId, tx.chainId); eq('nonce', p.nonce, tx.nonce); eq('to', lc(p.to), lc(tx.to)); eq('value', p.value ?? 0n, tx.value ?? 0n);
  eq('data', lc(p.data ?? '0x'), lc(tx.data ?? '0x')); eq('gas', p.gas, tx.gas);
  if (tx.type === 'eip1559') { eq('maxFeePerGas', p.maxFeePerGas, tx.maxFeePerGas); eq('maxPriorityFeePerGas', p.maxPriorityFeePerGas, tx.maxPriorityFeePerGas); } else eq('gasPrice', p.gasPrice, tx.gasPrice);
  if (lc(signer) !== lc(from)) diffs.push(`signer (${signer}, expected ${from})`);
  // the whole unsigned payload, byte for byte (whatever field a future transaction type adds)
  if (!diffs.length) {
    let same = false;
    try { const { r, s, v, yParity, ...unsigned } = p; same = serializeTransaction(unsigned) === serializeTransaction(tx); } catch { same = false; }
    if (!same) diffs.push('the unsigned payload');
  }
  if (diffs.length) throw signerError(`the provider signed a different transaction than requested (${diffs.join(', ')}): refused, nothing was broadcast`, 'not_sent');
  return p;
}

/** Checks that a provider's EIP-712 signature recovers to `from`; throws 'not_sent' otherwise. */
export async function verifyTypedSignature(typed, signature, from) {
  let ok = false;
  try { ok = await verifyTypedData({ address: from, signature, ...typed }); } catch { ok = false; }
  if (!ok) throw signerError(`the provider returned a typed-data signature that does not recover to ${from}: refused`, 'not_sent');
  return signature;
}

// a JSON-RPC error answer (numeric code) means the node refused the raw transaction: nothing was accepted
const rpcAnswered = (e) => typeof e?.code === 'number';
/** Broadcasts a signed transaction; returns its hash (the hash of the bytes, whatever the node echoes). */
export async function broadcast(rpc, chain, serialized) {
  try { await rpc(chain, 'eth_sendRawTransaction', [serialized]); } catch (e) {
    throw signerError(`the node did not accept the transaction: ${e?.message ?? e}`, rpcAnswered(e) ? 'not_sent' : 'maybe');
  }
  return keccak256(serialized);
}

/** Waits for a receipt (polling, `timeoutMs`); the result fields match wallet.js sendTransaction. */
export async function receiptOf(rpc, chain, hash, { timeoutMs = 45_000, intervalMs = 1_000, account } = {}) {
  const end = Date.now() + timeoutMs;
  let r = null;
  for (;;) {
    r = await rpc(chain, 'eth_getTransactionReceipt', [hash]).catch(() => null);
    if (r || Date.now() >= end) break;
    await new Promise((ok) => setTimeout(ok, intervalMs));
  }
  const explorer = CHAINS[chain].explorer ? `${CHAINS[chain].explorer}/tx/${hash}` : null;
  return {
    account, hash,
    onchain_status: r ? (r.status === '0x1' || r.status === 'success' ? 'confirmed' : 'reverted') : 'pending',
    block: r?.blockNumber != null ? Number(BigInt(r.blockNumber)) : null,
    gas_used: r?.gasUsed != null ? Number(BigInt(r.gasUsed)) : null,
    explorer,
  };
}

/**
 * EOA semantics for several calls: one transaction each, in order, stopping at the first that did not confirm. A later
 * call that throws leaves the earlier ones on chain: the error carries them as `sentBefore` (as wallet.js sendCalls
 * does), so the executor records them and reports a partial outcome instead of "nothing was sent".
 */
export async function sendSequentially(signer, chain, calls) {
  const { stopCalls } = await stopguard();
  const out = [];
  for (const c of calls) {
    let sent;
    // the stop switch before every call (stopguard.js; red team R2-3): each call waits for the receipt of the one before,
    // so a stop written meanwhile refuses the rest ('not_sent' for this call; the error carries what was sent before)
    try { stopCalls(chain, [c]); sent = await signer.sendTransaction(chain, c); } catch (e) { if (out.length && e && typeof e === 'object') e.sentBefore = [...out]; throw e; }
    out.push(sent);
    if (sent.onchain_status !== 'confirmed') break;
  }
  return out;
}

/** EIP-712 typed data as JSON (bigints as decimal strings), for providers that take it over HTTP. */
export function typedDataJson(v) {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(typedDataJson);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typedDataJson(x)]));
  return v;
}
