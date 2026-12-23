// x402 Endpoint Facts: merchant statements (method 2.2.0, preview; docs/specs/merchant-statement-v1.md).
//
// For each origin whose endpoint answered with readable x402 requirements in this run, probe.mjs fetches
// https://<origin>/.well-known/leeway-merchant.json once: through the same address guard as every probe (https on 443 or
// 8443, public addresses only, no redirects followed), robots.txt honoured, the body capped at 64 KB, one deadline.
// The document is verified with the domain it was served on (merchant-core.js, the server's own verifier: signature,
// key document, validity window, domain, consistency), and every option the endpoint advertised is compared with it:
//   statement_valid         the origin serves a statement that verifies (false: none, or invalid; null: not fetched)
//   pay_to_in_statement     every advertised (network, asset, pay-to) is one the merchant signed for this path
//   price_within_statement  every advertised amount is at or below the signed max_amount for its option and scheme
// Facts, not ratings: a statement proves what the merchant signed, not that it is honest. Nothing here certifies anyone.
import crypto from 'node:crypto';
import { guardedGet, canonNetwork, urlProblem } from './lib.mjs';
import { verifyMerchantDocument, checkOption, MERCHANT_WELL_KNOWN_PATH, MAX_DOCUMENT_BYTES, MERCHANT_ERRORS } from '../../server/src/merchant-core.js';

export const STATEMENT_STATUSES = ['valid', 'mismatch', 'none', 'invalid', 'unavailable'];
const verifyEd25519 = async (spki, msg, sig) => {
  try { const k = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }); return k.asymmetricKeyType === 'ed25519' && crypto.verify(null, Buffer.from(msg), k, Buffer.from(sig)); } catch { return false; }
};
const sha256Hex = async (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');

/**
 * Fetches and verifies the statement of one https origin. Never throws.
 * @returns {{status: 'valid'|'invalid'|'none'|'unavailable', error_code?, checked_at, document?, payload?, statement_id?, expires_at?, key_fingerprint?}}
 *   `payload` is for this run's comparisons only (build.mjs keeps `document`, the served JSON, for valid ones)
 */
export async function fetchStatement(origin, { fetchImpl = guardedGet, robots = null, pace = null, timeoutMs = 10_000, now = () => new Date() } = {}) {
  const at = now().toISOString();
  let u;
  try { u = new URL(origin); } catch { return { status: 'unavailable', error_code: 'not_https', checked_at: at }; }
  const url = `${u.protocol}//${u.host}${MERCHANT_WELL_KNOWN_PATH}`;
  if (u.protocol !== 'https:' || urlProblem(url)) return { status: 'unavailable', error_code: 'not_https', checked_at: at };
  if (robots) {
    const rb = await robots(new URL(url));
    if (!rb.allowed) return { status: 'unavailable', error_code: 'fetch', checked_at: at, skipped: String(rb.why ?? rb.hostDown ?? 'robots.txt').slice(0, 120) };
  }
  await pace?.(u.host);
  let r;
  try { r = await fetchImpl(url, { timeoutMs, maxBytes: MAX_DOCUMENT_BYTES + 1, headers: { accept: 'application/json' } }); } catch { return { status: 'unavailable', error_code: 'fetch', checked_at: at }; }
  const status = Number(r?.status);
  if (status === 404 || status === 410) return { status: 'none', checked_at: at };
  if (status >= 300 && status < 400) return { status: 'invalid', error_code: 'redirect', checked_at: at };
  if (status !== 200) return { status: 'unavailable', error_code: 'http', http_status: Number.isInteger(status) ? status : null, checked_at: at };
  if (r.truncated) return { status: 'invalid', error_code: 'too_large', checked_at: at };
  if (r.incomplete) return { status: 'unavailable', error_code: 'fetch', checked_at: at };
  const v = await verifyMerchantDocument(String(r.body ?? ''), { now: Date.parse(at), host: u.host, verifyEd25519, sha256Hex });
  if (!v.ok) return { status: 'invalid', error_code: MERCHANT_ERRORS.includes(v.error_code) ? v.error_code : 'error', checked_at: at };
  return { status: 'valid', checked_at: at, document: JSON.parse(String(r.body)), payload: v.payload, statement_id: v.payload.id, expires_at: v.payload.expires_at, key_fingerprint: v.key_fingerprint };
}

/**
 * The statement facts of one endpoint (`url`) for the options it advertised (lib.mjs normOptions). Every option must be
 * in the statement for a true; any option outside it makes the fact false; an option that cannot be compared (no
 * pay-to, network, scheme or amount) leaves it unknown unless another one is false.
 */
export function endpointStatement(rec, url, accepts) {
  const at = rec?.checked_at ?? null;
  if (!rec) return null;
  if (rec.status !== 'valid' || !rec.payload) return { status: ['none', 'invalid'].includes(rec.status) ? rec.status : 'unavailable', statement_valid: rec.status === 'none' || rec.status === 'invalid' ? false : null, pay_to_in_statement: null, price_within_statement: null, ...(rec.error_code && { error_code: rec.error_code }), checked_at: at };
  const opts = Array.isArray(accepts) ? accepts : [];
  const all = (vals) => (vals.some((x) => x === false) ? false : vals.length && vals.every((x) => x === true) ? true : null);
  const checks = opts.map((o) => checkOption(rec.payload, { url, method: 'GET', scheme: o.scheme, network: o.network, asset: o.asset, payTo: o.pay_to, amount: o.amount }, { canonNetwork }));
  const payTo = all(checks.map((c) => c.pay_to_in_statement)), price = all(checks.map((c) => c.price_within_statement));
  const reason = checks.find((c) => c.pay_to_in_statement === false || c.price_within_statement === false)?.reason ?? null;
  return { status: payTo === false || price === false ? 'mismatch' : 'valid', statement_valid: true, pay_to_in_statement: payTo, price_within_statement: price, ...(reason && { reason }), checked_at: at };
}

/** The origins worth asking (those that served readable x402 requirements in this run), in a stable order. */
export const statementOrigins = (results) => [...new Set(results.filter((r) => r && !r.skipped && r.readable_402).map((r) => { try { const u = new URL(r.url); return u.protocol === 'https:' ? `${u.protocol}//${u.host}` : null; } catch { return null; } }).filter(Boolean))].sort();
